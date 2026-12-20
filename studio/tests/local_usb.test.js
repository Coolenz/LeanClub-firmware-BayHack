'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {EventEmitter, once} = require('node:events');
const {PassThrough} = require('node:stream');
const {bridge} = require('../tools/local_usb');

// Valid V2 packet with a unit quaternion. No device or serial process in tests.
function sample(seq) {
  const data = Buffer.alloc(48);
  data.writeBigUInt64LE(BigInt(seq * 20000));
  data.writeUInt32LE(seq, 8);
  data.writeUInt16LE(50, 12);
  data.writeInt16LE(16384, 32);
  let crc = 65535;
  for (const b of data.subarray(0,46)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 32768 ? 4129 : 0)) & 65535;
  }
  data.writeUInt16LE(crc,46);
  return 'M2 ' + data.toString('base64');
}

async function fixture(t) {
  const children = [];
  const server = http.createServer(bridge(() => {
    const p = new EventEmitter();
    p.stdin = new PassThrough();
    p.stdout = new PassThrough();
    p.kill = () => assert.fail('helper should terminate on stdin EOF');
    p.stdin.once('finish', () => {
      assert.equal(p.stdin.readableLength,0);
      p.stdout.end();
      p.emit('close',0);
    });
    children.push(p);
    return p;
  }));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/usb-stream';
  const request = (body='{}',suffix='') => fetch(url+suffix, {
    method:'POST', headers:{'Content-Type':'application/json'}, body
  });
  return {url,request,children};
}

test('accepts only an explicit empty-object POST and no port/commands',async t => {
  const {url,request,children} = await fixture(t);
  assert.equal((await fetch(url)).status,400);
  assert.equal((await request('{"port":"COM1"}')).status,400);
  assert.equal((await request('{}','?cmd=RESET')).status,400);
  assert.equal((await request(' '.repeat(80)+'{}')).status,400);
  assert.equal((await fetch(url,{method:'POST',body:'{}'})).status,400);
  assert.equal(children.length,0);
});

test('handshake, missing sensor, valid frames only and automatic release',async t => {
  const {request,children} = await fixture(t);
  const response = await request();
  const child = children[0];
  assert.match(response.headers.get('Content-Type'),/ndjson/);
  const duplicate = await request();
  assert.equal((await duplicate.json()).type,'error');
  assert.equal(children.length,1);
  const first = sample(1), second = sample(2);
  const corrupt = first.slice(0,-1) + (first.endsWith('X') ? 'Y' : 'X');
  const lines = [first,'INFO 1.2.4 missing','S ready',corrupt,'ERR private','M x',
    'REJECT malformed','M2 invalid payload','REJECT private',
    first,first,sample(0),'S error','S ready',second,'S missing','S missing','FAIL timeout'];
  child.stdout.write(lines.join('\r\n') + '\r\n');
  const records = (await response.text()).trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(records.slice(0,-1),[
    {type:'info',version:'1.2.4',status:'missing'},
    {type:'reject',reason:'crc'}, {type:'reject',reason:'malformed'}, {type:'reject',reason:'malformed'},
    {type:'status',status:'ready'}, {type:'frame',line:first},
    {type:'reject',reason:'duplicates'}, {type:'reject',reason:'outOfOrder'},
    {type:'status',status:'error'}, {type:'status',status:'ready'},
    {type:'frame',line:second}, {type:'status',status:'missing'}
  ]);
  assert.equal(records.at(-1).type,'error');
  assert.equal(child.stdin.writableFinished,true);
});

test('browser cancellation ends helper and frees the port for a new request',async t => {
  const {request,children} = await fixture(t);
  const response = await request();
  const closed = once(children[0],'close');
  await response.body.cancel();
  await closed;
  const next = await request();
  assert.equal(children.length,2);
  children[1].stdout.write('FAIL absent\n');
  assert.equal((await next.json()).type,'error');
});

test('ready heartbeats without samples become missing',async t => {
  const {request,children} = await fixture(t);
  const response = await request();
  children[0].stdout.write('INFO 1.2.4 ready\nS ready\n');
  await new Promise(resolve=>setTimeout(resolve,2350));
  children[0].stdout.write('S ready\nFAIL timeout\n');
  const records = (await response.text()).trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(records.map(record=>record.status || record.type),['ready','missing','error']);
});
