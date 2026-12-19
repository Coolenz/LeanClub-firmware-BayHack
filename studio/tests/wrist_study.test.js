'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Study=require('../tools/wrist_study'),Period=require('../tools/trajectory_period');
const Gyro=require('../tools/trajectory_gyro'),Candidate=require('../tools/wrist_candidate');
const Sim=require('../tools/simulate_imu');
const near=(x,y,eps=1e-10)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<eps,x+' vs '+y);

// Vertical half-cosines, 30 cm high, 2 s per cycle with 0.5 s of rest at each end.
function series(n){
  return Array.from({length:51+100*n},(_,seq)=>{
    const t=seq*20,s=t/1000-.5;
    const z=s>=0&&s<2*n ? .15*Math.PI**2*Math.cos(Math.PI*s) : 0;
    return {seq,hz:50,t,us:t*1000,a:[0,0,1+z/9.80665],g:[0,0,0],q:[1,0,0,0]};
  });
}

test('lag agreement uses elapsed time across 50/100 Hz and missing packets',()=>{
  const f=[];
  for(let t=0;t<8000;t+=t<4000?20:10)if(t%370)f.push({t});
  const ps=f.map(({t})=>[4,7+Math.sin(Math.PI*t/1000),-3]);
  assert.ok(Period.agreement(f,ps,2000)>.99);
  assert.ok(Period.agreement(f,ps,1000)<-.99);
  assert.equal(Period.agreement(f,ps,9000),0);
  assert.equal(Period.agreement(f,f.map(()=>[1,2,3]),2000),0);
});

test('negative half-period alignment and insufficient cycles revert to the original path',()=>{
  const f=series(5),{paths,reps}=Study.reconstruct(f);
  assert.equal(reps.length,5);
  assert.ok(Period.agreement(f,paths[0],1000)<-.9);
  assert.deepEqual(Period.solve(f,{periodMs:1000,reps}),paths[0]);
  assert.deepEqual(Period.solve(f,{periodMs:2000,reps:reps.slice(0,2)}),paths[0]);
  assert.ok(Study.centeredError(Period.solve(f,{periodMs:2000,reps}),paths[0])>1e-4);
  assert.throws(()=>Period.solve(f,{clean:f.slice(1)}));
});

test('position error ignores a common translation but keeps scale, orientation and time',()=>{
  const a=[[0,0,0],[0,0,2]];
  near(Study.centeredError(a,[[3,-4,1],[3,-4,3]]),0);
  near(Study.centeredError(a,[[0,0,0],[0,0,4]]),1);
  near(Study.centeredError(a,[[0,0,0],[2,0,0]]),Math.SQRT2);
  near(Study.centeredError(a,a.slice().reverse()),2);
  assert.throws(()=>Study.centeredError(a,a.slice(1)));
  assert.throws(()=>Study.centeredError([],[]));
});

test('arc-length scatter, chord-normalized bend and measured returns use shared windows',()=>{
  const reps=[{start:0,turn:2,end:3,out:true,returned:true,block:0},
    {start:4,turn:6,end:7,out:true,returned:false,block:0}];
  const line=[[0,0,0],[0,0,.1],[0,0,1],[.2,0,0],[2,3,4],[2,3,5.8],[2,3,6],[2,3,6]];
  const arc=line.map(p=>p.slice());
  arc[1]=[.5,0,.5];
  arc[5]=[1,3,5]; // Twice as large, translated and mirrored.
  const {scores:[straight,curved],indices}=Study.measure([line,arc],reps);
  assert.deepEqual(indices,[0,1]);
  near(straight.span,1.5);
  near(straight.closure,.2);
  near(straight.scatter,0);
  near(straight.bend,0);
  const heights=Array.from({length:33},(_,i)=>Math.min(i,32-i)/32);
  const bend=Math.sqrt(heights.reduce((s,x)=>s+x*x,0)/33);
  near(curved.bend,bend);
  near(curved.scatter,2*bend);
  const split=Study.measure([arc],[reps[0],{...reps[1],block:1}]);
  assert.equal(split.scores[0].scatter,null);
  arc[2]=[0,0,.01]; // If one solver fails the minimum span, exclude it for all.
  const partial=Study.measure([line,arc],[...reps,null]);
  assert.deepEqual(partial.indices,[1]);
  assert.ok(partial.scores.every(s=>s.scatter===null&&s.closure===null));
});

