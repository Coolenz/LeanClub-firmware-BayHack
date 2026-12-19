'use strict';
// Export per-set 3D trajectories for the frozen B trajectory (T0) and local
// candidates T1/T2, aligned to the V2.2 replay stroke windows. Research tool:
// reads a local pack cache JSON, writes JSON to the local run directory.
// Usage: node tools/wrist_trajectory_export.js packs.json out.json [packIndex]
const fs = require('node:fs');
const Wrist = require('../web/wrist_cycles');
const Eval = require('./wrist_eval');
const Traj = require('./wrist_trajectory');
const Local = require('./trajectory_local');

const [packPath, outPath, packArg] = process.argv.slice(2);
if (!packPath || !outPath) {
  console.error('usage: node tools/wrist_trajectory_export.js packs.json out.json [packIndex]');
  process.exit(1);
}
const packs = JSON.parse(fs.readFileSync(packPath, 'utf8'));
const packIndex = packArg == null ? 2 : Number(packArg);
const pack = packs[packIndex];
const round = x => Number.isFinite(x) ? +x.toFixed(4) : null;
const sets = [];
for (const s of pack.sets) {
  let frames;
  try {
    ({ frames } = Eval.decode(s.lines));
  } catch (e) {
    sets.push({ exercise: s.exercise, setNo: s.setNo, error: e.message });
    continue;
  }
  const { events, realtime } = Eval.replay(frames);
  const result = Wrist.analyze(frames);
  const traj = Traj.build(frames, result, events);
  // Rebuild T1/T2 from the same segments and stroke windows.
  const paths = [[], [], []];
  const reps = [];
  const blocks = [];
  for (const { b, frames: fr, base, group, cuts, opts, estimate } of Traj.segments(frames, result, events)) {
    const offset = paths[0].length;
    const variants = [estimate.points, Local.solveT1(fr, opts), Local.solveT2(fr, opts)];
    variants.forEach((ps, k) => {
      if (ps.length !== fr.length) throw Error('trajectory length mismatch');
      for (const p of ps) paths[k].push(p);
    });
    cuts.forEach((w, i) => {
      if (!w) return;
      reps.push({
        peakMs: group[i].peakMs, detectedMs: group[i].detectedMs,
        start: offset + w.start, turn: offset + w.turn, end: offset + w.end,
        startMs: round(b.points[w.start].t), turnMs: round(b.points[w.turn].t), endMs: round(b.points[w.end].t),
        out: !!w.out, returned: !!w.returned, block: blocks.length,
      });
    });
    blocks.push({ start: offset, length: fr.length, method: estimate.method, periodMs: b.periodMs, corr: round(b.corr) });
  }
  const points = result.points.map((pt, i) => ({
    t: round(pt.t), frameNo: pt.frameNo,
    p: paths.map(ps => ps[i].map(round)),
  }));
  sets.push({
    exercise: s.exercise, setNo: s.setNo, actual: s.actual == null ? null : s.actual,
    realtime, count: result.count, frames: frames.length,
    durationMs: round((frames.at(-1).us - frames[0].us) / 1000),
    reps, blocks, points, methods: traj.methods,
  });
}
fs.writeFileSync(outPath, JSON.stringify({ packIndex, sha256: pack.sha256, sets }));
console.log(JSON.stringify({ packIndex, sets: sets.length, points: sets.reduce((s, r) => s + (r.points ? r.points.length : 0), 0) }));
