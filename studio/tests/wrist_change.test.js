'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {detectChange}=require('../tools/wrist_change');

const strokes=spans=>spans.map((spanCm,i)=>({
  peakMs:1000*i+250,start:50*i,turn:50*i+20,spanCm,ratio:0,returned:true
}));

test('preserves weak efforts and short returns, uses medians without rounding',()=>{
  const rows=strokes([48,55,53,50,20,18.12,21.03,25]);
  rows[4].returned=false;
  for(const r of rows.slice(4))r.weak=true;
  const original=structuredClone(rows);
  assert.deepEqual(detectChange(rows,[{start:0}]),
    {start:0,split:4,end:7,before:51.5,after:(20+21.03)/2});
  assert.deepEqual(rows,original);
});

test('short, constant, noisy, increasing or isolated small efforts do not qualify',()=>{
  for(const values of [[],[50,10],[50,50,10,10,10],[50,50,50,50,50,50],
    [45,40,42,43,39,37,44],[20,20,20,40,40,40],[60,60,60,60,60,8],
    [60,60,60,8,8,60],[24,24,24,16,16,16],[60,60,60,48,48,48]]){
    assert.equal(detectChange(strokes(values)),null,values.join(','));
  }
  assert.ok(detectChange(strokes([50,50,50,35,35,35])));
  assert.ok(detectChange(strokes([30,30,30,20,20,20])));
});

test('a missing or invalid main stroke breaks the run without renumbering',()=>{
  for(const bad of [null,{ratio:null},{ratio:NaN},{turn:null},{start:null},
    {spanCm:null},{spanCm:4.99},{spanCm:Infinity},{peakMs:NaN}]){
    const rows=strokes([60,60,60,60,20,20,20]);
    rows[3]=bad?{...rows[3],...bad}:null;
    assert.equal(detectChange(rows),null);
  }
  const rows=strokes([50,50,30,30,30,19,19,19,5]);
  rows[1]=rows[8]=null;
  assert.deepEqual(detectChange(rows),{start:2,split:5,end:7,before:30,after:19});
});

test('does not bridge a time block and selects the largest relative drop',()=>{
  const blocks=[{start:0},{start:3250}];
  assert.equal(detectChange(strokes([50,50,50,20,20,20]),blocks),null);
  const rows=strokes([80,80,80,50,50,50,40,40,40,16,16,16]);
  assert.deepEqual(detectChange(rows,[{start:0},{start:5800},{start:6250}]),
    {start:6,split:9,end:11,before:40,after:16});
});
