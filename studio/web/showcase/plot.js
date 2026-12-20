import {fitRep} from './fit.js';

const colors=['#ffc67c','#65ecd7','#99afff'];
function context(canvas){
  const w=canvas.clientWidth, h=canvas.clientHeight, d=Math.min(2,devicePixelRatio||1);
  if(canvas.width!==Math.round(w*d)||canvas.height!==Math.round(h*d)){
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
  }
  const g=canvas.getContext('2d');
  g.setTransform(d,0,0,d,0,0);g.clearRect(0,0,w,h);
  g.lineJoin='round';g.lineCap='round';g.font='12px Segoe UI';
  return {w,h,g};
}
function line(g,pts,color,width=1){
  g.strokeStyle=color;g.lineWidth=width;g.beginPath();
  let pen=false;
  for(const p of pts){
    if(!p){pen=false;continue;}
    if(pen)g.lineTo(...p);else g.moveTo(...p);
    pen=true;
  }
  g.stroke();
}
function dot(g,[x,y],r,c){
  g.fillStyle=c;g.beginPath();g.arc(x,y,r,0,2*Math.PI);g.fill();
}
export function wave(canvas,samples,events,rep,clock){
  const {w,h,g}=context(canvas);
  const a=samples[0]?.[0]||0,b=samples.at(-1)?.[0]||0;
  const x=t=>35+(w-44)*(t-a)/Math.max(.12,b-a);
  let range=1.1;
  for(const s of samples)range=Math.max(range,Math.abs(s[1]),Math.abs(s[2]),Math.abs(s[3]));
  range=Math.ceil(range*2)/2;
  const y=value=>h/2-(h/2-12)*value/range;
  for(const n of [-1,-.5,0,.5,1]){
    const yy=y(n*range);
    line(g,[[35,yy],[w-9,yy]],n===0?'#435978':'#23354b');
    if(Number.isInteger(n)){g.fillStyle='#95abc5';g.fillText((range*n).toFixed(1),0,yy+4);}
  }
  if(!samples.length)return;
  if(rep){
    g.fillStyle='#ae9bff24';g.fillRect(x(rep.start),0,x(rep.end)-x(rep.start),h);
  }
  for(const e of events){
    const pos=x(e.detectedMs/1000);
    if(pos>=35&&pos<=w){
      line(g,[[pos,9],[pos,h-9]],'#65ecd74d');
      dot(g,[pos,6],3,'#65ecd7');
    }
  }
  for(let k=1;k<=3;k++){
    const points=[];
    let prev;
    for(const sample of samples){
      if(prev!=null && sample[0]-prev>.1)points.push(null);
      points.push([x(sample[0]),y(sample[k])]);prev=sample[0];
    }
    line(g,points,colors[k-1],1.4);
  }
  if(clock!=null){
    const pos=x(clock);
    line(g,[[pos,0],[pos,h]],'#fff',1.5);
    g.fillStyle='#eef6fe';g.fillRect(Math.max(33,Math.min(w-57,pos-25)),h-19,53,19);
    g.fillStyle='#0a1422';g.textAlign='center';
    g.fillText(clock.toFixed(2)+' s',Math.max(33,Math.min(w-57,pos-25))+26,h-5);
    g.textAlign='left';
  }
}

