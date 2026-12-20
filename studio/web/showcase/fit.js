/** Shoulder-relative IK for an offline rep, in metres. X is the wearer's left,
 * -Y is forward, Z is up. A single IMU gives no anatomical origin or heading:
 * fit ONE translation and yaw for the whole rep. No phase, clock, nominal
 * curve or endpoint constraints enter the anchor fit. The pose is illustrative.
 * A fixed shoulder cannot distinguish trunk motion from movement of the arm.
 */
const upper = .30, fore = .26, ringDistance = .20;
const add = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
const sub = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const mul = (a, s) => [a[0]*s, a[1]*s, a[2]*s];
const dot = (a, b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const norm = a => Math.hypot(...a);
const unit = (a, fallback) => norm(a)>1e-10 ? mul(a, 1/norm(a)) : fallback;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Priors specify a starting region, heading of the outward effort and elbow
// bend plane, not the amount or time course of motion. For the band, infer
// where the unseen grip might be by letting the forearm reach upward.
function placement(exercise, s, band) {
  if (band) return {origin:[.145*s,-.09,-.095], heading:[.45*s,1]};
  switch (exercise) {
    case '卧推':
    case '器械推胸':
      return {origin:[.11*s,-.24,-.105], heading:[-.2*s,-1], pole:[s,.65,-.8]};
    case '俯身划船':
      return {origin:[.075*s,-.215,-.445], heading:[.1*s,1], pole:[.45*s,1,.1]};
    case '哑铃推肩':
      return {origin:[.23*s,-.135,.035], heading:[-s,.1], pole:[s,.2,-1]};
    case '哑铃侧平举':
      return {origin:[.403*s,-.075,-.353], heading:[s,-.1], pole:[.3*s,1,-.32], extended:true};
    case '二头弯举':
      return {origin:[.025*s,-.255,-.47],heading:[0,-1],pole:[.04*s,.04,-1]};
    default:
      return {origin:[.055*s,-.165,-.445], heading:[.05*s,-1], pole:[.2*s,.32,-1]};
  }
}

function heading(points, target) {
  // Use the chord of the strongest measured horizontal excursion. Nearby
  // samples in its hemisphere reduce sensitivity to a single extremum.
  let best = 0, dx = 0, dy = 0;
  for (const [x,y] of points) {
    const d = x*x+y*y;
    if (d > best) { best = d; dx = x; dy = y; }
  }
  if (best < .008**2) return 0;  // no meaningful horizontal heading
  let a = 0, b = 0;
  for (const [x,y] of points) {
    const w = Math.max(0, (x*dx+y*dy)/best-.6);
    a += w*x;
    b += w*y;
  }
  return Math.atan2(target[1]*a-target[0]*b, target[0]*a+target[1]*b);
}

// A curl can finish nearer the torso than it started. Its farthest horizontal
// endpoint is therefore not evidence of forward direction. Use the bow of the
// arc relative to the low-to-high chord, independently on each half.
const curlFrames=new WeakMap();
const median=xs=>{
  const a=xs.slice().sort((x,y)=>x-y),m=a.length>>1;
  return a.length?(a[m]+a[(a.length-1)>>1])/2:0;
};
const xyMedian=vs=>[0,1].map(j=>median(vs.map(v=>v[j])));
function curlFeature(rep){
  const p=rep.xyz,top=p.reduce((i,r,k)=>r[3]>p[i][3]?k:i,0);
  const half=path=>{
    const lo=path[0],hi=path.at(-1);
    if(path.length<5||hi[3]-lo[3]<.06)return null;
    const bins=[[],[],[],[],[]];
    for(const row of path){
      const u=(row[3]-lo[3])/(hi[3]-lo[3]);
      if(u<.25||u>.75)continue;
      const residual=[1,2].map(k=>row[k]-lo[k]-u*(hi[k]-lo[k]));
      bins[Math.min(4,Math.floor((u-.25)*10))].push(residual);
    }
    const support=bins.filter(b=>b.length);
    return support.length>=3?xyMedian(support.map(xyMedian)):null;
  };
  const halves=[half(p.slice(0,top+1)),half(p.slice(top).reverse())].filter(Boolean);
  const v=xyMedian(halves),m=norm(v),total=halves.reduce((s,h)=>s+norm(h),0);
  // Reject nearly straight, contradictory or incomplete arcs as heading votes.
  const confidence=halves.length===2 && m>=.018 && 2*m>=total*.55;
  return {v,m,confidence};
}
function alignment(v,source){
  // The rig faces -Y with +X to its left. Body axes for the user face +Y
  // with +X to the right. Both frames are right-handed (180° about Z).
  const yaw=Math.atan2(-v[0],-v[1]);
  return {yaw,source};
}
export function alignCurls(reps){
  const features=reps.map(curlFeature);
  const votes=features.filter(x=>x.confidence).map(x=>x.v.map(d=>d/x.m));
  const mean=votes.reduce((s,v)=>[s[0]+v[0],s[1]+v[1]],[0,0]);
  const reliable=votes.length>=2 && norm(mean)>=.7*votes.length;
  const center=xyMedian(votes);
  const shared=center.map(x=>x/Math.max(1e-9,norm(center)));
  return reps.map((rep,i)=>{
    const f=features[i];
    let frame;
    // In a coherent set, use a single heading, keeping the real variation
    // between reps. An opposing, well-supported bow gets its own yaw.
    if(reliable && (!f.confidence||(shared[0]*f.v[0]+shared[1]*f.v[1])>.25*f.m)){
      frame=alignment(shared,f.confidence?'set':'neighbours');
    }else if(f.confidence)frame=alignment(f.v,'arc');
    else frame={yaw:0,source:'uncertain'};
    curlFrames.set(rep,frame);
    return frame;
  });
}
export function curlFrame(rep){
  return curlFrames.get(rep)||alignCurls([rep])[0];
}
export function bodyCurve(rep){
  const {yaw,source}=curlFrame(rep);
  if(source==='uncertain')return null;
  const c=Math.cos(yaw),s=Math.sin(yaw),start=rep.xyz[0];
  const xyz=rep.xyz.map(([t,x,y,z])=>{
    const dx=x-start[1],dy=y-start[2];
    return [t,-c*dx+s*dy,-s*dx-c*dy,z-start[3]];
  });
  return {...rep,xyz,source,bodyYaw:Math.atan2(-s,-c)};
}

function originFit(points, {origin:prior,extended}, band) {
  // Minimize distance from the arm's reachable volume (or band sphere).
  // A weak prior resolves the multiple possible shoulder locations.
  let offset = prior;
  // The lateral-raise avatar keeps the elbow almost straight (18–25°).
  // Pick a translation near that workspace, without scaling the IMU trace.
  const min = band ? ringDistance : (extended ? .54 : .18);
  const max = band ? ringDistance : .549;
  const weight = band || extended ? .018 : .05;
  for (let i=0; i<30; i++) {
    const shift = [0,0,0];
    for (const [x,y,z] of points) {
      const a=x+offset[0], b=y+offset[1], c=z+offset[2];
      const r = Math.hypot(a,b,c);
      if (r<1e-8 || (r<=max && r>=min)) continue;
      const step = (clamp(r,min,max)-r)/r;
      shift[0] += step*a; shift[1] += step*b; shift[2] += step*c;
    }
    const delta = add(mul(shift, 1/points.length), mul(sub(prior,offset), weight));
    offset = add(offset, delta);
    if (norm(delta)<1e-6) break;
  }
  if (!band && !extended) {
    // Prefer a single reachable translation over clipping isolated samples.
    // Solve the worst constraint first. If outliers make all placements
    // impossible, the IK still reports the residual separately.
    for (let i=0; i<16; i++) {
      let correction, worst=0;
      for (const p of points) {
        const a=add(p,offset), r=norm(a);
        const error=clamp(r,.158,.555)-r;
        if (Math.abs(error)>worst) {
          worst=Math.abs(error);
          correction=mul(unit(a,unit(prior)),error);
        }
      }
      if (worst<1e-6) break;
      offset = add(offset,mul(correction,.8));
    }
  }
  return offset;
}

function transverse(v, axis) {
  return sub(v, mul(axis, dot(axis,v)));
}

function wristIK(anchor, pole, previous) {
  const d = clamp(norm(anchor), upper-fore, upper+fore);
  const axis = unit(anchor, previous?.axis || [0,0,-1]);
  const hand = mul(axis,d);
  // The elbow lies on the intersection circle of the two bone spheres.
  const along = (d*d+upper*upper-fore*fore)/(2*d);
  const radius = Math.sqrt(Math.max(0,upper*upper-along*along));
  const raw = transverse(pole,axis);
  const fallback = transverse(Math.abs(axis[0])<.9 ? [1,0,0] : [0,1,0],axis);
  const last = previous && unit(transverse(previous.bend,axis));
  let bend = unit(raw, last || unit(fallback));
  if (last) {
    // Keep the bend plane continuous when target and pole become collinear.
    const weight = clamp(norm(raw)*1.5, 0, 1);
    if (dot(last,bend)<0) bend=mul(bend,-1);
    bend = unit(add(mul(bend,weight),mul(last,1-weight)),last);
  }
  const elbow = add(mul(axis,along),mul(bend,radius));
  return {axis,bend,elbow,hand,gap:norm(sub(anchor,hand))};
}

function bandIK(anchor, side, previous) {
  const axis = unit(anchor,previous?.axis || [side,0,0]);
  const elbow = mul(axis,upper);
  const grip = [.16*side,-.12,.42];
  const hand = add(elbow,mul(unit(sub(grip,elbow)),fore));
  return {axis,elbow,hand,gap:Math.abs(norm(anchor)-ringDistance)};
}

/** yaw is in radians. scale is always 1. gap measures the residual at the
 * wrist joint or at the estimated upper-arm strap (20 cm below the shoulder).
 */
export function fitRep(rep,exercise,wrist) {
  const rows = rep?.xyz;
  if (!rows?.length) return {samples:[],scale:1,yaw:0};
  if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row) || row.length!==4 || !row.every(Number.isFinite))) {
    throw new TypeError('轨迹需要有效的时间和三轴坐标');
  }
  const side = wrist?.startsWith('右') ? -1 : 1;
  const band = wrist?.includes('大臂') || (!wrist && exercise==='引体向上');
  const model = placement(exercise,side,band);
  const start = rows[0].slice(1);
  const relative = rows.map(row => sub(row.slice(1),start));
  const frame = exercise==='二头弯举' ? curlFrame(rep) : null;
  const preferred = frame && frame.source!=='uncertain' ? frame.yaw : heading(relative, model.heading);
  let yaw, points, origin, best=Infinity;
  // Elevations with little horizontal travel can make the heading ambiguous.
  // Test nearby headings for a less folded elbow, using the same rigid
  // transform at every instant. The target positions remain untouched.
  const offsets = model.extended ? [0,.7,-.7,1.25,-1.25,1.55,-1.55] : [0];
  for (const angle of offsets) {
    const theta=preferred+angle, c=Math.cos(theta), s=Math.sin(theta);
    const rotated = relative.map(([x,y,z]) => [c*x-s*y,s*x+c*y,z]);
    const offset = originFit(rotated, model, band);
    let cost = .0002*angle**2;
    if (offsets.length>1) {
      for (const p of rotated) cost += (norm(add(p,offset))-.54)**2/rotated.length;
    }
    if (cost<best) {
      best = cost;
      yaw = Math.atan2(s,c);
      points = rotated;
      origin = offset;
    }
  }
  let pose;
  const samples = points.map(p => {
    const anchor = add(origin,p);
    pose = band ? bandIK(anchor,side,pose) : wristIK(anchor,model.pole,pose);
    const {elbow,hand,gap} = pose;
    return {anchor,elbow,hand,gap};
  });
  return {samples, scale:1, yaw};
}

