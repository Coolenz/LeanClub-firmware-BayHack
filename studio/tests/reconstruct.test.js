'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const R=require('../web/reconstruct'),M=require('../web/motion');
const {configs,simulate}=require('../tools/simulate_imu');
const {score}=require('../tools/fit_trajectory');
const clean=(n,hz=50)=>Array.from({length:n},(_,i)=>({
 t:i*1000/hz,us:i*1e6/hz,hz,seq:i,a:[0,0,1],g:[0,0,0],q:[1,0,0,0]
}));
test('no duplicate motion seed across partitions, labels never enter compatible raw files',()=>{
 const sets=new Map();
 for(const c of configs()){
   if(sets.has(c.seed))a.equal(sets.get(c.seed),c.split);
   sets.set(c.seed,c.split);
 }
 const x=simulate(configs()[0]);
 a.deepEqual(x,simulate(configs()[0]));
 a.ok(M.validate(x.raw).every(f=>f.p.every(x=>x===0)));
 a.ok(x.truth.some(r=>Math.abs(r[3])>.20));
});
test('reconstruction is invariant to input p; does not edit raw observations',()=>{
 const {raw}=simulate(configs()[0]),old=structuredClone(raw.frames);
 const r=R.solve(raw.frames);a.deepEqual(raw.frames,old);
 const b=R.solve(old.map(f=>({...f,p:[10,-30,1]})));
 a.deepEqual(r.frames.map(f=>f.p),b.frames.map(f=>f.p));
 a.ok(r.frames.every(f=>[...f.p,...f.velocity,...f.plane].every(Number.isFinite)));
});
test('no motion in pure noise; gap breaks estimation and one frame is insufficient',()=>{
 const f=clean(200);f[40].a[2]=1.9;f.push({...f[0],us:4400000,t:4400,seq:220});
 const r=R.solve(f).frames;
 a.ok(r[40].quality.repaired);a.equal(r[40].a[2],1.9);
 a.equal(r[0].quality.reconstruction,'belowNoise');
 a.ok(r.at(-1).quality.cut);
 a.equal(r.at(-1).quality.reconstruction,'insufficient');
 a.ok(r.every(f=>Math.hypot(...f.p)===0));
 a.throws(()=>R.solve([...f,f.at(-1)]));
});
test('open transfer with constant velocity can end away from the origin',()=>{
 for(const hz of [50,100]){
   const f=clean(6*hz+1,hz);
   for(const row of f){
     const t=row.t/1000;
     row.a[2]+=(t>=1&&t<2?.15:t>=4&&t<5?-.15:0)/9.80665;
   }
   const r=R.solve(f).frames;
   a.equal(r[0].quality.reconstruction,'endVelocity');
   a.ok(Math.abs(r.at(-1).p[2]-.45)<.005);
   a.ok(Math.abs(r[3*hz].velocity[2]-.15)<.005);
 }
});
test('slow recurring motion does not disappear; 50/100 Hz and arbitrary tilt',()=>{
 for(const hz of [50,100]){
   const f=clean(50*hz+1,hz),w=2*Math.PI/8;
   for(const row of f){
     const t=row.t/1000-1;
     row.q=[.5,.5,.5,.5];
     row.a=M.rotate(row.q,[0,0,1+(t>=0&&t<48?.2*w*w*Math.cos(t*w)/9.80665:0)],true);
   }
   const r=R.solve(f).frames;
   const z=r.slice(17*hz,25*hz).map(f=>f.p[2]);
   a.ok(Math.max(...z)-Math.min(...z)>.32);
 }
});
test('shape alignment removes translation only; start and endpoint track drift',()=>{
 const s=score([[0,0,1],[0,0,2]],[[0,0,0,0],[1,0,0,.5]]);
 a.equal(s.shape,25);a.equal(s.end,50);a.equal(s.spanZ,50);
});

test('module gravity removes tilt leakage without mutating raw IMU data or Fusion diagnostics',()=>{
 const S=require('../web/solver');
 const frames=clean(201);
 for(const f of frames)if(f.t>900&&f.t<2200)f.g[0]=-256*2000/32767;
 const snapshot=structuredClone(frames);
 const original=R.solve(frames),candidate=R.solve(frames,{gravitySource:'module'});
 a.deepEqual(frames,snapshot);
 a.equal(candidate.params.gravitySource,'module');
 a.deepEqual(original.frames.map(f=>f.qFusion),candidate.frames.map(f=>f.qFusion));
 a.ok(original.frames.some(f=>Math.hypot(...f.linearAcc)>.2));
 a.ok(candidate.frames.every(f=>Math.hypot(...f.p)<1e-8));
 const sample=S.exportData(candidate.frames,'equipment',0).samples[80];
 a.deepEqual(sample.qModule,frames[80].q);
 a.notDeepEqual(sample.qFusion,sample.qModule);
 a.throws(()=>R.solve(frames,{gravitySource:'unknown'}));
});
test('module gravity preserves slow 20 cm lifts and constant-speed travel with tilted mounting',()=>{
 for(const hz of [50,100])for(const duration of [2,3]){
   const rows=clean((duration+2)*hz+1,hz);
   for(const f of rows){
     const t=f.t/1000-1, s=t/duration, d=Math.min(t,duration-t);
     const lift=.20, cruise=lift/1.5;
     let az=0;
     if(d>0){
       if(duration===3)az=60*lift*s*(1-s)*(1-2*s)/duration**2;
       else if(d<.5)az=Math.sign(1-t)*cruise*Math.PI*Math.sin(2*Math.PI*d);
     }
     f.q=[.5,.5,.5,.5];
     f.a=M.rotate(f.q,[0,0,1+az/9.80665],true);
   }
   const r=R.solve(rows,{gravitySource:'module'}).frames;
   a.equal(r[0].quality.reconstruction,'endVelocity');
   a.ok(Math.abs(r.at(-1).p[2]-.20)<.002);
   a.ok(r[(1+duration/2)*hz].velocity[2]>.1);
   a.ok(Math.abs(r.at(-1).velocity[2])<.002);
 }
});
