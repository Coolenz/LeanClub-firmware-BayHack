'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const replay = require('../tools/motion_lab');

test('motion progress exposes only the display fields', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-progress-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const response = {setHeader(){}, end(data){this.data=data}, writeHead(code){this.code=code;return this}};
  assert.equal(replay({}, response, 'motion-progress', dir), true);
  assert.equal(response.data, 'null');
  fs.mkdirSync(path.join(dir,'queue'));
  const file = path.join(dir,'queue','status.json');
  const fields = {status:'running', stage:'audit', iteration:2};
  fs.writeFileSync(file, JSON.stringify({updated:'2026-01-01',pid:123,actions:{
    row:{...fields, log:'private', pid:42, prompt:'secret'}
  }}));
  replay({}, response, 'motion-progress', dir);
  assert.deepEqual(JSON.parse(response.data), {updated:'2026-01-01', actions:{row:fields}});
  fs.writeFileSync(file, '{');
  replay({}, response, 'motion-progress', dir);
  assert.equal(response.code, 503);
  assert.equal(response.data, 'null');
  assert.equal(replay({}, response, 'motion-progress/queue/status.json', dir), false);
});
