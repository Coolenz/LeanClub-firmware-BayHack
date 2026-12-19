'use strict';
// Offline chest / bench press estimator. Input: decoded Motion frames
// and detected {start,turn,end} indices (inclusive). Requires a consistent mount.
// Output unit: mean forward stroke of the two calibration reps. Never cm.
// The return is a proxy for this mounting orientation, not sensed translation.
const Motion = require('../web/motion');
const dot = (a,b) => a.reduce((s,x,i) => s+x*b[i],0);
const norm = a => Math.hypot(...a);
function unit(a) {
  const n = norm(a);
  if (!(n > 1e-9)) throw Error('No observable press axis');
  return a.map(x => x/n);
}
function integrate(t, x) {
  const result = [0];
  for (let i=1;i<t.length;i++)
    result.push(result[i-1]+(x[i-1]+x[i])*(t[i]-t[i-1])*.5);
  return result;
}
function readLeg(frames, w) {
  const {start,turn,end} = w;
  if (![start,turn,end].every(Number.isInteger) || start<0 || end>=frames.length ||
      turn-start<3 || end-turn<3) throw Error('Incomplete press window');
  const t=[0], acceleration=[], spin=[];
  let gaps=0;
  for (let i=start;i<=end;i++) {
    const f=frames[i];
    if (i>start) {
      const dt=Motion.elapsed(f,frames[i-1])/1000;
      if (!(dt>0 && dt<=.1)) throw Error('Discontinuous press window');
      if (dt>1.5/Math.min(f.hz||50,frames[i-1].hz||50)) gaps++;
      t.push(t.at(-1)+dt);
    }
    if (f.q.length!==4 || f.a.length!==3 || ![...f.q,...f.a,f.g[1],f.g[2]].every(Number.isFinite)
        || Math.abs(norm(f.q)-1)>.02 || norm(f.a)===0) throw Error('Invalid press sample');
    acceleration.push(Motion.rotate(unit(f.q),f.a).map((x,k)=>(x-(k===2?1:0))*9.80665));
    // GX deliberately excluded: older captures may have a truncated low byte.
    spin.push(Math.hypot(f.g[1],f.g[2]));
  }
  return {t,acceleration,spin,cut:turn-start,gaps};
}
function principalAxis(cal) {
  const rows=cal.flatMap(c=>c.acceleration);
  const avg=[0,1,2].map(j=>rows.reduce((s,r)=>s+r[j],0)/rows.length);
  const x=rows.map(r=>r.map((v,j)=>v-avg[j]));
  const gram=avg.map((_,i)=>avg.map((_,j)=>x.reduce((s,r)=>s+r[i]*r[j],0)));
  // Power iteration, starting from the most energetic component.
  let v=unit(gram.reduce((a,b)=>norm(a)>norm(b)?a:b));
  for(let i=0;i<32;i++) v=unit(gram.map(r=>dot(r,v)));
  return v;
}
function stroke(leg,axis) {
  const {t,acceleration,spin,cut,gaps}=leg;
  const pushTime=t.slice(0,cut+1);
  const v=integrate(pushTime,acceleration.slice(0,cut+1).map(r=>dot(r,axis)));
  // Remove constant acceleration bias assuming rest at push start and turn.
  const speed=v.map((u,i)=>u-v.at(-1)*pushTime[i]/pushTime.at(-1));
  const signed=integrate(pushTime,speed).at(-1);
  const forward=integrate(pushTime,speed.map(u=>Math.max(0,u)));
  const backward=integrate(t.slice(cut),spin.slice(cut));
  return {forward,backward,signed,gaps};
}
function calibrate(frames,windows) {
  if (windows.length!==2 || windows[0].end>=windows[1].start)
    throw Error('Provide two separate calibration repetitions');
  const legs=windows.map(w=>readLeg(frames,w));
  let axis=principalAxis(legs);
  if (legs.reduce((s,l)=>s+stroke(l,axis).signed,0)<0) axis=axis.map(x=>-x);
  const reps=legs.map(l=>stroke(l,axis));
  if (reps.some(r=>r.signed<=.005 || r.backward.at(-1)<1))
    throw Error('Insufficient calibration motion');
  // Calibrate the averages once. No individual endpoint is forced to zero.
  const mean=k=>(reps[0][k].at(-1)+reps[1][k].at(-1))*.5;
  return {axis,forwardScale:mean('forward'),returnDegrees:mean('backward')};
}
// Recover both transverse components in the same reference frame as the
// gravity-corrected acceleration. Fit velocity using the tridiagonal normal
// equations for integral |v' - a_perp|^2 + lambda^2 |v|^2 dt.
// Rest at both boundaries is assumed for velocity only. Position is open.
// A 0.25 s damping time limits drift from attitude error; slow lateral
// motion can be attenuated. This estimate is not calibrated 3D ground truth.
function transverse({t,acceleration},axis,scale) {
  const lambda=4, last=t.length-1;
  const residual=acceleration.map(a=>{
    const along=dot(a,axis);
    return a.map((x,j)=>x-along*axis[j]);
  });
  const diagonal=new Float64Array(last+1);
  const rhs=Array.from({length:last+1},()=>[0,0,0]);
  for(let i=1;i<last;i++){
    const left=t[i]-t[i-1],right=t[i+1]-t[i];
    const factor=i===1?0:1/(left*diagonal[i-1]);
    diagonal[i]=1/left+1/right+lambda*lambda*(left+right)/2-factor/left;
    for(let j=0;j<3;j++)
      rhs[i][j]=(residual[i-1][j]-residual[i+1][j])/2+factor*rhs[i-1][j];
  }
  for(let i=last-1;i>0;i--){
    const dt=t[i+1]-t[i];
    for(let j=0;j<3;j++) rhs[i][j]=(rhs[i][j]+rhs[i+1][j]/dt)/diagonal[i];
  }
  const d=[0,1,2].map(j=>integrate(t,rhs.map(v=>v[j]/scale)));
  return t.map((_,i)=>d.map(row=>row[i]));
}
function solveRep(frames,window,cal) {
  const leg=readLeg(frames,window);
  const {forward,backward,gaps,signed}=stroke(leg,cal.axis);
  const position=forward.map(v=>v/cal.forwardScale),peak=position.at(-1);
  const returnObserved=backward.at(-1)>=1;
  for(const deg of backward.slice(1))
    position.push(returnObserved?peak-deg/cal.returnDegrees:null);
  const offset=transverse(leg,cal.axis,cal.forwardScale);
  const xyz=position.map((u,i)=>u===null?null:cal.axis.map((v,j)=>u*v+offset[i][j]));
  return {position,xyz,elapsed:leg.t,gaps,peak,returnObserved,forwardObserved:signed>.005};
}
function solve(frames,windows) {
  const cal=calibrate(frames,windows.slice(0,2));
  const reps=windows.map(w=>solveRep(frames,w,cal));
  return {unit:'mean_calibration_push',cal,reps};
}
module.exports={solve,calibrate,solveRep};
