// Read-only observer of accepted M2 frames. The recorder and the offline
// displacement solver each own their own state, independent of this view.
// The classic scripts motion.js, vendor/fusion-wasm.js and solver.js precede it.

// Compare world up expressed in the sensor frame. Rotating either estimate
// about world Z has no effect, even if the wrist is already tilted.
export function tiltDegrees(a, b) {
  function up(q) {
    const length = Math.hypot(...q);
    return Motion.rotate(q.map(x => x / length), [0, 0, 1], true);
  }
  const u = up(a), v = up(b);
  const chord = Math.hypot(...u.map((x, i) => x - v[i]));
  const sum = Math.hypot(...u.map((x, i) => x + v[i]));
  return 2 * Math.atan2(chord, sum) * 180 / Math.PI;
}

export class Attitude {
  constructor() {
    this.integrity = new Motion.Integrity();
    this.stats = Object.assign(this.integrity.stats, {cuts: 0, switches: 0});
    // Lack of WebAssembly must not prevent capture, raw export or review.
    try { this.tracker = new LeanSolver.Tracker(); }
    catch { this.tracker = null; }
  }

  push(frame) {
    if (!Number.isSafeInteger(frame?.us) || !this.integrity.push(frame) || !this.tracker) return null;
    let estimate;
    try { estimate = this.tracker.push(frame); }
    catch { this.tracker = null; return null; }
    if (!estimate) return null;
    const {qFusion, linearAcc, quality} = estimate;
    const {gravitySource: source, gyroWarning, gap, cut, still} = quality;
    this.firstUs ??= frame.us;
    if (cut) this.stats.cuts++;
    else if (this.source && this.source !== source) this.stats.switches++;
    this.source = source;
    const qModule = frame.q.slice();
    return {
      t: (frame.us - this.firstUs) / 1e6, seq: frame.seq, hz: frame.hz,
      qModule, qFusion, qUsed: source === 'module' ? qModule : qFusion,
      source, tiltDeg: tiltDegrees(qModule, qFusion), speedDps: Math.hypot(...frame.g),
      gyroWarning, gap, cut, still, linearAcc
    };
  }
}

export function replayAttitudes(text) {
  const stream = new Attitude(), samples = [];
  const reject = reason => stream.integrity.reject(reason);
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (line.length !== 67 || !line.startsWith('M2 ')) { reject('malformed'); continue; }
    const frame = Motion.decode(line.slice(3), reject);
    const sample = frame && stream.push(frame);
    if (sample) samples.push(sample);
  }
  function at(seconds) {
    if (!Number.isFinite(seconds) || !samples.length) return null;
    let lo = 0, hi = samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (samples[mid].t < seconds) lo = mid + 1;
      else hi = mid;
    }
    const left = samples[lo - 1], right = samples[lo];
    // Trajectory timestamps are rounded to microseconds. Don't manufacture
    // a pose inside an outage or extend either end of the recording.
    if (right && right.t - seconds <= 1e-6) return right;
    if (left && seconds - left.t <= 1e-6) return left;
    if (!left || !right || right.cut) return null;
    return seconds - left.t <= right.t - seconds ? left : right;
  }
  return {samples, stats: stream.stats, at};
}
