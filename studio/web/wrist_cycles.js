'use strict';
// Offline wrist sets only. One event is one dominant effort, even when the
// recording stops before the entire return. No exercise or label arguments.
const Motion=require('./motion');
const R=require('./reconstruct');
const step=20, gapMs=100;
const clamp=(x,a,b)=>Math.max(a,Math.min(x,b));
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const sub=(a,b)=>a.map((x,k)=>x-b[k]);
function quantile(a,q=.5){
  if(!a.length)return null;
  const v=a.slice().sort((x,y)=>x-y),i=(v.length-1)*q,k=Math.floor(i);
  return v[k]+(i-k)*(v[Math.ceil(i)]-v[k]);
}
function grid(frames){
  // Normalize only the analysis time base. Preserve device times for export.
  const samples=frames.map(f=>Math.hypot(...f.a)-1);
  const g=[],duration=frames.at(-1).t;
  for(let i=0,j=0;i*step<duration;i++){
    const t=i*step;
    while(j+2<frames.length&&frames[j+1].t<t)j++;
    const u=(t-frames[j].t)/(frames[j+1].t-frames[j].t);
    g.push(samples[j]+u*(samples[j+1]-samples[j]));
  }
  // Centered Gaussian, sigma 100 ms. No delay in the saved event times.
  const w=Array.from({length:31},(_,i)=>Math.exp(-.5*((i-15)/5)**2));
  const total=w.reduce((s,v)=>s+v);
  return g.map((_,i)=>w.reduce((s,v,k)=>s+v*g[clamp(i+k-15,0,g.length-1)],0)/total);
}
function detect(x){
  // Unnormalised overlap penalizes spurious very long lags.
  const mean=x.reduce((s,v)=>s+v,0)/x.length;
  const y=x.map(v=>v-mean);
  const energy=dot(y,y);
  let period=0,corr=0;
  if(energy>0)for(let lag=45;lag<Math.min(180,y.length);lag++){
    let cross=0;
    for(let i=lag;i<y.length;i++)cross+=y[i]*y[i-lag];
    if(cross>corr*energy){corr=cross/energy;period=lag}
  }
  const result={corr,periodMs:period*step,events:[],polarity:0};
  if(corr<.2||Math.sqrt(energy/x.length)<.012)return result;
  // Pair the acceleration and braking pulses, and select the stronger order.
  // A negative pulse first is common on a pulldown. No wrist heading needed.
  const diff=x.map((v,i)=>v-x[Math.min(x.length-1,i+20)]);
  function candidates(sign){
    const s=diff.map(v=>sign*v),c=[];
    for(let i=1;i<s.length-1;i++){
      if(s[i]>.035&&s[i]>s[i-1]&&s[i]>=s[i+1])c.push({i,h:s[i]});
    }
    const kept=[],blocked=new Uint8Array(s.length),radius=Math.floor(.68*period);
    for(const p of c.sort((a,b)=>b.h-a.h)){
      if(blocked[p.i])continue;
      kept.push(p);
      blocked.fill(1,Math.max(0,p.i-radius),p.i+radius+1);
    }
    return {sign,list:kept.sort((a,b)=>a.i-b.i),score:quantile(kept.map(p=>p.h),.75)??0};
  }
  const up=candidates(1),dn=candidates(-1);
  const {sign,list} = up.score>=dn.score?up:dn;
  if(list.length<3)return result;
  const typical=quantile(list.map(p=>p.h));
  const consistent=i=>{
    const r=(list[i].i-list[i-1].i)/period;
    return r>=.74&&r<=1.25;
  };
  const strong=list.map(p=>p.h>=.58*typical),keep=strong.slice();
  const first=strong.indexOf(true);
  for(let k=first-1;k>=0&&consistent(k+1)&&list[k].h>.25*typical;k--)keep[k]=true;
  // Only reinstate measured weak peaks with supporting neighbours. Do not add
  // peaks at predicted timestamps or extrapolate into the trailing dismount.
  for(let k=first+1;k<list.length-1;k++){
    if(strong[k-1]&&strong[k+1]&&consistent(k)&&consistent(k+1)&&list[k].h>.20*typical)keep[k]=true;
  }
  // A sharp transition into or out of rest may have nearly the same peak
  // height as a repetition. Require supporting motion on the same scalar
  // channel. This band-limited integral is a proxy, not a distance in space.
  const proxy=R.positions({blocks:[{acc:[x],hz:1000/step,seconds:x.length*step/1000,
    indices:x.map((_,i)=>i)}]},{xyHz:.22,anchorSec:0}).points.map(v=>v[0]*sign);
  const spans=list.map(({i})=>Math.max(...proxy.slice(i,i+.52*period))-
    Math.min(...proxy.slice(Math.max(0,i-.35*period),i+.08*period)));
  const minSpan=.30*quantile(spans.filter((_,i)=>strong[i]));
  const events=list.flatMap(({i,h},k)=>keep[k]&&spans[k]>=minSpan?
    [{peak:i*step,strength:h,weak:!strong[k]}]:[]);
  if(events.length<3)return result;
  return {...result,events,polarity:sign};
}
function attitude(frames){
  const angle=(a,b)=>2*Math.acos(Math.min(1,Math.abs(dot(a,b))))*180/Math.PI;
  let spikes=0;
  // Ignore isolated bad attitudes when estimating gravity. Original frames
  // and the orientation-independent counting channel remain untouched.
  const clean=frames.map((f,i)=>{
    const l=frames[i-1],r=frames[i+1];
    if(!l||!r||r.t-l.t>100)return f;
    const small=Math.min(angle(l.q,f.q),angle(r.q,f.q));
    if(small<=10||angle(l.q,r.q)>=.8*small)return f;
    const w=(f.t-l.t)/(r.t-l.t),sign=dot(l.q,r.q)<0?-1:1;
    const v=l.q.map((x,k)=>(1-w)*x+sign*w*r.q[k]),m=Math.hypot(...v);
    spikes++;
    return {...f,q:v.map(x=>x/m)};
  });
  return {clean,spikes};
}
function measure(p,a,b){
  const d=sub(p[b],p[a]),d2=dot(d,d);
  if(d2<.05**2||a>=b)return null;
  let sum=0;
  const bend=[0,0,0];
  for(let i=a;i<=b;i++){
    const v=sub(p[i],p[a]),s=dot(v,d)/d2;
    const residual=v.map((x,k)=>x-d[k]*s);
    sum+=dot(residual,residual);
    residual.forEach((x,k)=>bend[k]+=x/(b-a+1));
  }
  return {bend,ratio:Math.sqrt(sum/(b-a+1)/d2)};
}
function axis(legs){
  // A single side-view axis per block, chosen from horizontal departures
  // from the chords. Never mirror individual strokes or impose a template.
  let xx=0,xy=0,yy=0;
  for(const {bend:[x,y]} of legs){xx+=x*x;xy+=x*y;yy+=y*y}
  const theta=Math.atan2(2*xy,xx-yy)/2;
  const dir=[Math.cos(theta),Math.sin(theta)];
  if(quantile(legs.map(l=>dot(dir,l.bend)))<0)return dir.map(v=>-v);
  return dir;
}
function block(frames,offset,start){
  const signal=frames.length>1?grid(frames):[];
  const {events,polarity,periodMs:P,corr}=signal.length?detect(signal):{events:[],polarity:0,periodMs:0,corr:0};
  const {clean,spikes}=attitude(frames);
  const pre=R.prepare(clean,{gravitySource:'module'});
  // Equal cutoffs in all directions. No stretching, endpoint closure or
  // exercise-specific constraints. Units are metres in the integration.
  const p=R.positions(pre,{xyHz:.22,zHz:.22,anchorSec:0}).points;
  const z=i=>polarity*p[i][2];
  function extreme(lo,hi,sign){
    let l=0,r=frames.length-1;
    while(l<r){
      const mid=(l+r)>>1;
      if(frames[mid].t<lo)l=mid+1;else r=mid;
    }
    let best=l;
    for(let i=l+1;i<frames.length&&frames[i].t<=hi;i++){
      if(sign*z(i)>sign*z(best))best=i;
    }
    return best;
  }
  const legs=[],reps=[];
  for(const e of events)e.a=extreme(e.peak-.35*P,e.peak+.08*P,-1);
  for(let k=0;k<events.length;k++){
    const {a,peak,strength,weak}=events[k];
    const next=events[k+1]?.a;
    const limit=next==null?frames.at(-1).t:frames[next].t;
    const b=extreme(Math.max(peak,frames[a].t),Math.min(limit,peak+.52*P),1);
    const c=extreme(frames[b].t,Math.min(limit,peak+1.12*P),-1);
    const height=z(b)-z(a),back=z(b)-z(c);
    const out=frames[b].t-frames[a].t>=180&&height>.045?measure(p,a,b):null;
    const returned=!!out&&back>=.7*height&&frames[c].t-frames[b].t>=220;
    const ret=returned?measure(p,b,c):null;
    if(out)legs.push(out);
    if(ret)legs.push(ret);
    reps.push({peakMs:peak+start,strength,weak,start:a+offset,turn:b+offset,end:c+offset,
      returned,ratio:out?.ratio??null,backRatio:ret?.ratio??null});
  }
  const dir=axis(legs);
  const points=p.map((v,i)=>({t:frames[i].t+start,x:dot(dir,v),z:v[2],p:v}));
  return {points,reps,periodMs:P,corr,polarity,spikes,signal,start};
}
function analyze(raw){
  // In a supported wrist lift an all-zero triad is suspect even with valid
  // transport CRC. Exclude it before both analyses. Never renumber the CSV.
  const blocks=[],valid=[],numbers=[];
  for(let i=0;i<raw.length;i++){
    if(i&&!(Motion.elapsed(raw[i],raw[i-1])>0))throw Error('样本时间必须递增');
    if(raw[i].a.every(v=>v===0))continue;
    valid.push(raw[i]);numbers.push(i+1);
  }
  for(let i=0;i<valid.length;){
    let j=i+1;
    while(j<valid.length&&Motion.elapsed(valid[j],valid[j-1])<=gapMs)j++;
    const frames=valid.slice(i,j).map(f=>({...f,t:Motion.elapsed(f,valid[i])}));
    blocks.push(block(frames,i,Motion.elapsed(valid[i],raw[0])));
    i=j;
  }
  const reps=blocks.flatMap(b=>b.reps),points=blocks.flatMap(b=>b.points);
  points.forEach((p,i)=>p.frameNo=numbers[i]);
  const ratio=quantile(reps.flatMap(r=>[r.ratio,r.backRatio]).filter(v=>v!=null));
  return {blocks,reps,points,count:reps.length,ratio,dropped:raw.length-valid.length};
}
module.exports={analyze,quantile,attitude,measure};
