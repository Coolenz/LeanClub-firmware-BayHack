function setupCanvas(el){
  const d=Math.min(devicePixelRatio,2), w=el.clientWidth,h=el.clientHeight;
  if(el.width!==Math.round(w*d) || el.height!==Math.round(h*d)){
    el.width=Math.round(w*d); el.height=Math.round(h*d);
  }
  const ctx=el.getContext('2d');
  ctx.setTransform(d,0,0,d,0,0); ctx.clearRect(0,0,w,h);
  return {ctx,w,h};
}
const colors=['#2465f4','#05ac8d','#f57944'];
function graph(el,values,key,index){
  const {ctx:c,w,h}=setupCanvas(el);
  if(!h || !w) return;
  c.lineWidth=1;c.strokeStyle='#e1e8f2'; c.setLineDash([3,4]);
  for(let i=0;i<3;i++){
    const y=6+(h-12)*i/2;
    c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke();
  }
  c.setLineDash([]);
  if(index<0) return;
  const start=Math.max(0,index-240), t=values[index].t;
  let bound=key==='a'?1.12:key==='g'?15:35;
  for(let i=start;i<=index;i++) for(let j=0;j<3;j++) bound=Math.max(bound,Math.abs(values[i][key][j])*1.05);
  for(let j=0;j<3;j++){
    c.beginPath();c.lineWidth=1.7;c.strokeStyle=colors[j];c.lineCap='round';c.lineJoin='round';
    let x,y;
    for(let i=start;i<=index;i++){
      x=w-4-(t-values[i].t)/4800*(w-4); y=h/2-values[i][key][j]/bound*(h/2-5);
      if(i===start||values[i].t-values[i-1].t>120) c.moveTo(x,y);
      else c.lineTo(x,y);
    }
    c.stroke();
    c.fillStyle=colors[j]; c.beginPath(); c.arc(x,y,3,0,2*Math.PI); c.fill();
  }
}

