// Offline side view. A repeatable bend defines "forward", not an absolute heading.
const LeanCurl=(()=>{
 const A=typeof module==='undefined'?LeanAdaptive:require('./adaptive');
 const Rep=typeof module==='undefined'?LeanRepetitions:require('./repetitions');
 const R=typeof module==='undefined'?LeanReconstruct:require('./reconstruct');
 const settings=Object.freeze({minBend:.03,maxReturnError:.2,minAgreement:.75,
   maxDriftFraction:.5,correctionFraction:.75,maxCorrection:.08});
 function candidate(rows,cycle,index){
   const i=index.get(cycle.startMs),j=index.get(cycle.turnMs),k=index.get(cycle.endMs);
   if(!(i<j&&j<k)||cycle.durationMs<900||cycle.durationMs>12000)return null;
   const start=rows[i].p,turn=rows[j].p,end=rows[k].p;
   const dz=turn[2]-start[2],height=Math.abs(dz);
   if(height<.08||Math.abs(end[2]-start[2])>settings.maxReturnError*height)return null;
   const drift=[end[0]-start[0],end[1]-start[1]];
   if(Math.hypot(...drift)>height*settings.maxDriftFraction)return null;
   // Compare the mid-height of each leg to its own endpoint chord. This
   // discriminates a curved lift from a straight, inclined one.
   function middle(a,b){
     const lo=rows[a].p,hi=rows[b].p,v=[0,0];
     let count=0;
     for(let h=a;h<=b;h++){
       const p=rows[h].p,t=(p[2]-lo[2])/(hi[2]-lo[2]);
       if(t<.32||t>.68)continue;
       for(let d=0;d<2;d++)v[d]+=p[d]-lo[d]-t*(hi[d]-lo[d]);
       count++;
     }
     return count>=3?v.map(x=>x/count):null;
   }
   const a=middle(i,j),b=middle(j,k);
   if(!a||!b||a[0]*b[0]+a[1]*b[1]<=0)return null;
   const bend=a.map((x,d)=>(x+b[d])/2),length=Math.hypot(...bend);
   if(length<settings.minBend)return null;
   return {i,k,drift,unit:bend.map(x=>x/length)};
 }
 function adjust(base,options={}){
   const {frames,params}=base,points=frames.map(f=>f.p.slice());
   const minCm=options.minCm??Rep.defaults.minCm;
   const cycles=Rep.analyze(frames,{minCm}).cycles;
   const index=new Map(frames.map((f,i)=>[f.t,i]));
   const offset=[0,0],directions=[],corrections=[];
   let next=0;
   for(const block of params.blocks){
     const list=[];
     while(next<cycles.length&&cycles[next].endMs<=block.endMs){
       const cycle=cycles[next++];
       if(cycle.startMs<block.startMs||block.sensorCheck?.reason==='unconfirmedAttitude')continue;
       const item=candidate(frames,cycle,index);
       if(item)list.push(item);
     }
     const sum=list.reduce((s,c)=>s.map((x,k)=>x+c.unit[k]),[0,0]);
     const norm=Math.hypot(...sum);
     const ok=list.length>=2&&norm>=settings.minAgreement*list.length;
     const good=ok?list.filter(c=>c.unit[0]*sum[0]+c.unit[1]*sum[1]>=.6*norm):[];
     let pos=block.first;
     // Carry the correction as a constant between accepted movements.
     // The original height, gap boundaries and inter-cycle motion survive.
     function apply(end,slope){
       for(;pos<=end;pos++){
         const u=slope?(frames[pos].t-slope.startMs)/(slope.endMs-slope.startMs):0;
         for(let d=0;d<2;d++)points[pos][d]-=offset[d]+(slope?u*slope.delta[d]:0);
       }
     }
     if(good.length>=2)for(const {i,k,drift,unit} of good){
       directions.push(unit);
       const factor=Math.min(settings.correctionFraction,settings.maxCorrection/(Math.hypot(...drift)||1e-9));
       const slope={startMs:frames[i].t,endMs:frames[k].t,delta:drift.map(x=>x*factor)};
       corrections.push(slope);
       apply(i-1,null);apply(k,slope);
       for(let d=0;d<2;d++)offset[d]+=slope.delta[d];
     }
     apply(block.last,null);
   }
   const v=directions.reduce((s,c)=>s.map((x,k)=>x+c[k]),[0,0]);
   const reliable=directions.length>=2&&Math.hypot(...v)>=settings.minAgreement*directions.length;
   const curl={minCm,detected:cycles.length,settings,reliable,corrections:reliable?corrections:[]};
   const meta={...params,method:'curl',revision:6,curl};
   if(!reliable)return {...base,params:meta};
   const methods=frames.map(f=>f.quality.reconstruction);
   curl.angle=Math.atan2(v[1],v[0]);
   const result=R.finish({rows:frames},{points,methods},meta,curl.angle);
   result.params=meta;
   return result;
 }
 function solve(frames,options){return adjust(A.solve(frames),options)}
 return {solve,adjust,settings};
})();
if(typeof module!=='undefined')module.exports=LeanCurl;
