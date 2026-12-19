'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const R=require('../web/repetitions'),Solver=require('../web/solver'),Adaptive=require('../web/adaptive');
const {configs,simulate}=require('../tools/simulate_imu');
function motion(heights,hz=50){
 const frames=[{t:0,p:[0,0,heights[0]]}];
 for(let i=1;i<heights.length;i++)for(let j=1;j<=hz;j++){
   const z=heights[i-1]+(heights[i]-heights[i-1])*(1-Math.cos(Math.PI*j/hz))/2;
   frames.push({t:frames.length*1000/hz,p:[0,0,z]});
 }
 return frames;
}
for(const hz of [50,100])for(const sign of [1,-1])test('complete lifts with holds, '+hz+' Hz sign '+sign,()=>{
 const frames=motion([0,0,0,.4,.4,0,0,.35,0,0].map(x=>x*sign),hz);
 const result=R.analyze(frames);
 assert.equal(result.count,2);
 assert.ok(result.cycles[0].startMs>=1900);
 for(const c of result.cycles){
   assert.equal(c.first,sign===1?'up':'down');
   assert.ok(c.startMs<c.turnMs&&c.turnMs<c.detectedMs&&c.detectedMs<=c.endMs);
   assert.ok(c.rangeCm>34&&c.rangeCm<=41);
 }
});
test('reject short returns, stationary noise, spikes and horizontal motion',()=>{
 assert.equal(R.analyze(motion([0,.45,.24,.24])).count,0);
 const f=motion([0,0,0,0,0]);
 for(const [i,row] of f.entries())row.p=[Math.sin(i),Math.cos(i),i===50?1:Math.sin(i)*.01];
 assert.equal(R.analyze(f).count,0);
 assert.equal(R.analyze(motion([0,.2,0]).map(f=>({...f,t:f.t/10}))).count,0);
 assert.equal(R.analyze(motion([0,.12,0])).count,0);
 assert.equal(R.analyze(motion([0,.12,0]),{minCm:8}).count,1);
});
test('a partial leg cannot span a cut, previous completions survive',()=>{
 const f=motion([0,.4,0,.4,0]);
 assert.equal(R.analyze(f.filter(x=>x.t<3000||x.t>3250)).count,1);
 assert.equal(R.analyze(f.filter(x=>x.t<3000||x.t>3040)).count,2);
 f[160].quality={cut:true};
 assert.equal(R.analyze(f).count,1);
});
test('strictly causal count at playback cursor, duplicate timestamps ignored',()=>{
 const f=motion([0,.4,0,.4,0]),counter=new R.Counter();
 for(const row of f){counter.push(row);counter.push(row)}
 const summary=counter.result();
 assert.deepEqual(summary,R.analyze(f));
 for(const rep of summary.cycles){
   assert.equal(R.analyze(f.filter(x=>x.t<rep.detectedMs)).count,rep.number-1);
   assert.equal(R.analyze(f.filter(x=>x.t<=rep.detectedMs)).count,rep.number);
 }
});
test('live vertical filter requires motion evidence on the way back',()=>{
 const f=motion([0,.4,0]).map(x=>({...x,brake:0}));
 assert.equal(R.analyze(f).count,0);
 for(const row of f)if(row.t>1650)row.brake=.2;
 assert.equal(R.analyze(f).count,1);
});
test('simulated tilted, noisy raw frames, one-way movement and rest',()=>{
 for(const mode of ['bench','vertical','rest','transfer']){
   const cfg=configs().find(c=>c.split==='validation'&&c.mode===mode&&c.variant===1&&(mode==='rest'||c.period===3)&&!simulate(c).meta.partial);
   const {raw,meta}=simulate(cfg),expected=['transfer','rest'].includes(mode)?0:meta.reps;
   const v=new R.Vertical();
   assert.equal(R.analyze(Solver.solve(raw.frames).frames.map(f=>v.push(f))).count,expected,cfg.id);
   assert.equal(R.analyze(Adaptive.solve(raw.frames).frames).count,expected,cfg.id);
 }
});
