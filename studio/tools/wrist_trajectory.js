'use strict';
const Wrist=require('../web/wrist_cycles');
const Period=require('./trajectory_period');
const median=Wrist.quantile;

// Freeze one set of windows for all four solutions. Use the recording-page
// peaks and the original vertical estimate, including the short recordings
// where the offline detector cannot establish a three-peak rhythm.
function windows(frames,base,events,periodMs){
  const P=periodMs||median(events.slice(1).map((e,i)=>e.peakMs-events[i].peakMs))||2000;
  function extreme(lo,hi,sign){
    let best=-1;
    for(let i=0;i<frames.length&&frames[i].t<=hi;i++){
      if(frames[i].t<lo)continue;
      if(best<0||sign*base[i][2]>sign*base[best][2])best=i;
    }
    return best;
  }
  const starts=events.map(e=>extreme(e.peakMs-.35*P,e.peakMs+.08*P,-e.sign));
  return events.map(({peakMs,sign},i)=>{
    const start=starts[i],limit=frames[starts[i+1]]?.t??frames.at(-1).t;
    const turn=extreme(Math.max(peakMs,frames[start]?.t??0),Math.min(limit,peakMs+.52*P),sign);
    if(start<0||turn<=start)return null;
    const end=extreme(frames[turn].t,Math.min(limit,peakMs+1.12*P),-sign);
    const h=sign*(base[turn][2]-base[start][2]);
    const out=frames[turn].t-frames[start].t>=180 && h>.045;
    const returned=out&&frames[end].t-frames[turn].t>=220 &&
      sign*(base[turn][2]-base[end][2])>=.7*h;
    return {start,turn,end,peakMs,out,returned};
  });
}

// The study and the saved-set viewer share the exact same windows and solver.
// Local indices refer only to this continuous run of accepted samples.
function* segments(raw,result,events){
  for(const b of result.blocks){
    const frames=b.points.map(p=>({...raw[p.frameNo-1],t:p.t-b.start}));
    const base=b.points.map(p=>p.p);
    const group=events.filter(e=>e.peakMs>=b.start&&e.peakMs<=b.points.at(-1).t);
    const local=group.map(e=>({...e,peakMs:e.peakMs-b.start}));
    const cuts=windows(frames,base,local,b.periodMs);
    const opts={periodMs:b.periodMs,reps:cuts.filter(r=>r?.out)};
    yield {b,frames,base,group,cuts,opts,estimate:Period.estimate(frames,opts)};
  }
}

// Same horizontal view as the four-way comparison. One angle and metric
// scale for the whole block, even when later repetitions get smaller.
function direction(base,cuts){
  let xx=0,xy=0,yy=0;
  for(const w of cuts){
    if(!w?.out)continue;
    for(let i=w.start;i<=w.turn;i++){
      const x=base[i][0]-base[w.start][0],y=base[i][1]-base[w.start][1];
      xx+=x*x;xy+=x*y;yy+=y*y;
    }
  }
  return Math.atan2(2*xy,xx-yy)/2;
}

function describe(points,{start,turn,end}){
  const span=Math.hypot(...points[turn].p.map((x,k)=>x-points[start].p[k]));
  const height=points[turn].z-points[start].z;
  const back=points[turn].z-points[end].z;
  const out=points[turn].t-points[start].t>=180&&Math.abs(height)>.045&&span>=.05;
  const returned=out&&back/height>=.7&&points[end].t-points[turn].t>=220;
  return {spanCm:+(span*100).toFixed(2),out,returned};
}

function build(raw,result,events){
  const points=[],methods=[],byPeak=new Map();
  for(const {b,base,cuts,group,estimate} of segments(raw,result,events)){
    const offset=points.length,angle=direction(base,cuts);
    const cos=Math.cos(angle),sin=Math.sin(angle);
    methods.push(estimate.method);
    estimate.points.forEach((p,i)=>{
      const {t,frameNo}=b.points[i];
      points.push({p,t,frameNo,x:cos*p[0]+sin*p[1],z:p[2]});
    });
    cuts.forEach((w,i)=>{
      if(w)byPeak.set(group[i].peakMs,{start:offset+w.start,turn:offset+w.turn,end:offset+w.end});
    });
  }
  const xyz=points.map(v=>v.p);
  function shape(w){
    const {spanCm,out,returned}=describe(points,w);
    const ratio=out?Wrist.measure(xyz,w.start,w.turn)?.ratio??null:null;
    const backRatio=returned?Wrist.measure(xyz,w.turn,w.end)?.ratio??null:null;
    return {...w,spanCm,returned,ratio,backRatio};
  }
  // Keep the two sets of timing evidence separate. A missing turn does not
  // invalidate a real-time effort and must not shift subsequent indices.
  const strokes=events.map(({peakMs,detectedMs,weak})=>{
    const w=byPeak.get(peakMs);
    return {peakMs,detectedMs,weak,...(w?shape(w):{start:null,turn:null,end:null,spanCm:null,
      returned:false,ratio:null,backRatio:null})};
  });
  const reps=result.reps.map(shape);
  const ratio=median(reps.flatMap(r=>[r.ratio,r.backRatio]).filter(Number.isFinite));
  return {points,strokes,reps,ratio,methods};
}
module.exports={windows,segments,build};
