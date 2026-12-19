'use strict';
const fs=require('node:fs'),Motion=require('../web/motion'),Solver=require('../web/solver');
const load=file=>JSON.parse(fs.readFileSync(file||0,'utf8').replace(/^\uFEFF/,''));
const data=load(process.argv[2]==='-'?0:process.argv[2]);
const frames=Motion.validate(data);
const moduleGravity=process.argv.includes('--module-gravity');
const v5=process.argv.includes('--v5');
const curl=process.argv.includes('--curl');
const liftOptions=[8,15,25,35].includes(data.liftMinCm)?{minCm:data.liftMinCm}:{};
if((curl||v5)&&(moduleGravity||process.argv.includes('--offline')||(curl&&v5)))
 throw Error('请单独使用 --curl、--v5 或 V4 选项');
const result=curl?require('../web/curl').solve(frames,liftOptions):v5?require('../web/adaptive').solve(frames):moduleGravity||process.argv.includes('--offline')
  ?require('../web/reconstruct').solve(frames,{gravitySource:moduleGravity?'module':'fusion'})
  :Solver.solve(frames);
const output=Solver.exportData(result.frames,data.mount||'equipment',result.angle);
output.repetitions=require('../web/repetitions').analyze(result.frames,liftOptions);
output.name=data.name;output.simulated=data.simulated;
if(result.params)output.params=result.params;
if(v5||curl){
 const H=require('../web/height');
 const range=process.argv.find(a=>a.startsWith('--range='))?.slice(8);
 const ref=process.argv.find(a=>a.startsWith('--reference='))?.slice(12);
 const times=range?.split(',').map(x=>1000*Number(x));
 if(times&&(times.length!==2||!times.every(Number.isFinite)))throw Error('选区示例 --range=1.5,7.8');
 output.height=H.profile(result.frames,{mount:output.mount,startMs:times?.[0],endMs:times?.[1],curlAngle:result.params.curl?.angle});
 if(ref){
   const doc=load(ref);
   if(!doc.height?.valid||doc.params?.revision!==result.params.revision)throw Error('请使用同一算法的有效高度曲线作为参考');
   output.reference={name:doc.name,height:doc.height};
   output.delta=H.compare(output.height,doc.height);
 }
}
if(process.argv[3]&&!process.argv[3].startsWith('--'))fs.writeFileSync(process.argv[3],JSON.stringify(output),{flag:'wx'});
else process.stdout.write(JSON.stringify(output));
