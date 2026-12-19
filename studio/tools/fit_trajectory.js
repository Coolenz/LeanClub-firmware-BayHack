'use strict';
const fs=require('node:fs'),z=require('node:zlib'),path=require('node:path');
const {root}=require('./simulate_imu'),M=require('../web/motion'),S=require('../web/solver'),R=require('../web/reconstruct');
const read=(id,key)=>JSON.parse(z.gunzipSync(fs.readFileSync(path.join(root,key,id+'.json.gz'))));
const q=(vs,p=.5)=>{const a=vs.slice().sort((a,b)=>a-b),u=(a.length-1)*p,i=Math.floor(u);return a[i]+(u-i)*((a[i+1]??a[i])-a[i])};
function score(points,truth){
 const n=truth.length;
 if(n!==points.length)throw Error('different sample count');
 const sum=[0,0,0],ss=[0,0,0],min=[Infinity,Infinity,Infinity],max=min.map(x=>-x),lo=min.slice(),hi=max.slice(),start=[0,0,0];
 let initial=0,end=0;
 for(let i=0;i<n;i++){
   for(let k=0;k<3;k++){
     const x=points[i][k],y=truth[i][k+1],e=x-y;
     if(i===0)start[k]=e;
     initial+=(e-start[k])**2;
     if(i===n-1)end+=(e-start[k])**2;
     sum[k]+=e;ss[k]+=e*e;
     min[k]=Math.min(min[k],x);max[k]=Math.max(max[k],x);
     lo[k]=Math.min(lo[k],y);hi[k]=Math.max(hi[k],y);
   }
 }
 const [x,y,z]=ss.map((v,i)=>100*Math.sqrt(Math.max(0,v/n-(sum[i]/n)**2)));
 const span=min.map((v,k)=>100*Math.abs(max[k]-v-hi[k]+lo[k]));
 if(!Number.isFinite(x+y+z))throw Error('non-finite result');
 return {shape:Math.hypot(x,y,z),initial:100*Math.sqrt(initial/n),end:100*Math.sqrt(end),x,y,z,spanY:span[1],spanZ:span[2]};
}
function summarize(rows,alg){
 const values=key=>rows.map(r=>r[alg][key]);
 return Object.fromEntries(['shape','initial','end','x','y','z','spanY','spanZ'].flatMap(k=>{
   const v=values(k);return [[k,q(v)],[k+'90',q(v,.9)]];
 }));
}
function run(split){
 if(!['train','validation','test'].includes(split))throw Error('Use train, validation or test');
 const index=JSON.parse(fs.readFileSync(path.join(root,'index.json'))),scores=[];
 const grid=split==='train'?[.045,.055,.065,.075,.085,.1,.12,.15,.18,.22]:[];
 const configs={fit:R.defaults,plain:{xyHz:.1,zHz:.1,anchorSec:0}};
 for(const f of grid)for(const anchorSec of [0,7])configs[f+'/'+anchorSec]={xyHz:f,zHz:f,anchorSec};
 for(const meta of index.filter(r=>r.split===split)){
   const input=M.validate(read(meta.id,'raw')),v3=S.solve(input),ready=R.prepare(input);
   const truth=read(meta.id,'truth');
   if(input.some((f,i)=>f.us!==truth[i][0]))throw Error('timestamp mismatch');
   const row={...meta,v3:score(v3.frames.map(f=>f.p),truth)};
   for(const [k,params] of Object.entries(configs)){
     if(k.endsWith('/7')&&(!ready.blocks[0].bounded||ready.blocks[0].seconds>7)){
       row[k]=row[k.slice(0,-1)+'0'];continue;
     }
     const result=R.positions(ready,params);
     row[k]=score(result.points,truth);
     if(k==='fit')row.method=result.methods[0];
   }
   scores.push(row);
 }
 const overall={};
 for(const alg of ['v3',...Object.keys(configs)]){
   const m=summarize(scores,alg);overall[alg]=m;
   console.log(alg,...['shape','shape90','initial','end','x','y','z','spanZ','spanY'].map(k=>m[k].toFixed(2)));
 }
 for(const mode of new Set(scores.map(x=>x.mode))){
   const rs=scores.filter(x=>x.mode===mode),a=summarize(rs,'v3'),b=summarize(rs,'fit');
   console.log(mode,rs.filter(r=>r.method==='endVelocity').length,...[a.shape,b.shape,a.end,b.end,a.spanZ,b.spanZ,a.spanY,b.spanY].map(v=>v.toFixed(2)));
 }
 fs.writeFileSync(path.join(root,split+'.json'),JSON.stringify({params:R.defaults,configs,overall,scores}));
}
if(require.main===module)run(process.argv[2]);
module.exports={score,summarize,read,q};
