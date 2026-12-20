'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
globalThis.Motion = require('../web/motion');
globalThis.LeanSolver = require('../web/solver');
const {Attitude, replayAttitudes, tiltDegrees} = require('../web/showcase/attitude.js');

// Test-only packets. Encode rotation about X together with the quantized
// gyroscope reading to exercise the existing source monitor and the CRC gate.
function line(i, {angle = 0, gx = 0, hz = 50, seq = i, corrupt = false} = {}) {
  const b = Buffer.alloc(48);
  b.writeBigUInt64LE(BigInt(5000000 + i * 1000000 / hz));
  b.writeUInt32LE(seq, 8);
  b.writeUInt16LE(hz, 12);
  b.writeInt16LE(Math.round(2048 * Math.sin(angle)), 16);
  b.writeInt16LE(Math.round(2048 * Math.cos(angle)), 18);
  b.writeInt16LE(gx, 20);
  b.writeInt16LE(Math.round(16384 * Math.cos(angle / 2)), 32);
  b.writeInt16LE(Math.round(16384 * Math.sin(angle / 2)), 34);
  let crc = 65535;
  for (const byte of b.subarray(0, 46)) {
    crc ^= byte << 8;
    for (let j = 0; j < 8; ++j) crc = ((crc << 1) ^ (crc & 32768 ? 4129 : 0)) & 65535;
  }
  b.writeUInt16LE(corrupt ? crc ^ 1 : crc, 46);
  return 'M2 ' + b.toString('base64');
}

test('tilt excludes world yaw and quaternion sign, even at nonzero roll', () => {
  const r = Math.PI / 12, c = Math.cos(r), s = Math.sin(r);
  const roll = [c, s, 0, 0], yawThenRoll = [0, 0, s, c];
  assert.ok(tiltDegrees(roll, yawThenRoll) < 1e-7);
  assert.ok(tiltDegrees(roll, roll.map(x => -x)) < 1e-7);
  assert.ok(Math.abs(tiltDegrees([1, 0, 0, 0], yawThenRoll) - 30) < 1e-7);
  assert.equal(tiltDegrees([1, 0, 0, 0], [1, 0, 0, 0]), 0);
  assert.equal(tiltDegrees([1, 0, 0, 0], [0, 1, 0, 0]), 180);
});

test('live and replay select the same source and preserve raw inputs', () => {
  const lines = Array.from({length: 90}, (_, i) => line(i, {angle: i * .006, gx: 256}));
  const frames = lines.map(s => Motion.decode(s.slice(3)));
  const before = structuredClone(frames);
  const live = new Attitude();
  const viewed = frames.map(f => live.push(f));
  const replay = replayAttitudes(lines.join('\r\n') + '\r\n');
  assert.deepEqual(frames, before);
  assert.deepEqual(replay.samples, viewed);
  assert.deepEqual(replay.stats, live.stats);
  assert.equal(replay.stats.switches, 1);
  assert.equal(viewed[0].source, 'fusion');
  assert.equal(viewed.at(-1).source, 'module');
  assert.equal(viewed.at(-1).gyroWarning, 'X');
  for (const [i, p] of viewed.entries()) {
    assert.equal(p.t, i / 50);
    assert.equal(p.speedDps, 256 * 2000 / 32767);
    assert.equal(p.qUsed, p.source === 'module' ? p.qModule : p.qFusion);
    assert.ok(Number.isFinite(p.tiltDeg));
    assert.equal(replay.at(p.t), replay.samples[i]);
  }
  const restarted = new Attitude().push(frames.at(-1));
  assert.equal(restarted.t, 0);
  assert.equal(restarted.source, 'fusion');
});

test('rejects corrupted, duplicate and out-of-order packets, preserves clock across gaps', () => {
  const log = replayAttitudes([line(0), line(1, {corrupt:true}), line(2), 'M2 bad',
    line(2), line(1), line(10), line(11)].join('\n'));
  assert.deepEqual(log.stats, {frames:4, missing:8, duplicates:1, outOfOrder:1,
    crc:1, malformed:1, gaps:2, cuts:1, switches:0});
  assert.deepEqual(log.samples.map(p => p.t), [0, .04, .2, .22]);
  assert.equal(log.at(.04).gap, true);
  assert.equal(log.at(.2).cut, true);
  assert.equal(log.at(.11), null);
  assert.equal(log.at(.216).seq, 11);
  assert.equal(log.at(.23), null);
  assert.equal(log.at(-.01), null);
  assert.equal(log.at(NaN), null);
  assert.equal(replayAttitudes('').at(0), null);
});

test('100 Hz sequence wrap is continuous, and a missing solver leaves raw frames intact', () => {
  const lines = [line(0,{hz:100,seq:0xffffffff}), line(1,{hz:100,seq:0})];
  const log = replayAttitudes(lines.join('\n'));
  assert.equal(log.samples[1].t, .01);
  assert.equal(log.samples[1].hz, 100);
  assert.equal(log.samples[1].gap, false);
  assert.equal(log.stats.missing, 0);
  const solver = globalThis.LeanSolver;
  try {
    delete globalThis.LeanSolver;
    const raw = replayAttitudes(lines.join('\n'));
    assert.equal(raw.stats.frames, 2);
    assert.deepEqual(raw.samples, []);
    assert.equal(raw.at(.01), null);
  } finally {
    globalThis.LeanSolver = solver;
  }
});
