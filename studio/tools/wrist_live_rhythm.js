'use strict';
// Causal wrist counter candidate: sliding-window local rhythm (normalised
// autocorrelation over causal past only) plus the offline pulse rules.
// Same contract as web/wrist_live.js: one frame per push, no metadata,
// no retroactive edits. Research module.
const step = 20, half = 11, gap = 100;
const weights = Array.from({ length: 2 * half + 1 }, (_, i) => Math.exp(-0.5 * ((i - half) / 5) ** 2));
const weightSum = weights.reduce((a, b) => a + b, 0);
const median = a => {
  if (!a.length) return 0;
  const v = a.slice().sort((x, y) => x - y), k = v.length >> 1;
  return v.length % 2 ? v[k] : (v[k - 1] + v[k]) / 2;
};
const clamp = (x, a, b) => Math.max(a, Math.min(x, b));

const DEFAULTS = {
  pairMs: 350,
  refractor: 0.64,
  minRefractoryMs: 800,
  maxRefractoryMs: 2100,
  absFloor: 0.02,
  weakRatio: 0.65,
  weakFloor: 0.05,
  weakTypical: 0.20,
  weakBrake: 0.04,
  strongBrake: 0.02,
  aRatio: 0.20,
  minLead: 0.03,
  leadRatio: 0.55,
  leadCap: 0.16,
  supportVotes: 4,
  supportFloor: 0.02,
  cadenceTolerance: [0.78, 1.35],
  flipTolerance: [0.80, 1.25],
  historySize: 5,
  firstMinMs: 160,
  rhythmWindowMs: 8000,
  rhythmUpdateMs: 200,
  rhythmMinCorr: 0.30,
  rhythmHarmonic: 0.80,
  rhythmMinRms: 0.008,
  rhythmMinLagMs: 800,
  rhythmMaxLagMs: 4600,
  signMode: 'same', // 'same' | 'cadence'
  weakNeedsCadence: true,
  allowLeadingWeak: true,
  brakeExtra: 0,
};

class Counter {
  constructor(options = {}) {
    this.opts = { ...DEFAULTS, ...options };
    this.events = [];
    this.rejected = [];
    this.origin = null;
    this.last = null;
    this.prev = null;
    this.history = [];
  }
  get count() { return this.events.length; }
  reject(peakMs, reason, detail) {
    if (this.rejected.length > 400) this.rejected.shift();
    this.rejected.push({ peakMs: Math.round(peakMs), reason, ...detail });
  }

  push(f) {
    const opts = this.opts;
    const us = f?.us ?? (f?.t * 1000);
    if (!Number.isFinite(us) || !f?.a || f.a.length !== 3 || !f.a.every(Number.isFinite)) return;
    if (this.last) {
      if (us <= this.last.us) return;
      if (f.seq != null && this.last.seq != null) {
        const diff = (f.seq - this.last.seq) >>> 0;
        if (!diff || diff >= 0x80000000) return;
      }
    }
    this.last = { us, seq: f.seq };
    this.origin ??= us;
    if (f.a.every(v => v === 0)) return;
    const t = (us - this.origin) / 1000;
    const x = Math.hypot(...f.a) - 1;
    const prev = this.prev;
    this.prev = { t, x };
    if (!prev || t - prev.t > gap) {
      this.start = t;
      this.next = t + step;
      this.input = Array(half + 1).fill(x);
      this.smooth = [];
      this.support = [];
      this.rhythmBuf = [];
      this.windowPeriod = 0;
      this.windowCorr = 0;
      this.lastRhythmUpdate = -Infinity;
      this.history = [];
      return;
    }
    let event;
    while (this.next <= t) {
      const v = prev.x + (x - prev.x) * (this.next - prev.t) / (t - prev.t);
      const found = this.sample(v, this.next, t);
      if (found) event = found;
      this.next += step;
    }
    return event;
  }

  updateRhythm(gridMs) {
    const opts = this.opts;
    if (gridMs - this.lastRhythmUpdate < opts.rhythmUpdateMs) return;
    this.lastRhythmUpdate = gridMs;
    const buf = this.rhythmBuf;
    if (buf.length < 160) return;
    const lo = Math.round(opts.rhythmMinLagMs / step), hi = Math.min(Math.round(opts.rhythmMaxLagMs / step), buf.length - 8);
    if (hi <= lo) return;
    let mean = 0;
    for (const v of buf) mean += v;
    mean /= buf.length;
    let energy = 0;
    for (const v of buf) energy += (v - mean) ** 2;
    const rms = Math.sqrt(energy / buf.length);
    if (rms < opts.rhythmMinRms) { this.windowPeriod = 0; return; }
    const curve = new Float64Array(hi - lo + 1);
    for (let L = lo; L <= hi; L++) {
      let cross = 0;
      for (let i = L; i < buf.length; i++) cross += (buf[i] - mean) * (buf[i - L] - mean);
      curve[L - lo] = cross / (energy * (buf.length - L) / buf.length);
    }
    let maxCorr = 0;
    for (const c of curve) if (c > maxCorr) maxCorr = c;
    if (maxCorr >= opts.rhythmMinCorr) {
      // Prefer the shortest lag that is almost as strong as the best one;
      // this avoids locking onto the second harmonic (double period).
      let chosen = -1;
      for (let k = 0; k < curve.length; k++) {
        const c = curve[k];
        const prev = k ? curve[k - 1] : -1;
        const next = k + 1 < curve.length ? curve[k + 1] : -1;
        if (c >= opts.rhythmHarmonic * maxCorr && c >= prev && c > next) { chosen = k + lo; break; }
      }
      if (chosen < 0) chosen = lo + curve.indexOf(maxCorr);
      this.windowPeriod = chosen * step;
      this.windowCorr = curve[chosen - lo];
    } else {
      this.windowPeriod = 0;
      this.windowCorr = maxCorr;
    }
  }

