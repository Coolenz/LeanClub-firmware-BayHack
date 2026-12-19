'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {match,decode,replay,evaluate,save}=require('../tools/wrist_eval');
const event=(peakMs,detectedMs=peakMs+600)=>({peakMs,detectedMs});
const peaks=(...t)=>t.map(peakMs=>({peakMs}));

test('ordered alignment prioritises number of pairs over the nearest peak',()=>{
  // First live peak is nearer the second offline peak. Pairing them would
  // abandon both the first offline peak and the second live peak.
  const pairs=match([event(800),event(1250)],peaks(350,1000));
  assert.deepEqual(pairs,[
    {event:0,rep:0,deltaMs:450,lagMs:1050},
    {event:1,rep:1,deltaMs:250,lagMs:850}
  ]);
});

test('equal match counts prefer minimum total absolute error and keep signed lags',()=>{
  const pairs=match([event(90),event(490),event(1280,1350)],peaks(500,1400));
  assert.deepEqual(pairs,[
    {event:1,rep:0,deltaMs:-10,lagMs:590},
    {event:2,rep:1,deltaMs:-120,lagMs:-50}
  ]);
});

test('inclusive 500 ms gate, empty sides and hard gaps',()=>{
  assert.equal(match([event(500),event(2500)],peaks(1000,2000)).length,2);
  assert.deepEqual(match([event(499),event(2501)],peaks(1000,2000)),[]);
  assert.deepEqual(match([],peaks(0)),[]);
  assert.deepEqual(match([event(0)],[]),[]);
  const ranges=[[0,900],[1100,3000]];
  assert.deepEqual(match([event(810,880),event(1000)],peaks(1120),ranges),[]);
});

// A synthetic 50 Hz M2 stream. No fixtures are read from the user's recordings.
function packet(seq){
  const raw=Buffer.alloc(48),u=seq/50-.5,phase=u/2%1,first=phase<.4;
  const w=Math.PI/(first ? .8 : 1.2);
  const accel=u<0||u>=12?0:(first?1:-1)*.15*w*w*Math.cos((phase-(first?0:.4))*2*w);
  raw.writeBigUInt64LE(BigInt(10000000+seq*20000));
  raw.writeUInt32LE(seq,8);raw.writeUInt16LE(50,12);
  raw.writeInt16LE(Math.round(2048*(1+accel/9.80665)),18);
  raw.writeInt16LE(16384,32);
  let crc=65535;
  for(const x of raw.subarray(0,46)){
    crc^=x<<8;
    for(let i=0;i<8;i++)crc=(crc&32768?(crc<<1)^4129:crc<<1)&65535;
  }
  raw.writeUInt16LE(crc,46);
  return 'M2 '+raw.toString('base64');
}
const sample={exercise:'test',setNo:1,missing:0,lines:Array.from({length:651},(_,i)=>packet(i))};

test('a short unlabelled recording leaves unavailable scores and lags blank',()=>{
  const {summary}=evaluate([{...sample,lines:sample.lines.slice(0,15),actual:null}]);
  assert.equal(summary.groups,0);
  assert.deepEqual(summary.realtime,{total:0,exact:0,mae:null});
  assert.equal(summary.timing.medianLagMs,null);
  assert.equal(summary.timing.p90LagMs,null);
});

test('each prefix contains only the realtime outputs available then, without a final flush',()=>{
  const {frames}=decode(sample.lines);
  const full=replay(frames);
  assert.ok(full.realtime>0);
  assert.equal(full.events.length,full.realtime);
  for(const last of [50,225,333,510,620]){
    const prefix=replay(frames.slice(0,last+1));
    const expected=full.events.filter(e=>e.detectedMs<=last*20);
    assert.deepEqual(prefix,{events:expected,realtime:expected.length});
  }
});

test('manual count affects scoring only, unknown labels stay out of accuracy',()=>{
  const {sets:[a,b],summary}=evaluate([{...sample,actual:null},{...sample,actual:19,exercise:'other',setNo:12}]);
  assert.deepEqual(a.events,b.events);
  assert.deepEqual(a.matches,b.matches);
  assert.equal(summary.groups,1);
  assert.equal(summary.realtime.total,b.realtime);
  assert.equal(summary.realtime.mae,Math.abs(19-b.realtime));
  assert.equal(summary.timing.matched,2*b.matches.length);
  assert.equal(summary.timing.offlineOnly+summary.timing.matched,a.count+b.count);
  assert.equal(summary.timing.realtimeOnly+summary.timing.matched,a.realtime+b.realtime);
});

test('CSV retains unmatched events from both sides and both stress series',t=>{
  const files={};
  t.mock.method(fs,'mkdirSync',()=>{});
  t.mock.method(fs,'writeFileSync',(file,text)=>{files[path.basename(file)]=text});
  const r=evaluate([{...sample,actual:6}]).sets[0];
  r.events=[event(r.reps[0].peakMs),event(r.reps.at(-1).peakMs+1000)];
  r.realtime=r.events.length;
  r.matches=match(r.events,r.reps);
  r.stress={shorter:1,longer:2,loss:3,late:4,early:5,trim800:11};
  r.liveStress={shorter:6,longer:7,loss:8,late:9,early:10,trim800:12};
  save('unused',{sets:[r]});
  assert.equal(files['realtime.csv'].match(/"matched"/g).length,1);
  assert.equal(files['realtime.csv'].match(/"offline_only"/g).length,r.count-1);
  assert.equal(files['realtime.csv'].match(/"realtime_only"/g).length,1);
  assert.ok(files['stress.csv'].endsWith(',1,2,3,4,5,2,6,7,8,9,10,11,12\r\n'));
});
