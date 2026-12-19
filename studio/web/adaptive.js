// V5 uses V4 as its pilot trajectory. Sampling labels and ground truth are never inputs.
const LeanAdaptive=(()=>{
 const V4=typeof module==='undefined'?LeanReconstruct:require('./reconstruct');
 const settings=Object.freeze({minPeriod:1.4,maxPeriod:9.6,minCycles:2.8,minCorr:.62,maxOpposed:.10,
   xyMin:.10,xyMax:.23,zMin:.055,zMax:.12,xyRatio:.55,zRatio:.48,
   edgeCycles:.65,edgeCap:4,maxCorrection:.21,xyMinEnergy:.001,xyMinAgreement:.53});
 const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
 // Downsample the pilot by averaging at 10 Hz. Score temporal agreement in 3D.
 // A second peak of the autocorrelation must not be mistaken for the fundamental.
 function rhythm(block,points){
   const {indices,hz,seconds}=block;
   const n=Math.floor(seconds*10);
   if(seconds<settings.minPeriod*settings.minCycles)return {reason:'short'};
   const x=new Float64Array(n*3),count=new Uint32Array(n);
   for(let i=0;i<indices.length;i++){
     const j=Math.min(n-1,Math.floor(10*indices[i]/hz));
     count[j]++;
     for(let k=0;k<3;k++)x[3*j+k]+=points[i][k];
   }
   const sums=[0,0,0];
   for(let j=0;j<n;j++){
     if(!count[j])return {reason:'sparse'};
     for(let k=0;k<3;k++){
       x[3*j+k]/=count[j];sums[k]+=x[3*j+k];
     }
   }
   let energy=0;
   for(let i=0;i<x.length;i++){x[i]-=sums[i%3]/n;energy+=x[i]*x[i]}
   if(Math.sqrt(energy/n)<.033)return {reason:'weak'};
   function corr(lag,lo=0,hi=n-lag){
     let dot=0,u=0,v=0;
     for(let i=lo*3;i<hi*3;i++){
       const a=x[i],b=x[i+lag*3];
       dot+=a*b;u+=a*a;v+=b*b;
     }
     return dot/Math.sqrt(u*v+1e-18);
   }
   const end=Math.min(settings.maxPeriod*10, Math.floor(n/settings.minCycles));
   const c=Array.from({length:end+2},(_,i)=>corr(i));
   let best=0;
   for(let i=settings.minPeriod*10;i<=end;i++){
     if(c[i]<settings.minCorr||c[i]<c[i-1]||c[i]<c[i+1]||c[Math.round(i/2)]>-.12)continue;
     if(best&&c[i]<c[best]+.09)continue;
     // A short burst or a switch of tempo must not change the whole set.
     const mid=Math.floor((n-i)/2);
     if(Math.min(corr(i,0,mid),corr(i,mid))<.42)continue;
     best=i;
   }
   if(!best)return {reason:'irregular'};
   // A repeating section can dominate the whole correlation. Reject a global
   // tempo if adjacent local windows frequently move in opposite directions.
   let tested=0,opposed=0;
   for(let i=0;i+2*best<=n;i+=Math.ceil(best/2)){
     if(corr(best,i,i+best)<0)opposed++;
     tested++;
   }
   // A vertical rhythm alone is not evidence of a matching horizontal motion.
   let xyEnergy=0,dotXY=0;
   for(let i=0;i<3*(n-best);i++){
     if(i%3===2)continue;
     const a=x[i],b=x[i+3*best];
     xyEnergy+=(a*a+b*b)*.5;dotXY+=a*b;
   }
   const xyReliable=xyEnergy/(n-best)>settings.xyMinEnergy&&dotXY>settings.xyMinAgreement*xyEnergy;
   const conflict=opposed/tested;
   return conflict>settings.maxOpposed?{reason:'mixed',conflict}:
     {reason:'rhythm',period:best/10,correlation:c[best],conflict,xyReliable};
 }
 function diagnose(pre){
   return pre.blocks.map(block=>{
     const pilot=V4.positions({blocks:[block]});
     const method=pilot.methods[0];
     const info=method==='bidirectional'?rhythm(block,pilot.points):{reason:method};
     return {block,pilot,info};
   });
 }
 // Where both ends appear quiet, integrate Z from the near end with zero
 // initial velocity and match position and velocity to the interior estimate.
 // No closure constraint. Do not introduce this correction into X or Y.
 function correctEnds(points,block,period,cfg){
   if(!block.bounded)return false;
   const {indices,acc,hz,seconds}=block,x=acc[2],n=points.length;
   const duration=Math.min(.45*seconds,cfg.edgeCap,1+period*cfg.edgeCycles);
   for(const reverse of [false,true]){
     const at=i=>reverse?n-i-1:i;
     const tau=i=>reverse?indices.at(-1)-indices[at(i)]:indices[i];
     let j=1;
     while(j<n-2&&tau(j)<duration*hz)j++;
     const d=Math.min(6,j,n-1-j),p=i=>points[at(i)][2];
     const target=(p(j+d)-p(j-d))*hz/(tau(j+d)-tau(j-d));
     const len=Math.ceil(tau(j)),y=new Float64Array(len+1);
     let v=0;
     for(let i=1;i<=len;i++){
       const l=reverse?x.length-i:i;
       const next=v+(x[l]+x[l-1])/(2*hz);
       y[i]=y[i-1]+(v+next)/(2*hz);
       v=next;
     }
     const dv=(target-v)*tau(j)/(2*hz);
     const local=t=>{
       const k=Math.floor(t);
       return y[k]+((y[k+1]??y[k])-y[k])*(t-k)+dv*(t/tau(j))**2;
     };
     const shift=p(j)-local(tau(j));
     const corrections=Array.from({length:j},(_,i)=>shift+local(tau(i))-p(i));
     const scale=cfg.maxCorrection/Math.max(cfg.maxCorrection,...corrections.map(Math.abs));
     for(let i=0;i<j;i++)points[at(i)][2]+=scale*corrections[i];
   }
   const origin=points[0][2];
   for(const p of points)p[2]-=origin;
   return true;
 }
 function reconstruct(pre,analysis=diagnose(pre)){
   const config=settings;
   const points=[],methods=[],blocks=[];
   for(const {block,pilot,info} of analysis){
     const first=points.length;
     const floor=info.xyReliable?config.xyMin:V4.defaults.xyHz;
     const xyHz=info.period?clamp(config.xyRatio/info.period,floor,config.xyMax):V4.defaults.xyHz;
     const zHz=info.period?clamp(config.zRatio/info.period,config.zMin,config.zMax):V4.defaults.zHz;
     const result=info.period?V4.positions({blocks:[block]},{xyHz,zHz}):pilot;
     const edgeZ=!!info.period&&correctEnds(result.points,block,info.period,config);
     const offset=points.at(-1)??[0,0,0];
     for(const p of result.points)points.push(first?p.map((v,k)=>v+offset[k]):p);
     for(const m of result.methods)methods.push(info.period?'adaptive':m);
     const filtered=['adaptive','bidirectional'].includes(methods[first]);
     blocks.push({first,last:points.length-1,startMs:pre.rows[first].t,endMs:pre.rows[points.length-1].t,
       ...info,edgeZ,xyHz:filtered?xyHz:null,zHz:filtered?zHz:null});
   }
   return {points,methods,blocks};
 }
 const {checkSource}=typeof module==='undefined'?LeanSolver:require('./solver');
 function solve(frames){
   const checks=[];
   const pre=V4.prepare(frames,{selectGravity:chunk=>{
     const check=checkSource(chunk);
     checks.push(check);
     return check.gravitySource;
   }});
   const result=reconstruct(pre);
   result.blocks.forEach((b,i)=>b.sensorCheck=checks[i]);
   const gravitySource=checks.every(c=>c.gravitySource===checks[0].gravitySource)?checks[0].gravitySource:'mixed';
   const out=V4.finish(pre,result,{revision:5,method:'adaptive',gravitySource,settings,blocks:result.blocks});
   // Cutoffs are specific to contiguous blocks, not the V4 pilot defaults.
   delete out.params.xyHz;delete out.params.zHz;
   return out;
 }
 return {solve,diagnose,reconstruct,settings,checkSource};
})();
if(typeof module!=='undefined')module.exports=LeanAdaptive;
