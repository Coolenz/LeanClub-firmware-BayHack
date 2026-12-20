'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {entry,resolveFile,server} = require('../tools/showcase');
test('only public viewer resources are mapped', () => {
  for (const file of ['/.git/config','/MotionLab/studio/recordings/motion_lab/lab.js',
    entry+'../app.js',entry+'%2e%2e/index.html','/bay-hack/simulation/viewer/demo/../index.json',
    '/bay-hack/simulation/studio/scene.js.bak','/bay-hack/model_studio/export/other.glb']) {
    assert.equal(resolveFile(file,'local'), undefined);
  }
});
test('read-only entry and source checks', async t => {
  const s=server();
  await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
  t.after(()=>s.close());
  const url='http://127.0.0.1:'+s.address().port+entry;
  assert.equal((await fetch(url)).status,200);
  assert.equal((await fetch(url,{method:'POST'})).status,403);
  assert.equal((await fetch(url,{headers:{Origin:'https://example.com'}})).status,403);
  assert.equal((await fetch(url+'secret')).status,404);
});
