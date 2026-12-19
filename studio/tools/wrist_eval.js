'use strict';
const fs=require('node:fs'),path=require('node:path');
const {isMainThread,workerData,parentPort}=require('node:worker_threads');
const Motion=require('../web/motion'),Solver=require('../web/solver');
const Adaptive=require('../web/adaptive'),Rep=require('../web/repetitions');
const Wrist=require('../web/wrist_cycles');

function decode(lines){
  const integrity=new Motion.Integrity(),frames=[];
  for(const line of lines){
    const f=line.startsWith('M2 ')&&Motion.decode(line.slice(3));
    if(!f||f.us==null||!integrity.push(f))throw Error('发现无效、重复或乱序的原始帧');
    frames.push(f);
  }
  if(!frames.length)throw Error('空记录');
  return {frames,missing:integrity.stats.missing};
}
function compare(record){
  const {frames,missing}=decode(record.lines);
  if(missing!==record.missing)throw Error('缺帧数与元数据不一致');
  // Run the predictors without exercise, group, expected count or set metadata.
  const result=Wrist.analyze(frames);
  const live=Solver.solve(frames).frames,filter=new Rep.Vertical();
  const current=Rep.analyze(live.map(f=>filter.push(f)));
  const offline=Adaptive.solve(live),old=Rep.analyze(offline.frames);
  const check=Solver.checkSource(frames);
  const {exercise,setNo,actual,source}=record;
  const round=x=>Number(x.toFixed(3));
  const trace=result.points.map(({t,x,z,p,frameNo})=>[round(t),round(x*100),round(z*100),
    frameNo,round(p[0]*100),round(p[1]*100)]);
  return {exercise,setNo,actual,source,missing,dropped:result.dropped,frames:frames.length,hz:frames[0].hz,
    old:old.count,live:current.count,oldTurns:old.cycles.map(c=>c.turnMs),
    count:result.count,ratio:result.ratio,coarse:check.axes,baselineSource:offline.params.gravitySource,
    blocks:result.blocks.map(b=>({start:b.start,periodMs:b.periodMs,corr:b.corr,spikes:b.spikes,
      polarity:b.polarity,signal:b.signal.map(round)})),
    reps:result.reps,trace};
}
// Paired perturbations on the same recording, not additional validation sets.
function stress(frames){
  const count=f=>Wrist.analyze(f).count;
  const stretch=factor=>count(frames.map(f=>({...f,us:Math.round((f.us-frames[0].us)*factor)})));
  return {shorter:stretch(.85),longer:stretch(1.15),
    loss:count(frames.filter((_,i)=>i%25!==12)),
    late:count(frames.filter(f=>f.us-frames[0].us>=400000)),
    early:count(frames.filter(f=>frames.at(-1).us-f.us>=400000))};
}
function evaluate(records){
  const sets=records.map(compare);
  const truth=sets.filter(r=>r.actual!=null);
  const sum=fn=>truth.reduce((s,r)=>s+fn(r),0);
  const score=k=>({total:sum(r=>r[k]),exact:sum(r=>Number(r[k]===r.actual)),
    mae:truth.length?sum(r=>Math.abs(r[k]-r.actual))/truth.length:null});
  return {sets,summary:{groups:truth.length,actual:sum(r=>r.actual),
    offline:score('old'),live:score('live'),wrist:score('count')}};
}
function html(data){
  const template=fs.readFileSync(path.join(__dirname,'../web/wrist_review.html'),'utf8');
  return template.replace('/*REPORT*/null',()=>JSON.stringify(data).replaceAll('<','\\u003c'));
}
function save(out,data){
  fs.mkdirSync(out,{recursive:true});
  const write=(file,text)=>fs.writeFileSync(path.join(out,file),text);
  const csv=(file,rows)=>write(file,'\ufeff'+rows.map(row=>row.map(x=>{
    // Exercise names can come from an external ZIP. Quote text and block
    // spreadsheet formulas without changing signed numeric columns.
    if(typeof x!=='string')return x??'';
    return '"'+(/^[\s=+@-]/.test(x)?"'":'')+x.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n')+'\r\n');
  const summary=[['exercise','set_no','actual','source','v2_live_cold','v2_offline','wrist_efforts',
    'difference','returns_70pct','weak','median_chord_rms_ratio','frames','missing','isolated_q','zero_accel']];
  const reps=[['exercise','set_no','effort_no','start_frame','turn_frame','observed_end_frame',
    'start_ms','peak_ms','turn_ms','observed_end_ms','return_70pct','weak','out_chord_rms_ratio','return_chord_rms_ratio']];
  for(const r of data.sets){
    summary.push([r.exercise,r.setNo,r.actual,r.source,r.live,r.old,r.count,r.actual==null?null:r.count-r.actual,
      r.reps.filter(e=>e.returned).length,r.reps.filter(e=>e.weak).length,r.ratio,r.frames,r.missing,
      r.blocks.reduce((s,b)=>s+b.spikes,0),r.dropped]);
    r.reps.forEach((e,k)=>reps.push([r.exercise,r.setNo,k+1,r.trace[e.start][3],r.trace[e.turn][3],r.trace[e.end][3],
      r.trace[e.start][0],e.peakMs,r.trace[e.turn][0],r.trace[e.end][0],Number(e.returned),Number(e.weak),
      e.ratio,e.backRatio]));
  }
  csv('counts.csv',summary);
  csv('efforts.csv',reps);
  if(data.sets[0]?.stress){
    csv('stress.csv',[['exercise','set_no','actual','original','time_x085','time_x115','drop_1_of_25',
      'start_400ms_late','end_400ms_early'],...data.sets.map(r=>[r.exercise,r.setNo,r.actual,r.count,
        r.stress.shorter,r.stress.longer,r.stress.loss,r.stress.late,r.stress.early])]);
  }
  write('review.json',JSON.stringify(data));
  write('index.html',html(data));
}
module.exports={decode,compare,evaluate,html,save};
if(require.main===module){
  if(isMainThread){
    const {sets,sha256}=JSON.parse(fs.readFileSync(0,'utf8'));
    const data={sha256,...evaluate(sets)};
    data.sets.forEach((r,i)=>r.stress=stress(decode(sets[i].lines).frames));
    save(process.argv[2],data);
    console.log(JSON.stringify(data.summary));
  }else{
    const {file,meta}=workerData;
    const lines=fs.readFileSync(file,'utf8').trim().split(/\r?\n/);
    const {exercise,set,actualReps,missing}=meta;
    parentPort.postMessage(html(evaluate([{exercise,setNo:set,actual:actualReps??null,
      source:actualReps==null?'unknown':'record',missing,lines}])));
  }
}