test('short blocks retain candidate peaks but never pool a shape pair across an outage',()=>{
  const a=series(1),offset=a.at(-1).t+500;
  const b=series(1).map(f=>({...f,t:f.t+offset,us:f.us+offset*1000,seq:f.seq+offset/20}));
  const joined=a.concat(b);
  assert.deepEqual(Candidate.detect(joined),[...Candidate.detect(a),...Candidate.detect(b).map(t=>t+offset)]);
  const {paths,reps,result,blocks}=Study.reconstruct(joined);
  assert.equal(result.count,0);
  assert.deepEqual(blocks.map(b=>b.start),[0,a.length]);
  assert.equal(reps.length,2);
  assert.ok(reps[0].end<a.length&&reps[1].start>=a.length);
  assert.ok(Study.measure(paths,reps).scores.every(s=>s.scatter===null));
  for(const p of paths)assert.deepEqual(p.slice(a.length),p.slice(0,a.length));
  assert.throws(()=>Gyro.correct(joined));
  assert.throws(()=>Period.solve(joined));
  for(const f of [[],a.slice(0,1),series(0)]){
    assert.deepEqual(Candidate.detect(f),[]);
    for(const p of Study.reconstruct(f).paths)assert.equal(p.length,f.length);
  }
});

test('gyro handles antipodal quaternions and a single rate spike without mutating inputs',()=>{
  const f=series(3);
  for(let i=1;i<f.length;i+=2)f[i].q=[-1,0,0,0];
  f[72].g=[0,1400,0];
  const original=structuredClone(f),clean=Gyro.correct(f);
  assert.deepEqual(clean[72].g,[0,0,0]);
  assert.ok(clean.every(r=>Math.abs(r.q[0])===1));
  near(Study.centeredError(Gyro.solve(f),Gyro.solve(series(3))),0);
  assert.deepEqual(f,original);
});

// Synthetic M2 packets exercise the complete path from wire decoding to scoring.
function packet({seq,us,hz,a}){
  const b=Buffer.alloc(48);
  b.writeBigUInt64LE(BigInt(us));
  b.writeUInt32LE(seq,8);b.writeUInt16LE(hz,12);
  b.writeInt16LE(Math.round(a[2]*32767/16),18);
  b.writeInt16LE(16384,32);
  let crc=65535;
  for(const x of b.subarray(0,46)){
    crc^=x<<8;
    for(let i=0;i<8;i++)crc=(crc&32768?(crc<<1)^4129:crc<<1)&65535;
  }
  b.writeUInt16LE(crc,46);
  return 'M2 '+b.toString('base64');
}
test('labels never change detections, trajectories or robustness; unknown is not zero',()=>{
  const raw={lines:series(5).map(packet),exercise:'A',setNo:1,missing:0,actual:null,source:'unknown'};
  const a=Study.analyze(raw,0);
  const b=Study.analyze({...raw,exercise:'B',setNo:8,target:100,actual:0,source:'csv'},1);
  assert.deepEqual(a.counts,[5,5,5]);
  for(const k of ['peaks','counts','lossCounts','scores','trace','reps'])assert.deepEqual(a[k],b[k]);
  const unknown=Study.summarize([a]),mixed=Study.summarize([a,b]);
  assert.equal(unknown.actual,null);
  assert.ok(unknown.counts.every(c=>c.exact===null&&c.mae===null));
  assert.equal(mixed.actual,0);
  assert.equal(mixed.labeled,1);
  assert.ok(mixed.counts.every(c=>c.exact===0&&c.mae===5));
});

test('all four paths retain the original simulator frame mapping after a rejected triad',()=>{
  const fixture=Sim.configs().find(c=>c.split==='test'&&c.mode==='vertical'&&c.period===2);
  const {raw:{frames},truth}=Sim.simulate(fixture);
  frames[12].a=[0,0,0];
  const {paths,result}=Study.reconstruct(frames);
  assert.equal(paths.length,4);
  assert.equal(result.points[12].frameNo,14);
  const target=result.points.map(p=>truth[p.frameNo-1].slice(1,4));
  for(const p of paths)assert.ok(Study.centeredError(p,target)<.15);
});
