'use strict';
// Offline wrist count candidates (O1 local rhythm, O2 evidence selection).
// Research module: never reads exercise, set number, target or manual count.
// Returns the same structure as web/wrist_cycles.analyze so trajectory and
// report code can consume either detector without changes.
const Motion = require('../web/motion');
const Wrist = require('../web/wrist_cycles');
const R = require('../web/reconstruct');

const step = 20, gapMs = 100;
const clamp = (x, a, b) => Math.max(a, Math.min(x, b));
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const quantile = Wrist.quantile;

const DEFAULTS = {
  sigmaMs: 100,
  pairsMs: [350],
  floor: 0.02,
  relFloor: 0.12,
  refractor: 0.64,
  minRefractoryMs: 700,
  maxRefractoryMs: 2200,
  minPeriodMs: 800,
  maxPeriodMs: 4600,
  weakRatio: 0.65,
  selection: 'legacy',
  extendBack: true,
  edgeMarginMs: 0,
  mergeLags: false,
  localFallback: true,
  shortNeedsOpposite: true,
  spanRatio: 0.35,
  shortMinCount: 1,
  shortMinStrength: 0.05,
  channel: 'amag',
  windowMs: 6000,
  windowHopMs: 1000,
  minWindowCorr: 0.30,
  minWindowRms: 0.010,
};

function grid(frames, fn) {
  const duration = frames.at(-1).t;
  const n = Math.floor(duration / step) + 1;
  const raw = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = i * step;
    while (j + 2 < frames.length && frames[j + 1].t < t) j++;
    const a = fn(frames[j]), b = fn(frames[j + 1] ?? frames[j]);
    const span = frames[j + 1] ? frames[j + 1].t - frames[j].t : 0;
    const u = span > 0 ? clamp((t - frames[j].t) / span, 0, 1) : 0;
    raw[i] = a + u * (b - a);
  }
  return raw;
}

function gaussian(x, sigmaSamples) {
  const half = Math.ceil(3 * sigmaSamples);
  const w = [];
  let total = 0;
  for (let i = -half; i <= half; i++) {
    const v = Math.exp(-0.5 * (i / sigmaSamples) ** 2);
    w.push(v);
    total += v;
  }
  const y = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let sum = 0;
    for (let k = -half; k <= half; k++) sum += w[k + half] * x[clamp(i + k, 0, x.length - 1)];
    y[i] = sum / total;
  }
  return y;
}

// Normalised autocorrelation peak (overlap compensated) inside a window.
function acfPeak(x, from, to, loLag, hiLag) {
  const len = to - from;
  if (len < 30) return null;
  let mean = 0;
  for (let i = from; i < to; i++) mean += x[i];
  mean /= len;
  let energy = 0;
  for (let i = from; i < to; i++) energy += (x[i] - mean) ** 2;
  const rms = Math.sqrt(energy / len);
  const top = Math.min(hiLag, len - 8);
  let best = { corr: 0, lag: 0 };
  for (let L = loLag; L <= top; L++) {
    let cross = 0;
    for (let i = from + L; i < to; i++) cross += (x[i] - mean) * (x[i - L] - mean);
    const corr = cross / (energy * (len - L) / len);
    if (corr > best.corr) best = { corr, lag: L };
  }
  return { ...best, rms };
}

function legacyAcf(x) {
  // Original detector's overlap-weighted autocorrelation, lags 0.9-3.6 s.
  const n = x.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i];
  mean /= n;
  const y = x.map(v => v - mean);
  let energy = 0;
  for (const v of y) energy += v * v;
  let period = 0, corr = 0;
  if (energy > 0) {
    for (let lag = 45; lag < Math.min(180, n); lag++) {
      let cross = 0;
      for (let i = lag; i < n; i++) cross += y[i] * y[i - lag];
      if (cross > corr * energy) { corr = cross / energy; period = lag; }
    }
  }
  return { corr, lag: period, rms: Math.sqrt(energy / Math.max(1, n)) };
}

