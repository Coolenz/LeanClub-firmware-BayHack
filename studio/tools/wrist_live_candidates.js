'use strict';
// Real-time wrist counter candidates (R1 adaptive thresholds, R2 state
// machine). Same contract as web/wrist_live.js: push one accepted frame at a
// time, never revise earlier counts, never look at set metadata. Research
// module: the product default stays on the frozen V2.2 counter until a
// candidate meets the acceptance targets in the local evaluation.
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
  version: 'R2',
  channel: 'amag',
  fixedPair: true,
  refractor: 0.62,
  maxRefractoryMs: 2000,
  minRefractoryMs: 1100,
  absFloor: 0.04,
  relFloor: 0.0,
  weakRatio: 0.60,
  weakFloor: 0.06,
  weakTypical: 0.20,
  weakBrake: 0.04,
  strongBrake: 0.02,
  weakBrakeFloor: 0.0,
  aRatio: 0.26,
  minLead: 0.03,
  leadRatio: 0.55,
  brakeFloor: 0.01,
  supportVotes: 4,
  supportFloor: 0.02,
  requireSameSign: true,
  signChangeMode: 'reject',
  cadenceTolerance: [0.78, 1.35],
  historySize: 5,
  firstMinMs: 160,
  weakNeedsCadence: true,
  adaptiveFloor: false,
  floorScale: 0.6,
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
    const t = (us - this.origin) / 1000;
    let value = Math.hypot(...f.a) - 1;
    if (!value && !Number.isFinite(value) && f.a.every(v => v === 0)) return;
    if (f.a.every(v => v === 0)) return;
    if (opts.channel === 'lin' && f.q) {
      const w = rotateQuat(f.q, f.a);
      value = Math.hypot(w[0], w[1], w[2] - 1);
    } else if (opts.channel === 'vert' && f.q) {
      const w = rotateQuat(f.q, f.a);
      value = w[2] - 1;
    }
    const prev = this.prev;
    this.prev = { t, x: value };
    if (!prev || t - prev.t > gap) {
      this.start = t;
      this.next = t + step;
      this.input = Array(half + 1).fill(value);
      this.smooth = [];
      this.support = [];
      this.history = [];
      return;
    }
    let event;
    while (this.next <= t) {
      const v = prev.x + (value - prev.x) * (this.next - prev.t) / (t - prev.t);
      const found = this.sample(v, this.next, t);
      if (found) event = found;
      this.next += step;
    }
    return event;
  }

  reject(peakMs, reason, detail) {
    if (this.rejected.length > 200) this.rejected.shift();
    this.rejected.push({ peakMs: Math.round(peakMs), reason, ...detail });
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
    const support = this.support;

    const p = smooth.length >= 2 ? median(this.history.slice(1).map((e, k) => e.peakMs - this.history[k].peakMs)) : 0;
    const pair = opts.fixedPair ? 20 : clamp(Math.round((p ? 0.18 * p : 360) / step), 10, 27);

    smooth.push(y);
    support.push({ votes, y });
    const keep = Math.max(pair + 12, 28);
    while (smooth.length > keep) { smooth.shift(); support.shift(); }
    if (smooth.length < pair + 3) return;
    const i = smooth.length - 2 - pair;
    const d = smooth[i] - smooth[i + pair];
    const sign = Math.sign(d), h = Math.abs(d);
    if (!sign || h <= 0) return;
    const isLocal = h >= sign * (smooth[i - 1] - smooth[i + pair - 1]) && h >= sign * (smooth[i + 1] - smooth[i + pair + 1]);
    if (!isLocal) return;
    const peakMs = gridMs - (half + pair + 1) * step;
    const a = sign * smooth[i];
    const brake = -sign * smooth[i + pair];
    const votesHere = support[i]?.votes ?? 0;
    const info = { h: +h.toFixed(4), a: +a.toFixed(4), brake: +brake.toFixed(4), sign, votes: votesHere, lagMs: pair * step };
    if (votesHere < opts.supportVotes) return this.reject(peakMs, 'support', info);
    if (h < opts.absFloor) return this.reject(peakMs, 'floor', info);
    if (brake < -opts.brakeFloor) return this.reject(peakMs, 'brake-negative', info);
    if (peakMs - this.start < opts.firstMinMs) return this.reject(peakMs, 'startup', info);

    const history = this.history;
    if (history.length && peakMs - history.at(-1).peakMs > 6000) history.length = 0;
    let weak = false;
    if (!history.length) {
      const before = smooth.slice(Math.max(0, i - 10), i + 1);
      const lead = Math.max(a, sign * before.reduce((s, v) => s + v, 0) / before.length);
      if (lead < opts.minLead || lead < Math.min(0.16, opts.leadRatio * h)) return this.reject(peakMs, 'first-lead', { ...info, lead: +lead.toFixed(4) });
    } else {
      const last = history.at(-1);
      const dt = peakMs - last.peakMs;
      const cadence = history.length >= 3 ? median(history.slice(1).map((e, k) => e.peakMs - history[k].peakMs)) : 0;
      let signChanged = false;
      if (last.sign !== sign) {
        if (opts.requireSameSign) return this.reject(peakMs, 'sign', info);
        if (opts.signChangeMode !== 'cadence') return this.reject(peakMs, 'sign', info);
        signChanged = true;
      }
      if (dt < opts.minRefractoryMs) return this.reject(peakMs, 'min-refractory', { ...info, dt: Math.round(dt) });
      if (cadence && dt < Math.min(opts.maxRefractoryMs, opts.refractor * cadence)) {
        return this.reject(peakMs, 'cadence-refractory', { ...info, dt: Math.round(dt) });
      }
      if (signChanged) {
        // A direction flip is only admitted near the local cadence.
        const ratio = cadence ? dt / cadence : 0;
        if (!cadence || ratio < 0.75 || ratio > 1.3) return this.reject(peakMs, 'sign-cadence', { ...info, ratio: +ratio.toFixed(2) });
      }
      const typical = median(history.map(e => e.strength));
      const floor = Math.max(opts.absFloor, opts.relFloor * typical);
      if (h < floor) return this.reject(peakMs, 'relative-floor', { ...info, typical: +typical.toFixed(4) });
      if (a < opts.aRatio * h) return this.reject(peakMs, 'a-ratio', info);
      if (brake < opts.strongBrake && h < Math.max(0.10, typical)) return this.reject(peakMs, 'weak-brake', info);
      weak = h < opts.weakRatio * typical;
      if (weak && opts.weakNeedsCadence) {
        const ratio = cadence ? dt / cadence : 0;
        if (!cadence || h < Math.max(opts.weakFloor, opts.weakTypical * typical) ||
            brake <= opts.weakBrake || ratio < opts.cadenceTolerance[0] || ratio > opts.cadenceTolerance[1]) {
          return this.reject(peakMs, 'weak-cadence', { ...info, ratio: +ratio.toFixed(2) });
        }
      }
      if (weak && opts.weakBrakeFloor > 0 && brake <= opts.weakBrakeFloor) return this.reject(peakMs, 'weak-brake-floor', info);
    }
    const event = Object.freeze({ peakMs, detectedMs, strength: h, sign, weak });
    history.push(event);
    if (history.length > opts.historySize) history.shift();
    this.events.push(event);
    return event;
  }
}

module.exports = { Counter, DEFAULTS };
