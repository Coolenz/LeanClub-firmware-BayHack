'use strict';
// Trajectory candidates T1 (local rhythm, robust drift, quiet-window prior)
// and T2 (T1 on gyro-stabilised attitude). Same block contract as
// tools/trajectory_period.js; never reads exercise, set number or labels.
const R = require('../web/reconstruct');
const Wrist = require('../web/wrist_cycles');
const Gyro = require('./trajectory_gyro');
const Period = require('./trajectory_period');

const quantile = Wrist.quantile;
const sub = (a, b) => a.map((x, k) => x - b[k]);
const norm = v => Math.hypot(...v);

function localPeriod(frames, reps, fallbackMs) {
  const ds = [];
  for (let i = 1; i < reps.length; i++) {
    for (const key of ['start', 'turn']) {
      const a = reps[i - 1][key], b = reps[i][key];
      if (frames[a] && frames[b]) {
        const d = frames[b].t - frames[a].t;
        if (d >= 800 && d <= 4600) ds.push(d);
      }
    }
  }
  if (ds.length >= 2) return quantile(ds, 0.5);
  return fallbackMs || 0;
}

function quietMask(frames, rows, clean) {
  // Frames belonging to a sustained quiet window (>300 ms, low linear
  // acceleration and angular rate). Sampled from the prepared chunks.
  const mask = new Uint8Array(frames.length);
  if (!rows) return mask;
  let run = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = rows[i];
    const spin = f?.g ? Math.hypot(...f.g) : 0;
    // prepared rows carry linear acceleration in world frame
    const lin = f?.linearAcc ? norm(f.linearAcc) : 0;
    const quiet = spin < 3 && lin < 0.05 * 9.80665;
    run = quiet ? run + 1 : 0;
    if (run >= 15) {
      for (let k = Math.max(0, i - run + 1); k <= i; k++) mask[k] = 1;
    }
  }
  return mask;
}

function estimate(frames, { periodMs, reps = [], clean } = {}, options = {}) {
  if (!frames.length) return { points: [], method: 'fixed' };
  if (clean && clean.length !== frames.length) throw Error('姿态帧数不匹配');
  const prepared = R.prepare(clean ?? Wrist.attitude(frames).clean, { gravitySource: 'module' });
  if (prepared.blocks.length !== 1) throw Error('请按超过 100 ms 的缺口分段重建');
  const valid = reps.filter(({ start, turn }) => frames[start] && frames[turn] &&
    frames[turn].t - frames[start].t >= 180);
  const local = localPeriod(frames, valid, periodMs);
  const rhythmic = local >= 800 && local <= 4600 && valid.length >= 2;
  const cutoff = rhythmic ? 420 / local : 0.22;
  const base = R.positions(prepared, { xyHz: cutoff, zHz: cutoff, anchorSec: 0 });
  const points = base.points;
  if (!rhythmic) return { points: R.positions(prepared, { xyHz: 0.22, zHz: 0.22, anchorSec: 0 }).points, method: 'fixed' };
  const agreement = Period.agreement(frames, points, local);
  if (agreement < 0.2) return { points: R.positions(prepared, { xyHz: 0.22, zHz: 0.22, anchorSec: 0 }).points, method: 'fixed' };
  if (options.scaleAware !== false) {
    const spans = valid.map(r => norm(sub(points[r.turn], points[r.start]))).filter(v => Number.isFinite(v));
    const span = quantile(spans, 0.5);
    if (!span || span < 0.05) return { points, method: 'adaptive' };
  }
  const delta = (i, j) => sub(points[j], points[i]);
  const span = quantile(valid.map(r => norm(delta(r.start, r.turn))), 0.5);
  if (!span || span < 0.05) return { points, method: 'adaptive' };
  const observations = [];
  for (let i = 1; i < valid.length; i++) {
    for (const phase of ['start', 'turn']) {
      const a = valid[i - 1][phase], b = valid[i][phase];
      const dt = frames[b].t - frames[a].t;
      if (dt < 0.6 * local || dt > 1.5 * local) continue;
      const d = delta(a, b);
      const weight = 1 / (1 + ((dt / local - 1) / 0.25) ** 2 + (norm(d) / (0.45 * span)) ** 2);
      observations.push({ time: frames[a].t + dt / 2, weight, v: d.map(x => x / dt) });
    }
  }
  // Quiet windows: add a zero-velocity prior without forcing it at turns.
  const mask = options.quietPrior === false ? null : quietMask(frames, prepared.rows);
  if (mask) {
    let start = -1;
    for (let i = 0; i <= frames.length; i++) {
      const q = i < frames.length && mask[i];
      if (q && start < 0) start = i;
      if (!q && start >= 0) {
        const mid = (frames[start].t + frames[i - 1].t) / 2;
        if (frames[i - 1].t - frames[start].t >= 300) observations.push({ time: mid, weight: 3, v: [0, 0, 0] });
        start = -1;
      }
    }
  }
  if (!observations.length) return { points, method: 'adaptive' };
  observations.sort((a, b) => a.time - b.time);
  const sigma = 0.35 * local, drift = [0, 0, 0];
  let lo = 0, previous;
  const corrected = points.map((p, i) => {
    const t = frames[i].t;
    while (lo < observations.length && observations[lo].time < t - 4 * sigma) lo++;
    let total = 0.45;
    const velocity = [0, 0, 0];
    for (let j = lo; j < observations.length && observations[j].time <= t + 4 * sigma; j++) {
      const { time, weight, v } = observations[j];
      const w = weight * Math.exp(-0.5 * ((time - t) / sigma) ** 2);
      total += w;
      for (let k = 0; k < 3; k++) velocity[k] += w * v[k];
    }
    for (let k = 0; k < 3; k++) {
      velocity[k] /= total;
      if (i) drift[k] += 0.5 * (velocity[k] + previous[k]) * (t - frames[i - 1].t);
    }
    previous = velocity;
    return p.map((x, k) => x - drift[k]);
  });
  return { points: corrected, method: 'period', localPeriodMs: local };
}

function solveT1(frames, opts = {}) { return estimate(frames, opts, { quietPrior: true }).points; }
function solveT2(frames, opts = {}) {
  const clean = opts.clean ?? Gyro.correct(frames);
  return estimate(frames, { ...opts, clean }, { quietPrior: true }).points;
}

module.exports = { estimate, solveT1, solveT2, localPeriod };
