'use strict';
// Re-run with node tools/export_capture.js recordings/<session> to regenerate exports.
const fs=require('node:fs'), path=require('node:path');
const Motion=require('../web/motion.js');
const dir=path.resolve(process.argv[2]);
const read=f=>fs.readFileSync(path.join(dir,f),'utf8');
const save=(f,data)=>fs.writeFileSync(path.join(dir,f),data);
const meta=JSON.parse(read('session.json'));
const tracker=new Motion.Tracker(), frames=[], intervals=[];
let prev,missing=0,duplicates=0,discontinuities=0,readyAt=null;
for(const line of read('frames.txt').trim().split(/\r?\n/)){
  if(!line.startsWith('M ')) throw Error('Unrecognized sample');
  const f=Motion.decode(line.slice(2));
  if(!f) throw Error('Invalid motion sample at '+frames.length);
  if(prev){
    const step=(f.seq-prev.seq)&65535;
    if(step===0)duplicates++;
    else if(step>=32768)discontinuities++;
    else missing+=step-1;
    intervals.push((f.t-prev.t)>>>0);
  }
  const row=tracker.push(f);
  if(!row) throw Error('Invalid sensor timestamp');
  if(tracker.ready && readyAt===null)readyAt=row.t;
  frames.push(row); prev=f;
}
const values=frames.length,t=frames.at(-1).t;
function stats(arr){
  let sum=0,ss=0,min=Infinity,max=-Infinity;
  for(const x of arr){min=Math.min(x,min);max=Math.max(x,max);sum+=x;ss+=x*x}
  const mean=sum/arr.length;
  return {min,mean,max,std:Math.sqrt(Math.max(0,ss/arr.length-mean*mean))};
}
function summarize(key){
  return [0,1,2].map(i=>stats(frames.map(f=>f[key][i])));
}
const summary={
  frames:values, duration_s:t/1000, hz:t?(values-1)*1000/t:null,
  seqFirst:frames[0].seq,seqLast:frames.at(-1).seq, missing,duplicates,discontinuities,
  interval_ms:intervals.length?stats(intervals):null,gaps_over_30ms:intervals.filter(x=>x>30).length,
  gravityEstimateReady_ms:readyAt,
  accel_g:summarize('a'),gyro_deg_s:summarize('g'),mag_uT:summarize('m'),rpy_deg:summarize('r'),
  accelNorm_g:stats(frames.map(f=>Math.hypot(...f.a))),gyroNorm_deg_s:stats(frames.map(f=>Math.hypot(...f.g))),
  magNorm_uT:stats(frames.map(f=>Math.hypot(...f.m))),
  first:frames[0],last:frames.at(-1),
};
const item={format:'MotionLab-1',name:'USB 实测 · '+meta.started.slice(0,19).replace('T',' '),simulated:false,meta,frames};
Motion.validate(item);
const data=JSON.stringify(item);
save('capture.json',data);
save('capture.csv','\uFEFF'+Motion.csv(frames));
save('summary.json',JSON.stringify(summary,null,2));
const app=fs.readFileSync(path.join(__dirname,'..','MotionLab.html'),'utf8');
const script='<script>view('+data.replace(/</g,'\\u003c')+');cursor=duration(clip.frames);dirty=true;</script>';
save('replay.html',app.replace('</body>',()=>script+'</body>'));
console.log(JSON.stringify(summary,(k,x)=>typeof x==='number'?+x.toFixed(5):x,2));
