// Run: node --test tests/showcase_recorder.test.js (Node 24).
// Use the production decoder, counter and /batch handler on disposable data.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const serve = require('../tools/wrist');
globalThis.Motion = require('../web/motion');
globalThis.WristLive = require('../web/wrist_live');
globalThis.wristGroups = require('../web/wrist_moves');
const Wire = require('../web/wire');
const {Recorder} = require('../web/showcase/recorder.js');
const options = {exercise:'二头弯举', wrist:'左腕', set:1};
let dev;
globalThis.DeviceLink = class extends Wire {
  async open(type) {
    dev = this;
    this.type = type;
    this.protocol = 2;
    this.info = {version:'test', status:'ready'};
  }
};

function frame(seq) {
  const b = Buffer.alloc(48);
  b.writeBigUInt64LE(BigInt(1e9 + 20000 * seq));
  b.writeUInt32LE(seq, 8);
  b.writeUInt16LE(50, 12);
  const t = seq/50 - .5;
  const z = t<0 || t>=10 ? 1 : 1 + .15*Math.PI**2*Math.cos(t*Math.PI)/9.80665;
  b.writeInt16LE(Math.round(z*32767/16), 18);
  b.writeInt16LE(16384, 32);
  let crc = 0xffff;
  for (const byte of b.subarray(0,46)) {
    crc ^= byte << 8;
    for (let i=0;i<8;i++) crc = ((crc<<1) ^ (crc&0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  b.writeUInt16LE(crc,46);
  return 'M2 '+b.toString('base64');
}

function send(...lines) {
  dev.feed(Buffer.from(lines.join('\n')+'\n'));
}

async function fixture(t, transport='usb', callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'motion-recorder-'));
  const server = serve(root).listen(0,'127.0.0.1');
  await once(server,'listening');
  const host = 'http://127.0.0.1:'+server.address().port;
  const originalFetch = globalThis.fetch;
  const packets = [];
  const recorder = new Recorder(callback);
  globalThis.fetch = (url, init) => {
    assert.equal(url,'/batch');
    packets.push(JSON.parse(init.body));
    return originalFetch(host+url,init);
  };
  t.after(async()=>{
    globalThis.fetch = originalFetch;
    if (recorder.run) recorder.release(recorder.run);
    await recorder.disconnect();
    await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^motion-recorder-[a-z0-9]+$/i);
    fs.rmSync(root, {recursive:true, force:true});
  });
  await recorder.connect(transport);
  assert.equal(recorder.state.ready,false);
  send(frame(0));
  assert.equal(recorder.state.ready,true);
  return {recorder, packets, root, history:async()=>(await originalFetch(host+'/history')).json()};
}

test('USB saves exact raw lines, serializes writes, guards empty and double clicks',async t=>{
  const {recorder:r,root,packets,history} = await fixture(t);
  await assert.rejects(r.connect('ble'));
  assert.throws(()=>r.start({...options,wrist:'左大臂'}));
  assert.throws(()=>r.start({...options,exercise:'不支持'}));
  r.start(options);
  assert.equal(await r.finish(),null);
  assert.equal(packets.length,0);
  r.start(options);
  assert.throws(()=>r.start(options));
  await assert.rejects(r.disconnect());
  const lines = Array.from({length:551},(_,i)=>frame(i));
  send(...lines);
  assert.equal(r.state.count,5);
  assert.equal(r.state.events.length,5);
  assert.ok(r.state.events.every(e=>e.peakMs<e.detectedMs && e.detectedMs<=11000));
  send(frame(550),'M2 invalid',frame(548),frame(552));
  assert.equal(r.state.missing,1);
  assert.equal(r.state.rejected,3);
  const [id,id2] = await Promise.all([r.finish(),r.finish()]);
  assert.equal(id,id2);
  assert.equal(id,r.state.id);
  assert.equal(r.state.end,'saved');
  assert.equal(r.state.written,552);
  assert.deepEqual(packets.map(b=>[b.offset,b.lines.length,b.end]),
                   [[0,50,''],[50,500,''],[550,2,'saved']]);
  const dir = fs.readdirSync(root).find(s=>s.endsWith(id.slice(0,8)));
  assert.deepEqual(fs.readFileSync(path.join(root,dir,'frames.txt'),'utf8').trim().split('\n'),
                   [...lines,frame(552)]);
  assert.equal(await r.finish(),id);
  r.start(options);
  assert.equal(r.state.count,0);
  assert.equal(r.state.id,null);
  send(frame(553));
  assert.notEqual(await r.finish(),id);
  assert.equal(r.state.set,2);
  assert.equal((await history()).length,2);
});

