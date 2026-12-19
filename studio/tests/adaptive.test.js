'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const R=require('../web/reconstruct'),A=require('../web/adaptive'),H=require('../web/height');
const {simulate,configs}=require('../tools/simulate_imu');
const {spawnSync}=require('node:child_process'),path=require('node:path');
function lift(T,n,hz=50){
 const w=2*Math.PI/T;
 return Array.from({length:(2+T*n)*hz+1},(_,i)=>{
   const t=i/hz-1,active=t>=0&&t<T*n;
   return {t:i*1000/hz,us:i*1e6/hz,hz,seq:i,q:[1,0,0,0],a:[0,0,1+(active?.2*w*w*Math.cos(t*w)/9.80665:0)],g:[0,0,0]};
 });
}
function shape(bend=.025,yaw=0,span=.12){
 return Array.from({length:801},(_,i)=>{
   const phase=i*Math.PI/100,h=(1-Math.cos(phase))/2;
   const x=span*h,y=bend*Math.sin(Math.PI*h);
   return {t:i*20,p:[x*Math.cos(yaw)-y*Math.sin(yaw)+1.5,y*Math.cos(yaw)+x*Math.sin(yaw),.4*h+.75]};
 });
}
test('V5 slow lift adapts to measured frequency at both rates, V4 remains frozen',()=>{
 const before={...R.defaults};
 for(const hz of [50,100]){
   const f=lift(8,6,hz);
   const signal=structuredClone(f),r=A.solve(f),b=r.params.blocks[0];
   assert.equal(b.reason,'rhythm');assert.ok(Math.abs(b.period-8)<.3);
   assert.ok(b.edgeZ);assert.equal(r.params.revision,5);
   const span=r=>{const z=r.frames.slice(17*hz,25*hz).map(f=>f.p[2]);return Math.max(...z)-Math.min(...z)};
   assert.ok(Math.abs(span(r)-.4)<Math.abs(span(R.solve(f))-.4));
   assert.deepEqual(f,signal);
 }
 assert.deepEqual(R.defaults,before);
});
test('one-off, below-noise and very short traces keep V4 positions',()=>{
 for(const f of [lift(2,1),lift(2,0),lift(2,1).slice(0,20)]){
   const a=A.solve(f),b=R.solve(f);
   assert.notEqual(a.params.blocks[0].reason,'rhythm');
   assert.deepEqual(a.frames.map(r=>r.p),b.frames.map(r=>r.p));
 }
});
test('opposing local motion disables whole-block adaptation',()=>{
 const f=lift(3,18);
 for(const row of f)if(row.t>=19000&&row.t<22000)row.a[2]=2-row.a[2];
 assert.notEqual(A.solve(f).params.blocks[0].reason,'rhythm');
});
test('no overwriting measurements; spikes, sequence losses and stale p never leak',()=>{
 const f=simulate(configs()[0]).raw.frames,old=structuredClone(f);
 const a=A.solve(f),b=A.solve(f.map(x=>({...x,p:[99,10,2]})));
 assert.deepEqual(a.frames.map(r=>r.p),b.frames.map(r=>r.p));
 assert.deepEqual(f,old);
 assert.ok(a.frames.every(r=>[...r.p,...r.velocity,...r.linearAcc].every(Number.isFinite)));
});
test('long gaps independently choose rates and forbid cross-gap profiles',()=>{
 const f=lift(3,6),g=lift(8,6),offset=f.at(-1).us+400000;
 const h=f.concat(g.map(r=>({...r,t:r.t+offset/1000,us:r.us+offset,seq:r.seq+f.length})));
 const result=A.solve(h),[b,c]=result.params.blocks;
 assert.ok(c.period>b.period&&c.zHz<b.zHz);
 assert.deepEqual(result.frames[f.length-1].p,result.frames[f.length].p);
 assert.equal(H.profile(result.frames).reason,'gap');
 assert.equal(H.profile(result.frames,{startMs:c.startMs}).valid,true);
 assert.ok(result.frames.every(f=>f.velocity.every(Number.isFinite)));
});
test('height bins preserve signed bend, are invariant under yaw and separate ascent/descent',()=>{
 const p=H.profile(shape(.025)),q=H.profile(shape(.025,2.4)),r=H.profile(shape(-.025));
 assert.equal(p.reason,'ok');
 assert.ok(p.curves.all.bend>.019&&r.curves.all.bend<-.019);
 assert.ok(Math.abs(p.curves.all.bend-q.curves.all.bend)<1e-8);
 assert.ok(p.curves.up.bins[10].vz>0&&p.curves.down.bins[10].vz<0);
 assert.ok(H.compare(p,r).curves.up.bend>.035);
 assert.ok(H.compare(p,r).curves.up.bins[10].y>.035);
 assert.equal(H.compare({...p,mount:'body'},q).reason,'mount');
});
test('flat, out-of-range, and vertical-only selections do not invent a side',()=>{
 const f=shape(0,0,0),h=H.profile(f);
 assert.equal(h.reason,'direction');assert.equal(h.curves.all.bend,null);
 assert.equal(h.curves.up.bins[10].x,null);assert.ok(h.curves.up.bins[10].speed>0);
 assert.equal(H.profile(f,{startMs:10000,endMs:2}).reason,'range');
 assert.equal(H.profile(f.map(x=>({...x,p:[0,0,1]}))).reason,'height');
 assert.equal(H.profile(f,{startMs:0,endMs:120}).reason,'short');
});
test('compare identical records including missing phases',()=>{
 const h=H.profile(shape().slice(0,100));
 assert.equal(h.curves.down.count,0);assert.equal(h.curves.down.bend,null);
 const delta=H.compare(h,h);
 assert.equal(delta.range,0);assert.equal(delta.curves.up.bend,0);
 assert.equal(delta.curves.down.bins[5].speed,null);
});
test('V5 CLI outputs revision and manual interval, preserves body mount',()=>{
 const d=simulate(configs()[0]).raw;d.mount='body';
 const r=spawnSync(process.execPath,[path.join(__dirname,'../tools/lean_solve.js'),'-','--v5','--range=0,6'],{input:JSON.stringify(d),maxBuffer:8e6});
 assert.equal(r.status,0,r.stderr.toString());const o=JSON.parse(r.stdout);
 assert.equal(o.params.revision,5);assert.equal(o.height.mount,'body');
 assert.ok(o.height.endMs<=6000);assert.equal(o.samples.length,d.frames.length);
});