  localPeriod() {
    const h = this.history;
    let histPeriod = 0;
    if (h.length >= 2) {
      const ds = h.slice(1).map((e, k) => e.peakMs - h[k].peakMs).filter(d => d >= 800 && d <= 4600);
      if (ds.length) histPeriod = median(ds);
    }
    const w = this.windowPeriod;
    if (w && histPeriod) {
      const ratio = w / histPeriod;
      if (ratio > 1.35 || ratio < 0.72) return histPeriod;
      return 0.5 * (w + histPeriod);
    }
    return w || histPeriod || 0;
  }

  sample(value, gridMs, detectedMs) {
    const opts = this.opts;
    const raw = this.input;
    raw.push(value);
    if (raw.length < weights.length) return;
    let y = 0;
    for (let k = 0; k < weights.length; k++) y += weights[k] * raw[k];
    y /= weightSum;
    let votes = 0;
    for (let j = half - 8; j <= half + 8; j++) if (Math.sign(y) * raw[j] > opts.supportFloor) votes++;
    raw.shift();
    const smooth = this.smooth;
    smooth.push(y);
    this.support.push(votes);
    const keepPairs = Math.round(opts.pairMs / step);
    if (smooth.length > keepPairs + opts.brakeExtra + 14) { smooth.shift(); this.support.shift(); }
    const rb = this.rhythmBuf;
    rb.push(y);
    const rbMax = Math.round(opts.rhythmWindowMs / step);
    if (rb.length > rbMax) rb.shift();
    this.updateRhythm(gridMs);
    const pair = keepPairs;
    if (smooth.length < pair + opts.brakeExtra + 3) return;
    const i = smooth.length - 2 - pair - opts.brakeExtra;
    const d = smooth[i] - smooth[i + pair];
    const sign = Math.sign(d), h = Math.abs(d);
    if (!sign || h <= 0) return;
    const isLocal = h >= sign * (smooth[i - 1] - smooth[i + pair - 1]) && h >= sign * (smooth[i + 1] - smooth[i + pair + 1]);
    if (!isLocal) return;
    const peakMs = gridMs - (half + pair + opts.brakeExtra + 1) * step;
    const a = sign * smooth[i];
    let brake = -sign * smooth[i + pair];
    for (let e = 1; e <= opts.brakeExtra; e++) brake = Math.max(brake, -sign * smooth[i + pair + e]);
    const votesHere = this.support[i] ?? 0;
    const info = { h: +h.toFixed(4), a: +a.toFixed(4), brake: +brake.toFixed(4), sign, votes: votesHere,
      period: Math.round(this.windowPeriod), corr: +this.windowCorr.toFixed(2) };
    if (votesHere < opts.supportVotes) return this.reject(peakMs, 'support', info);
    if (h < opts.absFloor) return this.reject(peakMs, 'floor', info);
    if (brake < -0.01) return this.reject(peakMs, 'brake-negative', info);
    if (peakMs - this.start < opts.firstMinMs) return this.reject(peakMs, 'startup', info);

    const history = this.history;
    if (history.length && peakMs - history.at(-1).peakMs > 6000) history.length = 0;
    let weak = false;
    if (!history.length) {
      const before = smooth.slice(Math.max(0, i - 10), i + 1);
      const lead = Math.max(a, sign * before.reduce((s, v) => s + v, 0) / before.length);
      if (lead < opts.minLead || lead < Math.min(opts.leadCap, opts.leadRatio * h)) return this.reject(peakMs, 'first-lead', { ...info, lead: +lead.toFixed(4) });
    } else {
      const last = history.at(-1);
      const dt = peakMs - last.peakMs;
      const period = this.localPeriod();
      const cadence = period || (dt > 800 ? dt : 0);
      const refractory = period ? clamp(opts.refractor * period, opts.minRefractoryMs, opts.maxRefractoryMs) : opts.minRefractoryMs;
      if (last.sign !== sign) {
        const ratio = cadence ? dt / cadence : 0;
        if (opts.signMode !== 'cadence') return this.reject(peakMs, 'sign', info);
        if (!cadence || ratio < opts.flipTolerance[0] || ratio > opts.flipTolerance[1]) {
          return this.reject(peakMs, 'sign-cadence', { ...info, ratio: +ratio.toFixed(2) });
        }
      }
      if (dt < refractory) return this.reject(peakMs, 'refractory', { ...info, dt: Math.round(dt), refractory: Math.round(refractory) });
      const typical = median(history.map(e => e.strength));
      if (a < opts.aRatio * h) return this.reject(peakMs, 'a-ratio', info);
      if (brake < opts.strongBrake && h < Math.max(0.10, typical)) return this.reject(peakMs, 'weak-brake', info);
      weak = h < opts.weakRatio * typical;
      if (weak) {
        const ratio = cadence ? dt / cadence : 0;
        if (opts.weakNeedsCadence && (!cadence || h < Math.max(opts.weakFloor, opts.weakTypical * typical) ||
            brake <= opts.weakBrake || ratio < opts.cadenceTolerance[0] || ratio > opts.cadenceTolerance[1])) {
          return this.reject(peakMs, 'weak-cadence', { ...info, ratio: +ratio.toFixed(2), typical: +typical.toFixed(4) });
        }
      }
    }
    const event = Object.freeze({ peakMs, detectedMs, strength: h, sign, weak });
    history.push(event);
    if (history.length > opts.historySize) history.shift();
    this.events.push(event);
    return event;
  }
}

module.exports = { Counter, DEFAULTS };
