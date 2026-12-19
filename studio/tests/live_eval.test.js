'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {match,decode,replay,evaluate,save}=require('../tools/wrist_eval');
const Study=require('../tools/wrist_study');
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
function packet(seq,{local=seq,lifts=6,scale=1,tilted=false,inverted=false}={}){
  const raw=Buffer.alloc(48),u=local/50-.5,phase=u/2%1,first=phase<.4;
  const w=Math.PI/(first ? .8 : 1.2);
  const accel=u<0||u>=2*lifts?0:scale*(first?1:-1)*.15*w*w*Math.cos((phase-(first?0:.4))*2*w);
  raw.writeBigUInt64LE(BigInt(10000000+seq*20000));
  raw.writeUInt32LE(seq,8);raw.writeUInt16LE(50,12);
  if(tilted){
    raw.writeInt16LE(Math.round(2048*.25*accel/9.80665),14);
    raw.writeInt16LE(Math.round(-2048*.125*accel/9.80665),16);
  }
  raw.writeInt16LE(Math.round(2048*(1+accel/9.80665)),18);
  raw.writeInt16LE(16384,inverted?34:32);
  let crc=65535;
  for(const x of raw.subarray(0,46)){
    crc^=x<<8;
    for(let i=0;i<8;i++)crc=(crc&32768?(crc<<1)^4129:crc<<1)&65535;
  }
  raw.writeUInt16LE(crc,46);
  return 'M2 '+raw.toString('base64');
}
const sample={exercise:'test',setNo:1,missing:0,lines:Array.from({length:651},(_,i)=>packet(i))};

// Each stroke has a 2 s period. Separate the local motion phase from the
// device clock so a second bout can start after a genuine gap.
function bout(amplitudes,offset=0){
  return Array.from({length:51+100*amplitudes.length},(_,i)=>packet(offset+i,{
    local:i,lifts:amplitudes.length,scale:amplitudes[Math.floor((i-25)/100)]??1,tilted:true
  }));
}

function checkReview(lines){
  const {frames,missing}=decode(lines);
  const ref=Study.reconstruct(frames),points=ref.paths[1];
  const r=evaluate([{...sample,lines,missing,actual:null}]).sets[0];
  assert.equal(r.trace.length,points.length);
  for(const [i,[ms,h,z,frameNo,x,y]] of r.trace.entries()){
    assert.equal(frameNo,ref.result.points[i].frameNo);
    assert.equal(ms,(frames[frameNo-1].us-frames[0].us)/1000);
    // The synthetic horizontal acceleration is along [2,-1].
    assert.ok(Math.abs(h-(2*x-y)/Math.sqrt(5))<.002);
    assert.ok([x,y,z].every((v,k)=>Math.abs(v-100*points[i][k])<.001));
  }
  assert.deepEqual(r.reps.map(e=>e.peakMs),ref.result.reps.map(e=>e.peakMs));
  assert.equal(r.count,r.reps.length);
  assert.equal(r.strokes.length,r.realtime);
  for(const [i,s] of r.strokes.entries()){
    assert.equal(s.peakMs,r.events[i].peakMs);
    assert.equal(s.detectedMs,r.events[i].detectedMs);
    assert.equal(s.weak,r.events[i].weak);
    assert.equal(typeof s.returned,'boolean');
    const w=ref.reps[i];
    if(!w){
      assert.deepEqual([s.start,s.turn,s.end,s.spanCm],[null,null,null,null]);
      continue;
    }
    assert.deepEqual([s.start,s.turn,s.end],[w.start,w.turn,w.end]);
    const span=100*Math.hypot(...points[s.turn].map((v,k)=>v-points[s.start][k]));
    assert.ok(Math.abs(s.spanCm-span)<.01);
  }
  return r;
}

test('review applies B and keeps weaker efforts at their measured scale even if offline misses them',()=>{
  const r=checkReview(bout([1,1,1,1,.4,.4,.4,.4]));
  assert.equal(r.realtime,8);
  assert.equal(r.count,4);
  const spans=r.strokes.map(s=>s.spanCm);
  assert.ok(spans.slice(0,4).every(v=>v>24&&v<36));
  assert.ok(spans.slice(4).every(v=>v>8&&v<18));
  assert.ok(r.strokes.slice(4).some(s=>s.weak));
});

test('two live strokes remain viewable without a three-peak offline rhythm',()=>{
  const r=checkReview(bout([1,1]));
  assert.equal(r.count,0);
  assert.equal(r.strokes.length,2);
  assert.ok(r.strokes.every(s=>s.spanCm>20));
});

test('review keeps frame indices and restarts the position at an outage',()=>{
  const first=bout([1,1,1,1]),second=bout([1,1,1],first.length+49);
  const r=checkReview(first.concat(second));
  assert.equal(r.missing,49);
  assert.equal(r.strokes.length,7);
  assert.ok(r.strokes.slice(0,4).every(s=>s.end<first.length));
  assert.ok(r.strokes.slice(4).every(s=>s.start>=first.length));
  assert.deepEqual(r.trace[first.length],[10000,0,0,first.length+1,0,0]);
});

test('a live peak without a valid turn keeps its slot before the next bout',()=>{
  // Deliberately inconsistent attitude. Magnitude still records the effort,
  // but the vertical path cannot resolve a turn in the expected direction.
  const first=Array.from({length:150},(_,i)=>packet(i,{lifts:1,inverted:true}));
  const r=checkReview(first.concat(bout([1,1],first.length+49)));
  assert.equal(r.strokes.length,3);
  assert.equal(r.strokes[0].spanCm,null);
  assert.equal(r.strokes[0].returned,false);
  assert.ok(r.strokes.slice(1).every(s=>s.start>=first.length&&s.spanCm>20));
});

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
