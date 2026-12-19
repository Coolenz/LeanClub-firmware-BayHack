'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const Motion = require('../web/motion');
const Off = require('../tools/wrist_offline_candidates');
const LiveCand = require('../tools/wrist_live_candidates');
const LiveRhythm = require('../tools/wrist_live_rhythm');
const TrajLocal = require('../tools/trajectory_local');

// Synthetic 50 Hz wrist frames (no real recordings).
function sample(n, period = 2, { sign = 1, tilt = 0, dt = 20, amp = 0.15, startMs = 0 } = {}) {
  const q = [Math.cos(tilt / 2), 0, Math.sin(tilt / 2), 0];
  const count = 1 + Math.round((1 + n * period) * 1000 / dt);
  return Array.from({ length: count }, (_, i) => {
    const t = i * dt, s = t / 1000 - 0.5, phase = (((s / period) % 1) + 1) % 1, first = phase < 0.4;
    const split = 0.4, seg = first ? split : 1 - split;
    const w = Math.PI / (period * seg);
    const u = (phase - (first ? 0 : split)) * period * w;
    const k = s >= 0 && s < n * period ? w * w / 9.80665 : 0;
    const world = [0, 0, 1 + sign * (first ? amp : -amp) * k * Math.cos(u)];
    return { t, us: 12000000 + startMs + t * 1000, seq: Math.round((startMs + t) / dt), hz: 50,
      q, a: Motion.rotate(q, world, true), g: [0, 0, 0] };
  });
}

test('offline candidate O2: counts regular and short sets, ignores rest and single impact', () => {
  assert.equal(Off.analyze(sample(6, 2.2)).count, 6);
  assert.equal(Off.analyze(sample(4, 1.8, { tilt: 0.8 })).count, 4);
  const rest = sample(2).map(f => ({ ...f, a: [0, 0, 1], q: [1, 0, 0, 0] }));
  assert.equal(Off.analyze(rest).count, 0);
  const impact = rest.map((f, i) => i === 200 ? { ...f, a: [0, 7, 0] } : f);
  assert.equal(Off.analyze(impact).count, 0);
  const single = sample(1, 2.4);
  assert.equal(Off.analyze(single).count, 1);
});

test('offline candidate tolerates duplicate and out-of-order frames and keeps frame numbers', () => {
  const raw = sample(5, 2);
  raw[50].a = [0, 0, 0];
  const base = Off.analyze(raw);
  assert.equal(base.count, 5);
  assert.equal(base.dropped, 1);
  const noisy = raw.flatMap((f, i) => i === 60 ? [f, { ...f }, raw[i - 1]] : [f]);
  const r = Off.analyze(noisy);
  assert.equal(r.count, base.count);
  assert.ok(r.skippedOrder >= 2);
  assert.deepEqual(r.reps.map(x => Math.round(x.peakMs)), base.reps.map(x => Math.round(x.peakMs)));
});

test('offline candidate O1 mode still requires the legacy rhythm', () => {
  const irregular = sample(1, 2.4);
  assert.equal(Off.analyze(irregular, { localFallback: false }).count, 0);
  assert.equal(Off.analyze(irregular).count, 1);
});

test('causal counters (R1/R2) match regular synthetic sets and stay prefix-consistent', () => {
  for (const Ctor of [LiveCand.Counter, LiveRhythm.Counter]) {
    const frames = sample(6, 2.2);
    const c = new Ctor();
    for (const f of frames) c.push(f);
    assert.equal(c.count, 6);
    // Prefix property: cutting the stream short never changes earlier events.
    const full = c.events;
    const cut = full[2].detectedMs;
    const p = new Ctor();
    for (const f of frames) { if (f.us / 1000 - frames[0].us / 1000 > cut + 20) break; p.push(f); }
    assert.ok(p.count >= 1 && p.count < full.length);
    assert.deepEqual(p.events, full.slice(0, p.count));
  }
});

test('causal counters reject duplicates, out-of-order frames, rest and single impact', () => {
  for (const Ctor of [LiveCand.Counter, LiveRhythm.Counter]) {
    const frames = sample(5, 2);
    const ref = new Ctor();
    for (const f of frames) ref.push(f);
    const dup = frames.flatMap((f, i) => i ? [f, { ...f, a: [0, 8, 0] }, frames[i - 1]] : [f]);
    const d = new Ctor();
    for (const f of dup) d.push(f);
    assert.equal(d.count, ref.count);
    const rest = sample(2).map(f => ({ ...f, a: [0, 1 + 0.004 * Math.sin(f.t), 0] }));
    const r = new Ctor();
    for (const f of rest) r.push(f);
    assert.equal(r.count, 0);
    const impact = rest.map((f, i) => i === 150 ? { ...f, a: [0, 7, 0] } : f);
    const imp = new Ctor();
    for (const f of impact) imp.push(f);
    assert.equal(imp.count, 0);
  }
});

test('trajectory candidate returns one finite 3D point per frame', () => {
  const frames = sample(4, 2);
  const res = TrajLocal.estimate(frames, { periodMs: 2000, reps: [
    { start: 60, turn: 130, end: 200 }, { start: 210, turn: 280, end: 350 },
    { start: 360, turn: 430, end: 500 }] });
  assert.equal(res.points.length, frames.length);
  assert.ok(res.points.every(p => p.length === 3 && p.every(Number.isFinite)));
  assert.ok(['fixed', 'adaptive', 'period'].includes(res.method));
});
