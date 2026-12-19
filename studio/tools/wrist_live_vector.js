'use strict';
// Causal wrist counter candidate using gravity-aligned linear acceleration
// (module quaternion) in the vertical and dominant horizontal directions.
// Same streaming contract as web/wrist_live.js: push one frame at a time,
// no set metadata, no retroactive edits. Research module.
const step = 20, half = 11, gap = 100;
const weights = Array.from({ length: 2 * half + 1 }, (_, i) => Math.exp(-0.5 * ((i - half) / 5) ** 2));
const weightSum = weights.reduce((a, b) => a + b, 0);
const median = a => {
  if (!a.length) return 0;
  const v = a.slice().sort((x, y) => x - y), k = v.length >> 1;
  return v.length % 2 ? v[k] : (v[k - 1] + v[k]) / 2;
};
const clamp = (x, a, b) => Math.max(a, Math.min(x, b));

function rotateQuat([w, x, y, z], [a, b, c]) {
  const i = 2 * (y * c - z * b), j = 2 * (z * a - x * c), k = 2 * (x * b - y * a);
  return [a + w * i + y * k - z * j, b + w * j + z * i - x * k, c + w * k + x * j - y * i];
}

const DEFAULTS = {
  refractor: 0.62,
  phaseRatio: 0.45,       // pulse lag as fraction of local period (initial 0.18 = 360 ms)
  fixedPair: true,
  maxRefractoryMs: 2000,
  minRefractoryMs: 1100,
  absFloor: 0.035,
  relFloor: 0.18,
  weakRatio: 0.60,
  weakFloor: 0.05,
  weakTypical: 0.20,
  weakBrake: 0.04,
  strongBrake: 0.02,
  aRatio: 0.26,
  minLead: 0.03,
  leadRatio: 0.55,
  supportVotes: 4,
  supportFloor: 0.015,
  cadenceTolerance: [0.74, 1.36],
  historySize: 5,
  firstMinMs: 160,
  pcaSamples: 125,
  useHorizontal: true,
  useVertical: true,
  signChangeMode: 'reject',
  hysteresis: 1.15,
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
    this.axis = null;
    this.cov = [];
  }
  get count() { return this.events.length; }
  reject(peakMs, reason, detail) {
    if (this.rejected.length > 300) this.rejected.shift();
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
    let lin;
    if (f.q && f.q.length === 4 && f.q.every(Number.isFinite)) {
      const w = rotateQuat(f.q, f.a);
      lin = [w[0], w[1], w[2] - 1];
    } else {
      // Fallback to the magnitude channel when attitude is unavailable.
      lin = [0, 0, Math.hypot(...f.a) - 1];
    }
    const prev = this.prev;
    this.prev = { t, lin };
    if (!prev || t - prev.t > gap) {
      this.start = t;
      this.next = t + step;
      this.reset(lin);
      return;
    }
    let event;
    while (this.next <= t) {
      const u = (this.next - prev.t) / (t - prev.t);
      const v = [0, 1, 2].map(k => prev.lin[k] + (lin[k] - prev.lin[k]) * u);
      const found = this.sample(v, this.next, t);
      if (found) event = found;
      this.next += step;
    }
    return event;
  }

  reset(lin) {
    const y = lin[2];
    this.rawV = Array(half + 1).fill(y);
    this.rawH = Array(half + 1).fill(0);
    this.sV = [];
    this.sH = [];
    this.votesV = [];
    this.votesH = [];
    this.cov = [];
    this.axis = null;
    this.history = [];
    this.energyV = 0;
    this.energyH = 0;
  }

  sample(lin, gridMs, detectedMs) {
    const opts = this.opts;
    const [lx, ly, lz] = lin;
    this.cov.push([lx, ly]);
    if (this.cov.length > opts.pcaSamples) this.cov.shift();
    // Dominant horizontal axis with continuous sign.
    let sxx = 0, syy = 0, sxy = 0;
    for (const [x, y] of this.cov) { sxx += x * x; syy += y * y; sxy += x * y; }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ux = Math.cos(theta), uy = Math.sin(theta);
    if (this.axis && ux * this.axis[0] + uy * this.axis[1] < 0) { ux = -ux; uy = -uy; }
    this.axis = [ux, uy];
    const lh = lx * ux + ly * uy;

    const rawV = this.rawV, rawH = this.rawH;
    rawV.push(lz); rawH.push(lh);
    if (rawV.length < weights.length) { this.sV.push(0); this.sH.push(0); this.votesV.push(0); this.votesH.push(0); return; }
    let yV = 0, yH = 0;
    for (let k = 0; k < weights.length; k++) {
      yV += weights[k] * rawV[k];
      yH += weights[k] * rawH[k];
    }
    yV /= weightSum; yH /= weightSum;
    let votesV = 0, votesH = 0;
    for (let j = half - 8; j <= half + 8; j++) {
      if (Math.sign(yV) * rawV[j] > opts.supportFloor) votesV++;
      if (Math.sign(yH) * rawH[j] > opts.supportFloor) votesH++;
    }
    rawV.shift(); rawH.shift();

    this.sV.push(yV); this.sH.push(yH);
    this.votesV.push(votesV); this.votesH.push(votesH);
    const keep = 60;
    if (this.sV.length > keep) {
      this.sV.shift(); this.sH.shift(); this.votesV.shift(); this.votesH.shift();
    }
    // Recent energy of each channel for switching.
    const decay = Math.exp(-step / 1500);
    this.energyV = this.energyV * decay + yV * yV * (1 - decay);
    this.energyH = this.energyH * decay + yH * yH * (1 - decay);

    const p = this.history.length >= 3 ? median(this.history.slice(1).map((e, k) => e.peakMs - this.history[k].peakMs)) : 0;
    const pair = opts.fixedPair ? 20 : clamp(Math.round((p ? 0.18 * p : 360) / step), 10, 27);
    if (this.sV.length < pair + 3) return;
    const i = this.sV.length - 2 - pair;
    const dV = this.sV[i] - this.sV[i + pair];
    const dH = this.sH[i] - this.sH[i + pair];
    const useH = opts.useHorizontal && (!opts.useVertical || Math.abs(dH) > Math.abs(dV) * opts.hysteresis);
    if (!opts.useVertical && !opts.useHorizontal) return;
    const x = useH ? this.sH : this.sV;
    const votesArr = useH ? this.votesH : this.votesV;
    const d = useH ? dH : dV;
    const sign = Math.sign(d), h = Math.abs(d);
    if (!sign || h <= 0) return;
    const isLocal = h >= sign * (x[i - 1] - x[i + pair - 1]) && h >= sign * (x[i + 1] - x[i + pair + 1]);
    if (!isLocal) return;
    const peakMs = gridMs - (half + pair + 1) * step;
    const a = sign * x[i];
    const brake = -sign * x[i + pair];
    const votesHere = votesArr[i] ?? 0;
    const info = { h: +h.toFixed(4), a: +a.toFixed(4), brake: +brake.toFixed(4), sign, votes: votesHere,
      channel: useH ? 'H' : 'V', lagMs: pair * step };
    if (votesHere < opts.supportVotes) return this.reject(peakMs, 'support', info);
    if (h < opts.absFloor) return this.reject(peakMs, 'floor', info);
    if (brake < -0.01) return this.reject(peakMs, 'brake-negative', info);
    if (peakMs - this.start < opts.firstMinMs) return this.reject(peakMs, 'startup', info);

    const history = this.history;
    if (history.length && peakMs - history.at(-1).peakMs > 6000) history.length = 0;
    let weak = false;
    if (!history.length) {
      const before = x.slice(Math.max(0, i - 10), i + 1);
      const lead = Math.max(a, sign * before.reduce((s, v) => s + v, 0) / before.length);
      if (lead < opts.minLead || lead < Math.min(0.16, opts.leadRatio * h)) return this.reject(peakMs, 'first-lead', { ...info, lead: +lead.toFixed(4) });
    } else {
      const last = history.at(-1);
      const dt = peakMs - last.peakMs;
      const cadence = history.length >= 3 ? median(history.slice(1).map((e, k) => e.peakMs - history[k].peakMs)) : 0;
      let signChanged = false;
      if (last.sign !== sign) {
        if (opts.signChangeMode !== 'cadence') return this.reject(peakMs, 'sign', info);
        signChanged = true;
      }
      if (dt < opts.minRefractoryMs) return this.reject(peakMs, 'min-refractory', { ...info, dt: Math.round(dt) });
      if (cadence && dt < Math.min(opts.maxRefractoryMs, opts.refractor * cadence)) {
        return this.reject(peakMs, 'cadence-refractory', { ...info, dt: Math.round(dt) });
      }
      if (signChanged) {
        const ratio = cadence ? dt / cadence : 0;
        if (!cadence || ratio < 0.75 || ratio > 1.3) return this.reject(peakMs, 'sign-cadence', { ...info, ratio: +ratio.toFixed(2) });
      }
      const typical = median(history.map(e => e.strength));
      if (h < Math.max(opts.absFloor, opts.relFloor * typical)) return this.reject(peakMs, 'relative-floor', { ...info, typical: +typical.toFixed(4) });
      if (a < opts.aRatio * h) return this.reject(peakMs, 'a-ratio', info);
      if (brake < opts.strongBrake && h < Math.max(0.10, typical)) return this.reject(peakMs, 'weak-brake', info);
      weak = h < opts.weakRatio * typical;
      if (weak) {
        const ratio = cadence ? dt / cadence : 0;
        if (!cadence || h < Math.max(opts.weakFloor, opts.weakTypical * typical) ||
            brake <= opts.weakBrake || ratio < opts.cadenceTolerance[0] || ratio > opts.cadenceTolerance[1]) {
          return this.reject(peakMs, 'weak-cadence', { ...info, ratio: +ratio.toFixed(2) });
        }
      }
    }
    const event = Object.freeze({ peakMs, detectedMs, strength: h, sign, weak, channel: useH ? 'H' : 'V' });
    history.push(event);
    if (history.length > opts.historySize) history.shift();
    this.events.push(event);
    return event;
  }
}

module.exports = { Counter, DEFAULTS };
