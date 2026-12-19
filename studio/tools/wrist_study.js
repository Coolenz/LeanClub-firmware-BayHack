'use strict';
const fs=require('node:fs'),path=require('node:path');
const Eval=require('./wrist_eval'),Wrist=require('../web/wrist_cycles');
const Period=require('./trajectory_period'),Gyro=require('./trajectory_gyro');
const Sim=require('./simulate_imu');
const Candidate=require('./wrist_candidate');
const {quantile}=Wrist;
const names=['原版','周期约束','陀螺融合','融合＋周期'];
const median=xs=>quantile(xs.filter(Number.isFinite));
const norm=p=>Math.hypot(...p), sub=(x,y)=>x.map((v,i)=>v-y[i]);
const scale=(x,f)=>x.map(v=>v*f);
const dot=(a,b)=>a.reduce((s,x,j)=>s+x*b[j],0);
const rms=xs=>Math.sqrt(dot(xs,xs)/xs.length);
const round=x=>Number.isFinite(x)?+x.toFixed(4):null;
const metrics=['scatter','closure','bend','span','loss'];
const groupMetrics=rows=>Object.fromEntries(metrics.map(k=>[k,round(median(rows.map(r=>r[k])))]));

// Freeze one set of windows for all four solutions. Use the recording-page
// peaks and the original vertical estimate, including the short recordings
// where the offline detector cannot establish a three-peak rhythm.
function windows(frames,base,events,periodMs){
  const P=periodMs||median(events.slice(1).map((e,i)=>e.peakMs-events[i].peakMs))||2000;
  function extreme(lo,hi,sign){
    let best=-1;
    for(let i=0;i<frames.length&&frames[i].t<=hi;i++){
      if(frames[i].t<lo)continue;
      if(best<0||sign*base[i][2]>sign*base[best][2])best=i;
    }
    return best;
  }
  const starts=events.map(e=>extreme(e.peakMs-.35*P,e.peakMs+.08*P,-e.sign));
  return events.map(({peakMs,sign},i)=>{
    const start=starts[i],limit=frames[starts[i+1]]?.t??frames.at(-1).t;
    const turn=extreme(Math.max(peakMs,frames[start]?.t??0),Math.min(limit,peakMs+.52*P),sign);
    if(start<0||turn<=start)return null;
    const end=extreme(frames[turn].t,Math.min(limit,peakMs+1.12*P),-sign);
    const h=sign*(base[turn][2]-base[start][2]);
    const out=frames[turn].t-frames[start].t>=180 && h>.045;
    const returned=out&&frames[end].t-frames[turn].t>=220 &&
      sign*(base[turn][2]-base[end][2])>=.7*h;
    return {start,turn,end,peakMs,out,returned};
  });
}

function reconstruct(raw,events=Eval.replay(raw).events){
  const result=Wrist.analyze(raw);
  const paths=names.map(()=>[]),windowsByPeak=new Map(),blocks=[];
  for(const b of result.blocks){
    const offset=paths[0].length;
    const frames=b.points.map(p=>({...raw[p.frameNo-1],t:p.t-b.start}));
    const base=b.points.map(p=>p.p);
    const group=events.filter(e=>e.peakMs>=b.start&&e.peakMs<=b.points.at(-1).t);
    const local=group.map(e=>({...e,peakMs:e.peakMs-b.start}));
    const cuts=windows(frames,base,local,b.periodMs);
    cuts.forEach((w,i)=>{
      if(w)windowsByPeak.set(group[i].peakMs,{start:w.start+offset,turn:w.turn+offset,
        end:w.end+offset,out:w.out,returned:w.returned,block:blocks.length});
    });
    const opts={periodMs:b.periodMs,reps:cuts.filter(r=>r?.out)};
    const variants=[base,Period.solve(frames,opts),Gyro.solve(frames),
      Period.solve(frames,{...opts,clean:Gyro.correct(frames)})];
    variants.forEach((ps,j)=>{
      if(ps.length!==frames.length||!ps.every(p=>p.length===3&&p.every(Number.isFinite)))
        throw Error('轨迹长度或数值异常 '+names[j]);
      for(const p of ps)paths[j].push(p);
    });
    blocks.push({start:offset,length:frames.length,periodMs:b.periodMs,spikes:b.spikes});
  }
  const reps=events.map(e=>windowsByPeak.get(e.peakMs)??null);
  return {paths,reps,blocks,result};
}

