// LeanClub Lab. Every stream owns its WASM memory. Sensor units are g and deg/s.
const LeanSolver=(()=>{
 const {VerticalGuard,rotate}=typeof module==='undefined'?Motion:require('./motion.js');
 const binary=typeof module==='undefined'?fusionBinary:require('./vendor/fusion-wasm.js');
 const wasm=new WebAssembly.Module(Uint8Array.from(atob(binary),x=>x.charCodeAt(0)));
 const zero=()=>[0,0,0], norm=a=>Math.hypot(...a), diff=(a,b)=>a.map((x,i)=>x-b[i]);
 const params={engine:'Fusion 1.3.4',revision:3,gravity:9.80665,cutoffHz:8,leak:0.7,baselineRate:0.28,gapMs:100};
 function project([x,y,z],angle){
   const c=Math.cos(angle),s=Math.sin(angle);
   return [x*c+y*s,y*c-x*s,z];
 }
 function heading(points){
   if(points.length<8)return null;
   let x=0,y=0,xx=0,yy=0,xy=0;
   for(const [u,v] of points){x+=u;y+=v;xx+=u*u;yy+=v*v;xy+=u*v}
   const n=points.length;xx-=x*x/n;yy-=y*y/n;xy-=x*y/n;
   if((xx+yy)/n<.0001||Math.hypot(xx-yy,2*xy)<.45*(xx+yy))return null;
   const a=.5*Math.atan2(2*xy,xx-yy);
   const sign=points.map(p=>project(diff(p,points[0]),a)[0]).find(x=>Math.abs(x)>.02);
   return sign==null?null:a+(sign<0?Math.PI:0);
 }
 // Rotate the estimated vertical onto +Z without importing the module's yaw.
 function alignTilt(q,reference){
   const [x,y,z]=rotate(q,rotate(reference,[0,0,1],true));
   if(z<.94)return null; // contradictory attitudes, do not snap
   const n=Math.hypot(1+z,x,y),s=(1+z)/n,u=y/n,v=-x/n;
   const [w,i,j,k]=q;
   return [s*w-u*i-v*j,s*i+u*w+v*k,s*j-u*k+v*w,s*k+u*j-v*i];
 }
 // The device protocol encodes gyro at 2000 dps / 32767. A resting
 // axis full of zeros is not evidence of lost low bytes.
 function checkSource(frames){
   const active=[0,0,0],coarse=[0,0,0];
   let previous=null,changes=0,valid=true,totalAngle=0,gyroAngle=0;
   for(const f of frames){
     for(let k=0;k<3;k++){
       const raw=Math.round(f.g[k]*32767/2000);
       if(!raw)continue;
       active[k]++;
       if(raw%256===0)coarse[k]++;
     }
     const norm=Math.hypot(...f.q);
     if(!Number.isFinite(norm)||Math.abs(norm-1)>.02){valid=false;continue}
     if(previous){
       const dot=f.q.reduce((sum,x,k)=>sum+x*previous.q[k],0);
       const angle=2*Math.acos(Math.min(1,Math.abs(dot)/(norm*previous.norm)))*180/Math.PI;
       const dt=f.us!=null?(f.us-previous.us)/1e6:((f.t-previous.t)>>>0)/1000;
       if(angle>3+1200*dt)valid=false;
       if(angle>.06)changes++;
       totalAngle+=angle;
       gyroAngle+=Math.hypot(...f.g)*dt;
     }
     previous={q:f.q,norm,t:f.t,us:f.us};
   }
   const axes=[0,1,2].filter(k=>active[k]>=12&&coarse[k]>=.8*active[k]).map(k=>'XYZ'[k]);
   const usable=valid&&changes>=6&&totalAngle>=.15*gyroAngle;
   return {active,coarse,axes,attitudeValid:valid,attitudeMoving:usable,gyroAngle,
     gravitySource:axes.length&&usable?'module':'fusion',
     reason:!axes.length?'normal':usable?'coarseGyro':'unconfirmedAttitude'};
 }
 class Tracker{
   constructor({monitor=true}={}){this.monitor=monitor;this.lib=new WebAssembly.Instance(wasm).exports;this.reset()}
   reset(){
     this.recent=[];this.sourceCheck=null;this.nextCheck=0;
     this.prev=null;this.ready=false;this.time=0;this.v=zero();this.p=zero();this.filtered=zero();
     this.bias=zero();this.still=0;this.lastA=null;this.prior=null;this.check=0;this.integral=zero();this.trend=zero();
     this.angle=null;this.window=[];this.guard=new VerticalGuard();this.restTime=0;
   }
   push(f){
     const prev=this.prev,dt=!prev?0:f.us!=null?(f.us-prev.us)/1e6:((f.t-prev.t)>>>0)/1000;
     if(prev&&(!(dt>0)||(f.us==null&&dt>2147483)))return;
     const hz=f.hz||50,cut=dt>params.gapMs/1000;
     const gap=!!prev&&(dt>1.5/Math.min(hz,prev.hz||50)||(f.seq!=null&&prev.seq!=null&&f.seq!==(prev.seq+1)%(f.us==null?65536:4294967296)));
     if(!prev)this.start=f.us;
     this.time=f.us==null?Math.round(this.time+1000*dt):(f.us-this.start)/1000;
     this.prev=f;
     if(!prev||cut){
       this.recent=[];this.sourceCheck=null;this.nextCheck=0;
       this.lib.seed(...f.q,hz);this.v=zero();this.filtered=zero();this.still=0;
       this.lastA=this.prior=null;this.window=[];this.ready=true;
     }
     // A one-sample causal hold on abrupt, isolated jumps. Persistent changes pass on the next sample.
     if(prev&&!cut&&prev.hz!==f.hz&&this.orientation)this.lib.seed(...this.orientation,hz);
     const held=this.guard.pending;
     const guarded=this.guard.push(f,gap);
     const jump=!held&&!this.guard.pending&&this.lastA&&norm(diff(guarded,this.lastA))>.38&&norm(f.g)<8;
     const spike=!!(jump&&this.prior&&norm(diff(this.prior,this.lastA))<.04) ||
       (guarded!==f.a && norm(diff(f.a,guarded))>.38);
     const a=spike?this.lastA:guarded;
     this.prior=guarded;this.lastA=a;
     // Gate independently of Fusion. A tilt error can keep its own gravity
     // residual above the stillness threshold indefinitely after a movement.
     const reference=diff(rotate(f.q,f.a),[0,0,1]);
     const quiet=!gap&&!spike&&guarded===f.a&&norm(f.g)<2&&norm(reference)*params.gravity<.14;
     this.restTime=quiet?this.restTime+dt:0;
     let realigned=false;
     if(this.restTime>=.20&&this.orientation&&this.still<.2){
       const residual=diff(rotate(this.orientation,a),[0,0,1]);
       if(norm(residual)*params.gravity>=.14){
         const q=alignTilt(this.orientation,f.q);
         if(q){this.lib.seed(...q,hz);this.still=this.restTime;realigned=true}
       }
     }
     const ptr=this.lib.step(cut||!prev?0:dt,...f.g,...a);
     const data=Array.from(new Float32Array(this.lib.memory.buffer,ptr,7));
     const qFusion=data.slice(0,4);
     this.orientation=qFusion;
     const wasModule=this.sourceCheck?.gravitySource==='module';
     if(this.monitor){
       this.recent.push(f);
       if(this.recent.length>2*hz)this.recent.splice(0,this.recent.length-2*hz);
       if(this.time>=this.nextCheck){
         this.nextCheck=this.time+200;
         const check=checkSource(this.recent);
         // Keep the last confirmed source through quiet periods.
         const recovered=wasModule&&this.sourceCheck.axes.every(axis=>{
           const k='XYZ'.indexOf(axis);
           return check.active[k]>=24&&check.coarse[k]<.5*check.active[k];
         });
         if(!wasModule||recovered||check.axes.length||!check.attitudeValid||
            (check.gyroAngle>15&&!check.attitudeMoving))this.sourceCheck=check;
       }
     }
     const moduleActive=this.sourceCheck?.gravitySource==='module';
     const length=moduleActive?norm(f.q):1;
     const raw=moduleActive?diff(rotate(f.q.map(x=>x/length),a),[0,0,1]).map(x=>x*params.gravity):
       data.slice(4).map(x=>x*params.gravity);
     const switched=wasModule!==moduleActive;
     if(switched){this.bias=zero();this.still=0}
     const still=norm(f.g)<2&&norm(raw)<.14&&!gap;
     this.still=still?this.still+dt:0;
     if(still&&(!prev||this.still>.25)){
       const k=prev?1-Math.exp(-dt/2):1;
       this.bias=this.bias.map((x,i)=>x+k*(raw[i]-x));
     }
     const last=this.filtered, gain=1-Math.exp(-2*Math.PI*params.cutoffHz*dt);
     this.filtered=raw.map((x,i)=>last[i]+gain*(x-this.bias[i]-last[i]));
     if(cut||switched||this.still>.2){this.integral=zero();this.trend=zero();this.v=zero();this.filtered=zero()}
     else if(prev){
       const v=this.v;
       // Suppress slow velocity bias without enforcing positional closure.
       this.integral=this.integral.map((x,i)=>(x+(last[i]+this.filtered[i])*.5*dt)*Math.exp(-params.leak*dt));
       this.trend=this.trend.map((x,i)=>x+(this.integral[i]-x)*(1-Math.exp(-params.baselineRate*dt)));
       this.v=diff(this.integral,this.trend);
       this.p=this.p.map((x,i)=>x+(v[i]+this.v[i])*.5*dt);
     }
     if(this.angle===null){
       this.window.push(this.p);if(this.window.length>hz*4)this.window.shift();
       if(this.window.length>=hz*2&&this.time>=(this.check||0)){
         this.angle=heading(this.window);this.check=this.time+300;
       }
     }
     return {...f,t:this.time,p:this.p,qFusion,velocity:this.v,linearAcc:this.filtered,
       plane:project(this.p,this.angle??0),quality:{gap,cut,spike,realigned,verticalHold:guarded!==f.a,still:this.still>.2,
         ...(this.monitor?{gravitySource:moduleActive?'module':'fusion',gyroWarning:this.sourceCheck?.axes.join('/')||''}:{})}};
   }
 }
 function solve(frames,options){
   const tracker=new Tracker(options);
   const out=frames.map(f=>tracker.push(f));
   const angle=tracker.angle??heading(out.map(f=>f.p))??0;
   for(const f of out)f.plane=project(f.p,angle);
   return {frames:out,angle};
 }
 function exportData(frames,mount,angle){
   return {format:'LeanClub-Solution-1',mount,params,angleRad:angle,
     samples:frames.map(({t,q,qFusion,linearAcc,velocity,p,quality})=>({
       t,qFusion,...(quality?.gravitySource==='module'?{qModule:q}:{}),
       linearAcc,velocity,p,plane:project(p,angle),quality
     }))};
 }
 return {Tracker,solve,exportData,heading,project,params,checkSource};
})();
if(typeof module!=='undefined')module.exports=LeanSolver;
