'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const {simulate,configs}=require('../tools/simulate_imu');
const S=require('../web/solver'),A=require('../web/adaptive'),C=require('../web/curl');
const example=()=>simulate(configs().find(x=>x.id==='curl-3s-10-0')).raw;
function coarse(){
 return Array.from({length:100},(_,i)=>{
   const u=i*.003;
   return {t:20*i,q:[Math.cos(u),Math.sin(u),0,0],a:[0,Math.sin(2*u),Math.cos(2*u)],g:[512*2000/32767,0,0]};
 });
}
test('low-byte diagnosis excludes rest, short bursts, frozen and discontinuous attitudes',()=>{
 const f=coarse();
 assert.deepEqual(S.checkSource(f).axes,['X']);
 assert.equal(S.checkSource(f).gravitySource,'module');
 assert.equal(S.checkSource(f.slice(0,11)).gravitySource,'fusion');
 assert.deepEqual(S.checkSource(f.map(v=>({...v,g:[0,0,0]}))).axes,[]);
 assert.equal(S.checkSource(f.map(v=>({...v,q:f[0].q}))).reason,'unconfirmedAttitude');
 f[45].q=[0,1,0,0];
 assert.equal(S.checkSource(f).gravitySource,'fusion');
});
test('live and offline attitude decisions restart across a cut',()=>{
 const rows=coarse(),all=rows.concat(rows.map(f=>({...f,t:f.t+2500,g:[33,0,0]})));
 const out=A.solve(all);
 assert.equal(out.params.gravitySource,'mixed');
 assert.deepEqual(out.params.blocks.map(b=>b.sensorCheck.gravitySource),['module','fusion']);
 for(const {frames} of [out,S.solve(all)]){
   assert.equal(frames[99].quality.gravitySource,'module');
   assert.equal(frames[100].quality.gravitySource,'fusion');
   assert.ok(frames[100].quality.cut);
   assert.deepEqual(frames[99].p,frames[100].p);
   const samples=S.exportData(frames,'equipment',0).samples;
   assert.deepEqual(samples[99].qModule,rows[99].q);
   assert.equal(samples[100].qModule,undefined);
 }
});
test('curl changes horizontal estimates only and bounds the per-cycle change',()=>{
 const {frames}=example(),original=structuredClone(frames),base=A.solve(frames),before=structuredClone(base);
 const out=C.adjust(base);
 assert.deepEqual(frames,original);assert.deepEqual(base,before);
 assert.ok(out.params.curl.reliable);
 assert.ok(out.params.curl.corrections.length>=2);
 for(const {startMs,endMs,delta} of out.params.curl.corrections){
   assert.ok(Math.hypot(...delta)<=.08000001);
   const i=frames.findIndex(f=>f.t===startMs),j=frames.findIndex(f=>f.t===endMs);
   const d=f=>Math.hypot(...[0,1].map(k=>f[j].p[k]-f[i].p[k]));
   assert.ok(d(out.frames)+1e-9>=.25*d(base.frames));
 }
 for(const [i,f] of out.frames.entries()){
   assert.equal(f.p[2],base.frames[i].p[2]);
   assert.deepEqual(f.plane,S.project(f.p,out.angle));
   assert.ok(f.velocity.every(Number.isFinite));
 }
});
test('a straight lift or isolated cycle cannot enable curl correction',()=>{
 const rows=example().frames,base=A.solve(rows);
 for(const input of [{...base,frames:base.frames.map(f=>({...f,p:[0,0,f.p[2]]}))},A.solve(rows.slice(0,185))]){
   const out=C.adjust(input);
   assert.equal(out.params.curl.reliable,false);
   assert.deepEqual(out.frames,input.frames);
 }
});
test('height profile keeps the arc axis even when the top and bottom coincide horizontally',()=>{
 const H=require('../web/height');
 const frames=Array.from({length:101},(_,i)=>{
   const h=1-Math.abs(i-50)/50;
   return {t:i*20,p:[0,.2*Math.sin(h*Math.PI),.4*h]};
 });
 const baseline=H.profile(frames),side=H.profile(frames,{curlAngle:Math.PI/2});
 assert.equal(baseline.angle,null);
 assert.ok(side.curves.up.bins[10].x>.13);
 assert.equal(H.compare(side,baseline).reason,'axis');
});
test('curl CLI preserves the detector threshold and exports the selected method',()=>{
 const item=example();item.liftMinCm=25;
 const r=spawnSync(process.execPath,[path.join(__dirname,'../tools/lean_solve.js'),'-','--curl'],
   {input:JSON.stringify(item),maxBuffer:8e6});
 assert.equal(r.status,0,r.stderr.toString());
 const doc=JSON.parse(r.stdout);
 assert.equal(doc.params.revision,6);
 assert.equal(doc.params.curl.minCm,25);
 assert.equal(doc.repetitions.count,doc.params.curl.detected);
 assert.ok(doc.height.valid);
});
const file=path.join(__dirname,'../recordings/table-203615/table.json');
test('local table replay detects coarse gyro and reduces the post-placement displacement',{skip:!fs.existsSync(file)},()=>{
 const frames=require(file).frames,result=A.solve(frames);
 const check=result.params.blocks[0].sensorCheck;
 assert.equal(check.coarse[0],282);
 assert.equal(check.active[0],301);
 const drift=out=>Math.hypot(...out.frames.at(-1).p.map((x,j)=>x-out.frames.find(f=>f.t>=17000).p[j]));
 assert.ok(drift(result)<.03);
 assert.ok(drift(require('../web/reconstruct').solve(frames))>.2);
});
