// Streaming detector. Times are in milliseconds and p[2] is the gravity-aligned height in metres.
const LeanRepetitions=(()=>{
 const defaults=Object.freeze({minCm:15,returnFraction:.7,minLegMs:220,gapMs:100});
 // Use the live gravity source before V3's stillness gate. A constant-speed
 // section can look stationary. Three leaky integrations implement s/(s+w)^3.
 const rotate=(typeof module==='undefined'?Motion:require('./motion')).rotate;
 class Vertical{
   constructor(){this.t=null}
   push(f){
     const q=f.quality?.gravitySource==='module'?f.q:f.qFusion||f.q;
     const a=(rotate(q,f.a)[2]-1)*9.80665;
     const dt=(f.t-this.t)/1000;
     if(this.t===null||f.quality?.cut||dt>.1||dt<=0){
       this.t=this.start=f.t;this.raw=[a,a];this.bias=Math.abs(a)<.24?a:0;
       this.u=this.v=this.z=this.smooth=0;
       return {...f,p:[f.p[0],f.p[1],0],brake:0};
     }
     this.t=f.t;
     const [l,r]=this.raw;
     this.raw=[r,a];
     const acc=Math.max(Math.min(l,r),Math.min(Math.max(l,r),a));
     const age=(f.t-this.start)/1000;
     if(age<.55&&Math.abs(acc)<.3)this.bias+=(acc-this.bias)*dt/(dt+age);
     const w=.16,g=Math.exp(-w*dt),x=acc-this.bias;
     this.u=g*(this.u+dt*x);
     this.v=g*(this.v+dt*this.u);
     this.z=g*(this.z+dt*this.v);
     this.smooth+=(x-this.smooth)*(1-Math.exp(-dt/.09));
     return {...f,p:[f.p[0],f.p[1],this.v-w*this.z],brake:this.smooth};
   }
 }
 class Counter{
   constructor(options={}){
     this.params={...defaults,...options};
     if(!(this.params.minCm>0))throw RangeError('最小行程需要大于零');
     this.cycles=[];
     this.last=null;this.recent=[];this.phase='等待升降';
   }
   resetSegment(point){
     this.origin=this.low=this.high=this.turn=point;this.sign=0;
     this.recent=[point];this.braked=false;
     this.phase='等待升降';this.refine=null;this.stillSince=point.t;
   }
   push(f){
     const {minCm,returnFraction,minLegMs,gapMs}=this.params;
     const t=f.t,z=f.p?.[2],prev=this.last;
     if(!Number.isFinite(t)||!Number.isFinite(z)){this.last=null;this.phase='等待数据';return}
     if(prev&&t<=prev.t)return;
     const cut=!prev||f.quality?.cut||t-prev.t>gapMs;
     // Reject isolated position glitches without introducing a fixed frame-rate dependency.
     const point={t,z};
     if(cut){
       this.raw=[z,z];this.resetSegment(point);this.last=point;return;
     }
     const [a,b]=this.raw;
     this.raw=[b,z];point.z=Math.max(Math.min(a,b),Math.min(Math.max(a,b),z));
     this.last=point;this.recent.push(point);
     while(this.recent.length>2&&this.recent[1].t<=t-120)this.recent.shift();
     const speed=1000*(point.z-this.recent[0].z)/(t-this.recent[0].t);
     this.phase=Math.abs(speed)<.045?'停留':speed>0?'上升':'下降';
     if(this.phase!=='停留')this.stillSince=t;
     // Keep idle time before a lift out of its duration. During a top hold
     // retain the original start and wait for the return.
     if(t-this.stillSince>300){
       this.refine=null;
       if(!this.sign){
         if(Math.abs(this.low.z-point.z)<.01)this.low=point;
         if(Math.abs(this.high.z-point.z)<.01)this.high=point;
       }else if(Math.abs(this.origin.z-point.z)<.01&&Math.abs(this.turn.z-this.origin.z)<.02){
         this.origin=this.turn=this.trough=point;
       }
     }
     const gate=minCm/100;
     if(!this.sign){
       if(point.z<this.low.z)this.low=point;
       if(point.z>this.high.z)this.high=point;
       if(this.high.z-this.low.z<gate)return;
       this.sign=this.high.t>this.low.t?1:-1;
       this.origin=this.sign>0?this.low:this.high;
       this.turn=point;this.trough=point;
     }
     const d=this.sign;
     if(d*(point.z-this.origin.z)<0&&d*(this.turn.z-this.origin.z)<gate){
       this.origin=this.turn=this.trough=point;this.braked=false;
       if(this.refine){
         this.refine.endMs=t;
         this.refine.durationMs=t-this.refine.startMs;
         this.refine.returnCm=100*d*(this.turnAtEnd-point.z);
       }
       return;
     }
     if(d*(point.z-this.turn.z)>0){
       this.turn=this.trough=point;
       this.braked=false;
     }
     const span=d*(this.turn.z-this.origin.z),back=d*(this.turn.z-point.z);
     if(span>=Math.min(.04,gate*.4))this.refine=null;
     if(d*(point.z-this.trough.z)<0)this.trough=point;
     // If a short return reverses again, abandon that incomplete excursion.
     if(d*(this.turn.z-this.trough.z)>=gate*.65&&d*(point.z-this.trough.z)>=gate*.5){
       this.origin=this.trough;this.turn=this.trough=point;this.braked=false;return;
     }
     // Decay alone can imitate a return after a one-way transfer. On the live
     // path require measured deceleration on the return leg as well.
     if(back>span*.34&&d*f.brake>.055)this.braked=true;
     if(f.brake!=null&&!this.braked)return;
     if(span<gate||back<span*returnFraction||this.turn.t-this.origin.t<minLegMs||t-this.turn.t<minLegMs)return;
     const cycle={number:this.cycles.length+1,startMs:this.origin.t,turnMs:this.turn.t,endMs:t,
       detectedMs:t,durationMs:t-this.origin.t,rangeCm:100*span,returnCm:100*back,first:d>0?'up':'down'};
     this.cycles.push(cycle);this.turnAtEnd=this.turn.z;this.refine=cycle;
     this.origin=this.turn=this.trough=point;this.braked=false;
     return cycle;
   }
   result(){return {version:1,params:{...this.params},count:this.cycles.length,cycles:this.cycles.map(r=>({...r}))}}
 }
 function analyze(frames,options){
   const counter=new Counter(options);
   for(const f of frames)counter.push(f);
   return counter.result();
 }
 return {Counter,Vertical,analyze,defaults};
})();
if(typeof module!=='undefined')module.exports=LeanRepetitions;
