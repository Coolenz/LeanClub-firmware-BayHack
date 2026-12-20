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