function rhythm(x, opts) {
  const legacy = legacyAcf(x);
  if (legacy.corr >= 0.2 && legacy.rms >= 0.012 && legacy.lag) {
    const P = legacy.lag * step;
    return { global: P, at: () => P, windows: [], legacy: legacy.corr };
  }
  if (opts.localFallback === false) return { global: 0, at: () => 0, windows: [], legacy: legacy.corr };
  const loLag = Math.round(opts.minPeriodMs / step), hiLag = Math.round(opts.maxPeriodMs / step);
  const win = Math.round(opts.windowMs / step), hop = Math.round(opts.windowHopMs / step);
  const windows = [];
  if (x.length >= loLag + 10) {
    const whole = acfPeak(x, 0, x.length, loLag, hiLag);
    if (whole && whole.corr >= 0.15 && whole.rms >= opts.minWindowRms) windows.push({ t: x.length * step / 2, ...whole, whole: true });
    if (x.length > win) {
      for (let start = 0; start + win <= x.length; start += hop) {
        const p = acfPeak(x, start, start + win, loLag, Math.min(hiLag, Math.round(win / 2)));
        if (p && p.corr >= opts.minWindowCorr && p.rms >= opts.minWindowRms) {
          windows.push({ t: (start + win / 2) * step, ...p });
        }
      }
    }
  }
  const global = (() => {
    const w = windows.filter(v => v.whole).sort((a, b) => b.corr - a.corr)[0];
    if (w) return w.lag * step;
    const solid = windows.slice().sort((a, b) => b.corr - a.corr)[0];
    return solid ? solid.lag * step : 0;
  })();
  function at(tMs) {
    let wx = 0, total = 0;
    for (const w of windows) {
      if (Math.abs(w.t - tMs) > 4000) continue;
      const weight = Math.max(0, w.corr) * Math.exp(-0.5 * ((w.t - tMs) / 3000) ** 2);
      wx += weight * w.lag * step;
      total += weight;
    }
    return total > 0 ? wx / total : global;
  }
  return { global, at, windows };
}

function pulse(x, pairs) {
  const n = x.length;
  const out = { pos: new Float64Array(n), neg: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    let bp = 0, bn = 0;
    for (const k of pairs) {
      const j = i + k;
      if (j >= n) break;
      const v = x[i] - x[j];
      if (v > bp) bp = v;
      if (-v > bn) bn = -v;
    }
    out.pos[i] = bp; out.neg[i] = bn;
  }
  return out;
}

function rawPeaks(s, floor) {
  const list = [];
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] > floor && s[i] > s[i - 1] && s[i] >= s[i + 1]) {
      let j = i;
      while (j + 1 < s.length && s[j + 1] === s[i]) j++;
      list.push({ i: Math.round((i + j) / 2), h: s[i] });
      i = j;
    }
  }
  return list;
}

function choosePolarity(px) {
  const up = rawPeaks(px.pos, 0.015);
  const dn = rawPeaks(px.neg, 0.015);
  const score = list => quantile(list.map(p => p.h), 0.75) ?? 0;
  return score(up) >= score(dn) ? { sign: 1, s: px.pos } : { sign: -1, s: px.neg };
}

function selectPeaks(list, periodAt, opts) {
  const order = list.slice().sort((a, b) => b.h - a.h);
  const kept = [];
  for (const p of order) {
    const period = periodAt(p.i * step);
    const radius = period
      ? clamp(opts.refractor * period, opts.minRefractoryMs, opts.maxRefractoryMs)
      : opts.minRefractoryMs;
    let ok = true;
    for (const q of kept) {
      const qp = periodAt(q.i * step);
      const r2 = qp ? clamp(opts.refractor * qp, opts.minRefractoryMs, opts.maxRefractoryMs) : opts.minRefractoryMs;
      if (Math.abs(q.i - p.i) * step < Math.max(radius, r2)) { ok = false; break; }
    }
    if (ok) kept.push(p);
  }
  return kept.sort((a, b) => a.i - b.i);
}

