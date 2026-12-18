'use strict';
// Re-run with node tools/export_capture.js recordings/<session> to regenerate exports.
const fs=require('node:fs'), path=require('node:path');
const Motion=require('../web/motion.js');
const dir=path.resolve(process.argv[2]);
const read=f=>fs.readFileSync(path.join(dir,f),'utf8');
const save=(f,data)=>fs.writeFileSync(path.join(dir,f),data);
const meta=JSON.parse(read('session.json'));
const tracker=new Motion.Tracker(), check=new Motion.Integrity();
const frames=[], intervals=[], rateSegments=[];
let prev, readyAt=null, repeatedAG=0, seqWraps=0, clockWraps=0;
// frames.txt contains only packets accepted by the recorder. Carry forward
// rejected packet counts; count gaps and missing slots once on the good rows.
for(const counter of ['crc','malformed','duplicates','outOfOrder']){
  check.stats[counter]=meta.rejected?.[counter]??0;
}
for(const line of read('frames.txt').trim().split(/\r?\n/)){
  const v2=line.startsWith('M2 ');
  if(!v2 && !line.startsWith('M ')) throw Error('Unrecognized sample');
  const f=Motion.decode(line.slice(v2?3:2));
  if(!f || v2!==(f.us!==undefined)) throw Error('Invalid frame or CRC in saved data at '+frames.length);
  if(prev && v2!==(prev.us!==undefined)) throw Error('Mixed protocol versions');
  if(!check.push(f)) continue;
  const row=tracker.push(f);
  if(!row) throw Error('Invalid sensor timestamp');
  if(!prev || prev.hz!==f.hz){
    rateSegments.push({target_hz:f.hz??50,start_ms:row.t,frames:0,repeatedAG:0});
  }
  const segment=rateSegments.at(-1);
  segment.end_ms=row.t;
  segment.frames++;
  if(prev){
    intervals.push(Motion.elapsed(f,prev));
    if(f.seq<prev.seq) seqWraps++;
    if(!v2 && f.t<prev.t) clockWraps++;
    if(f.a.every((x,i)=>x===prev.a[i]) && f.g.every((x,i)=>x===prev.g[i])){
      repeatedAG++;
      if(prev.hz===f.hz)segment.repeatedAG++;
    }
  }
  if(tracker.ready && readyAt===null)readyAt=row.t;
  frames.push(row); prev=f;
}
for(const s of rateSegments){
  s.actual_hz=s.frames>1?(s.frames-1)*1000/(s.end_ms-s.start_ms):null;
}
const values=frames.length,t=frames.at(-1).t;
// Firmware counters begin at boot. Their deltas cover only the interval
// between T messages, which can be shorter than the recording itself.
const telemetry=meta.telemetry??[], firstT=telemetry[0], lastT=telemetry.at(-1);
let deviceWindow=null;
if(telemetry.length>1){
  const delta={};
  for(const k of ['ok','fail','skip','overflow','usb','ble','repeat','idle']){
    const a=firstT.device[k], b=lastT.device[k];
    if(Number.isInteger(a)&&Number.isInteger(b))delta[k]=(b-a)>>>0;
  }
  deviceWindow={from_us:firstT.elapsed_us,to_us:lastT.elapsed_us,delta};
}
const quality={link:check.stats,device:lastT?.device??null};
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
  ...check.stats, duration_s:t/1000, hz:t?(values-1)*1000/t:null,
  protocol:meta.protocol??(frames[0].us===undefined?1:2),
  seqFirst:frames[0].seq,seqLast:frames.at(-1).seq, seqWraps,clockWraps,
  discontinuities:check.stats.outOfOrder,
  endReason:meta.endReason??null,invalidAtCapture:meta.invalid??null,
  repeatedAG, repeatedAGFraction:values>1?repeatedAG/(values-1):null,
  rateSegments,deviceSinceBoot:lastT?.device??null,deviceWindow,
  interval_ms:intervals.length?stats(intervals):null,gaps_over_30ms:intervals.filter(x=>x>30).length,
  gravityEstimateReady_ms:readyAt,
  accel_g:summarize('a'),gyro_deg_s:summarize('g'),mag_uT:summarize('m'),rpy_deg:summarize('r'),
  accelNorm_g:stats(frames.map(f=>Math.hypot(...f.a))),gyroNorm_deg_s:stats(frames.map(f=>Math.hypot(...f.g))),
  magNorm_uT:stats(frames.map(f=>Math.hypot(...f.m))),
  first:frames[0],last:frames.at(-1),
};
const item={format:'MotionLab-1',name:'USB 实测 · '+meta.started.slice(0,19).replace('T',' '),simulated:false,meta,quality,frames};
Motion.validate(item);
const data=JSON.stringify(item);
save('capture.json',data);
save('capture.csv','\uFEFF'+Motion.csv(frames));
save('summary.json',JSON.stringify(summary,null,2));
const app=fs.readFileSync(path.join(__dirname,'..','LeanClub-Lite.html'),'utf8');
const script='<script>view('+data.replace(/</g,'\\u003c')+');cursor=duration(clip.frames);dirty=true;</script>';
save('replay.html',app.replace('</body>',()=>script+'</body>'));
console.log(JSON.stringify(summary,(k,x)=>typeof x==='number'?+x.toFixed(5):x,2));
