'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {fitRep} = require('../web/showcase/fit.js');

const diff = (a,b) => a.map((v,i)=>v-b[i]);
const dist = (a,b=[0,0,0]) => Math.hypot(...diff(a,b));
function near(actual,expected,eps=1e-8) {
  assert.ok(Math.abs(actual-expected)<=eps, actual+' vs '+expected);
}

const moves = ['卧推','器械推胸','俯身划船','二头弯举','哑铃推肩','哑铃侧平举','引体向上'];
const recorded = {xyz:[
  [4.121,.15,-.08,.04],
  [4.178,.17,-.09,.12],
  [4.231,.21,-.13,.20],
  [4.803,.26,-.18,.225],
  [5.210,.20,-.11,.095],
  [5.411,.12,-.04,.055]
]};

test('fit is one translation and one yaw, including the measured return error',()=>{
  const copy = structuredClone(recorded);
  for (const exercise of moves) {
    for (const side of ['左','右']) {
      const band = exercise==='引体向上';
      const {samples,scale,yaw} = fitRep(recorded,exercise,side+(band?'大臂':'腕'));
      assert.equal(scale,1);
      assert.equal(samples.length,recorded.xyz.length);
      assert.ok(Number.isFinite(yaw));
      const c=Math.cos(yaw), s=Math.sin(yaw);
      samples.forEach(({anchor,elbow,hand,gap},i)=>{
        const [x,y,z] = diff(recorded.xyz[i].slice(1),recorded.xyz[0].slice(1));
        near(dist(diff(anchor,samples[0].anchor),[c*x-s*y,s*x+c*y,z]),0);
        near(dist(elbow),.30);
        near(dist(hand,elbow),.26);
        const attachment = band ? elbow.map(v=>v*2/3) : hand;
        near(dist(anchor,attachment),gap);
      });
      near(dist(samples.at(-1).anchor,samples[0].anchor),dist(copy.xyz.at(-1).slice(1),copy.xyz[0].slice(1)));
    }
  }
  assert.deepEqual(recorded,copy);
});

test('positions depend on spatial samples only, no time or phase template',()=>{
  const changed = {peak:200, xyz:recorded.xyz.map((row,i)=>[100+i*i,...row.slice(1)])};
  for (const move of moves) assert.deepEqual(fitRep(changed,move,'左腕'),fitRep(recorded,move,'左腕'));
  const pushing = {xyz:[[0,0,0,0],[1,.23,0,0],[2,.01,.01,0]]};
  const front = fitRep(pushing,'卧推','左腕').samples;
  const back = fitRep(pushing,'俯身划船','左腕').samples;
  assert.ok(front[1].anchor[1]<front[0].anchor[1]);
  assert.ok(back[1].anchor[1]>back[0].anchor[1]);
});

test('vertical lifts preserve X symmetry, unreachable points stay visible',()=>{
  const vertical = {xyz:[[0,0,0,0],[1,0,0,.31],[2,0,0,.01]]};
  const left = fitRep(vertical,'二头弯举','左腕').samples;
  const right = fitRep(vertical,'二头弯举','右腕').samples;
  left.forEach((p,i)=>{
    for (const k of ['anchor','elbow','hand']) {
      near(p[k][0],-right[i][k][0]);
      near(p[k][1],right[i][k][1]);
      near(p[k][2],right[i][k][2]);
    }
  });
  const long = {xyz:[[0,0,0,0],[1,1.5,0,.2]]};
  const p=fitRep(long,'卧推','右腕').samples;
  assert.ok(p.some(x=>x.gap>.1));
  near(dist(p[0].anchor,p[1].anchor),Math.hypot(1.5,.2));
  for (const {hand,elbow} of p) {
    near(dist(elbow),.30);
    near(dist(hand,elbow),.26);
  }
});

test('stationary, empty and invalid records',()=>{
  assert.deepEqual(fitRep({xyz:[]},'卧推','左腕').samples,[]);
  const points=fitRep({xyz:[[1,0,0,0],[3,0,0,0]]},'引体向上','右大臂').samples;
  assert.deepEqual(points[0],points[1]);
  assert.throws(()=>fitRep({xyz:[[0,0,NaN,0]]},'二头弯举','左腕'),TypeError);
});

const {alignCurls, bodyCurve} = require('../web/showcase/fit.js');

// Analytic fixture. The wrist bows forward at mid-height, but its largest
// horizontal excursion is the inward endpoint. The return is deliberately
// slower, shallower and offset from the start on all three axes.
function curl(angle, rise=.12, fall=.09) {
  const c=Math.cos(angle), s=Math.sin(angle);
  const xyz=Array.from({length:49},(_,i)=>{
    const down=i>24, u=(1-Math.cos(Math.PI*i/24))/2;
    const x=.018*u+(down ? .011 : 0)*(1-u);
    const y=-.15*u+(down ? .017 : 0)*(1-u)+4*u*(1-u)*(down?fall:rise);
    const z=.46*u-(down ? .035 : 0)*(1-u);
    return [3.4+i*.033+Math.max(0,i-24)*.014,.2+c*x-s*y,-.3+s*x+c*y,.05+z];
  });
  return {xyz, start:xyz[0][0],peak:xyz[24][0],end:xyz.at(-1)[0]};
}

function bow(points,axis) {
  return [points[12][axis]-(points[0][axis]+points[24][axis])/2,
          points[36][axis]-(points[48][axis]+points[24][axis])/2];
}

