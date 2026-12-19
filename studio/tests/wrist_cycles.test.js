'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {analyze}=require('../web/wrist_cycles');
const {rotate}=require('../web/motion');

// Half-cosine legs over 30 cm with optional lateral x = bend sin²(phase).
// Half a second of rest on each end. No exercise labels or repetition metadata.
function sample(n,period=2,{sign=1,bend=0,tilt=0,split=.5,dt=20}={}){
  const q=[Math.cos(tilt/2),0,Math.sin(tilt/2),0];
  return Array.from({length:1+Math.round((1+n*period)*1000/dt)},(_,i)=>{
    const t=i*dt,s=t/1000-.5,phase=s/period%1,first=phase<split;
    const w=Math.PI/(period*(first?split:1-split));
    const u=(phase-(first?0:split))*period*w,k=s>=0&&s<n*period?w*w/9.80665:0;
    const world=[2*bend*k*Math.cos(2*u),0,1+sign*(first ? .15 : -.15)*k*Math.cos(u)];
    return {t,us:12000000+t*1000,q,a:rotate(q,world,true),g:[0,0,0]};
  });
}

test('counts varied set lengths, cadences and wrist mountings at 50 and 100 Hz',()=>{
  for(const [n,p,tilt,dt] of [[3,1.4,0,20],[5,2,1.3,10],[9,2.4,Math.PI,20],[11,3,-.8,20]]){
    const r=analyze(sample(n,p,{tilt,dt}));
    assert.equal(r.count,n);
    assert.ok(Math.abs(r.blocks[0].periodMs-1000*p)<100);
    assert.ok(r.reps.every((v,i)=>v.start<v.turn&&v.turn<=v.end&&(!i||v.start>=r.reps[i-1].end)));
  }
});

test('a faster downward effort than return selects the negative polarity',()=>{
  const r=analyze(sample(6,2.4,{sign:-1,split:.4,tilt:1.2}));
  assert.equal(r.count,6);
  assert.equal(r.blocks[0].polarity,-1);
  assert.ok(r.reps.every(({start,turn})=>r.points[start].z-r.points[turn].z>.18));
});

test('rest and fewer than three repetitions do not establish a set',()=>{
  const rest=sample(6).map(f=>({...f,a:[0,0,1]}));
  for(const raw of [[],rest,rest.slice(0,1),sample(1),sample(2)]){
    const r=analyze(raw);
    assert.equal(r.count,0);
    assert.equal(r.ratio,null);
  }
});

test('exclude zero acceleration triads but retain original one-based frame numbers',()=>{
  const raw=sample(6);
  raw[50].a=[0,0,0];
  const r=analyze(raw);
  assert.equal(r.dropped,1);
  assert.equal(r.count,6);
  assert.equal(r.points[50].frameNo,52);
  assert.equal(r.points[50].t,raw[51].t);
  assert.throws(()=>analyze([raw[2],raw[1]]),/时间/);
});

test('an isolated orientation glitch is repaired for integration only',()=>{
  const raw=sample(5),reference=analyze(raw);
  raw[147].q=[0,1,0,0];
  const original=structuredClone(raw),r=analyze(raw);
  assert.deepEqual(raw,original);
  assert.equal(r.blocks[0].spikes,1);
  assert.deepEqual(r.reps,reference.reps);
  assert.deepEqual(r.points,reference.points);
});

test('a device time gap separates blocks without inventing a bridging event',()=>{
  const a=sample(4,1.6),offset=a.at(-1).t+500;
  const b=sample(5,2.8).map(f=>({...f,t:f.t+offset,us:f.us+1000*offset}));
  const r=analyze(a.concat(b));
  assert.deepEqual(r.blocks.map(v=>v.reps.length),[4,5]);
  assert.equal(r.points[a.length].t,offset);
  assert.ok(r.reps.every(v=>v.end<a.length||v.start>=a.length));
  assert.ok(r.reps.slice(4).every(v=>v.peakMs>=offset));
});

test('chord departure separates straight and curved paths without labels',()=>{
  const line=analyze(sample(7)),arc=analyze(sample(7,2,{bend:.09,tilt:.75}));
  assert.equal(line.count,7);
  assert.equal(arc.count,7);
  assert.ok(line.ratio!==null&&line.ratio<.005);
  assert.ok(arc.ratio>.12);
});
