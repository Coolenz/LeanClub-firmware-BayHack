'use strict';
const fs=require('node:fs');
const {parentPort,workerData}=require('node:worker_threads');
const {decode,replay}=require('./wrist_eval');
const {build}=require('./wrist_trajectory');
const {analyze}=require('../web/wrist_cycles');

// Only the completed stream is needed. Never read the manual count.
const lines=fs.readFileSync(workerData.file,'utf8').trim().split(/\r?\n/);
const {frames}=decode(lines);
const result=analyze(frames);
const summary={count:result.count};
try{
  const {events}=replay(frames);
  const {methods,strokes}=build(frames,result,events);
  summary.trajectory={version:'V2.4',methods,strokes:strokes.map(
    ({detectedMs,spanCm,returned})=>({detectedMs,spanCm,returned}))};
}catch(error){
  // Keep the independent offline count usable if reconstruction fails.
  console.warn('Trajectory unavailable',error.message);
}
parentPort.postMessage(summary);