// Parametrize the outbound stroke by 3D arc length, then divide by chord
// length. No scaling of individual axes, per-rep rotation or mirroring.
function stroke(ps,{start,turn}){
  const p=ps.slice(start,turn+1),d=sub(p.at(-1),p[0]),span=norm(d);
  if(span<.05||p.length<3)return null;
  const lengths=[0];
  for(let i=1;i<p.length;i++)lengths.push(lengths[i-1]+norm(sub(p[i],p[i-1])));
  let j=1;
  const shape=Array.from({length:33},(_,i)=>{
    const s=lengths.at(-1)*i/32;
    while(j+1<p.length&&lengths[j]<s)j++;
    const u=(s-lengths[j-1])/(lengths[j]-lengths[j-1]||1);
    return p[j].map((x,k)=>(p[j-1][k]*(1-u)+x*u-p[0][k])/span);
  });
  const dir=scale(d,1/span);
  const bend=rms(shape.map(v=>norm(sub(v,scale(dir,dot(v,dir))))));
  return {shape,span,bend};
}
function measure(paths,reps){
  const legs=reps.map(r=>r?.out?paths.map(ps=>stroke(ps,r)):null);
  const indices=legs.flatMap((v,i)=>v?.every(Boolean)?[i]:[]);
  const scores=paths.map((ps,k)=>{
    const pairs=[],closure=[];
    for(const i of indices){
      const r=reps[i],a=legs[i][k];
      if(r.returned)closure.push(norm(sub(ps[r.end],ps[r.start]))/a.span);
      for(const j of indices){
        if(j>=i||reps[j].block!==r.block)continue;
        pairs.push(rms(a.shape.map((v,l)=>norm(sub(v,legs[j][k].shape[l])))));
      }
    }
    return {scatter:median(pairs),closure:median(closure),
      span:median(indices.map(i=>legs[i][k].span)),bend:median(indices.map(i=>legs[i][k].bend))};
  });
  return {scores,indices};
}

// A common translation is unobservable. Keep scale, orientation and time.
function centeredError(a,b){
  if(!a.length||a.length!==b.length)throw Error('轨迹无法配对');
  const diff=a.map((v,i)=>sub(v,b[i]));
  const center=[0,1,2].map(j=>diff.reduce((s,v)=>s+v[j],0)/diff.length);
  return rms(diff.map(v=>norm(sub(v,center))));
}
function errorsAtCommonFrames(main,other,indices){
  // Reject a perturbation if it changes the gap partition. Never align
  // independent sections of the recording under a single translation.
  if(main.blocks.length!==other.blocks.length)return names.map(()=>null);
  const originalIndex=new Map(main.result.points.map((p,i)=>[p.frameNo-1,i]));
  const matches=other.result.points.map(p=>originalIndex.get(indices[p.frameNo-1]));
  const pairs=other.blocks.map(({start,length},i)=>{
    const orig=main.blocks[i],keys=matches.slice(start,start+length);
    if(keys.some(j=>j==null||j<orig.start||j>=orig.start+orig.length))return null;
    return {keys,start,length};
  });
  if(!pairs.length||pairs.includes(null))return names.map(()=>null);
  return main.paths.map((ps,k)=>Math.sqrt(pairs.reduce((s,{keys,start,length})=>{
    const e=centeredError(keys.map(i=>ps[i]),other.paths[k].slice(start,start+length));
    return s+e*e*length;
  },0)/matches.length));
}

function analyze(record,pack){
  const {frames}=Eval.decode(record.lines);
  const base=Eval.compare(record),events=base.events;
  const main=reconstruct(frames,events);
  const {scores,indices}=measure(main.paths,main.reps);
  const keep=frames.flatMap((_,i)=>i%25===12?[]:[i]);
  const thinned=keep.map(i=>frames[i]),rerun=reconstruct(thinned);
  const losses=errorsAtCommonFrames(main,rerun,keep);
  scores.forEach((s,k)=>s.loss=losses[k]);
  const candidate=Candidate.detect(frames);
  const counts=[base.realtime,base.count,candidate.length];
  const lossCounts=[Eval.replay(thinned).realtime,rerun.result.count,Candidate.detect(thinned).length];
  const {exercise,setNo,actual,source,missing,dropped,durationMs,hz,coarse}=base;
  return {pack,exercise,setNo,actual,source,missing,dropped,durationMs,hz,coarse,frames:frames.length,
    counts,lossCounts,peaks:[events.map(e=>e.peakMs),base.reps.map(r=>r.peakMs),candidate],
    detected:events.map(e=>round(e.detectedMs)),reps:main.reps,blocks:main.blocks,indices,
    scores:scores.map(s=>groupMetrics([s])),
    trace:main.result.points.map((p,i)=>[round(p.t),p.frameNo,...main.paths.flatMap(ps=>ps[i].map(round))])};
}
function summarize(sets){
  const labels=sets.filter(r=>r.actual!=null);
  const counts=[0,1,2].map(k=>{
    const error=labels.map(r=>Math.abs(r.counts[k]-r.actual));
    const sum=xs=>xs.reduce((s,x)=>s+x,0);
    return {total:sum(sets.map(r=>r.counts[k])),exact:error.length?sum(error.map(e=>+(e===0))):null,
      mae:error.length?round(sum(error)/error.length):null,
      agree:sets.filter(r=>r.counts[k]===r.counts[0]).length,
      unchanged:sets.filter(r=>r.counts[k]===r.lossCounts[k]).length};
  });
  const scores=names.map((_,i)=>groupMetrics(sets.map(r=>r.scores[i])));
  return {groups:sets.length,labeled:labels.length,actual:labels.length?labels.reduce((s,r)=>s+r.actual,0):null,
    frames:sets.reduce((s,r)=>s+r.frames,0),missing:sets.reduce((s,r)=>s+r.missing,0),
    usable:sets.reduce((s,r)=>s+r.indices.length,0),
    complete:sets.reduce((s,r)=>s+r.indices.filter(i=>r.reps[i].returned).length,0),counts,scores};
}

