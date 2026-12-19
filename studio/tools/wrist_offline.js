'use strict';
const fs=require('node:fs');
const {parentPort,workerData}=require('node:worker_threads');
const {decode}=require('./wrist_eval');
const {analyze}=require('../web/wrist_cycles');

// Only the completed stream is needed. Never read the manual count.
const lines=fs.readFileSync(workerData.file,'utf8').trim().split(/\r?\n/);
const {frames}=decode(lines);
parentPort.postMessage({count:analyze(frames).count});