test('BLE loss preserves the last accepted batch with the lost marker',async t=>{
  let resolve;
  const finished = new Promise(done=>resolve=done);
  const {recorder:r,history} = await fixture(t,'ble',s=>{if(s.id)resolve(s.id);});
  r.start(options);
  send(frame(1),frame(2));
  dev.lost();
  assert.equal(r.state.connected,false);
  assert.equal(await finished,r.state.id);
  const [m] = await history();
  assert.deepEqual([m.end,m.frames,m.transport],['lost',2,'ble']);
  const previous = dev;
  await r.connect('usb');
  previous.onLost();
  assert.equal(r.state.connected,true);
  assert.equal(r.state.ready,false);
});

test('lost acknowledgement retries the exact packet and seals once at the committed offset',async t=>{
  const {recorder:r,packets,history} = await fixture(t);
  const request = globalThis.fetch;
  let lost = true;
  globalThis.fetch = async(...args)=>{
    const response = await request(...args);
    if (lost) {
      lost = false;
      await response.text();
      throw Error('response lost');
    }
    return response;
  };
  r.start(options);
  send(...Array.from({length:50},(_,i)=>frame(i)));
  await assert.rejects(r.finish(),/response lost/);
  assert.ok(r.state.retryable && r.state.saving);
  assert.throws(()=>r.start(options));
  const [a,b] = await Promise.all([r.retry(),r.retry()]);
  assert.equal(a,b);
  assert.equal(r.state.retryable,false);
  assert.deepEqual(packets[0],packets[1]);
  assert.deepEqual([packets[2].offset,packets[2].lines,packets[2].end],[50,[],'saved']);
  assert.equal((await history())[0].frames,50);
});

test('short batches reach disk on idle, stale data cannot start a set',async t=>{
  const {recorder:r,history} = await fixture(t);
  r.start(options);
  send(frame(1));
  await delay(1350);
  assert.equal(r.state.written,1);
  assert.equal(r.state.ready,false);
  assert.equal((await history())[0].end,'');
  await r.finish();
  assert.equal(r.state.end,'lost');
  assert.equal((await history())[0].end,'lost');
  assert.throws(()=>r.start(options));
  send(frame(2));
  assert.equal(r.state.ready,true);
  send('S missing');
  assert.equal(r.state.ready,false);
});

test('manual finish on a silent or failed sensor preserves only a partial set',async t=>{
  const {recorder:r,history} = await fixture(t);
  for (const [i,reason] of ['silent','missing','error'].entries()) {
    r.start(options);
    send(frame(i*2+1));
    if (reason==='silent') r.last -= 1250;  // watchdog has not been scheduled to run yet
    else send('S '+reason);
    const id = await r.finish();
    const m = (await history()).find(record=>record.id===id);
    assert.deepEqual([r.state.connected,m.end,m.frames],[true,'lost',1]);
    send('S ready');
    assert.throws(()=>r.start(options));
    send(frame(i*2+2));
  }
});

test('lost final response after a successful write cannot create a second recording',async t=>{
  const {recorder:r,history,packets} = await fixture(t);
  const request = globalThis.fetch;
  globalThis.fetch = async(...args)=>{
    const response = await request(...args);
    const receipt = await response.json();
    return Response.json({...receipt, frames:receipt.frames+1});
  };
  r.start(options);
  send(frame(11));
  await assert.rejects(r.finish(), /回执/);
  assert.equal(r.state.id,null);
  assert.equal(r.state.retryable,true);
  globalThis.fetch = request;
  const id = await r.retry();
  assert.deepEqual(packets[0],packets[1]);
  assert.deepEqual((await history()).map(m=>m.id),[id]);
  assert.equal(r.state.written,1);
});

test('a failed estimator cannot interrupt raw capture',async t=>{
  const {recorder:r,history} = await fixture(t);
  t.mock.method(WristLive.Counter.prototype,'push',()=>{ throw Error('estimator'); });
  r.start(options);
  send(frame(1),frame(2));
  assert.equal(r.state.count,null);
  await r.finish();
  assert.equal((await history())[0].frames,2);
});

test('a pull-up must use the upper arm while wrist movements reject this placement',async t=>{
  const {recorder:r,history} = await fixture(t);
  const pull = {exercise:'引体向上', wrist:'右大臂'};
  assert.throws(()=>r.start({...pull,wrist:'左腕'}));
  assert.throws(()=>r.start({...options,wrist:'右大臂'}));
  r.start(pull);
  send(frame(1),frame(2));
  const id = await r.finish();
  const [record] = await history();
  assert.deepEqual([record.id,record.exercise,record.wrist],[id,'引体向上','右大臂']);
});

