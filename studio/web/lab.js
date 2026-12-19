// Shared orthographic views, current time and discontinuities.
function labAttitude(f){
 return f.quality?.gravitySource==='module'?f.q:(f.qFusion||f.q);
}
function benchDemo(){
 const frames=Motion.demo(),tau=Math.PI*2;
 function pos(t){
   const phase=t*tau/3.2,h=(1-Math.cos(phase))/2;
   return [.145*h+.072*Math.sin(Math.PI*h)+.022*Math.sin(phase),
     .033*Math.sin(phase+.24*t)+.024*h*Math.sin(1.8*t),.49*h+.013*Math.sin(t*3)];
 }
 return frames.map(f=>{
   const t=f.t/1000,p=pos(t),a=p.map((x,i)=>(pos(t+.01)[i]+pos(t-.01)[i]-2*x)/.000980665);
   a[2]+=1;
   return {...f,p,a:Motion.rotate(f.q,a,true)};
 });
}
class LabScene extends Scene{
 constructor(canvas,refresh){
   super(canvas,refresh);
   this.angle=0;this.clearAt=-1;
   const gl=canvas.getContext('webgl2',{antialias:true,alpha:true});
   if(!gl)return;
   const T=THREE;
   this.renderer=new T.WebGLRenderer({canvas,context:gl,antialias:true,alpha:true});
   this.renderer.setPixelRatio(Math.min(devicePixelRatio,2));
   this.world=new T.Scene();
   this.cam=new T.OrthographicCamera(-1,1,1,-1,.01,500);
   this.grid=new T.GridHelper(4,24,0xa5bed9,0xd5e3f1);
   this.grid.rotation.x=Math.PI/2;
   this.dot=new T.Mesh(new T.SphereGeometry(1,24,16),new T.MeshBasicMaterial({color:0xff6d32,depthTest:false}));
   this.dot.renderOrder=3;
   this.material=new T.LineMaterial({linewidth:4.6,vertexColors:true,depthTest:false});
   this.world.add(this.dot,this.grid);
 }
 set(name){
   super.set(name);this.name=name;
   this.a=name==='side'?-Math.PI/2:name==='3d'?-1.05:0;
   this.b=name==='3d'?.41:name==='top'?Math.PI/2:0;
 }
 draw(frames,index,mode){
   const t=frames[index]?.t||0,trail=$('trail').checked;
   let start=0;
   while(start<=index&&(frames[start].t<this.clearAt||trail&&frames[start].t<t-3000))start++;
   const points=[],cuts=[],step=Math.max(1,Math.ceil((index-start)/4000));
   let cut=false;
   for(let i=start;i<=index;i++){
     const f=frames[i];cut||=!!f.quality?.cut||i>start&&f.t-frames[i-1].t>100;
     if((i-start)%step&&i!==index)continue;
     points.push(LeanSolver.project(mode==='q'?Motion.rotate(labAttitude(f),[1,0,0]):f.p,this.angle));
     cuts.push(cut);cut=false;
   }
   const min=[0,1,2].map(k=>points.length?Math.min(...points.map(p=>p[k])):0);
   const max=min.map((_,k)=>points.length?Math.max(...points.map(p=>p[k])):0);
   const center=min.map((x,i)=>(x+max[i])/2),span=Math.max(.12,...min.map((x,i)=>max[i]-x));
   const pts=points.map(p=>p.map((x,i)=>(x-center[i])/span));
   let color=0x00ad97;
   const stroke=points.map((p,i)=>{
     if(i&&Math.abs(p[2]-points[i-1][2])>1e-5)color=p[2]>points[i-1][2]?0x00ad97:0x2b59ef;
     return color;
   });
   function projection(canvas,k){
     const {ctx:c,w,h}=setupCanvas(canvas);
     if(!w||!h)return;
     const scale=Math.min(w*.83,h*.84)*(k==null?this.zoom:1);
     c.lineWidth=1;c.strokeStyle='#e4edf6';c.beginPath();
     for(let j=-10;j<=10;j++){
       c.moveTo(w/2+j*24,0);c.lineTo(w/2+j*24,h);
       c.moveTo(0,h/2+j*24);c.lineTo(w,h/2+j*24);
     }
     c.stroke();
     const A=Math.cos(this.a),B=Math.sin(this.a),C=Math.cos(this.b),D=Math.sin(this.b);
     const xy=p=>k==null?[w/2+scale*(A*p[0]+B*p[1]),h/2-scale*(C*p[2]+D*(A*p[1]-B*p[0]))]:
       [w/2+p[k]*scale,h/2-p[2]*scale];
     c.lineCap='round';c.lineWidth=3.4;
     for(let i=1;i<pts.length;i++){
       if(cuts[i])continue;
       c.strokeStyle=stroke[i]===0x00ad97?'#00ad97':'#2b59ef';
       c.beginPath();c.moveTo(...xy(pts[i-1]));c.lineTo(...xy(pts[i]));c.stroke();
     }
     if(pts.length){c.beginPath();c.arc(...xy(pts.at(-1)),5.5,0,7);c.fillStyle='#ff6d32';c.fill();c.strokeStyle='white';c.lineWidth=2;c.stroke()}
   }
   if(!$('planes').hidden){projection.call(this,$('xz'),0);projection.call(this,$('yz'),1)}
   if(!this.renderer)return projection.call(this,this.canvas);
   const T=THREE,w=this.canvas.clientWidth,h=this.canvas.clientHeight;
   if(!w||!h)return;
   this.renderer.setSize(w,h,false);
   const cam=this.cam,r=.73/this.zoom;
   Object.assign(cam,{left:-r*w/h,right:r*w/h,top:r,bottom:-r});
   cam.up.set(0,0,1);
   cam.position.set(5*Math.sin(this.a)*Math.cos(this.b),-5*Math.cos(this.a)*Math.cos(this.b),5*Math.sin(this.b));
   cam.lookAt(0,0,0);cam.updateProjectionMatrix();
   this.grid.position.z=(min[2]-center[2])/span-.025;
   this.grid.visible=Math.abs(this.b)>.05;
   if(this.line){this.world.remove(this.line);this.line.geometry.dispose();this.line=null}
   const v=[],colors=[],col=new T.Color(),white=new T.Color(0xffffff);
   for(let i=1;i<pts.length;i++){
     if(cuts[i]||pts[i].every((x,k)=>x===pts[i-1][k]))continue;
     for(const j of [i-1,i]){
       v.push(...pts[j]);
       col.setHex(stroke[i]);
       col.lerp(white,.58*(1-j/pts.length));
       colors.push(col.r,col.g,col.b);
     }
   }
   if(v.length){
     const geometry=new T.LineSegmentsGeometry().setPositions(v).setColors(colors);
     this.line=new T.LineSegments2(geometry,this.material);
     this.world.add(this.line);
   }
   this.dot.visible=!!pts.length;
   if(pts.length){this.dot.position.set(...pts.at(-1));this.dot.scale.setScalar(r*17/h)}
   this.renderer.render(this.world,cam);
 }
}
function installLab(){
 installHeightReview();
 lifts.install();
 $('focusLift').onclick=()=>lifts.select(0);
 $('trail').onchange=()=>dirty=true;
 $('clearPath').onclick=()=>{
   const f=recording?take:isLive?liveFrames:clip.frames;
   scene.clearAt=scene.clearAt>=0?-1:(recording||isLive?duration(f):cursor);
   $('clearPath').textContent=scene.clearAt>=0?'显示全部':'清空轨迹';dirty=true;
 };
 $('orient').onclick=()=>{
   const f=recording?take:isLive?liveFrames:clip.frames;
   const a=LeanSolver.heading(f.slice(0,recording||isLive?undefined:f.findLastIndex(x=>x.t<=cursor)+1).slice(-200).map(x=>x.p));
   if(a==null)return toast('水平运动不足，保留当前方向');
   scene.manual=a;scene.set('3d');dirty=true;
 };
 $('solve').onclick=()=>{
   if(!clip.frames.length||recording||isLive)return;
   const method=$('algorithm').value;
   let result;
   try{
     result=method==='curl'?LeanCurl.solve(clip.frames,lifts.options()):method==='adaptive'?LeanAdaptive.solve(clip.frames):method==='stream'?LeanSolver.solve(clip.frames)
       :LeanReconstruct.solve(clip.frames,{gravitySource:method==='module'?'module':'fusion'});
   }
   catch(e){return toast(e.message)}
   clip={...clip,frames:result.frames,angle:result.angle,solverParams:result.params};scene.clearAt=-1;$('clearPath').textContent='清空轨迹';
   scene.manual=null;dirty=true;
   if(method==='curl'){
     const info=result.params.curl;
     $('mode').value='p';$('trail').checked=false;
     if(info.reliable)scene.set('main');
     return toast(info.reliable?'弯举侧视已完成，点击序号查看单次轨迹':'未找到至少两次方向一致的弧线，保留 V5 轨迹');
   }
   const short=result.frames.some(f=>f.quality.reconstruction==='insufficient');
   const adaptive=result.params?.blocks?.some(b=>b.reason==='rhythm');
   toast(short?'不足 1 秒的片段已跳过':method==='adaptive'?(adaptive?'已完成 V5 自适应重建':'没有稳定重复节奏，V5 沿用 V4 轨迹'):method==='module'?'已按模块姿态去除重力并重建轨迹':method==='offline'?'已完成 V4 离线重建，原始采样已保留':'已用 V3 实时积分重新解算');
 };
 $('solution').onclick=()=>{
   const frames=clip.frames[0]?.qFusion?clip.frames:LeanSolver.solve(clip.frames).frames.map((f,i)=>({...f,p:clip.frames[i].p}));
   const data=LeanSolver.exportData(frames,clip.mount||$('mount').value,scene.angle);
   data.repetitions=LeanRepetitions.analyze(frames,lifts.options());
   if(!clip.frames[0]?.qFusion)data.positionSource=clip.simulated?'simulation':'recording';
   if(clip.solverParams)data.params=clip.solverParams;
   if([5,6].includes(data.params.revision))data.height=LeanHeight.profile(frames,{mount:data.mount,curlAngle:data.params.curl?.angle});
   data.name=clip.name;data.simulated=!!clip.simulated;
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
   a.download='LeanClub-Lab-solution-'+Date.now()+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);$('modal').close();
 };
}
