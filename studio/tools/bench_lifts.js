'use strict';
// Deterministic held-out sensor inputs. Ground truth is used for scoring only.
const {configs,simulate}=require('./simulate_imu');
const Solver=require('../web/solver'),Adaptive=require('../web/adaptive'),Lifts=require('../web/repetitions');
const metrics={};
let partial=0;
for(const config of configs().filter(c=>c.split==='test')){
  const {raw,meta}=simulate(config);
  if(meta.partial){partial++;continue}
  const control=['transfer','row','rest'].includes(config.mode);
  const actual=control?0:meta.reps;
  const filter=new Lifts.Vertical();
  const results={
    live:Solver.solve(raw.frames).frames.map(f=>filter.push(f)),
    replay:Adaptive.solve(raw.frames).frames
  };
  for(const [method,frames] of Object.entries(results)){
    const {count}=Lifts.analyze(frames);
    for(const label of [config.mode,control?'controls':'lifts']){
      const row=metrics[method+' '+label]??={sets:0,exact:0,expected:0,observed:0,under:0,over:0};
      row.sets++;row.exact+=Number(count===actual);
      row.expected+=actual;row.observed+=count;
      row.under+=Math.max(0,actual-count);row.over+=Math.max(0,count-actual);
    }
  }
}
console.table(metrics);
console.log('Excluded clips truncated mid-rep:',partial);
