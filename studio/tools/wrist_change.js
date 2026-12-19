'use strict';

// For every prefix, compute its median and sum of absolute deviations.
// Adding a value increases the optimum cost by its distance to the previous
// median interval. Keep a sorted copy so the time order is never changed.
function prefixes(values){
  const sorted=[],stats=[];
  let cost=0;
  for(const x of values){
    const n=sorted.length;
    if(n)cost+=Math.max(0,sorted[(n-1)>>1]-x,x-sorted[n>>1]);
    let lo=0,hi=n;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(sorted[mid]<x)lo=mid+1;
      else hi=mid;
    }
    sorted.splice(lo,0,x);
    stats.push({median:(sorted[n>>1]+sorted[(n+1)>>1])/2,cost});
  }
  return stats;
}

// Fit the split before checking the direction of change. Don't search
// for a more flattering threshold crossing if the best fit is inconclusive.
function compare(values,start){
  const n=values.length;
  if(n<6)return null;
  const left=prefixes(values),right=prefixes(values.slice().reverse());
  let k=0,best=Infinity;
  for(let i=3;i<=n-3;i++){
    const cost=left[i-1].cost+right[n-i-1].cost;
    if(cost<best){best=cost;k=i}
  }
  const before=left[k-1].median,after=right[n-k-1].median;
  if(before-after<10||after>.70*before)return null;
  const low=values.slice(k).filter(v=>v<=.75*before).length;
  if(low<.75*(n-k))return null;
  return {start,split:start+k,end:start+n-1,before,after};
}

// Input is the ordered strokes or reps in a saved report. A finite ratio
// requires a valid outbound stroke, including the 180 ms duration check.
// A weak pulse or incomplete return alone says nothing about outbound span.
function detectChange(list,blocks=[{start:0}]){
  let best=null,block=-1,start=0;
  const values=[];
  function finish(){
    const change=compare(values,start);
    if(change&&(!best||change.after/change.before<best.after/best.before))best=change;
    values.length=0;
  }
  for(let i=0;i<list.length;i++){
    const r=list[i];
    if(!Number.isFinite(r?.peakMs)||!Number.isFinite(r.spanCm)||r.spanCm<5||
       !Number.isFinite(r.ratio)||r.ratio<0||!Number.isInteger(r.start)||r.start<0||
       !Number.isInteger(r.turn)||r.turn<=r.start){
      finish();
      continue;
    }
    if(values.length&&r.peakMs<=list[i-1].peakMs)return null;
    while(block+1<blocks.length&&blocks[block+1].start<=r.peakMs){
      finish();
      block++;
    }
    if(block<0)continue;
    if(!values.length)start=i;
    values.push(r.spanCm);
  }
  finish();
  return best;
}

module.exports={detectChange};
