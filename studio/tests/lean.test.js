'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const M=require('../web/motion'),S=require('../web/solver');
function sequence(axis,angle,hz=50){
 const q=[Math.cos(angle/2),Math.sin(angle/2),0,0];
 const acc=(t,k)=> k*Math.cos(k*t);
 return Array.from({length:hz*10},(_,i)=>{
  const t=i/hz,u=Math.PI*t;
  const a={press:[.045*Math.cos(u),.01*Math.cos(2*u),.19*Math.cos(u)],
    curl:[.095*Math.cos(u),.02*Math.cos(2*u),.14*Math.cos(u)-.08*Math.cos(2*u)],
    vertical:[0,0,.16*Math.cos(u)],horizontal:[.15*Math.cos(u),0,0]}[axis];
  a[2]+=1;
  return {t:1000*t,us:Math.round(t*1e6),seq:i,hz,q,a:M.rotate(q,a,true),g:[0,0,0]};
 });
}
for(const mode of ['press','curl','vertical','horizontal'])test(mode+' inclination invariance',()=>{
 const base=S.solve(sequence(mode,0));
 assert.ok(Math.max(...base.frames.map(f=>Math.hypot(...f.p)))>.03);
 for(const deg of [45,90,180]){
  const other=S.solve(sequence(mode,deg*Math.PI/180));
  const error=Math.max(...other.frames.map((f,i)=>Math.hypot(...f.p.map((x,j)=>x-base.frames[i].p[j]))));
  assert.ok(error<.001,'maximum installation delta '+error);
 }
});
test('First frame, spike, 50/100 Hz, long pause and short loss',()=>{
 for(const hz of [50,100]){
  const f=sequence('vertical',0,hz), tracker=new S.Tracker();
  assert.equal(tracker.push(f[0]).t,0);
  assert.ok(tracker.ready);
  assert.equal(tracker.push({...f[1],a:[0,0,.25]}).quality.spike,true);
  const b=tracker.push(f[3]);assert.ok(b.quality.gap&&!b.quality.cut);
  const c=tracker.push(f[30]);assert.ok(c.quality.cut);assert.deepEqual(c.velocity,[0,0,0]);assert.deepEqual(b.p,c.p);
 }
});
test('Real 2997-frame fixture when present',t=>{
 const file=__dirname+'/../recordings/20261218-185646-249053/capture.json';
 if(!require('node:fs').existsSync(file))return t.skip('local capture absent');
 const raw=M.validate(require(file)), result=S.solve(raw);
 assert.equal(result.frames.length,2997);
 assert.equal(result.frames.filter(x=>x.quality.gap).length,4);
 assert.equal(result.frames.filter(x=>x.quality.spike).length,3);
 assert.ok(Math.max(...result.frames.map(f=>Math.hypot(...f.p)))<.05);
});

test('isolated register dropout does not suppress a subsequent vertical move',()=>{
  const tracker=new S.Tracker();
  let i=0;
  const push=z=>tracker.push({q:[1,0,0,0],a:[0,0,z],g:[0,0,0],t:i++*20,hz:50});
  for(let j=0;j<50;j++)push(.994);
  assert.ok(push(.93).quality.verticalHold);
  for(let j=0;j<50;j++)assert.ok(Math.abs(push(.994).p[2])<1e-5);
  assert.ok(push(1.5).quality.verticalHold);
  assert.ok(push(1.5).linearAcc[2]>1);
  assert.ok(push(1.5).p[2]>0);
});

test('stationary re-alignment clears residual velocity after a rotation',()=>{
  const t=new S.Tracker();
  const a=Array.from({length:100},(_,i)=>t.push({q:[1,0,0,0],a:[0,0,1],g:[i>=12&&i<17?35:0,0,0],hz:50,t:i*20}));
  assert.ok(a.some(f=>f.quality.realigned));
  assert.deepEqual(a.at(-1).velocity,[0,0,0]);
  assert.deepEqual(a.at(-1).p,a.at(-25).p);
});
