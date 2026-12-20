'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {entry,serve,server} = require('../tools/showcase');
test('training page exposes only approved assets', () => {
  for (const file of ['.git/config','recordings/motion_lab/lab.js','train/../app.js',
    'train/%2e%2e/index.html','train/demo.bin','train/frames.txt','train/../wire.js']) {
    assert.equal(serve({},file),false);
  }
});
test('existing bookmarks open the wrist service; no recording API on the old port', async t => {
  const s=server();
  await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
  t.after(()=>s.close());
  const url='http://127.0.0.1:'+s.address().port+entry;
  const r=await fetch(url,{redirect:'manual'});
  assert.equal(r.status,302);
  assert.equal(r.headers.get('location'),'http://127.0.0.1:8767/train/');
  assert.equal((await fetch(url,{method:'POST'})).status,403);
  assert.equal((await fetch(url,{headers:{Origin:'https://example.com'}})).status,403);
  assert.equal((await fetch(url+'secret')).status,404);
});