function detectEvents(x, opts) {
  const n = x.length;
  if (n < 10) return { sign: 1, events: [], periodMs: 0 };
  const pairs = opts.pairsMs.map(ms => Math.round(ms / step));
  const rh = rhythm(x, opts);
  let periodAt = t => rh.at(t) || rh.global || 0;
  const rawFor = sign => {
    if (!opts.mergeLags) {
      const px = pulse(x, pairs);
      return rawPeaks(sign > 0 ? px.pos : px.neg, opts.floor);
    }
    // Separate smooth pulse curves per lag, then merge nearby peaks by height.
    const merged = [];
    for (const k of pairs) {
      const d = new Float64Array(x.length);
      for (let i = 0; i < x.length; i++) {
        const j = Math.min(x.length - 1, i + k);
        const v = sign * (x[i] - x[j]);
        d[i] = v;
      }
      for (const p of rawPeaks(d, opts.floor)) {
        const near = merged.find(q => Math.abs(q.i - p.i) <= 4);
        if (!near) merged.push(p);
        else if (p.h > near.h) { near.i = p.i; near.h = p.h; }
      }
    }
    return merged.sort((a, b) => a.i - b.i);
  };
  const sides0 = [1, -1].map(sign => {
    const raw = rawFor(sign);
    const kp = selectPeaks(raw, periodAt, opts);
    return { sign, raw, kept: kp, score: quantile(kp.map(p => p.h), 0.75) ?? 0 };
  });
  const chosen = sides0[0].score >= sides0[1].score ? sides0[0] : sides0[1];
  const sign = chosen.sign;
  let kept = chosen.kept;
  let globalPeriod = rh.global;
  if (!globalPeriod && opts.localFallback === false) {
    return { sign, events: [], periodMs: 0 };
  }
  if (!globalPeriod) {
    // Irregular block: infer rhythm from pulse spacing after a 1.4 s light suppression.
    const light = selectPeaks(chosen.raw, () => 2000, { ...opts, refractor: 0.7, minRefractoryMs: 1400, maxRefractoryMs: 1400 });
    const ds = light.slice(1).map((p, k) => p.i - light[k].i).map(d => d * step).filter(d => d >= opts.minPeriodMs && d <= opts.maxPeriodMs);
    globalPeriod = ds.length ? quantile(ds, 0.5) : 0;
    if (globalPeriod) {
      periodAt = t => rh.at(t) || globalPeriod;
      kept = selectPeaks(chosen.raw, periodAt, opts);
    }
  }
  if (!kept.length) return { sign, events: [], periodMs: 0 };
  const typical = quantile(kept.map(p => p.h), 0.5) ?? 0;
  const floor = Math.max(opts.floor, opts.relFloor * typical);
  let filtered;
  if (opts.selection === 'legacy') {
    // Keep strong peaks; admit measured weak peaks only next to consistent
    // neighbours, never extrapolating timestamps.
    const P = (globalPeriod || 2000) / step;
    const consistent = k => {
      const r = (kept[k].i - kept[k - 1].i) / P;
      return r >= 0.74 && r <= 1.25;
    };
    const strong = kept.map(p => p.h >= opts.weakRatio * typical);
    const keep = strong.slice();
    const first = strong.indexOf(true);
    if (opts.extendBack) for (let k = first - 1; k >= 0 && consistent(k + 1) && kept[k].h > 0.25 * typical; k--) keep[k] = true;
    for (let k = first + 1; k < kept.length - 1; k++) {
      if (strong[k - 1] && strong[k + 1] && consistent(k) && consistent(k + 1) && kept[k].h > 0.20 * typical) keep[k] = true;
    }
    kept.keep = keep; kept.strong = strong;
    filtered = kept.filter((p, k) => keep[k] && p.h >= floor);
  } else {
    filtered = kept.filter(p => p.h >= floor);
  }

  // Band-limited integral proxy (same construction as the legacy detector):
  // reject sharp impacts that do not produce a measurable displacement.
  const proxy = R.positions({ blocks: [{ acc: [Array.from(x)], hz: 1000 / step, seconds: x.length * step / 1000, indices: x.map((_, i) => i) }] }, { xyHz: 0.22, anchorSec: 0 }).points.map(v => v[0] * sign);
  const spanAt = p => {
    const P = periodAt(p.i * step) || 2000;
    const lo = Math.max(0, p.i - Math.round(0.35 * P / step));
    const hi = Math.min(proxy.length - 1, p.i + Math.round(0.52 * P / step));
    const pre = Math.min(proxy.length - 1, p.i + Math.round(0.08 * P / step));
    let mx = -Infinity, mn = Infinity;
    for (let j = p.i; j <= hi; j++) mx = Math.max(mx, proxy[j]);
    for (let j = lo; j <= pre; j++) mn = Math.min(mn, proxy[j]);
    return mx - mn;
  };
  const allSpans = kept.map(spanAt);
  const strongSpans = allSpans.filter((_, k) => kept.strong ? kept.strong[k] : true);
  const ref = quantile(strongSpans, 0.5);
  if (Number.isFinite(ref) && ref > 0) {
    const keep = kept.keep || kept.map(() => true);
    filtered = kept.filter((p, k) => keep[k] && allSpans[k] >= opts.spanRatio * ref && p.h >= floor);
  }
  const totalMs = x.length * step;
  const keptFiltered = opts.edgeMarginMs > 0
    ? filtered.filter(p => p.i * step >= opts.edgeMarginMs && totalMs - p.i * step >= opts.edgeMarginMs)
    : filtered;
  let shortKept = keptFiltered;
  if (keptFiltered.length === 1 && opts.shortNeedsOpposite) {
    // A lone repetition must show an opposite-direction excursion after the
    // pulse; an isolated impact decays without one.
    const p = keptFiltered[0];
    const pair = pairs[0];
    const j0 = Math.min(x.length - 1, p.i + pair);
    const j1 = Math.min(x.length - 1, j0 + 60);
    let lo = Infinity;
    for (let j = j0; j <= j1; j++) lo = Math.min(lo, x[j]);
    if (lo > -Math.max(0.25 * p.h, 0.015)) shortKept = [];
  }
  const events = shortKept.map(p => ({ peak: p.i * step, strength: p.h, weak: p.h < opts.weakRatio * typical }));
  const ds = events.slice(1).map((e, k) => e.peak - events[k].peak).filter(d => d >= opts.minPeriodMs && d <= opts.maxPeriodMs);
  const periodMs = globalPeriod || (ds.length ? quantile(ds, 0.5) : 0);
  return { sign, events, periodMs: Math.round(periodMs),
    debug: opts.debug ? { n: kept.length, typical, strong: kept.strong?.filter(Boolean).length,
      keep: kept.keep?.filter(Boolean).length, spansMin: ref, filtered: filtered.length,
      heights: kept.map(p => +p.h.toFixed(3)), keptIdx: kept.map(p => p.i),
      spans: allSpans.map(v => +v.toFixed(4)), keepFlags: kept.keep } : undefined };
}

