'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Motion = require('../web/motion');
const analyze = require('../tools/set_analysis');

// Five two-second strokes. Angles rotate about device Y. The accent on body
// X adds curvature, and a small changing asymmetry keeps returns nonidentical.
function packet(i, {move=true, zero=false, first=0}={}) {
  const t = i/50, w = Math.PI*t;
  const angle = move ? .65*(1-Math.cos(w)) : 0;
  const q = [Math.cos(angle/2), 0, Math.sin(angle/2), 0];
  const linear = move
    ? [.3*Math.cos(w)+.7*Math.cos(2*w), .55*Math.cos(w)+.1*Math.cos(.7*w), 1.7*Math.cos(w)]
    : [0, 0, 0];
  const a = Motion.rotate(q, linear.map((v, j) => v/9.80665+(j===2?1:0)), true);
  const b = Buffer.alloc(48);
  b.writeBigUInt64LE(BigInt(9876543210 + (first+i)*20000));
  b.writeUInt32LE(first+i, 8);
  b.writeUInt16LE(50, 12);
  a.forEach((v, j) => b.writeInt16LE(zero ? 0 : Math.round(v*32767/16), 14+2*j));
  b.writeInt16LE(move ? Math.round(117*Math.sin(w)*32767/2000) : 0, 22);
  q.forEach((v, j) => b.writeInt16LE(Math.round(v*16384), 32+2*j));
  let crc = 65535;
  for (const x of b.subarray(0, 46)) {
    crc ^= x<<8;
    for (let j=0; j<8; j++) crc = (crc&32768 ? (crc<<1)^4129 : crc<<1)&65535;
  }
  b.writeUInt16LE(crc, 46);
  return 'M2 '+b.toString('base64');
}

function save(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-set-'));
  const file = path.join(dir, 'frames.txt');
  fs.writeFileSync(file, lines.join('\r\n')+'\r\n');
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(dir); });
  return file;
}

test('all six exercises decode M2 and retain three-axis data in metres and seconds', async t => {
  const file = save(t, Array.from({length:501}, (_,i) => packet(i)));
  for (const name of ['引体向上', '卧推', '二头弯举', '哑铃侧平举', '俯身划船', '哑铃推肩']) {
    const r = await analyze(file, name);
    assert.equal(r.exercise, name);
    assert.ok(r.method && Array.isArray(r.warnings));
    assert.equal(r.count, 5, name);
    assert.equal(r.count, r.reps.length);
    for (const [k, rep] of r.reps.entries()) {
      const {start, peak, end, xyz, reach, offset} = rep;
      assert.ok(start < peak && peak < end);
      assert.ok(Math.abs(peak-(2*k+1)) < .25);
      assert.deepEqual(xyz[0], [start, 0, 0, 0]);
      assert.equal(xyz.at(-1)[0], end);
      assert.ok(xyz.every(([s], i) => !i || s > xyz[i-1][0]));
      assert.ok(reach > .22 && reach < .55);
      const span = xyz.map(([,x,y,z]) => Math.hypot(x,y,z));
      assert.ok(Math.abs(Math.max(...span)-reach) < 2e-6);
      assert.ok(Math.abs(span.at(-1)-offset) < 2e-6);
      for (let j=1; j<=3; j++) assert.ok(xyz.some(row => Math.abs(row[j]) > .02));
    }
    assert.ok(r.reps.some(({offset}) => offset > .001));
  }
});

test('gaps never join separate movements and excluded frames preserve elapsed time', async t => {
  const first = Array.from({length:501}, (_,i) => packet(i, {zero:i===0}));
  const next = Array.from({length:501}, (_,i) => packet(i, {first:550}));
  const r = await analyze(save(t, first.concat(next)), '器械推胸');
  assert.equal(r.count, 10);
  assert.ok(r.reps[0].start >= .02);
  assert.ok(r.reps[4].end <= 10 && r.reps[5].start >= 11);
  assert.match(r.warnings.join(' '), /缺少 49 帧/);
  assert.match(r.warnings.join(' '), /全零/);
  assert.match(r.warnings.join(' '), /100 毫秒/);
});

test('static input has no reps; reject unsupported, invalid or unordered data', async t => {
  const file = save(t, Array.from({length:501}, (_,i) => packet(i, {move:false})));
  const r = await analyze(file, '二头弯举');
  assert.equal(r.count, 0);
  assert.deepEqual(r.reps, []);
  assert.ok(r.warnings.length);
  await assert.rejects(analyze(file, 'Y字侧平举'), /暂不支持/);
  await assert.rejects(analyze(save(t, []), '卧推'), /空记录/);
  await assert.rejects(analyze(save(t, ['M1 sample']), '卧推'), /M2/);
  await assert.rejects(analyze(save(t, [packet(1), packet(1)]), '卧推'), /重复/);
  await assert.rejects(analyze(save(t, [packet(3), packet(1)]), '卧推'), /乱序/);
  const corrupt = Buffer.from(packet(0).slice(3), 'base64');
  corrupt[14] ^= 1;
  await assert.rejects(analyze(save(t, ['M2 '+corrupt.toString('base64')]), '卧推'), /无效/);
});