// Causal display only. The counter and the final xyz solver never consume
// these samples. In the rig's coordinates -Y points in front of the torso.
const angleBetween=(a,b)=>Math.acos(clamp(dot(a,b),-1,1));
const blend=(a,b,k)=>add(mul(a,1-k),mul(b,k));
const zero=()=>[0,0,0];

export class LivePose {
  constructor(exercise,wrist){
    this.exercise=exercise;
    this.side=wrist.startsWith('右')?-1:1;
    this.model=placement(exercise,this.side,wrist.includes('大臂'));
    this.trace={live:true,samples:[]};
  }

  reset(t,up){
    this.started=t;this.phaseTime=t;this.peak=0;this.back=false;
    this.tilt=0;this.base=this.up=up;
    this.velocity=zero();this.offset=zero();this.bias=zero();
    this.direction=null;this.pose=null;this.rest=0;
    this.trace={live:true,samples:[]};
  }

  inclination(up,t,dt){
    this.up=unit(blend(this.up,up,1-Math.exp(-dt/.035)),up);
    if(t-this.started<.16)this.base=unit(blend(this.base,this.up,dt/(t-this.started+dt)),this.base);
    let angle=angleBetween(this.base,this.up);
    if(!this.back){
      if(angle>=this.peak){this.peak=angle;this.high=this.up;}
      const gate=this.exercise==='哑铃侧平举'?.38:.73;
      if(this.peak>gate && angle<this.peak-.13 && t-this.phaseTime>.3){
        this.back=true;this.phaseTime=t;this.drop=0;
      }
    }else{
      // Only the start of the NEXT ascent confirms the preceding bottom.
      // This re-anchors tilt, never adds a repetition or edits past points.
      const drop=angleBetween(this.high,this.up);
      if(drop>=this.drop){this.drop=drop;this.low=this.up;}
      if(drop<this.drop-.07 && this.drop>.65*this.peak && t-this.phaseTime>.3){
        this.base=this.low;this.back=false;this.phaseTime=t;
        angle=angleBetween(this.base,this.up);this.peak=0;
      }
    }
    this.tilt+=clamp(angle-this.tilt,-8*dt,8*dt);
    return this.tilt;
  }