function bridge(status='missing') {
  const next = globalThis.fetch;
  let input, signal;
  const emit = data => input.enqueue(Buffer.from(JSON.stringify(data)+'\n'));
  globalThis.fetch = async (url,init)=>{
    if (url !== '/usb-stream') return next(url,init);
    assert.equal(init.method,'POST');
    assert.equal(init.headers['Content-Type'],'application/json');
    signal = init.signal;
    return new Response(new ReadableStream({
      start(controller) {
        input = controller;
        signal.addEventListener('abort',()=>controller.close(),{once:true});
        const first = Buffer.from(JSON.stringify({type:'info',status,version:'test'})+'\n');
        controller.enqueue(first.subarray(0,9));
        controller.enqueue(first.subarray(9));
      }
    }));
  };
  return {emit, closed:()=>signal.aborted};
}

test('local bridge requires ready status plus valid M2 and saves as USB',async t=>{
  const {recorder:r,history} = await fixture(t);
  await r.disconnect();
  const {emit,closed} = bridge();
  await r.connect('local');
  assert.equal(r.state.sensor,'missing');
  assert.equal(r.state.connected,true);
  emit({type:'frame',line:frame(0)});
  await delay(0);
  assert.equal(r.state.ready,false);
  assert.throws(()=>r.start(options));
  emit({type:'status',status:'ready'});
  emit({type:'frame',line:'M2 '+'A'.repeat(64)});
  await delay(0);
  assert.equal(r.state.sensor,'ready');
  assert.equal(r.state.ready,false);
  emit({type:'frame',line:frame(1)});
  await delay(0);
  assert.equal(r.state.ready,true);
  r.start(options);
  emit({type:'frame',line:frame(2)});
  emit({type:'frame',line:'M2 '+ 'A'.repeat(64)});
  emit({type:'status',status:'error'});
  emit({type:'frame',line:frame(3)});
  await delay(0);
  assert.equal(r.state.ready,false);
  assert.equal(r.state.sensor,'error');
  assert.equal(r.state.frames,1);
  assert.equal(r.state.rejected,1);
  emit({type:'status',status:'ready'});
  emit({type:'frame',line:frame(4)});
  await delay(0);
  const id = await r.finish();
  assert.equal(r.state.missing,1);
  const [m] = await history();
  assert.deepEqual([m.id,m.frames,m.transport,m.end],[id,2,'usb','saved']);
  await r.disconnect();
  assert.ok(closed());
});

test('bridge rejects count once within the set without storing damaged frames',async t=>{
  const {recorder:r,history,root} = await fixture(t);
  await r.disconnect();
  const {emit} = bridge('ready');
  await r.connect('local');
  emit({type:'reject',reason:'crc'});
  emit({type:'frame',line:frame(0)});
  await delay(0);
  r.start(options);
  emit({type:'frame',line:frame(1)});
  for (const reason of ['crc','malformed','duplicates','outOfOrder','unknown'])
    emit({type:'reject',reason});
  emit({type:'frame',line:frame(3)});
  await delay(0);
  assert.deepEqual([r.state.rejected,r.state.missing,r.state.frames],[4,1,2]);
  const id = await r.finish();
  emit({type:'reject',reason:'malformed'});
  await delay(0);
  const [m] = await history();
  assert.deepEqual([r.state.rejected,m.rejected,m.end],[4,4,'saved']);
  const dir = fs.readdirSync(root).find(s=>s.endsWith(id.slice(0,8)));
  assert.deepEqual(fs.readFileSync(path.join(root,dir,'frames.txt'),'utf8').trim().split('\n'),
                   [frame(1),frame(3)]);
});

test('local bridge error preserves a partial recording',async t=>{
  let resolve;
  const done = new Promise(state=>resolve=state);
  const {recorder:r,history} = await fixture(t,'usb',s=>{if(s.id)resolve(s);});
  await r.disconnect();
  const {emit,closed} = bridge('ready');
  await r.connect('local');
  emit({type:'frame', line:frame(1)});
  await delay(0);
  r.start(options);
  emit({type:'frame', line:frame(2)});
  emit({type:'error', message:'设备已断开'});
  const saved = await done;
  assert.equal(saved.end,'lost');
  assert.equal(saved.written,1);
  assert.equal(saved.connected,false);
  assert.ok(closed());
  assert.equal((await history())[0].end,'lost');
});
