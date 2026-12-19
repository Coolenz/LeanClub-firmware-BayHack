'use strict';
// Offline displacement in metres, one continuous block at a time. Times are
// in milliseconds; start and turn are zero-based indices within this block.
const R=require('../web/reconstruct');
const {attitude,quantile}=require('../web/wrist_cycles');

// Two acceleration lobes can look like two repetitions. Check whether
// the 3D displacement at the proposed lag actually repeats. Pair samples
// by time, including at a rate transition or a brief packet loss.
function agreement(frames,points,lag){
  if(!(lag>0)||frames.length<2)return 0;
  const mean=[0,1,2].map(k=>points.reduce((s,p)=>s+p[k],0)/points.length);
  let xx=0,xy=0,yy=0;
  for(let i=0,j=1;i<frames.length;i++){
    const t=frames[i].t+lag;
    while(j<frames.length&&frames[j].t<t)j++;
    if(j===frames.length)break;
    const u=(t-frames[j-1].t)/(frames[j].t-frames[j-1].t);
    for(let k=0;k<3;k++){
      const x=points[i][k]-mean[k];
      const y=points[j-1][k]*(1-u)+points[j][k]*u-mean[k];
      xx+=x*x;
      xy+=x*y;
      yy+=y*y;
    }
  }
  return xx*yy>0?xy/Math.sqrt(xx*yy):0;
}

function estimate(frames,{periodMs,reps=[],clean}={}){
  if(!frames.length)return {points:[],method:'fixed'};
  if(clean&&clean.length!==frames.length)throw Error('姿态帧数不匹配');
  const prepared=R.prepare(clean??attitude(frames).clean,{gravitySource:'module'});
  if(prepared.blocks.length!==1)throw Error('请按超过 100 ms 的缺口分段重建');
  const valid=reps.filter(({start,turn})=>frames[start]&&frames[turn]&&
    frames[turn].t-frames[start].t>=180);
  // Keep the original reconstruction for fragments with no reliable cadence.
  const rhythmic=periodMs>=900&&periodMs<=3600&&valid.length>=3;
  // At the estimated fundamental, the two-pass response retains ~97% of
  // the ideal double-integrator gain: 1 / (1 + 0.42^4).
  const cutoff=rhythmic?420/periodMs:.22;
  const {points}=R.positions(prepared,{xyHz:cutoff,zHz:cutoff,anchorSec:0});
  if(!rhythmic)return {points,method:'fixed'};
  // Negative or weak alignment is insufficient evidence for using the lag.
  if(agreement(frames,points,periodMs)<.2)
    return {points:R.positions(prepared,{xyHz:.22,zHz:.22,anchorSec:0}).points,method:'fixed'};

  // Successive starts and successive turns provide separate estimates of
  // the mean drift velocity over a cycle. Large displacements and changes of
  // cadence may reflect real motion, so reduce their influence smoothly.
  const delta=(i,j)=>points[j].map((x,k)=>x-points[i][k]);
  const span=quantile(valid.map(r=>Math.hypot(...delta(r.start,r.turn))));
  if(span<.05)return {points,method:'adaptive'};
  const observations=[];
  for(let i=1;i<valid.length;i++){
    for(const phase of ['start','turn']){
      const a=valid[i-1][phase],b=valid[i][phase];
      const dt=frames[b].t-frames[a].t;
      if(dt<.6*periodMs||dt>1.5*periodMs)continue;
      const d=delta(a,b);
      const weight=1/(1+((dt/periodMs-1)/.25)**2+(Math.hypot(...d)/(.45*span))**2);
      observations.push({time:frames[a].t+dt/2,weight,v:d.map(x=>x/dt)}); // m/ms
    }
  }
  if(!observations.length)return {points,method:'adaptive'};
  observations.sort((a,b)=>a.time-b.time);

  // Gaussian local regression with a zero-velocity prior. It decays to no
  // correction outside observed cycles. Integrate the smooth field once;
  // no sample is forced onto the preceding path or back to its origin.
  const sigma=.35*periodMs,drift=[0,0,0];
  let lo=0,previous;
  const corrected=points.map((p,i)=>{
    const t=frames[i].t;
    while(lo<observations.length&&observations[lo].time<t-4*sigma)lo++;
    let total=.45;
    const velocity=[0,0,0];
    for(let j=lo;j<observations.length&&observations[j].time<=t+4*sigma;j++){
      const {time,weight,v}=observations[j];
      const w=weight*Math.exp(-.5*((time-t)/sigma)**2);
      total+=w;
      for(let k=0;k<3;k++)velocity[k]+=w*v[k];
    }
    for(let k=0;k<3;k++){
      velocity[k]/=total;
      if(i)drift[k]+=.5*(velocity[k]+previous[k])*(t-frames[i-1].t);
    }
    previous=velocity;
    return p.map((x,k)=>x-drift[k]);
  });
  return {points:corrected,method:'period'};
}

function solve(frames,opts){return estimate(frames,opts).points}
module.exports={solve,agreement,estimate};
