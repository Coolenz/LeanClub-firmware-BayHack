'use strict';
// Deterministic physics fixture. Only raw sensor frames are visible to the solver.
const fs=require('node:fs'),path=require('node:path'),z=require('node:zlib');
const {rotate}=require('../web/motion');
const root=path.resolve(__dirname,'../recordings/research/MotionSet');
const rad=Math.PI/180, {sin,cos,PI}=Math, G=9.80665;
function random(seed){
 let n=seed>>>0;
 const u=()=>((n=Math.imul(1664525,n)+1013904223>>>0)+.5)/4294967296;
 const normal=()=>Math.sqrt(-2*Math.log(u()))*cos(2*PI*u());
 return {u,normal};
}
const xyz=f=>[f(0),f(1),f(2)];
function mul([w,x,y,z],[a,b,c,d]){
 return [w*a-x*b-y*c-z*d,w*b+x*a+y*d-z*c,w*c-x*d+y*a+z*b,w*d+x*c-y*b+z*a];
}
function quat(x,y,z){
 const [a,b,c]=[x*rad/2,y*rad/2,z*rad/2];
 return [cos(a)*cos(b)*cos(c)+sin(a)*sin(b)*sin(c),sin(a)*cos(b)*cos(c)-cos(a)*sin(b)*sin(c),
 cos(a)*sin(b)*cos(c)+sin(a)*cos(b)*sin(c),cos(a)*cos(b)*sin(c)-sin(a)*sin(b)*cos(c)];
}
function euler([w,x,y,z]){
 return [Math.atan2(2*(w*x+y*z),1-2*(x*x+y*y)),Math.asin(Math.max(-1,Math.min(1,2*(w*y-z*x)))),
 Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z))].map(v=>Math.round(v/rad*100)/100);
}
const profiles=[
 // accelerometer white noise and bias (g), gyro noise and bias (deg/s), drop rate, spike rate
 [.0007,.002,.06,.04,.001,.0003],
 [.0018,.005,.16,.12,.004,.001],
 [.004,.009,.32,.28,.012,.002]
];
const smooth=x=>x*x*x*(10+x*(-15+6*x));
function trajectory({mode,period,seed,sideMetres}){
 const {u}=random(seed),amp=.30+.32*u(),randomSide=[0,.01,.02,.05][Math.floor(4*u())],side=sideMetres??randomSide,
  reach=.055+.085*u(),tilt=1+6*u(),left=u()<.5?-1:1,asym=.34+.31*u();
 const rest=mode==='rest',open=mode==='transfer',curl=mode==='curl';
 const partial=!open&&!rest&&u()<.22, holds=u()<.34, fatigue=u()*.18;
 const reps=rest?0:open?1:5+Math.floor(u()*3),parts=[];
 let now=rest?12:partial?-.2*period:.8+u();
 const add=(a,b,t)=>{parts.push({a,b,t,start:now});now+=t};
 for(let i=0;i<reps;i++){
   const f=1-fatigue*i/reps, T=period*(.92+.16*u());
   add(0,f,T*asym);
   if(holds)add(f,f,.15+.45*u());
   if(!open)add(f,0,T*(1-asym));
   if(holds&&!open)add(0,0,.12+.38*u());
 }
 const duration=now+(partial?-.12*period:.8+u());
 const shape=t=>{
   const b=parts.find(s=>s.start+s.t>=t);
   const h=rest?0:!b?+open:b.a+(b.b-b.a)*smooth(Math.max(0,(t-b.start)/b.t));
   // Y is an independent out-of-plane excursion, including null controls.
   let x=0,y=side*left*sin(PI*h),z=amp*h,r=tilt*sin(PI*h),p=tilt*h;
   if(mode==='bench'){x=reach*h+.026*sin(PI*h);z=-z}
   if(mode==='row'){x=amp*h;z=.06*sin(PI*h)}
   if(mode==='shoulder'){x=-.065*sin(PI*h);p+=19*h}
   if(curl){
     const angle=(-66+124*h)*rad,L=.27+amp*.16;
     x=L*(cos(angle)-cos(-66*rad))+.03*h;
     z=L*(sin(angle)-sin(-66*rad)); p=-124*h;r+=25*h;
   }
   if(mode==='vertical'){x=y=r=p=0}
   if(open){x=reach*h;y=side*h}
   return {p:[x,y,z],q:quat(r,p,tilt*.6*sin(PI*h))};
 };
 return {shape,duration,side,partial,holds,reps};
}
function simulate(config){
 const {mode,hz,seed,angle,noise,variant}=config;
 const {shape,duration,side,partial,holds,reps}=trajectory(config);
 const {u,normal}=random(seed^((variant+1)*0x5ba1d19));
 const [sa,ba,sg,bg,loss,spikes]=profiles[noise],mount=quat(angle,0,360*u()-180);
 const accelBias=xyz(()=>ba*normal()),gyroBias=xyz(()=>bg*normal()),scale=xyz(()=>normal()*ba*.4);
 const tilt=xyz(()=>normal()*.26),drift=normal()*.035,frames=[],truth=[];
 const h=.00065,round=(v,k=1e6)=>Math.round(v*k)/k,quant=(x,v)=>round(Math.max(-32767,Math.min(32767,Math.round(x*32767/v)))*v/32767,1e8);
 let dropped=0,impulses=0,repeats=0;
 for(let i=0;i<=duration*hz;i++){
   if(i>0&&u()<loss){dropped++;continue}
   const us=Math.round((i+(i?(.024*(u()-.5)):0))*1e6/hz),t=us/1e6;
   const l=shape(t-h),c=shape(t),r=shape(t+h),q=mul(c.q,mount);
   const acc=xyz(j=>(l.p[j]+r.p[j]-2*c.p[j])/(h*h*G)+(j===2?1:0));
   const [w,x,y,z]=q,qdot=mul(r.q.map((v,j)=>(v-l.q[j])/(2*h)),mount);
   const rate=mul([w,-x,-y,-z],qdot).slice(1).map(v=>2*v/rad);
   const specific=rotate(q,acc,true);
   const a=xyz(j=>quant(specific[j]*(1+scale[j])+accelBias[j]+normal()*sa,16));
   const g=xyz(j=>quant(rate[j]+gyroBias[j]+normal()*sg,2000));
   const measured=mul(quat(tilt[0]+normal()*.035,tilt[1]+normal()*.035,tilt[2]+t*drift),q);
   const qm=measured.map(v=>round(v,16384));
   let fault=0;
   if(i>0&&u()<spikes){const j=Math.floor(3*u());a[j]=quant(a[j]+(u()<.5?-1:1)*(.3+u()*.9),16);fault=1;impulses++}
   else if(i>0&&u()<.009){for(let j=0;j<3;j++){a[j]=frames.at(-1).a[j];g[j]=frames.at(-1).g[j]}fault=2;repeats++}
   frames.push({t:us/1000,us,seq:i,hz,a,g,m:[0,0,0],q:qm,r:euler(qm),p:[0,0,0]});
   truth.push([us,...c.p.map(v=>round(v)),fault]);
 }
 const meta={...config,side,partial,holds,reps,dropped,impulses,repeats,n:frames.length};
 return {meta,raw:{format:'MotionLab-1',name:config.id,simulated:true,mount:'equipment',frames},truth};
}
function configs(){
 const a=[];let n=0;
 for(const mode of ['bench','curl','shoulder','vertical','row','transfer','rest']){
  for(const period of mode==='rest'?[0]:[2,3,4,6,8]){
   for(let i=0;i<12;i++){
    const seed=(993127+Math.imul(++n,2654435761))>>>0;
    for(let variant=0;variant<2;variant++){
      const angle=variant?[45,90,180,127][(n+Math.floor(n/12))%4]:0;
      const split=i<8?'train':i<10?'validation':'test';
      const id=mode+'-'+period+'s-'+i+'-'+angle;
      a.push({id,split,mode,period,seed,hz:i%2?100:50,noise:(i+variant+Math.floor((n-1)/12))%3,variant,angle});
    }
   }
  }
 }
 return a;
}
function generate(){
 for(const name of ['raw','truth'])fs.mkdirSync(path.join(root,name),{recursive:true});
 const list=configs(),index=[];
 for(const cfg of list){
   const {meta,raw,truth}=simulate(cfg);
   for(const [key,v] of [['raw',raw],['truth',truth]]){
     fs.writeFileSync(path.join(root,key,meta.id+'.json.gz'),z.gzipSync(JSON.stringify(v),{level:2}));
   }
   index.push(meta);
   if(index.length%120===0)console.log(index.length,'of',list.length);
 }
 fs.writeFileSync(path.join(root,'index.json'),JSON.stringify(index,null,1));
 console.log(index.length,'sequences',index.reduce((x,y)=>x+y.n,0),'samples');
}
if(require.main===module)generate();
module.exports={simulate,configs,root,euler};
