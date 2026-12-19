'use strict';
const fs=require('node:fs'),path=require('node:path');
const {isMainThread,workerData,parentPort}=require('node:worker_threads');
const Motion=require('../web/motion'),Solver=require('../web/solver');
const Adaptive=require('../web/adaptive'),Rep=require('../web/repetitions');
const Wrist=require('../web/wrist_cycles');
const Trajectory=require('./wrist_trajectory');
const {Counter}=require('../web/wrist_live');
const windowMs=500;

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
function replay(frames){
  // Exactly the capture path. Never flush at the end or revise the count
  // using the offline result, set length, exercise or target.
  const counter=new Counter();
  for(const f of frames)counter.push(f);
  return {realtime:counter.count,events:counter.events};
}

// Order-preserving alignment of measured peaks. Prefer more pairs, then
// smaller total absolute time error. A nearest-neighbour pass can lose pairs.
function match(events,reps,ranges=[[0,Infinity]]){
  const better=(a,b)=>a.n>b.n||(a.n===b.n&&a.cost<b.cost)?a:b;
  const empty={n:0,cost:0};
  let prev=Array(reps.length+1).fill(empty);
  for(const [event,e] of events.entries()){
    const range=ranges.find(([lo,hi])=>lo<=e.peakMs&&e.peakMs<=hi);
    if(!range)continue;
    const row=[empty];
    for(const [rep,r] of reps.entries()){
      let best=better(prev[rep+1],row[rep]);
      const deltaMs=e.peakMs-r.peakMs;
      if(Math.abs(deltaMs)<=windowMs&&range[0]<=r.peakMs&&r.peakMs<=range[1]){
        const before=prev[rep];
        best=better(best,{n:before.n+1,cost:before.cost+Math.abs(deltaMs),before,
          pair:{event,rep,deltaMs,lagMs:e.detectedMs-r.peakMs}});
      }
      row.push(best);
    }
    prev=row;
  }
  const matches=[];
  for(let x=prev.at(-1);x.n;x=x.before)matches.push(x.pair);
  return matches.reverse();
}
function compare(record){
  const {frames,missing}=decode(record.lines);
  if(missing!==record.missing)throw Error('缺帧数与元数据不一致');
  // Run the predictors without exercise, group, expected count or set metadata.
  const {realtime,events}=replay(frames);
  const result=Wrist.analyze(frames);
  const trajectory=Trajectory.build(frames,result,events);
  const matches=match(events,result.reps,result.blocks.map(b=>[b.start,b.points.at(-1).t]));
  const live=Solver.solve(frames).frames,filter=new Rep.Vertical();
  const current=Rep.analyze(live.map(f=>filter.push(f)));
  const offline=Adaptive.solve(live),old=Rep.analyze(offline.frames);
  const check=Solver.checkSource(frames);
  const {exercise,setNo,actual,source}=record;
  const round=x=>Number(x.toFixed(3));
  const trace=trajectory.points.map(({t,x,z,p,frameNo})=>[round(t),round(x*100),round(z*100),
    frameNo,round(p[0]*100),round(p[1]*100)]);
  return {exercise,setNo,actual,source,missing,dropped:result.dropped,frames:frames.length,hz:frames[0].hz,
    durationMs:(frames.at(-1).us-frames[0].us)/1000,
    old:old.count,live:current.count,oldTurns:old.cycles.map(c=>c.turnMs),
    count:result.count,ratio:trajectory.ratio,coarse:check.axes,baselineSource:offline.params.gravitySource,
    blocks:result.blocks.map((b,i)=>({start:b.start,periodMs:b.periodMs,corr:b.corr,spikes:b.spikes,
      trajectory:trajectory.methods[i],
      polarity:b.polarity,signal:b.signal.map(round)})),
    reps:trajectory.reps,strokes:trajectory.strokes,trace,realtime,events,matches};
}
// Paired perturbations on the same recording, not additional validation sets.
function stress(frames,count){
  const stretch=factor=>count(frames.map(f=>{
    const us=Math.round((f.us-frames[0].us)*factor);
    return {...f,us,t:us/1000};
  }));
  return {shorter:stretch(.85),longer:stretch(1.15),
    loss:count(frames.filter((_,i)=>i%25!==12)),
    late:count(frames.filter(f=>f.us-frames[0].us>=400000)),
    early:count(frames.filter(f=>frames.at(-1).us-f.us>=400000)),
    trim800:count(frames.filter(f=>frames.at(-1).us-f.us>=800000))};
}
function evaluate(records){
  const sets=records.map(compare);
  const truth=sets.filter(r=>r.actual!=null);
  const sum=fn=>truth.reduce((s,r)=>s+fn(r),0);
  const score=k=>({total:sum(r=>r[k]),exact:sum(r=>Number(r[k]===r.actual)),
    mae:truth.length?sum(r=>Math.abs(r[k]-r.actual))/truth.length:null});
  // Timing is relative to the offline estimate. Manual labels are counts,
  // so we can compare event times on all sets, even without a manual count.
  const lags=sets.flatMap(r=>r.matches.map(m=>m.lagMs));
  const timing={windowMs,matched:lags.length,
    offlineOnly:sets.reduce((s,r)=>s+r.count,0)-lags.length,
    realtimeOnly:sets.reduce((s,r)=>s+r.realtime,0)-lags.length,
    medianLagMs:Wrist.quantile(lags),p90LagMs:Wrist.quantile(lags,.9)};
  return {sets,summary:{groups:truth.length,actual:sum(r=>r.actual),
    offline:score('old'),live:score('live'),wrist:score('count'),realtime:score('realtime'),timing}};
}
function html(data){
  // Inline fixed assets so a saved report also works over file://.
  const asset=ext=>fs.readFileSync(path.join(__dirname,'../web/wrist_review.'+ext),'utf8');
  const {detectChange}=require('./wrist_change');
  const sets=data.sets.map(r=>({...r,change:{
    strokes:detectChange(r.strokes,r.blocks),reps:detectChange(r.reps,r.blocks)
  }}));
  const single=data.sets.length===1?
    '<meta name="leanclub-offline-count" content="'+data.sets[0].count+'">':'';
  return asset('html').replace('<!--single-count-->',single)
    .replace('/*STYLE*/',()=>asset('css')).replace('/*SCRIPT*/',()=>asset('js'))
    .replace('/*REPORT*/null',()=>JSON.stringify({...data,sets}).replaceAll('<','\\u003c'));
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
    'difference','returns_70pct','weak','median_chord_rms_ratio','frames','missing','isolated_q','zero_accel',
    'realtime','realtime_minus_actual','realtime_minus_offline','matched','offline_only','realtime_only','median_lag_ms']];
  const times=[['exercise','set_no','status','offline_no','realtime_no','offline_peak_ms',
    'realtime_peak_ms','detected_ms','peak_delta_ms','lag_ms','offline_turn_ms','detected_minus_turn_ms']];
  const strokes=[['exercise','set_no','realtime_no','peak_ms','detected_ms','start_frame',
    'turn_frame','observed_end_frame','chord_cm','return_70pct','out_chord_rms_ratio']];
  const reps=[['exercise','set_no','effort_no','start_frame','turn_frame','observed_end_frame',
    'start_ms','peak_ms','turn_ms','observed_end_ms','return_70pct','weak','out_chord_rms_ratio','return_chord_rms_ratio']];
  for(const r of data.sets){
    r.strokes.forEach((w,i)=>strokes.push([r.exercise,r.setNo,i+1,w.peakMs,w.detectedMs,
      ...[w.start,w.turn,w.end].map(k=>r.trace[k]?.[3]),w.spanCm,
      w.start==null?null:Number(w.returned),w.ratio]));
    summary.push([r.exercise,r.setNo,r.actual,r.source,r.live,r.old,r.count,r.actual==null?null:r.count-r.actual,
      r.reps.filter(e=>e.returned).length,r.reps.filter(e=>e.weak).length,r.ratio,r.frames,r.missing,
      r.blocks.reduce((s,b)=>s+b.spikes,0),r.dropped,r.realtime,r.actual==null?null:r.realtime-r.actual,
      r.realtime-r.count,r.matches.length,r.count-r.matches.length,r.realtime-r.matches.length,
      Wrist.quantile(r.matches.map(m=>m.lagMs))]);
    const byRep=new Map(r.matches.map(m=>[m.rep,m]));
    const paired=new Set(r.matches.map(m=>m.event));
    const rows=r.reps.map((v,i)=>byRep.get(i)??{rep:i});
    r.events.forEach((e,event)=>{if(!paired.has(event))rows.push({event})});
    const peak=m=>(r.reps[m.rep]??r.events[m.event]).peakMs;
    for(const m of rows.sort((a,b)=>peak(a)-peak(b))){
      const v=r.reps[m.rep],e=r.events[m.event];
      const turn=v?r.trace[v.turn][0]:null;
      times.push([r.exercise,r.setNo,!e?'offline_only':!v?'realtime_only':'matched',
        v?m.rep+1:null,e?m.event+1:null,v?.peakMs,e?.peakMs,e?.detectedMs,m.deltaMs,
        m.lagMs==null?null:+m.lagMs.toFixed(3),turn,e&&v?+(e.detectedMs-turn).toFixed(3):null]);
    }
    r.reps.forEach((e,k)=>reps.push([r.exercise,r.setNo,k+1,r.trace[e.start][3],r.trace[e.turn][3],r.trace[e.end][3],
      r.trace[e.start][0],e.peakMs,r.trace[e.turn][0],r.trace[e.end][0],Number(e.returned),Number(e.weak),
      e.ratio,e.backRatio]));
  }
  csv('counts.csv',summary);
  csv('efforts.csv',reps);
  csv('realtime.csv',times);
  csv('strokes.csv',strokes);
  if(data.sets[0]?.stress){
    const cols=['original','time_x085','time_x115','drop_1_of_25','start_400ms_late','end_400ms_early'];
    const values=s=>[s.shorter,s.longer,s.loss,s.late,s.early];
    csv('stress.csv',[['exercise','set_no','actual',...cols,...cols.map(c=>'realtime_'+c),
      'end_800ms_early','realtime_end_800ms_early'],
      ...data.sets.map(r=>[r.exercise,r.setNo,r.actual,r.count,...values(r.stress),r.realtime,...values(r.liveStress),
        r.stress.trim800,r.liveStress.trim800])]);
  }
  write('review.json',JSON.stringify(data));
  write('index.html',html(data));
}
module.exports={decode,replay,match,compare,evaluate,html,save};
if(require.main===module){
  if(isMainThread){
    const {sets,sha256}=JSON.parse(fs.readFileSync(0,'utf8'));
    const data={sha256,...evaluate(sets)};
    data.sets.forEach((r,i)=>{
      const {frames}=decode(sets[i].lines);
      r.stress=stress(frames,f=>Wrist.analyze(f).count);
      r.liveStress=stress(frames,f=>replay(f).realtime);
    });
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