test('curl bow faces body +Y and rig -Y for either wrist, with one shared heading',()=>{
  const reps=[-.19,0,.19].map(a=>curl(1.1+a));
  const before=structuredClone(reps);
  const frames=alignCurls(reps);
  const sideways=[];
  for (const [i,rep] of reps.entries()) {
    assert.equal(frames[i].source,'set');
    near(frames[i].yaw,frames[0].yaw);
    const body=bodyCurve(rep);
    const path=body.xyz.map(p=>p.slice(1));
    assert.ok(bow(path,1).every(v=>v>.08));
    sideways.push(bow(path,0)[0]);
    assert.ok(path[24][1]<-.12); // allow the top to finish behind the start
    assert.deepEqual(body.xyz.map(p=>p[0]),rep.xyz.map(p=>p[0]));
    assert.equal(body.peak,rep.peak);
    assert.ok(dist(path.at(-1))>.035);
    for (const wrist of ['左腕','右腕']) {
      const {samples,yaw,scale}=fitRep(rep,'二头弯举',wrist);
      near(yaw,frames[i].yaw);
      assert.equal(scale,1);
      const anchors=samples.map(p=>p.anchor);
      assert.ok(bow(anchors,1).every(v=>v<-.08));
      path.forEach(([x,y,z],j)=>{
        const raw=diff(rep.xyz[j].slice(1),rep.xyz[0].slice(1));
        near(z,raw[2]);
        near(dist([x,y,z]),dist(raw));
        near(dist(diff(anchors[j],anchors[0]),[-x,-y,z]),0);
      });
    }
  }
  // A common heading must preserve the variation between repetitions.
  assert.ok(sideways[0]>.015 && sideways[2]<-.015);
  assert.deepEqual(reps,before);
});

test('weak curls borrow a reliable heading only with explicit provenance',()=>{
  const weak=curl(.8,.002,.003), conflict=curl(.8,.12,-.12);
  const incomplete={xyz:curl(.8).xyz.slice(0,25)};
  for (const rep of [weak,conflict,incomplete]) {
    assert.equal(alignCurls([rep])[0].source,'uncertain');
    assert.equal(bodyCurve(rep),null);
  }
  const frames=alignCurls([curl(.8),weak,curl(.8)]);
  assert.equal(frames[1].source,'neighbours');
  near(frames[1].yaw,frames[0].yaw);
  const body=bodyCurve(weak);
  assert.equal(body.source,'neighbours');
  const [out,back]=bow(body.xyz,2);
  near(out,.002);
  near(back,.003);
  // Re-analysing with contradictory evidence must not reuse a stale vote.
  alignCurls([curl(.8),weak,curl(.8+Math.PI)]);
  assert.equal(bodyCurve(weak),null);
});

test('a well-supported reverse curl keeps its own heading without rotating the group',()=>{
  const reps=Array.from({length:6},()=>curl(-.5));
  reps.splice(3,0,curl(-.5+Math.PI));
  const frames=alignCurls(reps);
  for (const [i,frame] of frames.entries()) {
    assert.equal(frame.source,i===3?'arc':'set');
    near(Math.cos(frame.yaw-frames[0].yaw),i===3?-1:1);
    assert.ok(bow(bodyCurve(reps[i]).xyz,2).every(v=>v>.08));
  }
});

globalThis.Motion = require('../web/motion');
const {LivePose} = require('../web/showcase/fit.js');
function packet(i,angle=0,toward=0) {
  const q=[Math.cos(angle/2), Math.sin(angle/2),0,0];
  return {us:1000000+i*20000,hz:50,q,g:[0,0,0],a:Motion.rotate(q,[0,toward,1],true)};
}

test('real time poses follow the sensor, stop at rest and detach across gaps',()=>{
  for(const move of moves){
    const model=new LivePose(move,move==='引体向上'?'左大臂':'左腕');
    const start=model.push(packet(0)).samples[0];
    for(let i=1;i<140;i++){
      const pose=model.push(packet(i)).samples.at(-1);
      near(dist(pose.anchor,start.anchor),0);
    }
    const history=model.trace.samples.slice(),before=structuredClone(history);
    for(let i=140;i<165;i++){
      const pose=model.push(packet(i,(i-140)/21,.18)).samples.at(-1);
      near(dist(pose.elbow),.30);
      near(dist(pose.hand,pose.elbow),.26);
      assert.ok(pose.anchor.every(Number.isFinite));
    }
    assert.deepEqual(history,before,'no prior poses rewritten');
    assert.ok(dist(model.trace.samples.at(-1).anchor,start.anchor)>.025,move);
    assert.ok(model.trace.samples.length<=91);
    assert.equal(model.push(packet(163)),null);
    const later=model.push(packet(190));
    assert.equal(later.samples.length,1);
    near(dist(later.samples[0].anchor,start.anchor),0);
  }
});

test('live curl flexes forward and up without a count, then returns on the same data',()=>{
  for(const side of ['左腕','右腕']){
    const model=new LivePose('二头弯举',side);
    const rest=model.push(packet(0)).samples[0];
    for(let i=1;i<=90;i++)model.push(packet(i,Math.max(0,Math.min(2,(i-20)*.05))));
    const high=model.trace.samples.at(-1);
    assert.ok(high.anchor[1]<rest.anchor[1]-.1 && high.anchor[2]>rest.anchor[2]+.3);
    assert.equal(Math.sign(high.hand[0]),side==='左腕'?1:-1);
    for(let i=91;i<=162;i++)model.push(packet(i,Math.max(0,2-(i-90)*.05)));
    assert.ok(dist(model.trace.samples.at(-1).anchor,rest.anchor)<.006);
  }
});
