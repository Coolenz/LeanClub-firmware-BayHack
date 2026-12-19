'use strict';
// Exploratory offline count. Use the existing, gravity-aligned vertical
// displacement and smoothed |a|-1 channels, but no period, event or count
// from the existing detector. Neither channel is an independent ground truth.
const Wrist=require('../web/wrist_cycles');
const stepMs=20, pair=400/stepMs, minTravel=.05;

// A 5 cm reversal confirms an extremum. Keep the final observed rise too:
// a braking pulse may be present even if the return was cut off.
function strokes(points,sign){
  const legs=[];
  let low=points[0],high=null;
  const save=()=>legs.push({start:low.t,turn:high.t,height:sign*(high.z-low.z)});
  for(const p of points){
    if(high){
      if(sign*(p.z-high.z)>0)high=p;
      if(sign*(high.z-p.z)>=minTravel){
        save();
        low=p;
        high=null;
      }
    }else{
      if(sign*(p.z-low.z)<0)low=p;
      if(sign*(p.z-low.z)>=minTravel)high=p;
    }
  }
  if(high)save();
  return legs;
}

function candidates({points,signal,start},sign){
  const legs=strokes(points,sign);
  // Search for a measured impulse near each rise. Both lobes and the
  // neighbouring samples must be in this uninterrupted block.
  const pulse=i=>sign*(signal[i]-signal[i+pair]);
  for(const leg of legs){
    const lo=Math.max(1,Math.ceil((leg.start-start-160)/stepMs));
    const hi=Math.min(signal.length-pair-2,Math.floor((leg.turn-start-140)/stepMs));
    leg.strength=0;
    for(let i=lo;i<=hi;i++){
      const v=pulse(i);
      if(v>leg.strength&&v>pulse(i-1)&&v>=pulse(i+1)){
        leg.strength=v;
        leg.peak=start+i*stepMs;
      }
    }
  }
  // Use the upper part of the observed excursion distribution to avoid
  // counting minor reversals twice. These are development heuristics.
  const height=.5*(Wrist.quantile(legs.map(l=>l.height),.6)??0);
  const strength=Math.max(.04,.25*(Wrist.quantile(legs.map(l=>l.strength))??0));
  const kept=[];
  for(const leg of legs.sort((a,b)=>b.strength-a.strength)){
    if(leg.turn-leg.start<200||leg.height<height||leg.strength<strength)continue;
    if(kept.every(k=>Math.abs(k.peak-leg.peak)>=1000))kept.push(leg);
  }
  return {score:Wrist.quantile(kept.map(l=>l.strength),.75)??0,
    peaks:kept.map(l=>l.peak).sort((a,b)=>a-b)};
}

function detect(frames){
  // analyze splits gaps >100 ms, excludes zero accelerations, and keeps
  // block starts and point times relative to the first raw frame.
  return Wrist.analyze(frames).blocks.flatMap(block=>{
    if(block.signal.length<pair+3)return [];
    const up=candidates(block,1),down=candidates(block,-1);
    return (up.score>=down.score?up:down).peaks;
  });
}

module.exports={detect};
