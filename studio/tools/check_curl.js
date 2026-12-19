'use strict';
// Evaluate after inference only. No labels, motion periods or gravity directions
// from the simulator are passed to any solver.
const {configs,simulate}=require('./simulate_imu');
const A=require('../web/adaptive'),C=require('../web/curl');
function median(x){
 const v=x.slice().sort((a,b)=>a-b);
 return (v[(v.length-1)>>1]+v[v.length>>1])/2;
}
function score(frames,truth,i,j,key,sign){
 let xx=0,zz=0,s=0;
 const n=j+1-i;
 for(let k=i;k<=j;k++){
   if(frames[k].us!==truth[k][0])throw Error('timestamp mismatch');
   const dx=sign*frames[k][key][0]-truth[k][1],dz=frames[k][key][2]-truth[k][3];
   xx+=dx;zz+=dz;s+=dx*dx+dz*dz;
 }
 return 100*Math.sqrt(Math.max(0,s/n-(xx*xx+zz*zz)/(n*n)));
}
const results=[],split=process.argv[2]||'test';
if(!['train','validation','test'].includes(split))throw Error('unknown split');
for(const cfg of configs().filter(x=>x.mode==='curl'&&x.split===split)){
 const {raw,truth}=simulate(cfg),v5=A.solve(raw.frames),v6=C.adjust(v5);
 const rows=[];
 let start=null,up=false;
 for(let i=0;i<truth.length;i++){
   if(truth[i][3]>.12)up=true;
   if(truth[i][3]>.002)continue;
   if(up&&start!=null){
     const metrics=out=>{
       const error=(key,sign)=>score(out.frames,truth,start,i,key,sign);
       // A backward automatic view is a separate issue from the path shape.
       return {fixed:error('p',1),view:Math.min(error('plane',1),error('plane',-1))};
     };
     rows.push({v5:metrics(v5),v6:metrics(v6)});
   }
   up=false;start=i;
 }
 results.push({id:cfg.id,accepted:v6.params.curl.corrections.length,rows});
}
const all=results.flatMap(r=>r.rows);
console.log(split,results.length,'recordings,',results.filter(r=>r.accepted).length,'accepted,',all.length,'complete simulated cycles');
for(const key of ['fixed','view']){
 console.log(key,'V5 / V6 median cycle RMSE (cm)',...['v5','v6'].map(v=>median(all.map(r=>r[v][key])).toFixed(3)),
  'improved',all.filter(r=>r.v5[key]>r.v6[key]+1e-6).length,'worse',all.filter(r=>r.v5[key]<r.v6[key]-1e-6).length);
}
