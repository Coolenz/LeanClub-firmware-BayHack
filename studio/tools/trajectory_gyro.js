'use strict';
// One continuous block. Keep rapid rotations from the gyro, but reference the
// slow orientation (including its arbitrary heading) to the module quaternion.
const Wrist = require('../web/wrist_cycles');
const Solver = require('../web/solver');
const R = require('../web/reconstruct');

const dot = (a,b) => a.reduce((s,x,i)=>s+x*b[i],0);
const unit = (q,fallback) => {const n=Math.hypot(...q); return n>1e-10?q.map(x=>x/n):fallback};
const conj = ([w,x,y,z]) => [w,-x,-y,-z];
function product([w,x,y,z],[a,b,c,d]){
  return [w*a-x*b-y*c-z*d,w*b+x*a+y*d-z*c,w*c+y*a+z*b-x*d,w*d+z*a+x*c-y*b];
}
function delta(g,seconds){
  const rate=Math.hypot(...g), angle=rate*seconds*Math.PI/360;
  return rate ? [Math.cos(angle),...g.map(v=>v*Math.sin(angle)/rate)] : [1,0,0,0];
}
const midpoint = (a,b) => a.map((x,k)=>(x+b[k])/2);

// Replace an isolated angular-rate spike only if its two neighbours agree.
// Integration would otherwise spread one corrupted value over many frames.
function cleanGyro(frames){
  return frames.map((f,i)=>{
    const l=frames[i-1],r=frames[i+1];
    if(!l||!r||r.t-l.t>100)return f;
    const u=(f.t-l.t)/(r.t-l.t);
    const diff=l.g.map((v,k)=>r.g[k]-v);
    const g=l.g.map((v,k)=>v+u*diff[k]);
    return Math.hypot(...g.map((v,k)=>v-f.g[k]))>90+1.8*Math.hypot(...diff)?{...f,g}:f;
  });
}

// A coarse gyro channel can have a DC offset of half a quantization step.
// Estimate it from the difference to measured short-interval rotations. Use
// neither the exercise nor an assumption that mean angular velocity is zero.
function bias(rows){
  const offsets=[0,0,0];
  const coarse=Solver.checkSource(rows).axes;
  if(!coarse.length)return offsets;
  const residuals=[];
  for(let i=1;i<rows.length;i++){
    const l=rows[i-1],r=rows[i],dt=(r.t-l.t)/1000;
    const q=product(conj(l.q),r.q);
    if(Math.abs(q[0])<.98 || dt>.05)continue;
    const scale=360*Math.sign(q[0])/(Math.PI*dt);
    residuals.push(midpoint(l.g,r.g).map((v,k)=>v-scale*q[k+1]));
  }
  if(residuals.length>=50)for(const axis of coarse){
    const k='XYZ'.indexOf(axis), limit=128*2000/32767;
    const mean=residuals.reduce((s,v)=>s+Math.max(-100,Math.min(100,v[k])),0)/residuals.length;
    offsets[k]=Math.max(-limit,Math.min(limit,mean));
  }
  return offsets;
}

// Exponential kernel on the attitude *difference*, in the world frame.
// Weight by local elapsed time so a sampling-rate transition does not bias
// the anchor. Use measurements on each side without padding the endpoints.
function smooth(rows,corrections,tau){
  const weighted=corrections.map((q,i)=>{
    const dt=(rows[i+1]??rows[i]).t-(rows[i-1]??rows[i]).t;
    return q.map(x=>x*dt);
  });
  const sums=weighted.map(q=>q.map(x=>-x));
  for(const dir of [1,-1]){
    let sum=[0,0,0,0];
    for(let i=dir===1?0:rows.length-1;i>=0&&i<rows.length;i+=dir){
      const prev=rows[i-dir];
      const decay=prev?Math.exp(-Math.abs(rows[i].t-prev.t)/tau):0;
      sum=sum.map((x,k)=>decay*x+weighted[i][k]);
      sums[i]=sums[i].map((x,k)=>x+sum[k]);
    }
  }
  return sums.map((q,i)=>unit(q,corrections[i]));
}

function correct(frames){
  if(!frames.length)return [];
  const clean=cleanGyro(Wrist.attitude(frames).clean);
  const off=bias(clean);
  const integrated=[],corrections=[];
  let q=clean[0].q;
  for(let i=0;i<clean.length;i++){
    const f=clean[i],l=clean[i-1];
    if(l){
      const dt=(f.t-l.t)/1000;
      if(!(dt>0) || dt>.100000001)throw Error('需要连续、按时间递增的采样块');
      const rate=midpoint(l.g,f.g).map((v,k)=>v-off[k]);
      q=unit(product(q,delta(rate,dt)));
    }
    integrated.push(q);
    const correction=product(f.q,conj(q));
    corrections.push(i&&dot(correction,corrections[i-1])<0?correction.map(x=>-x):correction);
  }
  // At about 0.5 Hz the symmetric kernel gives the module and gyro equal
  // weight in the small-angle limit. Slower changes follow the module.
  const anchor=smooth(clean,corrections,320);
  return clean.map((f,i)=>({...f,q:product(anchor[i],integrated[i])}));
}

function solve(frames){
  if(!frames.length)return [];
  const fused=correct(frames);
  const pre=R.prepare(fused,{gravitySource:'module'});
  return R.positions(pre,{xyHz:.22,zHz:.22,anchorSec:0}).points;
}
module.exports={solve,correct};
