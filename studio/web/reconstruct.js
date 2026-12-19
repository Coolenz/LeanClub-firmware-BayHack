// Offline reconstruction, after Fusion. Only uses the measured frames, never position labels.
const LeanReconstruct=(()=>{
 const S=typeof module==='undefined'?LeanSolver:require('./solver');
 const M=typeof module==='undefined'?Motion:require('./motion');
 const defaults={revision:4,method:'bidirectional',xyHz:.12,zHz:.085,anchorSec:7};
 const axes=f=>[f(0),f(1),f(2)], mag=x=>Math.hypot(...x);
 const sub=(a,b)=>axes(j=>a[j]-b[j]);
 const lerp=(a,b,t)=>a+(b-a)*t;
 const avg=(a,i,j)=>{let s=0;for(let k=i;k<j;k++)s+=a[k];return s/(j-i)};
 // A pair of band-limited integrators. H(s)=s/(s²+sqrt(2)*wc*s+wc²).
 // Reversing time in the second pass requires the minus sign. Zero-pad the
 // velocity decay to prevent a forced zero displacement at the right boundary.
 function twice(x,hz,fc){
   const k=2*hz,w=k*Math.tan(Math.PI*fc/hz),d=k*k+Math.SQRT2*w*k+w*w;
   const a=2*(k*k-w*w)/d,b=-(k*k-Math.SQRT2*k*w+w*w)/d,c=k/d;
   const v=new Float64Array(x.length+Math.ceil(2*hz/fc));
   for(let i=0;i<v.length;i++)v[i]=a*(v[i-1]??0)+b*(v[i-2]??0)+c*((x[i]??0)-(x[i-2]??0));
   const p=new Float64Array(x.length);
   let p1=0,p2=0;
   for(let i=v.length-1;i>=0;i--){
     const y=a*p1+b*p2-c*(v[i]-(v[i+2]??0));
     if(i<p.length)p[i]=y;
     p2=p1;p1=y;
   }
   return p;
 }
 // Short, isolated rest-to-rest transfers: correct terminal velocity only.
 function anchored(x,hz){
   const v=new Float64Array(x.length),p=new Float64Array(x.length);
   for(let i=1;i<x.length;i++)v[i]=v[i-1]+(x[i]+x[i-1])/(2*hz);
   const d=v.at(-1)/(x.length-1);
   for(let i=1;i<x.length;i++)p[i]=p[i-1]+(v[i]+v[i-1]-(2*i-1)*d)/(2*hz);
   return p;
 }
 function prepare(frames,{gravitySource='fusion',selectGravity}={}){
   if(!['module','fusion'].includes(gravitySource))throw Error('未知重力参考源');
   if(!frames.length)throw Error('没有可重建的采样');
   for(let i=1;i<frames.length;i++){
     const dt=M.elapsed(frames[i],frames[i-1]);
     if(!(dt>0)||dt>2147483647)throw Error('采样时间未递增');
   }
   const repaired=new Uint8Array(frames.length);
   const filtered=frames.map((f,i)=>{
     if(!i||i+1===frames.length)return f;
     const l=frames[i-1],r=frames[i+1],dt=M.elapsed(r,l);
     if(dt>65)return f;
     const t=M.elapsed(f,l)/dt;
     const fix=(key,threshold)=>{
       const y=axes(j=>lerp(l[key][j],r[key][j],t));
       if(mag(sub(f[key],y))>threshold+1.8*mag(sub(l[key],r[key]))){repaired[i]=1;return y}
       return f[key];
     };
     const a=fix('a',.065),g=fix('g',10);
     return repaired[i]?{...f,a,g}:f;
   });
   const rows=S.solve(filtered,{monitor:false}).frames, chunks=[];
   let source=gravitySource;
   for(let i=0;i<rows.length;i++){
     const f=rows[i];
     if(!i||f.quality.cut){
       chunks.push([]);
       if(selectGravity){
         let end=i+1;
         while(end<rows.length&&!rows[end].quality.cut)end++;
         source=selectGravity(frames.slice(i,end));
         if(!['module','fusion'].includes(source))throw Error('未知重力参考源');
       }
     }
     // Recover pre-ZUPT signal. A period of near-zero acceleration can be a cruise.
     // A/B comparison: same spike repair, timestamps, boundaries and integration.
     // Keep qFusion available as a diagnostic, never relabel device data as Fusion.
     let attitude=f.qFusion;
     if(source==='module'){
       const length=mag(f.q);
       if(!Number.isFinite(length)||Math.abs(length-1)>.02)throw Error('模块四元数无效');
       attitude=f.q.map(x=>x/length);
     }
     const acc=M.rotate(attitude,f.a).map((x,j)=>(x-(j===2?1:0))*S.params.gravity);
     chunks.at(-1).push({t:f.t,acc,spin:mag(f.g),a:f.a});
     rows[i]={...f,a:frames[i].a,g:frames[i].g,linearAcc:acc,
       quality:{...f.quality,gravitySource:source,spike:f.quality.spike||!!repaired[i],repaired:!!repaired[i]}};
   }
   return {rows,blocks:chunks.map(grid)};
 }
 // Entire contiguous capture only. A quiet interval inside a lift is NOT a stop.
 // Below the sensor noise floor, constant speed cannot be distinguished from rest.
 function belowNoise(chunk){
   if(chunk.some(f=>f.spin>2))return false;
   const low=axes(()=>Infinity),high=axes(()=>-Infinity),sum=[0,0,0];
   let first=0,count=0;
   for(let i=0;i<chunk.length;i++){
     for(let k=0;k<3;k++)sum[k]+=chunk[i].a[k];
     while(chunk[i].t-chunk[first].t>350){
       for(let k=0;k<3;k++)sum[k]-=chunk[first].a[k];
       first++;
     }
     if(chunk[i].t-chunk[first].t<300)continue;
     count++;
     for(let k=0;k<3;k++){
       const v=sum[k]/(i-first+1);
       low[k]=Math.min(low[k],v);high[k]=Math.max(high[k],v);
       if(high[k]-low[k]>.009)return false;
     }
   }
   return count>=10;
 }
 function grid(chunk){
   const start=chunk[0].t,seconds=(chunk.at(-1).t-start)/1000;
   const n=Math.max(2,Math.round(seconds*100)+1),hz=seconds?(n-1)/seconds:100;
   const acc=axes(()=>new Float64Array(n)),spin=new Float64Array(n);
   let j=0;
   for(let i=0;i<n;i++){
     const t=start+i*1000/hz;
     while(j+2<chunk.length&&chunk[j+1].t<t)j++;
     const l=chunk[j],r=chunk[j+1]||l,u=(t-l.t)/(r.t-l.t||1);
     for(let k=0;k<3;k++)acc[k][i]=lerp(l.acc[k],r.acc[k],u);
     spin[i]=lerp(l.spin,r.spin,u);
   }
   const width=Math.min(Math.floor(n/2),Math.round(.55*hz));
   function edge(i){
     if(width<35)return null;
     const mean=acc.map(x=>avg(x,i,i+width));
     if(mag(mean)>.22)return null;
     let variance=0;
     for(let h=i;h<i+width;h++){
       if(spin[h]>2)return null;
       for(let k=0;k<3;k++)variance+=(acc[k][h]-mean[k])**2;
     }
     return variance/width<.075**2?mean:null;
   }
   const left=edge(0),right=edge(n-width);
   for(let k=0;k<3;k++){
     const x=acc[k],dc=avg(x,0,n);
     for(let i=0;i<n;i++)x[i]-=lerp(left?.[k]??dc,right?.[k]??dc,i/(n-1));
   }
   return {seconds,acc,hz,quiet:belowNoise(chunk),bounded:!!(left&&right),indices:chunk.map(r=>(r.t-start)*hz/1000)};
 }
 function positions(pre,options={}){
   const cfg={...defaults,...options};
   if(![cfg.xyHz,cfg.zHz].every(x=>Number.isFinite(x)&&x>=.03&&x<=1))throw Error('截止频率超出范围');
   const points=[],methods=[];
   for(const {seconds,acc,hz,quiet,bounded,indices} of pre.blocks){
     const short=seconds<1, anchor=bounded&&seconds<=cfg.anchorSec&&!short;
     const result=acc.map((x,j)=>short||quiet?new Float64Array(x.length):
        anchor?anchored(x,hz):twice(x,hz,j===2?cfg.zHz:cfg.xyHz));
     const offset=points.at(-1)||[0,0,0];
     for(const t of indices){
       const h=Math.min(Math.floor(t),result[0].length-2);
       points.push(result.map((x,j)=>offset[j]+lerp(x[h],x[h+1],t-h)-x[0]));
       methods.push(short?'insufficient':quiet?'belowNoise':anchor?'endVelocity':'bidirectional');
     }
   }
   return {points,methods};
 }
 function solve(frames,options={}){
   const pre=prepare(frames,options);
   return finish(pre,positions(pre,options),options);
 }
 function finish(pre,{points,methods},options={},heading){
   const angle=heading??S.heading(points.filter((_,i)=>pre.rows[i].t<=4000))??S.heading(points)??0;
   const out=pre.rows.map((f,i)=>{
     const l=!i||f.quality.cut?i:i-1,r=i+1===points.length||pre.rows[i+1].quality.cut?i:i+1;
     const velocity=sub(points[r],points[l]).map(v=>1000*v/(pre.rows[r].t-pre.rows[l].t||1));
     return {...f,p:points[i],plane:S.project(points[i],angle),velocity,
        quality:{...f.quality,reconstruction:methods[i]}};
   });
   const {engine,gravity,gapMs}=S.params;
   return {frames:out,angle,params:{engine,gravity,gapMs,resampleHz:100,gravitySource:pre.rows[0].quality.gravitySource,...defaults,...options}};
 }
 return {prepare,positions,solve,defaults,finish};
})();
if(typeof module!=='undefined')module.exports=LeanReconstruct;