  translation(frame,q,dt){
    const gravity=[0,0,1];
    let a=mul(sub(Motion.rotate(q,frame.a),gravity),9.80665);
    const quiet=norm(frame.g)<4&&norm(a)<.42;
    this.rest=quiet?this.rest+dt:0;
    if(quiet)this.bias=blend(this.bias,a,1-Math.exp(-dt/.25));
    a=sub(a,this.bias);
    if(this.rest>.16)this.velocity=zero();
    else {
      // Damped integration for translation-dominant moves. Keep a short
      // memory and stop at rest; never integrate a missing interval.
      if(norm(a)>22)a=mul(unit(a),22);
      this.velocity=mul(add(this.velocity,mul(a,dt)),Math.exp(-1.3*dt));
      this.offset=mul(add(this.offset,mul(this.velocity,dt)),Math.exp(-.92*dt));
      if(norm(this.offset)>.55)this.offset=mul(unit(this.offset),.55);
    }
    const [x,y,z]=this.offset;
    const r=Math.hypot(x,y);
    if(!this.direction&&r>.024)this.direction=[x/r,y/r];
    const [c,s]=this.direction||[0,0];
    return [clamp(-s*x+c*y,-.12,.12),clamp(x*c+y*s,-.32,.36),z];
  }

  push(frame){
    const t=frame.us/1e6;
    if(!Number.isFinite(t)||t<=this.last||!frame.q.every(Number.isFinite)||
        !frame.a.every(Number.isFinite)||norm(frame.a)<.01||Math.abs(norm(frame.q)-1)>.03)return null;
    const dt=this.last==null?1/(frame.hz||50):t-this.last;
    const magnitude=norm(frame.q);
    const q=frame.q.map(v=>v/magnitude);
    // Gravity in sensor coordinates rejects rotation around world vertical.
    const up=unit(Motion.rotate(q,[0,0,1],true),[0,0,1]);
    const cut=this.last==null||dt>.100001;
    if(cut)this.reset(t,up);
    this.last=t;
    const a=cut?0:this.inclination(up,t,dt);
    const [lateral,along,z]=cut?[0,0,0]:this.translation(frame,q,dt);
    const s=this.side;
    let anchor,elbow,hand;
    if(this.exercise==='二头弯举'){
      // Wrist tilt drives the forearm, not a time-indexed curl animation.
      // Allow small upper-arm movement from the observed linear signal.
      const lift=clamp(.06+.42*z,-.14,.44);
      elbow=mul(unit([.05*s+.45*lateral,-Math.sin(lift),-Math.cos(lift)]),upper);
      const flex=clamp(a+.17,lift+.10,lift+2.5);
      hand=add(elbow,mul(unit([.3*lateral,-Math.sin(flex),-Math.cos(flex)]),fore));
      anchor=hand;
    }else if(this.exercise==='哑铃侧平举'){
      const lift=clamp(.1+a,0,2.15);
      const axis=[s*Math.sin(lift),-.08+.55*lateral,-Math.cos(lift)];
      elbow=mul(unit(axis),upper);
      hand=add(elbow,mul(unit([axis[0],axis[1]-.36,axis[2]]),fore));
      anchor=hand;
    }else if(this.exercise==='引体向上'){
      const lift=clamp(.3+a,.15,2.92);
      anchor=mul(unit([s*Math.sin(lift),-.18+.55*lateral,Math.cos(lift)]),ringDistance);
      ({elbow,hand}=bandIK(anchor,s));
    }else{
      const row=this.exercise==='俯身划船',press=this.exercise==='哑铃推肩';
      const delta=press?[lateral,-.3*along,z]:[lateral,row?along:-along,z];
      const target=add(this.model.origin,delta);
      const limited=mul(unit(target,unit(this.model.origin)),clamp(norm(target),.165,.55));
      const prior=this.pose?.hand||limited;
      const step=sub(limited,prior);
      const next=add(prior,mul(step,Math.min(1-Math.exp(-dt/.055),2.8*dt/Math.max(norm(step),1e-8))));
      this.pose=wristIK(next,this.model.pole,this.pose);
      ({elbow,hand}=this.pose);anchor=hand;
    }
    const sample={t,anchor,elbow,hand,gap:0,tilt:a};
    const points=this.trace.samples;
    points.push(sample);
    while(points.length>240||points[0].t<t-1.8)points.shift();
    return this.trace;
  }
}
