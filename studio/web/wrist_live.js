'use strict';
// One instance per recording. Input: accepted M2 frames in arrival order.
// No set metadata, labels, end-of-recording callback or retroactive revisions.
const WristLive=(()=>{
  const step=20, half=11, pair=20, gap=100;
  const weights=Array.from({length:2*half+1},(_,i)=>Math.exp(-.5*((i-half)/5)**2));
  const weight=weights.reduce((a,b)=>a+b);
  const median=a=>{
    const v=a.slice().sort((a,b)=>a-b),k=v.length>>1;
    return v.length%2?v[k]:(v[k-1]+v[k])/2;
  };
  class Counter{
    constructor(){
      this.events=[];
      this.origin=null;
      this.last=null;
      this.prev=null;
    }
    get count(){return this.events.length}
    push(f){
      const us=f?.us??(f?.t*1000);
      if(!Number.isFinite(us)||!f?.a||f.a.length!==3||!f.a.every(Number.isFinite))return;
      if(this.last){
        if(us<=this.last.us)return;
        if(f.seq!=null&&this.last.seq!=null){
          const diff=(f.seq-this.last.seq)>>>0;
          if(!diff||diff>=0x80000000)return;
        }
      }
      this.last={us,seq:f.seq};
      this.origin??=us;
      const t=(us-this.origin)/1000,raw=Math.hypot(...f.a);
      if(!raw)return;
      const x=raw-1,prev=this.prev;
      this.prev={t,x};
      // An outage discards only the incomplete waveform and rhythm, never
      // the recording total. Do not synthesize samples across a long gap.
      if(!prev||t-prev.t>gap){
        this.start=t;
        this.next=t+step;
        this.input=Array(half+1).fill(x);
        this.smooth=[];
        this.support=[];
        this.history=[];
        return;
      }
      let event;
      while(this.next<=t){
        const value=prev.x+(x-prev.x)*(this.next-prev.t)/(t-prev.t);
        const found=this.sample(value,this.next,t);
        if(found)event=found;
        this.next+=step;
      }
      return event;
    }
    sample(value,gridMs,detectedMs){
      const raw=this.input;
      raw.push(value);
      if(raw.length<weights.length)return;
      const y=raw.reduce((s,v,k)=>s+weights[k]*v,0)/weight;
      // A single impact can look like a broad peak after smoothing. Require
      // support on the unsmoothed channel too, allowing a one-slot dropout.
      let votes=0;
      for(let j=half-8;j<=half+8;j++)if(Math.sign(y)*raw[j]>.02)votes++;
      raw.shift();
      // The newest filtered point refers to 220 ms ago. Wait for both
      // sides of the 400 ms difference and one more point to check a peak.
      const x=this.smooth;
      x.push(y);
      this.support.push(votes);
      if(x.length>pair+12){x.shift();this.support.shift()}
      if(x.length<pair+3)return;
      const i=x.length-2-pair,d=x[i]-x[i+pair],sign=Math.sign(d),h=Math.abs(d);
      if(this.support[i]<4||h<.04||h<=sign*(x[i-1]-x[i+pair-1])||h<sign*(x[i+1]-x[i+pair+1]))return;
      const peakMs=gridMs-(half+pair+1)*step;
      const a=sign*x[i],brake=-sign*x[i+pair];
      if(brake<-.01||peakMs-this.start<160)return;
      const history=this.history;
      if(history.length&&peakMs-history.at(-1).peakMs>6000)history.length=0;
      let weak=false;
      if(!history.length){
        // A dominant first lobe establishes direction. The preceding mean
        // also admits slow, near-sinusoidal efforts with a broad first pulse.
        const before=x.slice(Math.max(0,i-10),i+1);
        const lead=Math.max(a,sign*before.reduce((s,v)=>s+v,0)/before.length);
        if(lead<.03||lead<Math.min(.16,.55*h))return;
      }else{
        const last=history.at(-1),dt=peakMs-last.peakMs;
        if(last.sign!==sign||dt<1100||a<.26*h)return;
        const cadence=history.length>=3?
          median(history.slice(1).map((p,k)=>p.peakMs-history[k].peakMs)):0;
        if(dt<Math.min(2000,.62*cadence))return;
        const typical=median(history.map(p=>p.strength));
        if(brake<.02&&h<Math.max(.10,typical))return;
        weak=h<.60*typical;
        // Only a measured pulse with clear braking and a known cadence
        // qualifies at low amplitude. Never extrapolate to the next beat.
        if(weak&&(!cadence||h<Math.max(.06,.2*typical)||brake<=.04||
          dt<.78*cadence||dt>1.35*cadence))return;
      }
      const event=Object.freeze({peakMs,detectedMs,strength:h,sign,weak});
      history.push(event);
      if(history.length>5)history.shift();
      this.events.push(event);
      return event;
    }
  }
  return {Counter};
})();
if(typeof module!=='undefined')module.exports=WristLive;
