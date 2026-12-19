// Geometry only. All positions, offsets, and velocities are SI. Relative height h is in [0,1].
const LeanHeight=(()=>{
 const M=typeof module==='undefined'?Motion:require('./motion');
 function quantile(a,p=.5){
   if(!a.length)return null;
   const sorted=a.slice().sort((x,y)=>x-y);
   const u=(sorted.length-1)*p,i=Math.floor(u);
   return sorted[i]+(u-i)*((sorted[i+1]??sorted[i])-sorted[i]);
 }
 const median=(rows,key)=>quantile(rows.map(r=>r[key]));
 const part=(rows,phase)=>phase==='all'?rows:rows.filter(r=>r.phase===phase);
 const phases=['all','up','down'];
 const axes=['x','y','vz','speed'];
 function tiltGap(f){
   if(!f.q||!f.qFusion)return null;
   const a=M.rotate(f.q,[0,0,1],true),b=M.rotate(f.qFusion,[0,0,1],true);
   const dot=a.reduce((v,x,i)=>v+x*b[i],0)/(Math.hypot(...a)*Math.hypot(...b));
   return Math.acos(Math.min(1,Math.max(-1,dot)))*180/Math.PI;
 }
 function profile(frames,{startMs=0,endMs=frames.at(-1)?.t,mount='equipment',curlAngle}={}){
   const no=reason=>({valid:false,reason,startMs,endMs,mount});
   if(!frames.length||!Number.isFinite(startMs)||!Number.isFinite(endMs)||startMs<0||
     endMs<=startMs||endMs>frames.at(-1).t+.01)return no('range');
   const a=frames.filter(f=>f.t>=startMs&&f.t<=endMs);
   if(a.length<15||a.at(-1).t-a[0].t<400)return no('short');
   if(a.some((f,i)=>i&&(f.quality?.cut||f.t-a[i-1].t>100||f.t<=a[i-1].t)))return no('gap');
   if(a.some(f=>f.p?.length!==3||!f.p.every(Number.isFinite)))return no('invalid');
   const zs=a.map(f=>f.p[2]),low=quantile(zs,.05),high=quantile(zs,.95),range=high-low;
   if(range<.08)return no('height');
   const samples=[];
   let l=0,r=0;
   for(let i=0;i<a.length;i++){
     const f=a[i];
     while(l<i&&a[l].t<f.t-90)l++;
     while(r+1<a.length&&a[r+1].t<=f.t+90)r++;
     const dt=(a[r].t-a[l].t)/1000;
     const vel=dt>0?a[r].p.map((x,j)=>(x-a[l].p[j])/dt):f.velocity??[0,0,0];
     const vz=vel[2],eps=Math.max(.012,.04*range);
     samples.push({h:(f.p[2]-low)/range,a:f.p[0],b:f.p[1],vz,speed:Math.hypot(...vel),
       phase:vz>eps?'up':vz< -eps?'down':'hold'});
   }
   const bottom=samples.filter(s=>s.h<=.1),top=samples.filter(s=>s.h>=.9);
   const center=rows=>[median(rows,'a'),median(rows,'b')];
   const [x0,y0]=center(bottom),[x1,y1]=center(top),dx=x1-x0,dy=y1-y0,span=Math.hypot(dx,dy);
   const spread=(rows,x,y)=>quantile(rows.map(v=>Math.hypot(v.a-x,v.b-y)));
   const scatter=Math.max(spread(bottom,x0,y0),spread(top,x1,y1));
   const curl=Number.isFinite(curlAngle);
   const stable=curl||(span>=.03&&span>=1.5*scatter);
   const angle=curl?curlAngle:stable?Math.atan2(dy,dx):null;
   const c=Math.cos(angle),sine=Math.sin(angle);
   for(const s of samples){
     const x=s.a-x0,y=s.b-y0;
     s.x=stable?x*c+y*sine:null;
     s.y=stable?y*c-x*sine:null;
   }
   const curves={};
   for(const phase of phases){
     const rows=part(samples,phase);
     const bins=Array.from({length:21},(_,i)=>({h:i/20,rows:[]}));
     for(const s of rows)bins[Math.min(20,Math.max(0,Math.round(s.h*20)))].rows.push(s);
     const mid=rows.filter(s=>s.h>=.4&&s.h<=.6);
     curves[phase]={count:rows.length,bend:stable&&mid.length>=3?median(mid,'y'):null,
       bins:bins.map(({h,rows})=>{
         const bin={h,n:rows.length};
         for(const key of axes)bin[key]=rows.length&&(!['x','y'].includes(key)||stable)?median(rows,key):null;
         return bin;
       })};
   }
   const gaps=a.map(tiltGap).filter(Number.isFinite);
   return {valid:true,reason:stable?'ok':span<.03?'direction':'scatter',mount,startMs:a[0].t,endMs:a.at(-1).t,
     low,high,range,span,scatter,angle,axisSource:curl?'curl':'endpoints',tiltP90:quantile(gaps,.90),curves};
 }
 function compare(current,reference){
   if(!current?.valid||!reference?.valid)return null;
   if(current.mount!==reference.mount)return {valid:false,reason:'mount'};
   if((current.axisSource??'endpoints')!==(reference.axisSource??'endpoints'))return {valid:false,reason:'axis'};
   const diff=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?a-b:null;
   const curves={};
   for(const p of phases){
     const u=current.curves[p],v=reference.curves[p];
     curves[p]={bend:diff(u.bend,v.bend),bins:u.bins.map((bin,i)=>{
       const delta={h:bin.h};
       for(const key of axes)delta[key]=diff(bin[key],v.bins[i][key]);
       return delta;
     })};
   }
   return {valid:true,range:current.range-reference.range,curves};
 }
 return {profile,compare};
})();
if(typeof module!=='undefined')module.exports=LeanHeight;