function synthetic(){
  const rows=[];
  for(const c of Sim.configs()){
    if(c.split!=='test'||!['bench','vertical','curl','row','shoulder'].includes(c.mode)||c.period>3)continue;
    const {raw,truth}=Sim.simulate(c);
    for(const coarse of [false,true]){
      // Counterfactual data quality check, not an exact fault model.
      const frames=coarse?raw.frames.map(f=>({...f,g:f.g.map((v,j)=>j?v:
        Math.floor(Math.round(v*32767/2000)/256)*256*2000/32767)})):raw.frames;
      const {paths,result,blocks}=reconstruct(frames);
      const errors=paths.map(ps=>Math.sqrt(blocks.reduce((sum,{start,length})=>{
        const target=result.points.slice(start,start+length).map(p=>truth[p.frameNo-1].slice(1,4));
        return sum+length*centeredError(ps.slice(start,start+length),target)**2;
      },0)/ps.length));
      rows.push({id:c.id,mode:c.mode,coarse,errors:errors.map(round)});
    }
  }
  return rows;
}
function save(out,data){
  fs.mkdirSync(out,{recursive:true});
  const write=(file,str)=>fs.writeFileSync(path.join(out,file),str);
  const csv=(file,rows)=>write(file,'\ufeff'+rows.map(row=>row.map(x=>{
    if(typeof x!=='string')return x??'';
    return '"'+(/^[\s=+@-]/.test(x)?"'":'')+x.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n')+'\r\n');
  const id=s=>[s.pack+1,s.exercise,s.setNo],key=['pack','exercise','set_no'];
  csv('counts.csv',[[...key,'actual','source','v22_replayed','v21_offline','candidate',
    'v22_thinned','v21_thinned','candidate_thinned','frames','missing','zero_accel','gyro_coarse'],
    ...data.sets.map(s=>[...id(s),s.actual,s.source,...s.counts,...s.lossCounts,s.frames,s.missing,s.dropped,s.coarse.join('')])]);
  csv('trajectory.csv',[[...key,'algorithm','usable','returned','scatter_ratio','closure_ratio',
    'bend_ratio','span_m','thinning_rmse_m'],...data.sets.flatMap(s=>s.scores.map((m,k)=>
      [...id(s),names[k],s.indices.length,s.indices.filter(i=>s.reps[i].returned).length,...metrics.map(j=>m[j])]))]);
  csv('windows.csv',[[...key,'index','v22_peak_ms','detected_ms','start_frame','turn_frame','end_frame',
    'usable','returned',...names.map(n=>n+'_chord_m')],...data.sets.flatMap(s=>s.reps.map((r,i)=>
    [...id(s),i+1,s.peaks[0][i],s.detected[i],...['start','turn','end'].map(k=>s.trace[r?.[k]]?.[1]),
      +s.indices.includes(i),+(r?.returned??false),...names.map((_,j)=>{
        const k=2+3*j;
        return r?round(norm(sub(s.trace[r.turn].slice(k,k+3),s.trace[r.start].slice(k,k+3)))):null;
      })]))]);
  csv('simulation.csv',[['fixture','mode','gyro_x_quantized',...names.map(n=>n+'_rmse_m')],
    ...data.sim.map(r=>[r.id,r.mode,+r.coarse,...r.errors])]);
  const json=JSON.stringify(data);
  write('study.json',json);
  const html=fs.readFileSync(path.join(__dirname,'../web/wrist_study.html'),'utf8');
  write('index.html',html.replace('/*STUDY*/null',()=>json.replaceAll('<','\\u003c')));
}

module.exports={windows,measure,centeredError,reconstruct,analyze,summarize,synthetic,save};
if(require.main===module){
  const packs=JSON.parse(fs.readFileSync(0,'utf8'));
  const sets=packs.flatMap((pack,i)=>pack.sets.map(record=>analyze(record,i)));
  if(!sets.length)throw Error('没有组数据');
  const sources=packs.map(({name,sha256},i)=>({name,sha256,...summarize(sets.filter(r=>r.pack===i))}));
  const sim=synthetic();
  const summary=summarize(sets);
  const fixtures=[false,true].map(coarse=>names.map((_,i)=>round(median(sim.filter(r=>r.coarse===coarse).map(r=>r.errors[i])))));
  save(process.argv[2],{sets,sources,names,sim,fixtures,summary});
  console.log(JSON.stringify({sources,summary,fixtures}));
}
