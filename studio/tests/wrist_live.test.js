'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {Counter}=require('../web/wrist_live');

function sample(count,seconds=2,hz=50,direction=1,offset=0){
  const w=2*Math.PI/seconds;
  return Array.from({length:Math.round((1+count*seconds)*hz)+1},(_,seq)=>{
    const t=seq/hz-.5,active=t>=0&&t<count*seconds;
    const z=1+(active?direction*.15*w*w*Math.cos(t*w)/9.80665:0);
    return {seq,us:offset+Math.round(1e6*seq/hz),a:[0,z,0]};
  });
}
function run(frames){
  const c=new Counter();
  for(const f of frames){
    const n=c.count,e=c.push(f);
    assert.equal(c.count,n+(e?1:0));
    if(!e)continue;
    assert.equal(e.detectedMs,(f.us-frames[0].us)/1000);
    assert.ok(e.peakMs<=e.detectedMs-640+1e-6);
    assert.ok(e.detectedMs-e.peakMs<661);
  }
  return c;
}
test('short sets, mounting reversal, direction, sample rate and cadence',()=>{
  for(const [n,p] of [[1,2],[2,1.6],[3,1.2],[5,1.8],[7,2],[10,2.6],[12,3]]){
    for(const sign of [-1,1])for(const hz of [50,100]){
      const frames=sample(n,p,hz,sign,1e9);
      assert.equal(run(frames).count,n);
      assert.equal(run(frames.map(f=>({...f,a:[-f.a[1],0,0]}))).count,n);
    }
  }
});
test('a single impact, rest, missing acceleration and jitter below gate are not repetitions',()=>{
  const rest=sample(10).map((f,i)=>({...f,a:[0,1+.005*Math.sin(i),0]}));
  rest[50].a=[0,7,0];
  rest[300].a=[0,0,0];
  assert.equal(run(rest).count,0);
});
test('duplicate and out-of-order frames have no effect, also at sequence wrap',()=>{
  const frames=sample(5).map((f,i)=>({...f,seq:(0xfffffff0+i)>>>0}));
  const expected=run(frames).events;
  const duplicate=frames.flatMap((f,i)=>i?[f,{...f,a:[0,8,0]},frames[i-1]]:[f]);
  assert.equal(expected.length,5);
  assert.deepEqual(run(duplicate).events,expected);
});
test('no early output, no completion flush and no extra count across an IMU outage',()=>{
  const first=sample(4,1.8),full=run(first);
  const cutoff=full.events[3].detectedMs;
  const prefix=first.filter(f=>f.us/1000<cutoff);
  const before=run(prefix);
  assert.equal(before.count,3);
  assert.deepEqual(before.events,full.events.slice(0,3));
  const tail=sample(3,2.4,50,-1,first.at(-1).us+2000000)
    .map(f=>({...f,seq:f.seq+first.length+100}));
  const resumed=run(prefix.concat(tail));
  assert.equal(resumed.count,6);
  assert.deepEqual(resumed.events.slice(0,3),before.events);
  assert.ok(resumed.events.slice(3).every(e=>e.peakMs>=tail[0].us/1000));
});
