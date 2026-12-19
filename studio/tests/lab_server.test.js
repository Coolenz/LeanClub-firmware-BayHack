'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {Feed,serve}=require('../tools/lab_server');
const hello='INFO MotionLab 1.1.3 ready 17 16 ota_0 1 0 V2';
function packet(seq){
  const b=Buffer.alloc(48);
  b.writeBigUInt64LE(BigInt(seq*20000));b.writeUInt32LE(seq,8);b.writeUInt16LE(50,12);
  b.writeInt16LE(2048,18);b.writeInt16LE(16384,32);
  let crc=65535;
  for(const x of b.subarray(0,46)){
    crc^=x<<8;
    for(let i=0;i<8;i++)crc=(crc&32768?(crc<<1)^4129:crc<<1)&65535;
  }
  b.writeUInt16LE(crc,46);return 'M2 '+b.toString('base64');
}
test('multiple independent readers, bad CRC, gaps and restart',async t=>{
  const f=new Feed(),s=serve(f,0);await new Promise(r=>s.once('listening',r));t.after(()=>s.close());
  const get=(url,opts)=>fetch('http://127.0.0.1:'+s.address().port+url,opts);
  f.ingest(hello);f.ingest(packet(1));f.ingest(packet(1));
  f.ingest(packet(2).slice(0,-2)+'ZZ');f.ingest(packet(3));
  const a=await (await get('/api/frames?after=0&limit=1')).json();
  assert.equal(a.quality.crc,1);assert.equal(a.quality.missing,1);assert.equal(a.quality.duplicates,1);
  assert.equal(a.next,1);assert.equal(a.frames[0].seq,1);
  assert.equal((await (await get('/api/frames?after=1')).json()).frames[0].seq,3);
  assert.equal((await (await get('/api/frames')).json()).frames.length,2);
  assert.equal((await get('/api/frames?limit=5001')).status,400);
  assert.equal((await get('/api/status',{headers:{Origin:'https://example.org'}})).status,403);
  assert.equal((await get('/api/status',{method:'POST'})).status,405);
  f.ingest(hello);assert.equal(f.read(new URLSearchParams('session='+a.session)).reset,true);
});

test('served Lab and API consume the same solved frames without a browser or USB',async t=>{
  const vm=require('node:vm'), f=new Feed(),s=serve(f,0);
  await new Promise(r=>s.once('listening',r));t.after(()=>s.close());
  const base='http://127.0.0.1:'+s.address().port;
  f.ingest(hello);f.ingest(packet(1));f.ingest(packet(2));
  const html=await (await fetch(base)).text();
  const script=html.slice(html.lastIndexOf('<script>')+8,html.lastIndexOf('</script>'));
  const ctx={Motion:require('../web/motion'),liveFrames:[],tracker:{},$:()=>({style:{}}),
    goLive(){},clearLink(){},status(){},fetch:url=>fetch(base+url),AbortSignal,performance,recording:false};
  await new Promise(resolve=>{ctx.setTimeout=resolve;vm.runInNewContext(script,ctx)});
  assert.deepEqual(ctx.liveFrames.at(-1).p,f.buffer[1].p);
  assert.equal(ctx.liveFrames.length,2);
});

test('USB stays attached through a sensor outage, corrupt samples and a late frame',()=>{
  const feed=new Feed();
  feed.ingest(hello);
  const session=feed.id;
  assert.equal(feed.status().connected,true);
  assert.equal(feed.status().online,false);
  feed.ingest(packet(1));
  assert.equal(feed.status().online,true);
  feed.ingest('S error');
  assert.equal(feed.status().sensor,'error');
  feed.ingest('S ready');
  assert.equal(feed.status().online,false);
  feed.ingest('M2 incomplete');
  feed.ingest(packet(2).slice(0,-2)+'ZZ');
  feed.ingest('S missing');
  const idle=feed.read(new URLSearchParams('after=1'));
  assert.equal(idle.connected,true);
  assert.equal(idle.sensor,'missing');
  assert.equal(idle.next,1);assert.deepEqual(idle.frames,[]);
  assert.equal(idle.quality.crc,1);assert.equal(idle.quality.malformed,1);
  feed.ingest(packet(400));
  const back=feed.read(new URLSearchParams('after=1&session='+session));
  assert.ok(back.online&&!back.reset);
  assert.equal(back.frames.length,1);assert.equal(back.frames[0].seq,400);
  assert.ok(back.frames[0].quality.cut);
  feed.last-=6000;
  assert.equal(feed.status().online,false);
  assert.equal(feed.status().connected,true);
  feed.ingest('OFFLINE SerialException');
  assert.equal(feed.status().connected,false);
});

test('hosted recording survives stale data, HTTP failures and a reader overrun, but ends on actual loss/reset',async()=>{
  const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
  const Motion=require('../web/motion'),script=fs.readFileSync(path.join(__dirname,'../web/lab_feed.js'),'utf8');
  const feed=new Feed(),captured=[];
  feed.ingest(hello);feed.ingest(packet(1));
  let poll,fail=false,losses=0;
  const ctx={Motion,liveFrames:[],tracker:{},$:()=>({style:{}}),AbortSignal,performance,
    recording:false,takeCheck:new Motion.Integrity(),goLive(){},status(value){ctx.sensor=value},
    clearLink(){losses++;ctx.recording=false;ctx.link=null},capture(f){captured.push(f)},
    async fetch(url){
      if(fail)throw Error('transient network fault');
      return {ok:true,json:async()=>feed.read(new URL(url,'http://localhost/').searchParams)};
    }};
  await new Promise(resolve=>{
    ctx.setTimeout=fn=>{poll=fn;resolve()};
    vm.runInNewContext(script,ctx);
  });
  ctx.recording=true;
  feed.ingest(packet(2));await poll();
  feed.ingest('M2 bad');feed.ingest('S error');await poll();
  assert.equal(ctx.sensor,'error');
  assert.equal(ctx.takeCheck.stats.malformed,1);
  feed.last-=10000;
  feed.ingest('S missing');await poll();
  assert.equal(ctx.sensor,'missing');assert.ok(ctx.recording);
  fail=true;feed.ingest(packet(600));await poll();
  assert.ok(ctx.recording);assert.equal(captured.length,1);
  fail=false;await poll();await poll();
  assert.deepEqual(captured.map(f=>f.seq),[2,600]);
  assert.equal(ctx.sensor,'ready');assert.ok(captured[1].quality.cut);
  assert.equal(ctx.takeCheck.stats.missing,597);
  for(let i=601;i<=30601;i++)feed.ingest(packet(i));
  await poll();
  assert.ok(ctx.recording);assert.equal(losses,0);
  assert.equal(captured[2].seq,602);
  assert.ok(captured[2].quality.cut&&captured[2].quality.gap);
  assert.equal(feed.read(new URLSearchParams('after=4&limit=1')).frames[0].quality.cut,false);
  feed.ingest(hello);feed.ingest(packet(1));await poll();
  assert.equal(losses,1);assert.equal(ctx.recording,false);
  await poll();
  assert.equal(ctx.liveFrames.length,1);
  assert.equal(ctx.liveFrames[0].seq,1);
  ctx.recording=true;feed.ingest('OFFLINE SerialException');await poll();
  assert.equal(losses,2);assert.equal(ctx.recording,false);
});