class Scene {
  constructor(canvas,refresh){
    this.canvas=canvas;this.refresh=refresh;this.set('3d');
    let drag;
    canvas.onpointerdown=e=>{
      canvas.setPointerCapture(e.pointerId);
      drag={x:e.clientX,y:e.clientY,a:this.a,b:this.b};
    };
    canvas.onpointermove=e=>{
      if(!drag)return;
      this.a=drag.a+(e.clientX-drag.x)*.008;
      this.b=Math.max(-1.45,Math.min(Math.PI/2,drag.b+(e.clientY-drag.y)*.007));
      this.highlight('3d');refresh();
    };
    canvas.onlostpointercapture=()=>drag=null;
    canvas.onwheel=e=>{e.preventDefault(); this.zoomBy(Math.exp(-e.deltaY*.001))};
  }
  highlight(v){document.querySelectorAll('[data-view]').forEach(el=>{
    el.classList.toggle('selected',el.dataset.view===v);
    el.setAttribute('aria-pressed',el.dataset.view===v);
  })}
  set(view){
    this.highlight(view);
    this.a=view==='3d'?-.27:0;
    this.b=view==='3d'?.60:view==='top'?Math.PI/2:0;
    this.zoom=1;
  }
  zoomBy(k){this.zoom=Math.max(.28,Math.min(5,this.zoom*k));this.refresh()}
  draw(frames,idx,mode){
    const {ctx:c,w,h}=setupCanvas(this.canvas);
    if(!h||!w)return;
    const rad=mode==='q', small=w<520, A=Math.cos(this.a),B=Math.sin(this.a),
      C=Math.cos(this.b),D=Math.sin(this.b);
    const camera=([x,y,z])=>[A*x-B*y,-D*(B*x+A*y)-C*z];
    const get=f=>rad?Motion.rotate(f.q,[1,0,0]):f.p;
    const pts=[],step=Math.max(1,Math.ceil(frames.length/1800));
    let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity,z0=Infinity,z1=-Infinity;
    for(let i=0;i<frames.length;i+=step) {
      const a=get(frames[i]);pts.push({i,a});
      x0=Math.min(x0,a[0]);x1=Math.max(x1,a[0]);y0=Math.min(y0,a[1]);y1=Math.max(y1,a[1]);
      z0=Math.min(z0,a[2]);z1=Math.max(z1,a[2]);
    }
    if(!pts.length||rad){x0=y0=z0=-1;x1=y1=z1=1}
    const mid=[(x0+x1)/2,(y0+y1)/2,(z0+z1)/2],floor=z0-Math.max(.02,(z1-z0)*.12);
    const center=camera(mid);
    let spanX=.12,spanY=.1;
    for(const {a} of pts){
      const [x,y]=camera(a);
      spanX=Math.max(spanX,Math.abs(x-center[0]));spanY=Math.max(spanY,Math.abs(y-center[1]));
    }
    const scale=Math.min(w*(small?.35:.385)/spanX,h*.37/spanY,rad?h*.45:Infinity)*this.zoom;
    const project=a=>{const [x,y]=camera(a);return [w*.49+(x-center[0])*scale,h*.49+(y-center[1])*scale]};
    const base=a=>project([a[0],a[1],floor]);
    const line=(points,stroke,thick=1,dash=[])=>{
      if(points.length<2)return;
      c.strokeStyle=stroke;c.lineWidth=thick;c.setLineDash(dash);c.beginPath();
      c.moveTo(...points[0]);
      for(let i=1;i<points.length;i++) c.lineTo(...points[i]);
      c.stroke();c.setLineDash([]);
    };
    const circle=([x,y],r,fill,stroke='',width=1)=>{
      c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fillStyle=fill;c.fill();
      if(stroke){c.lineWidth=width;c.strokeStyle=stroke;c.stroke()}
    };
    const polygon=(points,col)=>{
      c.beginPath(); c.moveTo(...points[0]);points.slice(1).forEach(p=>c.lineTo(...p));c.closePath();c.fillStyle=col;c.fill();
    };
    // Faded ground with lines spaced at a round world-space interval.
    const ideal=(small?26:41)/scale,unit=Math.pow(10,Math.floor(Math.log10(ideal)));
    const spacing=unit*[1,2,5,10].find(n=>n*unit>=ideal);
    const groundY=base(mid)[1], dim=Math.hypot(w,h)*1.45/scale, top=Math.max(8,groundY-h*.58);
    if(Math.abs(D)>.065) {
      const fade=c.createLinearGradient(0,top,0,Math.max(h,top+1));
      fade.addColorStop(0,'#aec2dc00');fade.addColorStop(.55,'#afc5e060');fade.addColorStop(1,'#abc1df87');
      for(let j=0;j<2;j++){
        const n=Math.min(85,Math.ceil(dim/spacing/Math.abs(D)));
        c.beginPath();
        for(let i=-n;i<=n;i++){
          const p=[...mid];p[j]=Math.round(mid[j]/spacing)*spacing+i*spacing;
          p[1-j]-=dim/Math.abs(D);
          c.moveTo(...base(p));p[1-j]+=2*dim/Math.abs(D);c.lineTo(...base(p));
        }
        c.lineWidth=.85;c.strokeStyle=fade;c.stroke();
      }
    }else{
      const step=spacing*scale;
      for(let i=-24;i<=24;i++){
        const x=w/2+i*step,y=h/2+i*step;
        line([[0,y],[w,y]],'#e0e8f4');line([[x,12],[x,h]],'#e0e8f4');
      }
    }
    c.lineJoin=c.lineCap='round';
    if(idx>=0){
      const cursor=get(frames[idx]), point=project(cursor);
      const before=pts.filter(p=>p.i<idx).map(p=>p.a);before.push(cursor);
      const tail=[point,...pts.filter(p=>p.i>idx).map(p=>project(p.a))];
      const track=before.map(project);
      if(Math.abs(C)>.1){
        line(before.map(base),'#99b7dd55',small?2:3,[4,5]);
        for(let i=0;i<before.length;i+=Math.max(1,Math.floor(pts.length/14))){
          line([base(before[i]),track[i]],'#a6bfe372',1,[2,5]);
          circle(base(before[i]),2,'#b6cde8');
        }
        line([base(cursor),point],'#487dfeaa',1.3,[3,5]);
        circle(base(cursor),4,'#fafcff','#7d9dea',1.6);
      }
      if(rad){
        line([project([0,0,0]),point],'#1ba0d7',2.5,[4,5]);
        circle(project([0,0,0]),4,'#254f93');
      }
      line(tail,'#aebfdf',small?2:3,[6,7]);
      line(track,'#fff',small?6:9);
      // Time-coded stroke, thickening very slightly towards the moving tip.
      for(let i=1;i<track.length;i++){
        const t=i/track.length;
        const col='hsl('+(248-67*t)+' 87% '+(65-23*t)+'%)';
        line([track[i-1],track[i]],col,(small?3.6:5.7)*(.76+.3*t));
      }
      const first=track[0];
      circle(first,7,'#fff','#7458f8',2.2);circle(first,3,'#7458f8');
      c.font='500 12px "Microsoft YaHei"';c.textAlign='center';c.fillStyle='#60599c';
      if(Math.hypot(point[0]-first[0],point[1]-first[1])>48)c.fillText('起点',first[0],first[1]-15);
      const [x,y]=point;
      circle(point,small?13:18,'#07bcb824','#23c3c28c');
      circle(point,small?7:9,'#03b4b4','#fff',3);
      // Tiny attitude-oriented craft. Local +X is the nose.
      const tip=(a,b,d)=>{const [u,v]=camera(Motion.rotate(frames[idx].q,[a,b,d]));return [x+u*(small?.78:1.26),y+v*(small?.78:1.26)]};
      const s=tip(34,0,0),l=tip(-14,-18,0),r=tip(-14,18,0),k=tip(-7,0,0),j=tip(-8,0,11);
      c.save();c.shadowColor='#1354df47';c.shadowBlur=10;c.shadowOffsetY=4;
      polygon([s,l,k,r],'#174ac8');c.restore();
      polygon([s,r,k],'#3279ff');polygon([s,l,k],'#1b42bf');polygon([s,k,j],'#97ceff');
      line([s,l,k,r,s],'#fff',1.2);
    }
    // Fixed orientation triad follows camera rotation.
    const ox=small?42:61,oy=h-(small?36:45),L=small?21:27;
    c.font='bold 11px "Segoe UI"';c.textAlign='center';
    for(let i=0;i<3;i++){
      const dir=[0,0,0];dir[i]=1;
      const [x,y]=camera(dir);if(Math.hypot(x,y)<.18)continue;
      const tip=[ox+x*L,oy+y*L];
      line([[ox,oy],tip],colors[i],2);
      circle(tip,2.5,colors[i]);
      c.fillStyle=colors[i];c.fillText('XYZ'[i],ox+x*(L+13),oy+y*(L+13)+4);
    }
    circle([ox,oy],3,'white','#93a5bf',1.4);
    if(idx>=0&&!small){
      const x=w-103,y=h-21;
      c.fillStyle='#778ba7';c.font='12px Segoe UI';c.textAlign='right';
      c.fillText(rad?'单位方向':('网格 '+Number(spacing.toPrecision(2))+' m'),x+30,y);
    }
  }
}
