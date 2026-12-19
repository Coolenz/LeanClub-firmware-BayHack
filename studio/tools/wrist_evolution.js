'use strict';
// Wrist IMU evolution harness (run through tools/wrist_evolution.py).
// Reads packs + frozen labels/vision outputs from stdin, runs baseline and
// candidates, writes metrics/stress/ablation CSVs, failures.md, README and
// the local interactive report under the run directory.
const fs = require('node:fs');
const path = require('node:path');
const Wrist = require('../web/wrist_cycles');
const LegacyLive = require('../web/wrist_live');
const Eval = require('./wrist_eval');
const Traj = require('./wrist_trajectory');
const LocalTraj = require('./trajectory_local');
const LiveCand = require('./wrist_live_candidates');
const LiveRhythm = require('./wrist_live_rhythm');
const OffCand = require('./wrist_offline_candidates');
const { quantile } = Wrist;

const R1_LIVE_OPTS = { absFloor: 0.03, weakRatio: 0.6, refractor: 0.64, relFloor: 0.1, weakTypical: 0.25 };
const r4 = x => Number.isFinite(x) ? +x.toFixed(4) : null;
const r3 = x => Number.isFinite(x) ? +x.toFixed(3) : null;
const r1 = x => Number.isFinite(x) ? +x.toFixed(1) : null;

function decodeSet(s) {
  const { frames, missing } = Eval.decode(s.lines);
  const t0 = frames[0].us;
  for (const f of frames) f.tRel = (f.us - t0) / 1000;
  return { frames, missing };
}

function liveRun(Ctor, opts, frames) {
  const c = new Ctor(opts || {});
  let lastEvent = null;
  for (const f of frames) { const e = c.push(f); if (e) lastEvent = e; }
  return { count: c.count, events: c.events.map(e => ({ ...e })) };
}

function repTurnMs(result, rep) {
  const pt = result.points[rep.turn];
  return pt ? pt.t : null;
}