// One scale for both outlines. A dashed violet perimeter remains visible
// even when the two estimates agree. Neither box is a position estimate.
export function posture(canvas,sample,yaw=.68,pitch=.38){
  const {w,h,g}=context(canvas);
  if(!sample||!w||!h)return;
  const scale=Math.min(w*.54,h*.58);
  const project=([x,y,z])=>[w/2+scale*(x*Math.cos(yaw)-y*Math.sin(yaw)),
    h/2+scale*((x*Math.sin(yaw)+y*Math.cos(yaw))*Math.sin(pitch)-z*Math.cos(pitch))];
  for(const [q,color,dash] of [[sample.qModule,'#65ecd7',false],[sample.qFusion,'#c2abff',true]]){
    const corners=Array.from({length:8},(_,i)=>project(Motion.rotate(q,
      [(i&1)?.42:-.42,(i&2)?.54:-.54,(i&4)?.12:-.12])));
    g.setLineDash(dash?[4,4]:[]);
    for(let i=0;i<8;i++)for(const bit of [1,2,4]){
      if(!(i&bit))line(g,[corners[i],corners[i+bit]],color,dash?1.7:2.1);
    }
    g.setLineDash([]);
    dot(g,project(Motion.rotate(q,[0,.54,.12])),3,color);
  }
}
// Sagittal plane in body coordinates. On the left arm the camera sees
// forward toward screen-left. Label +Y explicitly and keep one metric scale.
export function profile(canvas,rep,index){
  const {g,w,h}=context(canvas),rows=rep.xyz;
  const y=rows.map(r=>r[2]),z=rows.map(r=>r[3]);
  const lo=Math.min(...y),hi=Math.max(...y),bottom=Math.min(...z),top=Math.max(...z);
  const scale=Math.min((w-24)/Math.max(.15,hi-lo),(h-26)/Math.max(.15,top-bottom));
  const side=rep.side==='右'?1:-1;
  const points=rows.map(r=>[w*.5+side*(r[2]-(lo+hi)/2)*scale,h*.52-(r[3]-(bottom+top)/2)*scale]);
  const turn=rows.findIndex(r=>r[0]>=rep.peak-1e-6);
  line(g,[points[0],points[turn]],'#607994',1);
  line(g,points.slice(0,turn+1),'#65ecd7',2.1);
  line(g,points.slice(turn),'#c2abff',2.1);
  dot(g,points[0],3,'#65ecd7');dot(g,points[index],4,'white');
  g.fillStyle='#b8cce4';g.fillText(side===1?'+Y →':'← +Y',side===1?w-40:6,h*.5);
}
export function spatial(canvas,yaw,pitch,frame,rep,index,comparison){
  const {w,h,g}=context(canvas);
  const radius=rep?Math.max(.03,rep.reach):1;
  const scale=Math.min(w*.39,h*.395)/radius;
  const project=([x,y,z])=>{
    if(rep?.bodyYaw!=null){
      const a=(rep.side==='右'?-1:1)*(yaw+.22);
      const forward=-x*Math.sin(a)+y*Math.cos(a);
      return [w/2-scale*(x*Math.cos(a)+y*Math.sin(a)),
        h*.52+scale*(forward*Math.sin(pitch)-z*Math.cos(pitch))];
    }
    const forward=x*Math.sin(yaw)+y*Math.cos(yaw);
    return [w/2+scale*(x*Math.cos(yaw)-y*Math.sin(yaw)),
      h*.52+scale*(forward*Math.sin(pitch)-z*Math.cos(pitch))];
  };
  for(let j=-8;j<=8;j++){
    const q=radius*j/6;
    for(const s of [1,-1]){
      const grid=[-1.5,1.5].map(i=>project(s===1?[q,i*radius,0]:[i*radius,q,0]));
      line(g,grid,j?'#2a435952':'#38516999');
    }
  }
  if(!rep&&!frame)return;
  if(!rep&&comparison)return posture(canvas,comparison,yaw,pitch);
  const center=project([0,0,0]);
  for(let k=0;k<3;k++){
    const axis=[0,0,0];axis[k]=radius*.75;
    const tip=project(frame&&!rep?Motion.rotate(frame.q,axis):axis);
    line(g,[center,tip],colors[k],rep?1.3:3);dot(g,tip,3,colors[k]);
    g.fillStyle=colors[k];g.fillText('XYZ'[k],tip[0]+8,tip[1]+4);
  }
  if(!rep){
    // Orientation only. No extrapolated position or avatar movement.
    const corners=Array.from({length:8},(_,i)=>project(Motion.rotate(frame.q,
      [(i&1)?.42:-.42,(i&2)?.52:-.52,(i&4)?.12:-.12])));
    for(let i=0;i<8;i++)for(const bit of [1,2,4])
      if(!(i&bit))line(g,[corners[i],corners[i+bit]],i>=4?'#bceeff':'#6986a4',2);
    return;
  }
  const pts=rep.xyz.map(s=>project(s.slice(1)));
  const pivot=rep.xyz.findIndex(s=>s[0]>=rep.peak-1e-6);
  line(g,pts,'#758da977',1.5);
  line(g,pts.slice(0,Math.min(index,pivot)+1),'#65ecd7',3);
  if(index>=pivot)line(g,pts.slice(pivot,index+1),'#c2abff',3);
  dot(g,pts[0],5,'#65ecd7');dot(g,pts[index],8,'#ffffff44');dot(g,pts[index],4,'white');
  g.fillStyle='#b8cce4';g.fillText('每格 '+(radius*100/6).toFixed(1)+' cm',14,h-16);
  if(w>180)g.fillText('拖动旋转',w-80,h-16);
}