function channelFn(name) {
  if (name === 'lin') return f => Math.hypot(...Motion.rotate(f.q, f.a).map((v, k) => v - (k === 2 ? 1 : 0)));
  if (name === 'vert') return f => Math.abs(Motion.rotate(f.q, f.a)[2] - 1);
  if (name === 'hori') return f => { const w = Motion.rotate(f.q, f.a); return Math.hypot(w[0], w[1]); };
  return f => Math.hypot(...f.a) - 1;
}

function axis(legs) {
  let xx = 0, xy = 0, yy = 0;
  for (const { bend: [x, y] } of legs) { xx += x * x; xy += x * y; yy += y * y; }
  const theta = Math.atan2(2 * xy, xx - yy) / 2;
  const dir = [Math.cos(theta), Math.sin(theta)];
  if (quantile(legs.map(l => dot(dir, l.bend))) < 0) return dir.map(v => -v);
  return dir;
}

function analyze(raw, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const blocks = [], valid = [], numbers = [];
  let previous = null, skippedOrder = 0;
  for (let i = 0; i < raw.length; i++) {
    const dt = previous ? Motion.elapsed(raw[i], previous) : 1;
    if (!(dt > 0)) { skippedOrder++; continue; }
    previous = raw[i];
    if (raw[i].a.every(v => v === 0)) continue;
    valid.push(raw[i]); numbers.push(i + 1);
  }
  for (let i = 0; i < valid.length;) {
    let j = i + 1;
    while (j < valid.length && Motion.elapsed(valid[j], valid[j - 1]) <= gapMs) j++;
    const frames = valid.slice(i, j).map(f => ({ ...f, t: Motion.elapsed(f, valid[i]) }));
    const start = Motion.elapsed(valid[i], raw[0]);
    const fn = channelFn(opts.channel);
    const signal = frames.length > 1 ? grid(frames, fn) : [];
    const x = frames.length > 1 ? gaussian(signal, opts.sigmaMs / step) : new Float64Array(0);
    let det = x.length ? detectEvents(x, opts) : { sign: 1, events: [], periodMs: 0 };
    if (det.events.length < 3) {
      // Short sets: only a single clear impulse with sufficient strength is kept.
      det = { ...det, events: det.events.filter(e => e.strength >= opts.shortMinStrength) };
    }
    const { clean, spikes } = Wrist.attitude(frames);
    const pre = R.prepare(clean, { gravitySource: 'module' });
    const p = R.positions(pre, { xyHz: 0.22, zHz: 0.22, anchorSec: 0 }).points;
    const polarity = det.sign || 1;
    const z = idx => polarity * p[idx][2];
    function extreme(lo, hi, sgn) {
      let l = 0, r = frames.length - 1;
      while (l < r) { const mid = (l + r) >> 1; if (frames[mid].t < lo) l = mid + 1; else r = mid; }
      let best = l;
      for (let k = l + 1; k < frames.length && frames[k].t <= hi; k++) if (sgn * z(k) > sgn * z(best)) best = k;
      return best;
    }
    const events = det.events.map(e => ({ ...e }));
    const gaps = events.slice(1).map((e, k) => e.peak - events[k].peak);
    const P = det.periodMs || quantile(gaps) || 2000;
    for (const e of events) e.a = extreme(e.peak - 0.35 * P, e.peak + 0.08 * P, -1);
    const legs = [], reps = [];
    for (let k = 0; k < events.length; k++) {
      const { a, peak, strength, weak } = events[k];
      const next = events[k + 1]?.a;
      const limit = next == null ? frames.at(-1).t : frames[next].t;
      const b = extreme(Math.max(peak, frames[a].t), Math.min(limit, peak + 0.52 * P), 1);
      const c = extreme(frames[b].t, Math.min(limit, peak + 1.12 * P), -1);
      const height = z(b) - z(a), back = z(b) - z(c);
      const out = frames[b].t - frames[a].t >= 180 && height > 0.045 ? Wrist.measure(p, a, b) : null;
      const returned = !!out && back >= 0.7 * height && frames[c].t - frames[b].t >= 220;
      const ret = returned ? Wrist.measure(p, b, c) : null;
      if (out) legs.push(out);
      if (ret) legs.push(ret);
      reps.push({ peakMs: peak + start, strength, weak, start: a + i, turn: b + i, end: c + i,
        returned, ratio: out?.ratio ?? null, backRatio: ret?.ratio ?? null });
    }
    const dir = axis(legs);
    const points = p.map((v, k) => ({ t: frames[k].t + start, x: dot(dir, v), z: v[2], p: v }));
    blocks.push({ points, reps, periodMs: det.periodMs, corr: 0, polarity, spikes, signal: Array.from(signal), start });
    i = j;
  }
  const reps = blocks.flatMap(b => b.reps), points = blocks.flatMap(b => b.points);
  points.forEach((pt, k) => pt.frameNo = numbers[k]);
  const ratio = quantile(reps.flatMap(r => [r.ratio, r.backRatio]).filter(v => v != null));
  return { blocks, reps, points, count: reps.length, ratio, dropped: raw.length - valid.length - skippedOrder, skippedOrder };
}

module.exports = { analyze, detectEvents, rhythm, DEFAULTS };
