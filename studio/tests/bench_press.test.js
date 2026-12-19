'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {solve,solveRep}=require('../tools/bench_press');
function fixture(){
  const frames=[],windows=[];
  let us=0;
  for(const rate of [50,100,50]){
    const start=frames.length,turn=start+rate;
    for(let i=0;i<=2*rate;i++){
      const phase=i/rate;
      frames.push({us,hz:rate,q:[1,0,0,0],a:[0,phase<1?.12*Math.sin(2*Math.PI*phase):0,1],
        g:[0,phase>1?(start>250?10:20):0,0]});
      us+=1e6/rate;
    }
    windows.push({start,turn,end:frames.length-1});
  }
  return {frames,windows};
}
test('mixed rates, independent origins and open return',()=>{
  const {frames,windows}=fixture(),{reps,cal}=solve(frames,windows);
  for(const [i,r] of reps.entries()){
    assert.equal(r.position[0],0);
    assert.ok(Math.abs(r.peak-1)<.002);
    assert.equal(r.position.length,windows[i].end-windows[i].start+1);
  }
  assert.ok(Math.abs(reps[2].position.at(-1)-.5)<.02);
  for(const f of frames) f.g[0]=123;
  assert.deepEqual(solve(frames,windows).reps,reps);
  for(const f of frames.slice(0,windows[2].start)) f.a[1]=2;
  assert.deepEqual(solveRep(frames,windows[2],cal),reps[2]);
});
test('unobservable recovery is not manufactured',()=>{
  const {frames,windows}=fixture();
  for(const f of frames.slice(windows[2].turn)) f.g[1]=0;
  assert.equal(solve(frames,windows).reps[2].xyz.at(-1),null);
  assert.equal(solve(frames,windows).reps[2].position.at(-1),null);
});
test('reject gaps, bad attitude and insufficient motion',()=>{
  const {frames,windows}=fixture();
  frames[4].us+=200000;
  assert.throws(()=>solve(frames,windows),/Discontinuous/);
  frames[4].us-=200000;
  frames[7].q[0]=0;
  assert.throws(()=>solve(frames,windows),/Invalid/);
  frames[7].q[0]=1;
  for(const f of frames) f.a[1]=0;
  assert.throws(()=>solve(frames,windows),/axis/);
});
test('pure axial acceleration stays straight, without a synthetic bend',()=>{
  const {frames,windows}=fixture();
  const {reps}=solve(frames,windows);
  for(const rep of reps) for(const [i,p] of rep.xyz.entries()){
    assert.deepEqual(p,[0,rep.position[i],0]);
  }
});
test('off-axis pulses survive, signs reverse, endpoints remain open',()=>{
  const {frames,windows}=fixture();
  const cal=solve(frames,windows).cal,w=windows[2];
  function run(sign){
    for(let i=w.start;i<=w.end;i++){
      const u=(i-w.start)/50;
      frames[i].a[0]=sign*.04*Math.sin(Math.PI*u);
      frames[i].a[2]=1+.03*Math.sin(2*Math.PI*u);
    }
    return solveRep(frames,w,cal);
  }
  const pos=run(1),neg=run(-1);
  assert.deepEqual(pos.xyz[0],[0,0,0]);
  assert.ok(pos.xyz.at(-1)[0]>.01);
  assert.ok(pos.xyz.some(p=>Math.abs(p[2])>.005));
  for(const [i,[x,y,z]] of pos.xyz.entries()){
    assert.ok(Math.abs(x+neg.xyz[i][0])<1e-10);
    assert.equal(pos.position[i],y);
    assert.equal(neg.xyz[i][2],z);
  }
});