// Local, dependency-free alternative to the skinned athlete. Position and
// reach come from the same fit as the main renderer; the other arm is at rest.

const mix = (a,b,u) => a.map((v,i)=>v+(b[i]-v)*u);

export function createSkeleton(canvas) {
  const g = canvas.getContext('2d');
  if (!g) throw Error('无法创建骨架画布');
  let selection, samples, top, side, band, shoulder, fixed, bounds, key;

  function load(rep, exercise, wrist) {
    selection = rep;
    key = exercise + '/' + wrist;
    side = wrist.startsWith('右') ? -1 : 1;
    band = wrist.includes('大臂');
    shoulder = [.185*side,0,0];
    const shift = ([x,y,z]) => [x+shoulder[0],y,z];
    samples = (rep.live?rep:fitRep(rep,exercise,wrist)).samples.map(({anchor,elbow,hand,gap}) =>
      ({anchor:shift(anchor),elbow:shift(elbow),hand:shift(hand),gap}));
    top = rep.live?samples.length-1:rep.xyz.findIndex(p=>p[0]>=rep.peak-1e-6);
    if (top<0) top=samples.length-1;
    fixed = {
      neck:[0,0,.11], head:[0,-.025,.196], nose:[0,-.109,.184],
      chest:[0,0,-.054], waist:[0,.016,-.391], hips:[0,.016,-.454],
      far:[-shoulder[0],0,0], bent:[-.236*side,.026,-.294],
      palm:[-.258*side,-.039,-.544]
    };
    // Every frame uses the bounds of the full rep. Never zoom with the hand.
    bounds = [[-.25,0,.32],[.25,0,.32],[0,0,-.61],...Object.values(fixed),
      ...(rep.live?[[.78*side,-.1,.02],[.2*side,-.5,-.52],[.2*side,0,.57]]:
        samples.flatMap(s=>[s.anchor,s.elbow,s.hand]))];
  }

  function draw(rep,index,exercise,wrist,yaw=.68,pitch=.38) {
    if (rep.live || selection!==rep || key!==exercise+'/'+wrist) load(rep,exercise,wrist);
    const sample = samples[index];
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return sample.gap;
    const dpr = Math.min(2,globalThis.devicePixelRatio || 1);
    if (canvas.width!==Math.round(w*dpr)) canvas.width=Math.round(w*dpr);
    if (canvas.height!==Math.round(h*dpr)) canvas.height=Math.round(h*dpr);
    g.setTransform(dpr,0,0,dpr,0,0);
    g.clearRect(0,0,w,h);

    const angle=side*(yaw+(exercise==='哑铃侧平举'?.08:.22)), c=Math.cos(angle), s=Math.sin(angle);
    const u=Math.sin(pitch), v=Math.cos(pitch);
    function camera([x,y,z]) {
      const towards = s*x-c*y;
      return [c*x+s*y,u*towards-v*z,v*towards+u*z];
    }
    let left=Infinity,right=-Infinity,up=Infinity,down=-Infinity;
    for (const p of bounds) {
      const [x,y]=camera(p);
      left=Math.min(x,left);right=Math.max(x,right);
      up=Math.min(y,up);down=Math.max(y,down);
    }
    // Leave room for the lower-left trajectory inset and upper-right button.
    const lo=.28*w+15, hi=w-14;
    const scale=Math.max(1,Math.min((hi-lo)/(right-left+.11),.92*h/(down-up+.07)));
    const x0=Math.max(lo+.055*scale+scale*(right-left)/2, .565*w);
    const center=Math.min(hi-.055*scale-scale*(right-left)/2,x0);
    function project(point) {
      const [x,y,z]=camera(point);
      return [center+scale*(x-(left+right)/2), h*.505+scale*(y-(up+down)/2),z];
    }
    const parts=[];
    function joint(p,r,bright=false,oval=1) {
      const [x,y,z]=project(p),a=scale*r;
      parts.push({z:z+.002, paint(){
        const fill=g.createRadialGradient(x-.3*a,y-.44*a,.06*a,x,y,a*oval);
        fill.addColorStop(0,bright?'#e8fff9':'#cbddee');
        fill.addColorStop(.55,bright?'#74d8cb':'#728caa');
        fill.addColorStop(1,bright?'#244664':'#253651');
        g.beginPath();g.ellipse(x,y,a,a*oval,0,0,2*Math.PI);
        g.fillStyle=fill;g.fill();
      }});
    }
    function bone(a,b,r1,r2,bright=false) {
      const [x,y,z]=project(a),[xx,yy,zz]=project(b);
      const len=Math.hypot(xx-x,yy-y),r=r1*scale,t=r2*scale;
      parts.push({z:(z+zz)/2,paint(){
        g.save();
        g.translate(x,y);g.rotate(Math.atan2(yy-y,xx-x));
        const shade=g.createLinearGradient(0,-r,0,r);
        const colors=bright ? ['#375f78','#85c4ce','#5392a5','#253e5e']
                             : ['#263952','#7996b7','#476181','#1e314d'];
        colors.forEach((color,i)=>shade.addColorStop([0,.28,.67,1][i],color));
        g.beginPath();g.moveTo(0,-r);g.lineTo(len,-t);
        g.arc(len,0,t,-Math.PI/2,Math.PI/2);
        g.lineTo(0,r);g.arc(0,0,r,Math.PI/2,3*Math.PI/2);
        g.fillStyle=shade;g.fill();g.restore();
      }});
    }

    const f=fixed;
    bone(f.chest,f.neck,.057,.045);
    joint(f.head,.078,false,1.23);
    joint(f.nose,.015);
    bone(f.waist,f.hips,.105,.121);
    bone(f.chest,f.waist,.151,.091);
    bone(f.far,shoulder,.055,.055);
    bone(f.far,f.bent,.044,.03);bone(f.bent,f.palm,.032,.021);
    joint(f.far,.047);joint(f.bent,.032);joint(f.palm,.03);
    const {hand,elbow,anchor,gap}=sample;
    bone(shoulder,elbow,.046,.031,true);bone(elbow,hand,.034,.021,true);
    joint(shoulder,.047,true);joint(elbow,.033,true);joint(hand,.03,true);
    for (const part of parts.sort((a,b)=>a.z-b.z)) part.paint();

    g.lineCap='round';g.lineJoin='round';
    const points=samples.map(p=>project(p.anchor));
    for (const [from,to,color] of [[0,top,'#5afde5'],[top,points.length-1,'#c7a7ff']]) {
      if (to<=from) continue;
      g.beginPath();g.moveTo(points[from][0],points[from][1]);
      for(let i=from+1;i<=to;i++) g.lineTo(points[i][0],points[i][1]);
      g.lineWidth=4;g.strokeStyle='#0a183a99';g.stroke();
      g.lineWidth=2;g.strokeStyle=color;g.stroke();
    }
    const [ax,ay]=project(anchor);
    const [mx,my]=project(band?mix(shoulder,elbow,2/3):hand);
    if(Math.hypot(mx-ax,my-ay)>7) {
      g.beginPath();g.moveTo(ax,ay);g.lineTo(mx,my);
      g.lineWidth=1;g.strokeStyle='#ffc67c';g.stroke();
    }
    for (const [x,y,r,color] of (rep.live?[[mx,my,6,'#ffb65a']]:[[mx,my,6,'#ffb65a'],[ax,ay,3.5,'#fff']])) {
      g.beginPath();g.arc(x,y,r,0,Math.PI*2);
      g.lineWidth=1.2;g.strokeStyle='#102038';g.stroke();g.fillStyle=color;g.fill();
    }
    return gap;
  }
  return {draw};
}