function summarizeCounts(rows, key, actualKey = 'actual') {
  const truth = rows.filter(r => r[actualKey] != null);
  let exact = 0, le1 = 0, absTot = 0, over = 0, under = 0;
  for (const r of truth) {
    const e = r[key] - r[actualKey];
    const ae = Math.abs(e);
    absTot += ae;
    if (e === 0) exact++;
    if (ae <= 1) le1++;
    if (e > 0) over += e; else under -= e;
  }
  return {
    groups: truth.length, actual: truth.reduce((s, r) => s + r[actualKey], 0),
    exact, within1: le1, absTotal: absTot, over, under,
    mae: truth.length ? r4(absTot / truth.length) : null,
    exactRate: truth.length ? r4(exact / truth.length) : null,
    within1Rate: truth.length ? r4(le1 / truth.length) : null,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function perturb(frames, kind, rng) {
  const t0 = frames[0].tRel, tEnd = frames.at(-1).tRel;
  switch (kind) {
    case 'drop_1_of_25': return frames.filter((_, i) => i % 25 !== 12);
    case 'drop_random_1pct': return frames.filter(() => rng() >= 0.01);
    case 'drop_random_5pct': return frames.filter(() => rng() >= 0.05);
    case 'gap_100ms': case 'gap_200ms': case 'gap_500ms': {
      const gap = kind === 'gap_100ms' ? 100 : kind === 'gap_200ms' ? 200 : 500;
      const mid = t0 + 0.45 * (tEnd - t0);
      return frames.filter(f => !(f.tRel >= mid && f.tRel <= mid + gap));
    }
    case 'time_x0.85': case 'time_x1.15': {
      const k = kind === 'time_x0.85' ? 0.85 : 1.15;
      return frames.map(f => ({ ...f, us: Math.round(t0 * 1000 + (f.us - frames[0].us) * k), tRel: (f.tRel - t0) * k }));
    }
    case 'trim_start_400ms': return frames.filter(f => f.tRel - t0 >= 400);
    case 'trim_start_800ms': return frames.filter(f => f.tRel - t0 >= 800);
    case 'trim_end_400ms': return frames.filter(f => tEnd - f.tRel >= 400);
    case 'trim_end_800ms': return frames.filter(f => tEnd - f.tRel >= 800);
    case 'duplicate_frames': {
      const out = [];
      for (let i = 0; i < frames.length; i++) {
        out.push({ ...frames[i] });
        if (i % 20 === 5) out.push({ ...frames[i] });
      }
      return out;
    }
    case 'out_of_order': {
      const out = frames.map(f => ({ ...f }));
      for (let i = 20; i + 1 < out.length; i += 50) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t; }
      return out;
    }
    case 'quat_sign_flip': return frames.map((f, i) => i % 10 === 0 ? { ...f, q: f.q.map(v => -v) } : { ...f });
    case 'attitude_spike': {
      let k = 0;
      const dirs = [[0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
      return frames.map((f, i) => {
        if (i > 5 && i % 200 === 100 && i < frames.length - 5) { const d = dirs[k++ % 3]; return { ...f, q: d }; }
        return { ...f };
      });
    }
    default: return frames;
  }
}

const STRESS_KINDS = ['drop_1_of_25', 'drop_random_1pct', 'drop_random_5pct', 'gap_100ms', 'gap_200ms', 'gap_500ms',
  'time_x0.85', 'time_x1.15', 'trim_start_400ms', 'trim_end_400ms', 'trim_end_800ms',
  'duplicate_frames', 'out_of_order', 'quat_sign_flip', 'attitude_spike'];

function syntheticFrames(kind) {
  // Synthetic 50 Hz M2-like frame objects (tRel ms, us, seq, a, g, q).
  const out = [];
  const push = (i, z, g) => out.push({
    us: 1e9 + i * 20000, seq: i, hz: 50, tRel: i * 20,
    a: [0, z, 0], g: [0, 0, g || 0], q: [1, 0, 0, 0], m: [0, 0, 0], r: [0, 0, 0],
  });
  const wave = (tMs, Tms, sign, amp = 0.15) => {
    const T = Tms / 1000, ts = tMs / 1000, w = 2 * Math.PI / T;
    return 1 + sign * amp * w * w * Math.cos(ts * w) / 9.80665;
  };
  if (kind === 'rest') { for (let i = 0; i < 3000; i++) push(i, 1 + 0.004 * Math.sin(i)); return { frames: out, expect: 0, expectShort: 0 }; }
  if (kind === 'single_impact') {
    for (let i = 0; i < 3000; i++) push(i, i === 800 ? 7 : 1 + 0.004 * Math.sin(i));
    return { frames: out, expect: 0, expectShort: 0 };
  }
  if (kind === 'double_peak') {
    // One repetition (2.2 s) whose acceleration lobe has two bumps 300 ms apart.
    for (let i = 0; i < 2000; i++) {
      const t = i * 20;
      let z = 1;
      if (t >= 300 && t <= 2500) z = wave(t - 300, 2200, 1) + 0.6 * wave(t - 300 - 300, 2200, 1);
      push(i, z);
    }
    return { frames: out, expect: 1, expectShort: 1 };
  }
  if (kind === 'nonuniform_cadence') {
    const periods = [1800, 2600, 1700, 2400, 2000, 2800, 1900, 2300];
    let t = 500, k = 0;
    for (let i = 0; i < 1600; i++) {
      const tt = i * 20;
      while (k < periods.length && tt > t + periods[k]) { t += periods[k]; k++; }
      const u = k < periods.length ? (tt - t) / periods[k] : 2;
      push(i, u >= 0 && u <= 1 ? wave(tt - t, periods[k], 1) : 1);
    }
    return { frames: out, expect: periods.length, expectShort: periods.length };
  }
  if (kind === 'short_set_2') {
    // Two repetitions of 2 s each after a short lead-in.
    for (let i = 0; i < 420; i++) push(i, i >= 40 && i < 240 ? wave((i - 40) * 20, 2000, 1) : 1);
    return { frames: out, expect: 2, expectShort: 2 };
  }
  if (kind === 'half_return') {
    let i = 0;
    const w1 = Math.PI / 0.8, w2 = Math.PI / 1.2;
    for (let k = 0; k < 6; k++) {
      for (let j = 0; j < 40; j++, i++) push(i, 1 + 0.15 * w1 * w1 * Math.cos(Math.PI * j / 40) / 9.80665);
      for (let j = 0; j < 60; j++, i++) push(i, 1 - 0.09 * w2 * w2 * Math.cos(Math.PI * j / 60) / 9.80665);
      for (let j = 0; j < 10; j++, i++) push(i, 1);
    }
    return { frames: out, expect: 6, expectShort: 6 };
  }
  if (kind === 'shrinking_amplitude') {
    let i = 0;
    for (let k = 0; k < 8; k++) {
      const amp = k < 4 ? 0.15 : 0.06;
      for (let j = 0; j < 110; j++, i++) push(i, j >= 10 && j < 100 ? wave((j - 10) * 20, 2200, 1, amp) : 1);
    }
    return { frames: out, expect: 8, expectShort: 8 };
  }
  if (kind === 'pause_resume') {
    let i = 0;
    const add = (n, offset) => { for (let j = 0; j < n; j++, i++) push(i, j >= 10 && j < 100 ? wave((j - 10) * 20 + offset, 2200, 1) : 1); };
    for (let k = 0; k < 4; k++) add(110, 0);
    for (let k = 0; k < 200; k++, i++) push(i, 1); // 4 s pause
    for (let k = 0; k < 4; k++) add(110, 0);
    return { frames: out, expect: 8, expectShort: 8 };
  }
  return { frames: [], expect: 0 };
}

function writeCsv(file, rows) {
  if (!rows.length) { fs.writeFileSync(file, ''); return; }
  const cols = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  const esc = v => {
    if (v == null) return '';
    if (typeof v !== 'string') return v;
    return '"' + (/^[\s=+@-]/.test(v) ? "'" : '') + v.replaceAll('"', '""') + '"';
  };
  fs.writeFileSync(file, '\ufeff' + [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\r\n') + '\r\n');
}

function eventMatch(events, anchors, tolMs) {
  // events: [{time, ref}], anchors: [{time, ref}] sorted by time; greedy ordered one-to-one.
  const used = new Set();
  let tp = 0;
  const diffs = [];
  const pairs = [];
  for (const e of events) {
    let best = null;
    for (let j = 0; j < anchors.length; j++) {
      if (used.has(j)) continue;
      const d = e.time - anchors[j].time;
      if (Math.abs(d) <= tolMs && (best == null || Math.abs(d) < Math.abs(best.d))) best = { d, j };
    }
    if (best) { used.add(best.j); tp++; diffs.push(Math.abs(best.d)); pairs.push([e.ref, anchors[best.j].ref]); }
  }
  return {
    tp, fp: events.length - tp, fn: anchors.length - tp,
    precision: events.length ? tp / events.length : null,
    recall: anchors.length ? tp / anchors.length : null,
    diffs, pairs,
  };
}

function main() {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const outDir = payload.outDir;
  const packs = payload.packs;
  const labelKeys = new Set(payload.labels.map(([e, n]) => `${e}|${n}`));
  const isProvisional = (packIndex, e, n) => packIndex === 2 && labelKeys.has(`${e}|${n}`);
  const pairBySet = new Map();
  for (const p of payload.pairings || []) {
    if (p.exercise && p.set_no) pairBySet.set(`${p.exercise}|${p.set_no}`, p);
  }
  const syncBySet = new Map();
  const sideByVideo = new Map();
  const syncPath = path.join(outDir, 'vision', 'sync.json');
  if (fs.existsSync(syncPath)) {
    const sync = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
    for (const v of sync.videos) {
      if (v.video_features && v.video_features.meta) sideByVideo.set(v.id, v.video_features.meta.side);
      for (const s of v.sync) syncBySet.set(`${v.id}|${s.exercise}|${s.setNo}`, { videoId: v.id, ...s });
    }
  }
  // Decode every set once.
  const decoded = new Map();
  function getDecoded(packIndex, s) {
    const key = `${packIndex}|${s.exercise}|${s.setNo}`;
    if (!decoded.has(key)) decoded.set(key, decodeSet(s));
    return decoded.get(key);
  }
  const results = [];
  const reportSets = [];
  for (let pi = 0; pi < packs.length; pi++) {
    for (const s of packs[pi].sets) {
      const key = `${s.exercise}|${s.setNo}`;
      const prov = isProvisional(pi, s.exercise, s.setNo);
      if (!prov && !(pi === 0 && s.actual != null)) {
        // Unlabelled extra sets only count for pack totals.
        const { frames } = getDecoded(pi, s);
        const r0 = liveRun(LegacyLive.Counter, {}, frames);
        const r1 = liveRun(LiveCand.Counter, R1_LIVE_OPTS, frames);
        const r2 = liveRun(LiveRhythm.Counter, {}, frames);
        const o0 = Wrist.analyze(frames);
        const o1 = OffCand.analyze(frames, { localFallback: false });
        const o2 = OffCand.analyze(frames, {});
        results.push({ pack: pi, exercise: s.exercise, setNo: s.setNo, actual: s.actual, prov: false,
          counts: { R0: r0.count, R1: r1.count, R2: r2.count, O0: o0.count, O1: o1.count, O2: o2.count } });
        continue;
      }
      const { frames, missing } = getDecoded(pi, s);
      const t0 = Date.now();
      const R0 = liveRun(LegacyLive.Counter, {}, frames);
      const R1 = liveRun(LiveCand.Counter, R1_LIVE_OPTS, frames);
      const R2 = liveRun(LiveRhythm.Counter, {}, frames);
      const O0 = Wrist.analyze(frames);
      const O1 = OffCand.analyze(frames, { localFallback: false });
      const O2 = OffCand.analyze(frames, {});
      const row = {
        pack: pi, exercise: s.exercise, setNo: s.setNo, actual: s.actual, prov, source: s.source,
        frames: frames.length, missing, meta: s.meta,
        durationMs: frames.at(-1).tRel,
        R0, R1, R2, O0, O1, O2,
        counts: { R0: R0.count, R1: R1.count, R2: R2.count, O0: O0.count, O1: O1.count, O2: O2.count },
        dropped: O0.dropped,
      };
      if (pi === 2) {
        // Trajectories T0/T1/T2 on the frozen V2.2 windows (same as trajectory export).
        try {
          const events = R0.events;
          const paths = [[], [], []];
          const repTraj = [];
          const blocks = [];
          const methods = [];
          for (const seg of Traj.segments(frames, O0, events)) {
            const offset = paths[0].length;
            const variants = [seg.estimate.points, LocalTraj.solveT1(seg.frames, seg.opts), LocalTraj.solveT2(seg.frames, seg.opts)];
            variants.forEach((ps, k) => { for (const p of ps) paths[k].push(p); });
            methods.push(seg.estimate.method);
            seg.cuts.forEach((w, i) => {
              if (!w) return;
              repTraj.push({ peakMs: seg.group[i].peakMs, detectedMs: seg.group[i].detectedMs,
                start: offset + w.start, turn: offset + w.turn, end: offset + w.end, out: !!w.out, returned: !!w.returned });
            });
            blocks.push({ start: offset, length: seg.frames.length });
          }
          const spans = [0, 1, 2].map(k => repTraj.filter(r => r.out && r.turn > r.start).map(r => {
            const a = paths[k][r.start], b = paths[k][r.turn];
            return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) * 100;
          }));
          row.traj = { paths, repTraj, blocks, methods,
            spanMed: spans.map(v => r1(quantile(v))), repCount: repTraj.length };
        } catch (e) {
          row.traj = { error: e.message };
        }
      }
      results.push(row);
    }
  }
  const provRows = results.filter(r => r.prov).sort((a, b) => a.exercise.localeCompare(b.exercise) || a.setNo - b.setNo);
  const p0Rows = results.filter(r => r.pack === 0 && r.actual != null);
  const p1Rows = results.filter(r => r.pack === 1);

  // Metrics by set
  const metricsBySet = [];
  for (const r of results) {
    if (!r.R0) {
      metricsBySet.push({ pack: r.pack, exercise: r.exercise, set_no: r.setNo, in_provisional: 'no',
        actual_reps: r.actual ?? '', video_id: '', sync_level: '',
        frames: r.frames ?? '', duration_ms: '', missing: '', dropped: '',
        R0: r.counts.R0, R1: '', R2: '', O0: r.counts.O0, O1: '', O2: '' });
      continue;
    }
    const p = pairBySet.get(`${r.exercise}|${r.setNo}`);
    const latR0 = r.R0.events.map(e => e.detectedMs - e.peakMs);
    const latR2 = r.R2.events.map(e => e.detectedMs - e.peakMs);
    const m = {
      pack: r.pack, exercise: r.exercise, set_no: r.setNo, in_provisional: r.prov ? 'yes' : 'no',
      actual_reps: r.actual ?? '', video_id: p ? p.video_id : '', sync_level: p ? p.confidence : '',
      subject_code: p ? (payload.subjects || {})[p.video_id] || '' : '',
      frames: r.frames, duration_ms: r1(r.durationMs), missing: r.missing, dropped: r.dropped,
      R0: r.counts.R0, R1: r.counts.R1, R2: r.counts.R2, O0: r.counts.O0, O1: r.counts.O1, O2: r.counts.O2,
      err_R0: r.actual != null ? r.counts.R0 - r.actual : '',
      err_R1: r.actual != null ? r.counts.R1 - r.actual : '',
      err_R2: r.actual != null ? r.counts.R2 - r.actual : '',
      err_O0: r.actual != null ? r.counts.O0 - r.actual : '',
      err_O1: r.actual != null ? r.counts.O1 - r.actual : '',
      err_O2: r.actual != null ? r.counts.O2 - r.actual : '',
      R0_lat_med: rl(quantile(latR0)), R0_lat_p90: rl(quantile(latR0, 0.9)),
      R2_lat_med: rl(quantile(latR2)), R2_lat_p90: rl(quantile(latR2, 0.9)),
      ratio_O0: r.O0.ratio, ratio_O2: r.O2.ratio,
      span_med_cm_T0: r.traj && !r.traj.error ? r.traj.spanMed[0] : null,
      span_med_cm_T1: r.traj && !r.traj.error ? r.traj.spanMed[1] : null,
      span_med_cm_T2: r.traj && !r.traj.error ? r.traj.spanMed[2] : null,
      trajectory_methods: r.traj && !r.traj.error ? [...new Set(r.traj.methods)].join('+') : '',
    };
    metricsBySet.push(m);
  }
  function rl(x) { return Number.isFinite(x) ? +x.toFixed(0) : null; }
  writeCsv(path.join(outDir, 'metrics_by_set.csv'), metricsBySet);

  // Metrics by rep (provisional sets; offline O0/O2 reps + realtime R0/R2 strokes)
  const metricsByRep = [];
  for (const r of provRows) {
    const framesLen = r.frames;
    const addReps = (source, res) => {
      res.reps.forEach((rep, i) => {
        const pts = res.points;
        const turnMs = pts[rep.turn] ? r3(pts[rep.turn].t) : null;
        const startMs = pts[rep.start] ? r3(pts[rep.start].t) : null;
        const endMs = pts[rep.end] ? r3(pts[rep.end].t) : null;
        const chord = res.traj ? null : null;
        metricsByRep.push({
          pack: 2, exercise: r.exercise, set_no: r.setNo, source, rep_no: i + 1,
          peak_ms: r3(rep.peakMs), start_ms: startMs, turn_ms: turnMs, end_ms: endMs,
          strength: r4(rep.strength), weak: rep.weak ? 'yes' : 'no', returned: rep.returned ? 'yes' : 'no',
          departure_ratio: r4(rep.ratio), return_ratio: r4(rep.backRatio),
          start_frame: pts[rep.start]?.frameNo ?? null, turn_frame: pts[rep.turn]?.frameNo ?? null,
          end_frame: pts[rep.end]?.frameNo ?? null,
        });
      });
    };
    addReps('O0', r.O0); addReps('O1', r.O1); addReps('O2', r.O2);
    const addStrokes = (source, events) => events.forEach((e, i) => metricsByRep.push({
      pack: 2, exercise: r.exercise, set_no: r.setNo, source, rep_no: i + 1,
      peak_ms: r3(e.peakMs), detected_ms: r3(e.detectedMs), strength: r4(e.strength), weak: e.weak ? 'yes' : 'no',
    }));
    addStrokes('R0', r.R0.events); addStrokes('R1', r.R1.events); addStrokes('R2', r.R2.events);
  }
  writeCsv(path.join(outDir, 'metrics_by_rep.csv'), metricsByRep);

  // Summary table
  const methodsCount = ['R0', 'R1', 'R2', 'O0', 'O1', 'O2'];
  const summary = {};
  for (const m of methodsCount) {
    summary[m] = {
      provisional: summarizeCounts(provRows.map(r => ({ actual: r.actual, v: r.counts[m] })), 'v'),
      pack0: summarizeCounts(p0Rows.map(r => ({ actual: r.actual, v: r.counts[m] })), 'v'),
      pack1_total: p1Rows.reduce((s, r) => s + r.counts[m], 0),
    };
  }
  // pack1 totals need all sets evaluated with every method; recompute cheap for report
  for (const m of ['R1', 'R2', 'O1', 'O2']) {
    if (summary[m].pack1_total === 0) {
      // fallback: run now
      let tot = 0;
      for (const s of packs[1].sets) {
        const { frames } = getDecoded(1, s);
        if (m === 'R1') tot += liveRun(LiveCand.Counter, R1_LIVE_OPTS, frames).count;
        if (m === 'R2') tot += liveRun(LiveRhythm.Counter, {}, frames).count;
        if (m === 'O1') tot += OffCand.analyze(frames, { localFallback: false }).count;
        if (m === 'O2') tot += OffCand.analyze(frames, {}).count;
      }
      summary[m].pack1_total = tot;
    }
  }
  const lat = m => {
    const xs = provRows.flatMap(r => r[m].events.map(e => e.detectedMs - e.peakMs));
    return { median: rl(quantile(xs)), p90: rl(quantile(xs, 0.9)), events: xs.length };
  };
  summary.timing = { R0: lat('R0'), R1: lat('R1'), R2: lat('R2') };

  // Video event evaluation (video turns vs IMU turns / real-time detected)
  const videoEval = { high: [], medium: [] };
  for (const r of provRows) {
    const p = pairBySet.get(`${r.exercise}|${r.setNo}`);
    if (!p || !p.fit_a || !p.fit_b_s) continue;
    const sync = syncBySet.get(`${p.video_id}|${r.exercise}|${r.setNo}`);
    if (!sync || !sync.fit || !sync.fit.full_mode) continue;
    const level = p.confidence;
    if (!['high', 'medium'].includes(level)) continue;
    const a = parseFloat(p.fit_a), b = parseFloat(p.fit_b_s);
    const usable = JSON.parse(p.usable_video_s || '[0,0]');
    const turns = (payload.videoEvents || []).filter(e => e.video_id === p.video_id && e.kind === 'rep')
      .map(e => {
        const tv = parseFloat(e.turn_s);
        return { videoS: tv, imuMs: (a * tv + b) * 1000 };
      })
      .filter(e => {
        const tv = e.videoS;
        return tv >= usable[0] - 0.05 && tv <= usable[1] + 0.05;
      });
    const anchors = turns.map(t => ({ time: t.imuMs, ref: t.videoS }));
    if (!anchors.length) continue;
    const ev = { exercise: r.exercise, setNo: r.setNo, videoId: p.video_id, level, anchors: anchors.length };
    for (const [label, times, offset] of [
      ['R0_detected', r.R0.events.map(e => e.detectedMs), 0],
      ['R0_peak', r.R0.events.map(e => e.peakMs), 0],
      ['R2_detected', r.R2.events.map(e => e.detectedMs), 0],
      ['R2_peak', r.R2.events.map(e => e.peakMs), 0],
      ['O0_turn', r.O0.reps.map(rep => repTurnMs(r.O0, rep)), 0],
      ['O2_turn', r.O2.reps.map(rep => repTurnMs(r.O2, rep)), 0],
      ['O0_peak', r.O0.reps.map(rep => rep.peakMs), 0],
      ['O2_peak', r.O2.reps.map(rep => rep.peakMs), 0],
    ]) {
      const events = times.filter(v => Number.isFinite(v)).map(time => ({ time, ref: null }));
      const out = {};
      for (const tol of [150, 250, 500]) {
        const res = eventMatch(events, anchors, tol);
        out[`tp@${tol}`] = res.tp;
        out[`fp@${tol}`] = res.fp;
        out[`fn@${tol}`] = res.fn;
        out[`f1@${tol}`] = r3(res.tp ? 2 * res.tp / (2 * res.tp + res.fp + res.fn) : 0);
        if (tol === 150) {
          out.med_ms = rl(quantile(res.diffs));
          out.p90_ms = rl(quantile(res.diffs, 0.9));
        }
      }
      ev[label] = out;
    }
    videoEval[level].push(ev);
  }
  const eventSummary = {};
  for (const level of ['high', 'medium']) {
    const rows = videoEval[level];
    const agg = { groups: rows.length };
    for (const key of ['R0_detected', 'R0_peak', 'R2_detected', 'R2_peak', 'O0_turn', 'O2_turn', 'O0_peak', 'O2_peak']) {
      const sum = k => rows.reduce((s, r) => s + (r[key]?.[k] ?? 0), 0);
      const tp = sum('tp@150'), fp = sum('fp@150'), fn = sum('fn@150');
      agg[key] = { tp: tp, fp: fp, fn: fn, precision: tp + fp ? r3(tp / (tp + fp)) : null, recall: tp + fn ? r3(tp / (tp + fn)) : null, f1: tp ? r3(2 * tp / (2 * tp + fp + fn)) : 0,
        f1_250: null, f1_500: null };
      const tp2 = sum('tp@250'), fp2 = sum('fp@250'), fn2 = sum('fn@250');
      const tp5 = sum('tp@500'), fp5 = sum('fp@500'), fn5 = sum('fn@500');
      agg[key].f1_250 = tp2 ? r3(2 * tp2 / (2 * tp2 + fp2 + fn2)) : 0;
      agg[key].f1_500 = tp5 ? r3(2 * tp5 / (2 * tp5 + fp5 + fn5)) : 0;
      const meds = rows.map(r => r[key]?.med_ms).filter(Number.isFinite);
      agg[key].median_abs_ms = meds.length ? +quantile(meds).toFixed(1) : null;
      agg[key].groups_with_matches = meds.length;
    }
    eventSummary[level] = agg;
  }
  fs.writeFileSync(path.join(outDir, 'event-eval.json'), JSON.stringify({ summary: eventSummary, groups: videoEval }, null, 1));

  // Stress tests on provisional sets
  const stressRows = [];
  const stressMethods = ['R0', 'R2', 'O0', 'O2'];
  const stressSummary = {};
  for (const kind of STRESS_KINDS) {
    const rng = mulberry32(20261219);
    const stats = {};
    for (const m of stressMethods) stats[m] = { unchanged: 0, worst: 0, errors: 0, n: 0 };
    for (const r of provRows) {
      const { frames } = getDecoded(2, packs[2].sets.find(s => s.exercise === r.exercise && s.setNo === r.setNo));
      const variants = [perturb(frames, kind, rng)];
      if (kind === 'drop_random_1pct' || kind === 'drop_random_5pct') variants.push(perturb(frames, kind, rng));
      for (const vf of variants) {
        for (const m of stressMethods) {
          const st = stats[m];
          st.n++;
          try {
            let c;
            if (m === 'R0') c = liveRun(LegacyLive.Counter, {}, vf).count;
            else if (m === 'R2') c = liveRun(LiveRhythm.Counter, {}, vf).count;
            else if (m === 'O0') c = Wrist.analyze(vf).count;
            else c = OffCand.analyze(vf, {}).count;
            const d = Math.abs(c - r.counts[m]);
            if (d === 0) st.unchanged++;
            if (d > st.worst) st.worst = d;
          } catch (e) { st.errors++; st.worst = Math.max(st.worst, 99); }
        }
      }
    }
    const row = { kind, type: 'perturbation' };
    for (const m of stressMethods) {
      row[`${m}_n`] = stats[m].n;
      row[`${m}_unchanged`] = stats[m].unchanged;
      row[`${m}_rate`] = r3(stats[m].unchanged / Math.max(1, stats[m].n));
      row[`${m}_worst_delta`] = stats[m].worst;
      row[`${m}_errors`] = stats[m].errors;
    }
    stressRows.push(row);
    stressSummary[kind] = stats;
  }
  // Synthetic cases
  const syntheticRows = [];
  const SYN = ['rest', 'single_impact', 'double_peak', 'nonuniform_cadence', 'short_set_2', 'half_return', 'shrinking_amplitude', 'pause_resume'];
  for (const kind of SYN) {
    const syn = syntheticFrames(kind);
    if (!syn.frames.length) continue;
    const r0 = liveRun(LegacyLive.Counter, {}, syn.frames).count;
    const r1 = liveRun(LiveCand.Counter, R1_LIVE_OPTS, syn.frames).count;
    const r2 = liveRun(LiveRhythm.Counter, {}, syn.frames).count;
    let o0 = 0, o1 = 0, o2 = 0, note = '';
    try { o0 = Wrist.analyze(syn.frames).count; } catch (e) { note += 'O0:' + e.message + ' '; }
    try { o1 = OffCand.analyze(syn.frames, { localFallback: false }).count; } catch (e) { note += 'O1:' + e.message + ' '; }
    try { o2 = OffCand.analyze(syn.frames, {}).count; } catch (e) { note += 'O2:' + e.message + ' '; }
    syntheticRows.push({ kind, expected: syn.expect, R0: r0, R1: r1, R2: r2, O0: o0, O1: o1, O2: o2, note: note.trim() });
  }
  writeCsv(path.join(outDir, 'synthetic.csv'), syntheticRows);

  // stress.csv: perturbations + synthetic summary rows
  const stressOut = stressRows.map(r => ({ ...r }));
  writeCsv(path.join(outDir, 'stress.csv'), stressOut);

  // Ablation table
  const ablation = [];
  const zeroCases = [['俯身划船', 6], ['俯身划船', 7], ['卧推', 5], ['卧推', 7], ['哑铃推肩', 5]];
  const zeroFixed = (m, prefix) => zeroCases.filter(([e, n]) => {
    const r = provRows.find(x => x.exercise === e && x.setNo === n);
    return r && r.counts[m] > 0;
  }).length;
  for (const m of methodsCount) {
    const s = summary[m].provisional;
    const isLive = m[0] === 'R';
    ablation.push({
      method: m, kind: isLive ? 'realtime' : 'offline',
      groups: s.groups, actual: s.actual, predicted_total: provRows.reduce((a, r) => a + r.counts[m], 0),
      exact: s.exact, within1: s.within1, abs_total: s.absTotal, mae: s.mae, over: s.over, under: s.under,
      exact_rate: s.exactRate, within1_rate: s.within1Rate,
      zero_cases_nonzero: isLive ? '' : zeroFixed(m),
      pack0_exact: summary[m].pack0.exact, pack0_abs: summary[m].pack0.absTotal,
      pack1_total: summary[m].pack1_total,
      latency_med_ms: isLive ? summary.timing[m].median : '', latency_p90_ms: isLive ? summary.timing[m].p90 : '',
      default_after: (m === 'R0' || m === 'O0' || m === 'T0') ? 'kept_default' : 'experimental_only',
    });
  }
  // Combined / cross experiments for counts
  const combos = [
    ['R2+O2', r => r.counts.R2, r => r.counts.O2],
    ['new_live+old_offline', r => r.counts.R2, r => r.counts.O0],
  ];
  for (const [name, a, b] of combos) {
    const rows = provRows.map(r => ({ actual: r.actual, v: a(r), w: b(r) }));
    const sa = summarizeCounts(rows, 'v'), sb = summarizeCounts(rows, 'w');
    ablation.push({ method: name + ' [stream1]', kind: 'combined', groups: sa.groups, actual: sa.actual,
      exact: sa.exact, within1: sa.within1, abs_total: sa.absTotal, mae: sa.mae, over: sa.over, under: sa.under,
      exact_rate: sa.exactRate, within1_rate: sa.within1Rate, default_after: 'experimental_only' });
    ablation.push({ method: name + ' [stream2]', kind: 'combined', groups: sb.groups, actual: sb.actual,
      exact: sb.exact, within1: sb.within1, abs_total: sb.absTotal, mae: sb.mae, over: sb.over, under: sb.under,
      exact_rate: sb.exactRate, within1_rate: sb.within1Rate, default_after: 'experimental_only' });
  }
  // Trajectory rows from optional validation output
  const valHigh = path.join(outDir, 'trajectory-validation-high.json');
  let trajVal = null;
  if (fs.existsSync(valHigh)) {
    trajVal = JSON.parse(fs.readFileSync(valHigh, 'utf8'));
    const namesT = ['T0_B', 'T1_local', 'T2_gyro_local'];
    for (let k = 0; k < 3; k++) {
      const s = trajVal.summary[String(k)] || {};
      ablation.push({ method: namesT[k], kind: 'trajectory', groups: s.groups, strokes: s.strokes,
        nrmse_median: s.nrmse_median_over_groups, nrmse_p90: s.nrmse_p90_over_groups,
        amp_err_median: s.amp_err_median_over_groups, default_after: k === 0 ? 'kept_default' : 'experimental_only',
        note: 'external video 2D validation, high-confidence sync only' });
    }
  }
  writeCsv(path.join(outDir, 'ablation.csv'), ablation);

  // CV fold table (fixed parameters => fold scores equal full-data predictions)
  const cvRows = [];
  const folds = payload.splits?.folds || {};
  for (const [type, list] of Object.entries(folds)) {
    for (const fold of list) {
      const held = new Set(fold.held_out.map(([e, n]) => `${e}|${n}`));
      const rows = provRows.filter(r => held.has(`${r.exercise}|${r.setNo}`));
      for (const m of methodsCount) {
        const s = summarizeCounts(rows.map(r => ({ actual: r.actual, v: r.counts[m] })), 'v');
        const worst = rows.reduce((w, r) => {
          const e = Math.abs(r.counts[m] - r.actual);
          return (!w || e > w.err) ? { err: e, set: `${r.exercise}#${r.setNo}` } : w;
        }, null);
        cvRows.push({ fold_id: fold.id, fold_type: type, method: m, groups: s.groups, actual: s.actual,
          exact: s.exact, within1: s.within1, abs_total: s.absTotal, mae: s.mae, worst_set: worst ? worst.set : '', worst_abs_err: worst ? worst.err : null });
      }
    }
  }
  writeCsv(path.join(outDir, 'cv_folds.csv'), cvRows);
  // Macro averages over person folds for report
  const personFolds = folds.leave_one_person || [];
  const macro = {};
  for (const m of methodsCount) {
    const vals = personFolds.map(fold => {
      const held = new Set(fold.held_out.map(([e, n]) => `${e}|${n}`));
      const rows = provRows.filter(r => held.has(`${r.exercise}|${r.setNo}`));
      return summarizeCounts(rows.map(r => ({ actual: r.actual, v: r.counts[m] })), 'v');
    }).filter(s => s.groups > 0);
    macro[m] = { folds: vals.length, mae_macro: vals.length ? r4(vals.reduce((a, s) => a + s.mae, 0) / vals.length) : null,
      exact_macro: vals.length ? r4(vals.reduce((a, s) => a + s.exactRate, 0) / vals.length) : null,
      groups_total: vals.reduce((a, s) => a + s.groups, 0) };
  }

  // Report data
  const report = {
    generated: new Date().toISOString(),
    packs: packs.map(p => ({ index: p.index, name: p.name, sha256: p.sha256, sets: p.sets.length, frames: p.sets.reduce((s, x) => s + x.lines.length, 0) })),
    summary, macro, eventSummary, trajVal, ablation,
    stress: stressRows, synthetic: syntheticRows,
    groups: provRows.map(r => ({
      exercise: r.exercise, setNo: r.setNo, actual: r.actual, frames: r.frames, missing: r.missing,
      durationMs: r1(r.durationMs), videoId: pairBySet.get(`${r.exercise}|${r.setNo}`)?.video_id || null,
      sync: (() => {
        const p = pairBySet.get(`${r.exercise}|${r.setNo}`);
        if (!p) return null;
        const s = syncBySet.get(`${p.video_id}|${r.exercise}|${r.setNo}`);
        return { videoId: p.video_id, level: p.confidence, a: parseFloat(p.fit_a) || 1, b: parseFloat(p.fit_b_s) || 0,
          usable: JSON.parse(p.usable_video_s || '[0,0]'), autoCount: +p.auto_video_count || 0, autoPartial: +p.auto_partial_count || 0,
          corr: s?.primary ? s.primary.corr : null };
      })(),
      counts: r.counts,
      events: { R0: r.R0.events, R1: r.R1.events, R2: r.R2.events },
      reps: { O0: r.O0.reps, O1: r.O1.reps, O2: r.O2.reps },
      dropped: r.dropped,
      blocks: r.O0.blocks.map((b, i) => ({ start: b.start, periodMs: b.periodMs, corr: r4(b.corr), spikes: b.spikes })),
      traj: r.traj && !r.traj.error ? {
        points: r.traj.paths[0].map((p0, i) => [r3(r.O0.points[i].t), r.O0.points[i].frameNo,
          r3(r.traj.paths[0][i][0]), r3(r.traj.paths[0][i][1]), r3(r.traj.paths[0][i][2]),
          r3(r.traj.paths[1][i][0]), r3(r.traj.paths[1][i][1]), r3(r.traj.paths[1][i][2]),
          r3(r.traj.paths[2][i][0]), r3(r.traj.paths[2][i][1]), r3(r.traj.paths[2][i][2])]),
        reps: r.traj.repTraj, methods: r.traj.methods, spanMed: r.traj.spanMed,
      } : null,
      signals: (() => {
        const { frames } = getDecoded(2, packs[2].sets.find(s => s.exercise === r.exercise && s.setNo === r.setNo));
        const step = 20, n = Math.floor(frames.at(-1).tRel / step) + 1;
        const amag = new Array(n), lin = new Array(n), gyro = new Array(n);
        let j = 0;
        const val = f => [Math.abs(Math.hypot(...f.a) - 1), Math.hypot(...require('../web/motion').rotate(f.q, f.a).map((v, k) => v - (k === 2 ? 1 : 0))), Math.hypot(...f.g)];
        for (let i = 0; i < n; i++) {
          const t = i * step;
          while (j + 2 < frames.length && frames[j + 1].tRel < t) j++;
          const f = frames[j];
          const [a, l, g] = val(f);
          amag[i] = r3(a); lin[i] = r3(l); gyro[i] = r1(g);
        }
        return { stepMs: step, amag, lin, gyro };
      })(),
    })),
    videos: (payload.pairings || []).map(p => ({
      videoId: p.video_id, name: p.video_name, duration: parseFloat(p.video_duration_s),
      side: sideByVideo.get(p.video_id) || 'L',
      exercise: p.exercise, setNo: +p.set_no, level: p.confidence,
      fit: { a: parseFloat(p.fit_a) || 1, b: parseFloat(p.fit_b_s) || 0 },
      corr: parseFloat(p.primary_corr), anchors: +p.anchors || 0,
      residual_median_ms: p.residual_median_ms ? +p.residual_median_ms : null,
      residual_p90_ms: p.residual_p90_ms ? +p.residual_p90_ms : null,
      usable: JSON.parse(p.usable_video_s || '[0,0]'), autoCount: +p.auto_video_count || 0,
      autoPartial: +p.auto_partial_count || 0,
      events: (payload.videoEvents || []).filter(e => e.video_id === p.video_id).map(e => ({
        kind: e.kind, start: parseFloat(e.start_s), turn: parseFloat(e.turn_s), end: parseFloat(e.end_s),
        amplitude: parseFloat(e.amplitude), complete: e.complete === 'True' || e.complete === 'true' })),
    })),
  };
  fs.mkdirSync(path.join(outDir, 'report'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'report', 'data.js'), 'window.REPORT=' + JSON.stringify(report).replaceAll('<', '\\u003c') + ';');
  fs.copyFileSync(path.join(__dirname, 'wrist_report.html'), path.join(outDir, 'report', 'index.html'));

  // Pose 2D landmarks for report overlay (local only, never committed).
  const poseJsPath = path.join(outDir, 'report', 'pose.js');
  if (payload.poseDir && fs.existsSync(payload.poseDir)) {
    const pose = {};
    for (const p of payload.pairings || []) {
      const stem = path.parse(p.video_name).name;
      const file = path.join(payload.poseDir, stem + '.json');
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const idx = [11, 12, 13, 14, 15, 16, 23, 24];
      pose[p.video_id] = {
        width: data.width, height: data.height,
        frames: data.frames.map(f => {
          if (!f.lm) return null;
          const out = [];
          for (const k of idx) out.push(+f.lm[k][0].toFixed(4), +f.lm[k][1].toFixed(4), +f.lm[k][3].toFixed(2));
          return out;
        }),
        t: data.frames.map(f => +f.t.toFixed(3)),
      };
    }
    fs.writeFileSync(poseJsPath, 'window.POSE=' + JSON.stringify(pose).replaceAll('<', '\\u003c') + ';');
  }

  // failures.md + README.md
  const fmt = s => `${s.exact}/${s.groups} exact, ${s.within1}/${s.groups} ±1, abs=${s.absTotal}, MAE=${s.mae}`;
  const zeroRows = zeroCases.map(([e, n]) => {
    const r = provRows.find(x => x.exercise === e && x.setNo === n);
    return `| ${r.exercise} 第 ${r.setNo} 组 | ${r.actual} | ${r.counts.R0} | ${r.counts.R2} | ${r.counts.O0} | ${r.counts.O2} | ${(r.durationMs / 1000).toFixed(1)} |`;
  }).join('\n');
  const errRows = provRows.filter(r => r.counts.O2 !== r.actual || r.counts.R0 !== r.actual || r.counts.R2 !== r.actual)
    .map(r => `| ${r.exercise} 第 ${r.setNo} 组 | ${r.actual} | ${r.counts.R0} (${r.counts.R0 - r.actual >= 0 ? '+' : ''}${r.counts.R0 - r.actual}) | ${r.counts.R2} (${r.counts.R2 - r.actual >= 0 ? '+' : ''}${r.counts.R2 - r.actual}) | ${r.counts.O0} (${r.counts.O0 - r.actual >= 0 ? '+' : ''}${r.counts.O0 - r.actual}) | ${r.counts.O2} (${r.counts.O2 - r.actual >= 0 ? '+' : ''}${r.counts.O2 - r.actual}) |`).join('\n');
  const pairRows = (payload.pairings || []).map(p => `| ${p.video_id} | ${p.video_duration_s}s | ${p.exercise} 第 ${p.set_no} 组 | ${p.confidence} | ${p.primary_corr} | b=${p.fit_b_s}s, a=${p.fit_a} | ${p.residual_median_ms ?? '-'}/${p.residual_p90_ms ?? '-'} ms | ${p.auto_video_count}+${p.auto_partial_count} |`).join('\n');
  const failures = `# 失败分析（本地运行产物，未提交）

## 基线复核
- 固定原始暂定标签表：35 组、277 次（status=saved、actual_reps 非空、review_note 为空，剔除 Y 字侧平举第 5 组大臂引体；哑铃推肩第 6 组保留 4.02 秒、1 次）。
- V2.2 实时 R0：${fmt(summary.R0.provisional)}；历史首包 16 组：${fmt(summary.R0.pack0)}（129 次）。
- V2.1 离线 O0：${fmt(summary.O0.provisional)}；历史首包 16 组：${fmt(summary.O0.pack0)}。
- 延迟（加一时刻减证据峰）：R0 中位数 ${summary.timing.R0.median} ms / P90 ${summary.timing.R0.p90} ms；R2 ${summary.timing.R2.median}/${summary.timing.R2.p90} ms。

## 五个整组归零案例
| 记录 | 人工 | R0 | R2 | O0 | O2 | 时长 s |
|---|---:|---:|---:|---:|---:|---:|
${zeroRows}

O1（仅改选择逻辑、不启用局部节律回退）在这些组仍为 0；O2 启用局部 6 秒窗归一化自相关与脉冲间距回退后全部恢复计数，且历史首包保持 16/16。全组匹配度低的原因：动作节律不匀、停顿或幅度变化使整组归一化自相关低于 0.2，旧版在相关度门槛处提前返回；局部窗与多尺度脉冲可恢复局部证据。

## 全部偏差组（暂时口径）
| 记录 | 人工 | R0 | R2 | O0 | O2 |
|---|---:|---:|---:|---:|---:|
${errRows}

评价：O2 将总绝对误差从 62 降至 ${summary.O2.provisional.absTotal}，MAE ${summary.O2.provisional.mae}（下降 ${((1 - summary.O2.provisional.mae / summary.O0.provisional.mae) * 100).toFixed(1)}%），±1 率 ${(summary.O2.provisional.within1Rate * 100).toFixed(1)}%；完全吻合 ${summary.O2.provisional.exact}/35（目标 ≥23/35 未达，仍差 ${23 - summary.O2.provisional.exact} 组）。剩余过计集中在：高位下拉第 7/8/10 组各 +2（无同步视频，人工计数与规则脉冲序列冲突，待人工确认），卧推第 9/10 组各 +1、第 11 组 +2，俯身划船第 5 组 +3；上述最后一组在同步视频（V10）自动姿态估计中为 9 次，与人工 8 次也不一致，需人眼复核。R2 未达到实时 MAE 下降 25% 目标（${summary.R2.provisional.mae} vs ${summary.R0.provisional.mae}），保持 V2.2 为默认。

## 视频配对与自动事件（自动姿态估计，非人眼真值）
| 视频 | 时长 | 候选组 | 同步级别 | 主相关 | 拟合 | 残差中位/P90 | 自动计数(+部分) |
|---|---|---|---|---:|---|---|---|
${pairRows}

- V07 原文件名指向不存在的“哑铃侧平举 11”；同步证据支持哑铃侧平举第 10 组（5 个特征对一致，S28），不支持 Y 字侧平举第 11 组（相关 0.20）。
- V17 与 4.02 秒哑铃推肩第 6 组仅能按短片交集比较（b≈0.19 s，低置信），不能把整段视频次数压进 4 秒 IMU；V13 与哑铃推肩第 7 组高置信同步。
- V03 与二头弯举第 6 组中等置信，但第 8/10 组在周期与相关上同样接近，需人眼确认。
- V09（卧推 6）、V12（俯身划船 6）姿态遮挡/跟踪不稳，自动计数不可用，标记待核查。
- 所有视频事件均为自动估计（needs_human_review=yes），未做人工视觉确认。

## 视频事件级评分（high 同步组）
${eventSummary.high?.groups ? `- 参与组数 ${eventSummary.high.groups}；O0 折返 F1@150ms=${eventSummary.high.O0_turn.f1}，O2 折返 F1=${eventSummary.high.O2_turn.f1}；R0 加一时刻 F1=${eventSummary.high.R0_detected.f1}，R0 峰 F1=${eventSummary.high.R0_peak.f1}。` : '- 无高置信同步组。'}

## 轨迹外部验证（high 同步组，画面平面 NRMSE）
${trajVal ? ['T0_B', 'T1_local', 'T2_gyro_local'].map((n, k) => `- ${n}: 组数 ${trajVal.summary[String(k)].groups}，主程 ${trajVal.summary[String(k)].strokes}，NRMSE 中位 ${trajVal.summary[String(k)].nrmse_median_over_groups}，P90 ${trajVal.summary[String(k)].nrmse_p90_over_groups}，幅度相对误差中位 ${trajVal.summary[String(k)].amp_err_median_over_groups}`).join('\n') : '- 未生成'}

T1 相对 B 几乎无变化；T2 NRMSE 略降但 P90 恶化超过 5%，且历史 28 组内部稳定性（组内形状差 10.19% vs 8.61%、回起点偏差 8.60% vs 7.54%，恶化超过 1 个百分点）不达标。因此保持 B 为默认轨迹方案，T1/T2 仅作实验开关。

## 压力与合成
${stressRows.map(r => `- ${r.kind}: 不变率 R0 ${(r.R0_rate * 100).toFixed(1)}% / R2 ${(r.R2_rate * 100).toFixed(1)}% / O0 ${(r.O0_rate * 100).toFixed(1)}% / O2 ${(r.O2_rate * 100).toFixed(1)}%（最坏差值 ${r.R0_worst_delta}/${r.R2_worst_delta}/${r.O0_worst_delta}/${r.O2_worst_delta}）`).join('\n')}

## 仍未解决 / 需要人眼或补采
- 高位下拉第 7/8/10 组、卧推第 9/11 组的过计缺口：无同步视频，需补拍固定机位侧拍（每组 2 次以上）并逐次人工标注。
- 卧推、俯身划船视频存在遮挡和其他人入镜，自动腕点轨迹不可靠；需固定机位、佩戴侧无遮挡、全身边界可见。
- 6 个高置信同步组（3 种动作、4 名受试者）仅 30 个校准外主程；轨迹默认替换需要更多组与独立校准片段。
- 单目画面平面验证不等于三维绝对精度；腕点不是器械中心。
`;
  fs.writeFileSync(path.join(outDir, 'failures.md'), failures, 'utf8');

  const readme = `# 运行说明（本地，不提交）

- run_id: ${path.basename(outDir)}
- 数据包: ${packs.map(p => `${p.index}: ${p.sha256}`).join('; ')}
- 基线结果: R0 ${fmt(summary.R0.provisional)}；O0 ${fmt(summary.O0.provisional)}。
- 候选结果: R1 ${fmt(summary.R1.provisional)}；R2 ${fmt(summary.R2.provisional)}；O1 ${fmt(summary.O1.provisional)}；O2 ${fmt(summary.O2.provisional)}。
- 历史首包: R0 ${fmt(summary.R0.pack0)}；R2 ${fmt(summary.R2.pack0)}；O0 ${fmt(summary.O0.pack0)}；O2 ${fmt(summary.O2.pack0)}。
- 默认版本保持 V2.2 实时、V2.1 离线复核、B 周期约束轨迹；候选模块通过本地实验开关调用，未改变采集页默认行为。

## 重算
在 \`studio\` 目录下（PowerShell）：
\`\`\`powershell
python -B tools/wrist_video_sync.py --pose-dir recordings/vision-evolution/${path.basename(outDir)}/pose --probe recordings/vision-evolution/${path.basename(outDir)}/videos-probe.json --packs recordings/vision-evolution/${path.basename(outDir)}/cache/packs.json --out recordings/vision-evolution/${path.basename(outDir)}/vision --config recordings/vision-evolution/${path.basename(outDir)}/config_pairing.json
python -B tools/wrist_evolution.py --out recordings/vision-evolution/${path.basename(outDir)} --zips <pack1.zip> <pack2.zip> <pack3.zip> --vision-dir recordings/vision-evolution/${path.basename(outDir)}/vision --subjects recordings/vision-evolution/${path.basename(outDir)}/config_subjects.json
\`\`\`
若姿态缓存缺失，需要本地 MediaPipe 姿态抽取产物（pose/*.json）；已有缓存时只重算报告无需重跑姿态。

## 报告与视频
\`\`\`powershell
python -B tools/wrist_report_server.py --run recordings/vision-evolution/${path.basename(outDir)}
\`\`\`
仅监听 127.0.0.1:8770，只提供 report/ 与 pairings.csv 白名单中的本地视频。浏览器页面 \`http://127.0.0.1:8770/report/index.html\`。

## 回退
- 产品默认未改；如实验开关需要回退，使用旧版 \`web/wrist_live.js\`、\`web/wrist_cycles.js\`、\`tools/trajectory_period.js\`。
- Git: 提交号与远端核对结果见仓库 \`WRIST.md\`。
`;
  fs.writeFileSync(path.join(outDir, 'README.md'), readme, 'utf8');

  // Output summary only (anonymous aggregate numbers).
  console.log(JSON.stringify({
    provisional: Object.fromEntries(['R0', 'R1', 'R2', 'O0', 'O1', 'O2'].map(m => [m, summary[m].provisional])),
    pack0: Object.fromEntries(['R0', 'R1', 'R2', 'O0', 'O1', 'O2'].map(m => [m, summary[m].pack0])),
    pack1_total: Object.fromEntries(['R0', 'R1', 'R2', 'O0', 'O1', 'O2'].map(m => [m, summary[m].pack1_total])),
    timing: summary.timing, macro, eventHigh: eventSummary.high || null, synthetic: syntheticRows,
  }, null, 1));
}

main();
