// Run with Node 24: node --test tests/protocol.test.js
// No devices, browser, network or npm packages required.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {getEventListeners} = require('node:events');
const {createHash, createHmac} = require('node:crypto');
const {existsSync, readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const Motion = globalThis.Motion = require('../web/motion.js');
const DeviceLink = require('../web/wire.js');

// Mirror main.c's 38-byte little-endian packet independently of Motion.decode.
function packet() {
  const b = Buffer.alloc(38);
  b.writeUInt32LE(0xfedcba98);
  b.writeUInt16LE(0xabcd, 4);
  [32767, -32767, 2048, 0, -32767, 32767, -1234, 32767, -32767,
    8192, -8192, 8192, -8192, -9000, 3100, 17999]
    .forEach((x,i) => b.writeInt16LE(x, 6 + i*2));
  return b;
}

// struct.pack('<QIH16h', ...) followed by Python's binascii.crc_hqx(data, 0xffff).
const v2 = 'e4qrD+4DAAD9////ZAD/fwGAAAgAAAGA/38u+/9/AYAAIADgACAA4NjcHAxPRk2t';
const corrupt = 'A'+v2.slice(1);
test('USB stream overrun discards a partial line without disconnecting the device',async ()=>{
  const frames=[],errors=[],states=[];
  let lost=0,control;
  const link=new DeviceLink(f=>frames.push(f),s=>states.push(s),()=>lost++,e=>errors.push(e));
  const stream=new ReadableStream({start(c){control=c}});
  link.protocol=2;link.reader=stream.getReader();
  link.port={readable:stream,async close(){}};
  const loop=link.readLoop(stream);
  control.enqueue(Buffer.from('M2 '+v2.slice(0,16)));
  await new Promise(resolve=>setImmediate(resolve));
  let resumed;
  link.port.readable=new ReadableStream({start(c){resumed=c}});
  control.error(new Error('buffer overrun'));
  resumed.enqueue(Buffer.from('S error\nS missing\nM2 '+corrupt+'\nS ready\nM2 '+v2+'\n'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(frames,[Motion.decode(v2)]);
  assert.deepEqual(errors,['malformed','crc']);
  assert.deepEqual(states,['error','missing','ready']);
  assert.equal(lost,0);
  assert.ok(!link.closed);
  resumed.close();
  await loop;
  assert.equal(lost,1);
});
test('V2 decodes 64-bit microseconds and 32-bit sequence, rejects single-bit errors', () => {
  const f = Motion.decode(v2);
  assert.deepEqual(f,{...Motion.decode(packet().toString('base64')),
    us:4321000000123,t:4321000000.123,seq:0xfffffffd,hz:100});
  const errors=[];
  for(let i=0;i<384;i++){
    const bytes=Buffer.from(v2,'base64');
    bytes[Math.floor(i/8)]^=1<<(i%8);
    assert.equal(Motion.decode(bytes.toString('base64'),e=>errors.push(e)), undefined);
  }
  assert.equal(errors.length,384);
  assert.ok(errors.every(e=>e==='crc'));
});

test('integrity separates missing slots, bad order, duplicates, invalid packets and timing gaps', () => {
  const check = new Motion.Integrity();
  const push=(seq,us,hz=100)=>check.push({seq,us,hz,t:us/1000});
  assert.equal(push(0xfffffffe,0,50),true);
  assert.equal(push(0xffffffff,20000),true); // switching period
  assert.equal(push(0,30010),true);
  assert.equal(push(0,30010),false);
  assert.equal(push(0xffffffff,20000),false);
  assert.equal(push(1,30000),false);
  assert.equal(push(1,30010),false);
  assert.equal(push(3,60000),true);
  assert.equal(push(4,75000),true);
  assert.equal(push(5,90001),true);
  for(const invalid of [corrupt,'!']) Motion.decode(invalid,e=>check.reject(e));
  assert.deepEqual(check.stats,{frames:6,missing:2,duplicates:1,outOfOrder:3,crc:1,malformed:1,gaps:2});
  const legacy=new Motion.Integrity();
  assert.ok(legacy.push({t:0xfffffff8,seq:65535}));
  assert.ok(legacy.push({t:12,seq:0}));
  assert.equal(legacy.stats.gaps+legacy.stats.missing,0);
});

test('V2 preserves fractional times, microseconds and sequence across tracking, JSON and CSV', () => {
  const tracker = new Motion.Tracker(), frames=[];
  for(let i=0;i<80;i++){
    const us=4321000000123+i*10001;
    frames.push(tracker.push({t:us/1000,us,seq:i,hz:100,a:[0,0,1],g:[0,0,0],m:[1,0,0],q:[1,0,0,0],r:[0,0,0]}));
    assert.equal(tracker.ready,true);
  }
  assert.equal(frames[1].t,10.001);
  const data=JSON.parse(JSON.stringify({format:'MotionLab-1',frames}));
  assert.deepEqual(Motion.validate(data),frames);
  const lines=Motion.csv(frames).split('\r\n');
  assert.ok(lines[0].endsWith(',t_us,seq,hz'));
  assert.ok(lines[2].endsWith(',4321000010124,1,100'));
  for(const changes of [{us:3},{seq:-1},{seq:2**32},{hz:42},{t:10.01}]){
    const invalid=[frames[0],{...frames[1],...changes}];
    assert.throws(()=>Motion.validate({...data,frames:invalid}));
  }
});

test('a missing slot at the rate transition interrupts integration even at 20 ms', () => {
  const tracker=new Motion.Tracker();
  const frame={a:[0,0,1],g:[0,0,0],q:[1,0,0,0],hz:50};
  for(let i=0;i<40;i++) tracker.push({...frame,us:i*20000,seq:i});
  assert.equal(tracker.ready,true);
  const f=tracker.push({...frame,us:800000,seq:41,hz:100,a:[.5,0,1]});
  assert.deepEqual(f.p,[0,0,0]);
  assert.deepEqual(tracker.v,[0,0,0]);
});

test('a moving start and a dropped sample preserve position and momentum', () => {
  const tracker=new Motion.Tracker();
  const frame={a:[.5,0,1],g:[0,0,20],q:[1,0,0,0]};
  const push=i=>tracker.push({...frame, t:i*20,seq:i});
  push(0);
  assert.ok(tracker.ready);
  const before=push(1), velocity=tracker.v.slice();
  assert.ok(before.p[0]>0);
  assert.deepEqual(push(3).p,before.p);
  assert.deepEqual(tracker.v,velocity);
  assert.ok(push(4).p[0]>before.p[0]);
});

test('decode signed axes, quaternion, degrees and invalid data', () => {
  const b = packet();
  const f = Motion.decode(b.toString('base64'));
  assert.deepEqual(f, {
    t:0xfedcba98, seq:0xabcd, a:[16,-16,2048*16/32767], g:[0,-2000,2000],
    m:[-1234*(800/32767),800,-800], q:[.5,-.5,.5,-.5], r:[-90,31,179.99]
  });
  b.fill(0,24,32);
  for(const bad of ['', '!', b.subarray(0,32).toString('base64'), b.toString('base64')]) {
    assert.equal(Motion.decode(bad), undefined);
  }
});

test('Tracker starts immediately, rotates to world axes and stops integrating on gaps', () => {
  const tracker = new Motion.Tracker();
  let ms = 0xfffffe00;
  const q = [Math.SQRT1_2,0,0,Math.SQRT1_2];
  function push(a=[0,0,1], g=[0,0,0], dt=20) {
    ms = (ms + dt) >>> 0;
    return tracker.push({t:ms,a,g,q});
  }
  assert.equal(push().t,0);
  for(let i=0;i<20;i++) push();
  push(undefined,[0,0,10]);
  for(let i=0;i<39;i++) push();
  assert.equal(tracker.ready,true);
  const still = push();
  assert.equal(still.t,61*20); // includes uint32 rollover
  assert.deepEqual(still.p,[0,0,0]);
  assert.equal(tracker.ready,true);
  assert.equal(push(undefined,undefined,0),undefined);
  const moving = push([.5,0,1]);
  assert.ok(moving.p[1]>0 && Math.abs(moving.p[0])<1e-8);
  assert.deepEqual(push([.5,0,1],undefined,500).p,moving.p);
  assert.deepEqual(tracker.v,[0,0,0]);
  push([.5,0,1]);
  for(let i=0;i<12;i++) push();
  assert.deepEqual(tracker.v,[0,0,0]);
  assert.deepEqual(still.p,[0,0,0]); // earlier samples keep their own coordinates
  tracker.reset();
  assert.equal(tracker.ready,false);
  assert.equal(push().t,0);
});

test('demo, JSON round-trip, invalid imports and all 20 CSV columns', () => {
  const frames = Motion.demo();
  const data = JSON.parse(JSON.stringify({format:'MotionLab-1',frames}));
  const rows = Motion.validate(data);
  assert.deepEqual(rows,data.frames);
  assert.ok(rows.length>=100 && rows.at(-1).t>1000);
  assert.ok(rows.some(f=>Math.hypot(...f.p)>0));
  for(const f of rows) assert.ok(Math.abs(Math.hypot(...f.q)-1)<1e-6);
  const lines = Motion.csv(rows).split(/\r?\n/);
  assert.equal(lines.length,rows.length+1);
  assert.equal(lines[0],'t_ms,ax_g,ay_g,az_g,gx_deg_s,gy_deg_s,gz_deg_s,mx_uT,my_uT,mz_uT,qw,qx,qy,qz,roll_deg,pitch_deg,yaw_deg,x_m,y_m,z_m');
  const f = rows[1];
  const actual = lines[2].split(',').map(Number);
  assert.equal(actual.length,20);
  [f.t,...f.a,...f.g,...f.m,...f.q,...f.r,...f.p].forEach((x,i)=>assert.ok(Math.abs(actual[i]-x)<1e-6));
  const first = rows[0];
  for(const bad of [[], [f], [first,first], [{...first,q:[0,0,0,0]}],
    [{...first,m:[1,Infinity,0]}], [{...first,p:[1,2]}], Array(90001).fill(first)]) {
    assert.throws(()=>Motion.validate({...data,frames:bad}));
  }
  assert.throws(()=>Motion.validate({format:'other',frames}));
});

const key = 'a3'.repeat(32); // test-only, never read from hardware
const uuid = n=>'70f9000'+n+'-7b93-4e9c-a237-61ff9833ab10';
const imagePath = ['../../firmware/build/leanclub_lab.bin','../../firmware/release/leanclub_lab.bin']
  .map(p=>resolve(__dirname,p)).find(existsSync);
function fixture() {
  const bytes = Buffer.alloc(1643,0x9d);
  bytes[0]=0xe9;
  bytes.writeUInt16LE(9,12);
  bytes.writeUInt32LE(256,28);
  bytes.writeUInt32LE(0xabcd5432,32);
  bytes.write('motionlab\0',80);
  return bytes;
}

// Simulate just the firmware-facing protocol. Compute and check the digest,
// offsets and BLE proof separately, using node:crypto instead of WebCrypto.
async function connect(t,type,{mtu=20,fault='',modern=false,idem=false,lean=false}={}) {
  const ble = type==='ble';
  const state = {commands:[],frames:[],statuses:[],lost:0,maxWrite:0,received:[],completed:false,
    requests:0,opens:0,discoveries:0,disconnects:0};
  let outgoing='', usb, subscribed=false, size, sha, offset, challenge, nonceIndex=0;
  const tx=Object.assign(new EventTarget(),{async startNotifications(){subscribed=true}});
  function reply(text) {
    const data = Buffer.from(text+'\n');
    for(let i=0;i<data.length;){
      const n = Math.min(1+i%17,data.length-i);
      const fragment=data.subarray(i,i+n);
      if (ble) {
        assert.ok(subscribed);
        tx.value=new DataView(fragment.buffer,fragment.byteOffset,n);
        tx.dispatchEvent(new Event('characteristicvaluechanged'));
      } else usb.enqueue(fragment);
      i+=n;
    }
  }
  function handle(line) {
    const [cmd,a,b,c] = line.split(' ');
    state.commands.push(cmd);
    if(fault==='lostHandshake'&&['INFO','STREAM'].includes(cmd)&&state.commands.filter(c=>c===cmd).length===1)return;
    switch(cmd) {
      case 'INFO':
        return reply('boot log\r\nS missing\nINFO MotionLab 1.2.3 missing '+(modern?'17 16':'5 4')+' ota_0 1 '+(ble?mtu:0)+(modern?' V2':'')+(idem?' IDEM1 BLOCK=96':'')+(lean?' PROJECT=leanclub_lab LEAN_OTA':''));
      case 'STREAM':
        assert.equal(line,'STREAM 2');
        return reply('M '+packet().toString('base64')+'\nM2 '+v2+'\nOK 2\nM2 '+v2+'\nM '+packet().toString('base64'));
      case 'KEY':
        return reply(ble?'ERR key':'KEY '+key);
      case 'CHALLENGE':
        assert.ok(ble);
        challenge='0123456789abcdeffedcba98'+(++nonceIndex).toString(16).padStart(8,'0');
        return reply('CHALLENGE '+challenge);
      case 'BEGIN': {
        size=Number(a); sha=b; offset=0; state.received=[];
        assert.match(sha,/^[0-9a-f]{64}$/);
        if(ble) {
          assert.match(challenge,/^[a-f0-9]{32}$/);
          assert.ok(!line.toLowerCase().includes(key));
          const expected=createHmac('sha256',Buffer.from(key,'hex')).update([challenge,a,b].join(':')).digest('hex');
          challenge=null;
          if(c!==expected) return reply('ERR auth');
        } else assert.equal(c,undefined);
        return reply('ACK 0');
      }
      case 'DATA': {
        if(state.dropped===line){
          assert.equal(state.received.length,1);
          return reply('ACK '+offset);
        }
        assert.equal(a,String(offset));
        const part = Buffer.from(b,'base64');
        assert.equal(part.toString('base64'),b);
        assert.ok(part.length>0 && part.length<=768);
        offset+=part.length;
        state.received.push(part);
        if(fault==='lostAck'&&!state.dropped){state.dropped=line;return}
        if(fault==='lostAck') reply('ACK '+a); // old duplicate while waiting
        if(fault==='offset') return reply('ACK '+(offset+1));
        if(fault==='write') return reply('ERR write');
        return reply('ACK '+offset);
      }
      case 'END':
        assert.equal(offset,size);
        assert.equal(createHash('sha256').update(Buffer.concat(state.received)).digest('hex'),sha);
        if(fault==='verify') return reply('ERR verify');
        state.completed=true;
        return reply('DONE');
      case 'ABORT':
        return reply('OK');
      case 'SILENT': return;
      default: assert.fail('Unexpected command '+cmd);
    }
  }
  async function write(value) {
    if(ble) assert.ok(value.length<=mtu);
    if(fault==='busyRx' && !state.rejectedDelimiter){
      assert.equal(Buffer.from(value).toString(),'\n');
      state.rejectedDelimiter=true;
      throw new DOMException('previous session closing','NetworkError');
    }
    state.maxWrite=Math.max(state.maxWrite,value.length);
    outgoing+=Buffer.from(value).toString('ascii');
    const lines=outgoing.split('\n');
    outgoing=lines.pop();
    for(const line of lines) if(line) handle(line);
  }
  const device = Object.assign(new EventTarget(),{
    gatt:{
      connected:false,
      async connect(){
        if(++state.opens===1&&fault==='busyGatt')throw new DOMException('busy','NetworkError');
        this.connected=true;return this;
      },
      async getPrimaryService(id){
        assert.equal(id,uuid(1));
        if(++state.discoveries===1&&fault==='discovery')throw new DOMException('not ready','NotFoundError');
        return this;
      },
      async getCharacteristic(id) {
        if(id===uuid(2)) return {writeValueWithResponse:write};
        assert.equal(id,uuid(3));
        return tx;
      },
      disconnect(){
        state.disconnects++;
        this.connected=false;
        device.dispatchEvent(new Event('gattserverdisconnected'));
      }
    }
  });
  const port=Object.assign(new EventTarget(),{
    async open(opts){
      assert.equal(opts.baudRate,115200);
      state.opens++;
      if(this.readable.locked||(state.opens===1&&fault==='busyPort'))throw new DOMException('port busy','InvalidStateError');
    },
    readable:new ReadableStream({start(controller){usb=controller}}),
    writable:new WritableStream({write}),
    async close(){
      state.portClosed=true;
      state.lockedAtClose=this.readable.locked||this.writable.locked;
    }
  });
  const fake = ble ? {bluetooth:{async requestDevice(opts) {
    state.requests++;
    assert.deepEqual(opts.filters,[{services:[uuid(1)]}]);
    return device;
  }}} : {serial:{async requestPort(opts) {
    state.requests++;
    assert.deepEqual(opts.filters,[{usbVendorId:0x303a,usbProductId:0x1001}]);
    return port;
  }}};
  const previous = Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{value:fake,configurable:true});
  const link = new DeviceLink(f=>state.frames.push(f),s=>state.statuses.push(s),()=>state.lost++);
  if(fault==='lostHandshake')link.retry.ackMs=15;
  t.after(async()=>{
    try {await link.close()} finally {Object.defineProperty(globalThis,'navigator',previous)}
  });
  const info = await link.open(type);
  assert.deepEqual(info,{version:'1.2.3',status:'missing',sda:modern?'17':'5',scl:modern?'16':'4',slot:'ota_0',ble:true});
  assert.deepEqual(state.statuses,['missing']);
  return {link,state,reply,drop:()=>ble?device.gatt.disconnect():port.dispatchEvent(new Event('disconnect'))};
}

for(const [type,fault] of [['usb','busyPort'],['ble','busyGatt'],['ble','discovery'],['ble','busyRx']]) {
  test(type+' retries '+fault+' on the selected device without closing a live connection', async t=>{
    const {link,state}=await connect(t,type,{fault,modern:true});
    assert.equal(state.requests,1);
    assert.equal(state.opens,['discovery','busyRx'].includes(fault)?1:2);
    if(fault==='busyRx')assert.equal(state.rejectedDelimiter,true);
    if(fault==='discovery')assert.equal(state.discoveries,2);
    assert.equal(state.disconnects,0);
    assert.equal(state.lost,0);
    assert.equal(link.protocol,2);
    assert.deepEqual(state.commands,['INFO','STREAM']);
  });
}

test('BLE duplicate open, negotiated block size, lost ACK and late duplicate',async t=>{
  const {link,state}=await connect(t,'ble',{mtu:37,modern:true,idem:true,fault:'lostAck'});
  const before=state.commands.slice();
  await Promise.all([link.open('ble'),link.open('ble')]);
  assert.deepEqual(state.commands,before);
  link.retry.ackMs=15;
  const bytes=fixture();
  await link.upgrade(bytes,key,()=>{},()=>false);
  assert.equal(state.received[0].length,96);
  assert.equal(state.commands.filter(c=>c==='DATA').length,state.received.length+1);
  assert.equal(state.commands.filter(c=>c==='END').length,1);
  assert.deepEqual(Buffer.concat(state.received),bytes);
  assert.ok(state.completed);
});

test('BLE retry budget applies only to advertised safe commands',async()=>{
  const link=new DeviceLink();
  const writes=[];
  link.write=async line=>writes.push(line);
  link.retry={ackMs:5,retries:1};
  await assert.rejects(link.ask('STREAM 2','OK 2',10),/未响应/);
  link.idempotent=true;
  await assert.rejects(link.ask('STREAM 2','OK 2',10),/未响应/);
  await assert.rejects(link.ask('END','DONE',10),/未响应/);
  assert.deepEqual(writes.map(x=>x.trim()),['STREAM 2','STREAM 2','STREAM 2','END']);
});

test('INFO retries have a fixed limit and stop immediately on explicit rejection',async()=>{
  const link=new DeviceLink();
  const writes=[];
  link.retry={ackMs:5,retries:2};
  link.write=async line=>writes.push(line.trim());
  await assert.rejects(link.ask('INFO','INFO MotionLab '),/未响应/);
  assert.deepEqual(writes,['INFO','INFO','INFO']);
  link.write=async line=>{writes.push(line.trim());link.feed(Buffer.from('ERR busy\n'))};
  await assert.rejects(link.ask('INFO','INFO MotionLab '),/ERR busy/);
  assert.equal(writes.length,4);
});

for(const type of ['usb','ble']) {
  test(type+' failed second connection never closes the active one',async t=>{
    const {link,state}=await connect(t,type);
    const other=new DeviceLink();
    await assert.rejects(other.open(type),{name:'InvalidStateError'});
    assert.equal(state.requests,2);
    assert.equal(state.opens,type==='usb'?4:1);
    assert.equal(state.disconnects,0);
    assert.ok(!state.portClosed);
    assert.ok(!link.closed);
    assert.equal(state.lost,0);
  });
  test(type+' recovers from first lost INFO and STREAM replies',async t=>{
    const {link,state}=await connect(t,type,{modern:true,fault:'lostHandshake'});
    assert.deepEqual(state.commands,['INFO','INFO','STREAM','STREAM']);
    assert.equal(link.protocol,2);
    assert.equal(state.requests,1);
  });
  test(type+' physical disconnect removes old listeners, closes once and ignores stale data',async t=>{
    const {link,state,drop,reply}=await connect(t,type);
    drop();
    await link.close();
    assert.equal(state.lost,1);
    if(type==='ble'){
      assert.equal(getEventListeners(link.device,'gattserverdisconnected').length,0);
      assert.equal(getEventListeners(link.tx,'characteristicvaluechanged').length,0);
      reply('S error');
      assert.equal(state.disconnects,1);
    }else{
      assert.equal(getEventListeners(link.port,'disconnect').length,0);
      assert.ok(state.portClosed);
      assert.equal(state.lockedAtClose,false);
    }
    link.feed(Buffer.from('S ready\n'));
    assert.deepEqual(state.statuses,['missing']);
    await assert.rejects(link.open(type),/断开/);
    assert.equal(state.requests,1);
  });
  test(type+' V2 handshake switches only after OK, handles split packets and status lines',async t=>{
    const {link,state}=await connect(t,type,{modern:true});
    assert.deepEqual(state.commands,['INFO','STREAM']);
    // Flush serial fragments already enqueued by the mock device.
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(state.frames,[Motion.decode(v2)]);
    const rejected=[];
    link.onReject=reason=>rejected.push(reason);
    const stats='T hz=100 mode=sent health=pass ok=123 fail=1 skip=2 overflow=3 usb=4 ble=5 repeat=6';
    link.feed(Buffer.from('M2 '+corrupt+'\nM2 bad\n'+stats+'\n'+stats.replace('ok=123','ok=-1')+'\n'));
    assert.deepEqual(link.stats,{hz:100,mode:'sent',health:'pass',ok:123,fail:1,skip:2,overflow:3,usb:4,ble:5,repeat:6});
    assert.deepEqual(rejected,['crc','malformed']);
    assert.equal(state.frames.length,1);
  });
  test(type+' fragments, mixed status + sample, KEY permissions, close', async t=>{
    const {link,state,reply}=await connect(t,type);
    const frame = packet().toString('base64');
    reply('M malformed\nS error\nM '+frame+'\r\nS ready\nM '+frame);
    if(type==='ble') await assert.rejects(link.ask('KEY','KEY '),/ERR key/);
    else assert.equal(await link.ask('KEY','KEY '),'KEY '+key);
    assert.deepEqual(state.frames,[Motion.decode(frame),Motion.decode(frame)]);
    assert.deepEqual(state.statuses,['missing','error','ready']);
    await link.close();
    if(type==='usb') assert.ok(state.portClosed);
    assert.equal(state.lost,0);
  });

  test(type+' OTA verified payload, ACK offsets and completion',async t=>{
    const {link,state}=await connect(t,type,{mtu:244,lean:!!imagePath});
    const bytes = imagePath ? readFileSync(imagePath) : fixture();
    t.diagnostic((imagePath || 'synthetic fixture')+' ('+bytes.length+' bytes)');
    const progress=[];
    await link.upgrade(bytes,key.toUpperCase(),p=>progress.push(p),()=>false);
    assert.equal(state.completed,true);
    assert.deepEqual(Buffer.concat(state.received),bytes);
    assert.equal(progress.length,Math.ceil(bytes.length/768));
    assert.equal(progress.at(-1),1);
    assert.ok(progress.every((x,i)=>x>(progress[i-1]??0) && x<=1));
    assert.equal(state.commands.includes('CHALLENGE'),type==='ble');
    assert.equal(state.commands.at(-1),'END');
    if(type==='ble') assert.equal(state.maxWrite,244);
  });

  test(type+' cancel after ACK sends ABORT and skips END',async t=>{
    const {link,state}=await connect(t,type);
    let cancelled=false;
    await assert.rejects(link.upgrade(fixture(),key,()=>{cancelled=true},()=>cancelled),/取消/);
    assert.deepEqual(state.commands.slice(-3),['BEGIN','DATA','ABORT']);
    assert.equal(state.completed,false);
    if(type==='ble') assert.equal(state.maxWrite,20);
  });

  test(type+' cancel after final chunk, before END, then retry',async t=>{
    const {link,state}=await connect(t,type);
    let last=0;
    const bytes=fixture();
    await assert.rejects(link.upgrade(bytes,key,p=>{last=p},()=>last===1),/取消/);
    assert.deepEqual(Buffer.concat(state.received),bytes);
    assert.equal(state.commands.at(-1),'ABORT');
    assert.equal(state.commands.includes('END'),false);
    assert.equal(state.completed,false);
    await link.upgrade(bytes,key,()=>{},()=>false);
    assert.equal(state.completed,true);
  });

  for (const [fault,reason] of [['offset',/偏移/],['write',/ERR write/],['verify',/ERR verify/]]) {
    test(type+' aborts on '+fault+' failure',async t=>{
      const {link,state}=await connect(t,type,{fault});
      await assert.rejects(link.upgrade(fixture(),key,()=>{},()=>false),reason);
      assert.equal(state.commands.at(-1),'ABORT');
      assert.equal(state.commands.includes('END'),fault==='verify');
      assert.equal(state.completed,false);
    });
  }
  test(type+' timeout releases waiter, disconnect rejects pending command',async t=>{
    const {link,state,drop}=await connect(t,type);
    await assert.rejects(link.ask('SILENT','ACK ',10),/未响应/);
    const pending=link.ask('SILENT','ACK ');
    await assert.rejects(link.ask('INFO','INFO '),/忙/);
    drop();
    await assert.rejects(pending,/断开/);
    assert.equal(state.lost,1);
  });
}

test('BLE malformed key, incorrect proof, retry with a new challenge',async t=>{
  const {link,state}=await connect(t,'ble');
  const send=k=>link.upgrade(fixture(),k,()=>{},()=>false);
  await assert.rejects(send('123'),/密钥/);
  assert.deepEqual(state.commands,['INFO']);
  await assert.rejects(send('cd'.repeat(32)),/ERR auth/);
  assert.deepEqual(state.commands,['INFO','CHALLENGE','BEGIN']);
  await send(key);
  assert.equal(state.commands.filter(cmd=>cmd==='CHALLENGE').length,2);
  assert.equal(state.completed,true);
});

test('new project requires bridge capability before BEGIN',async t=>{
  const {link,state}=await connect(t,'usb');
  const bytes=fixture();
  bytes.write('leanclub_lab\0',80);
  await assert.rejects(link.upgrade(bytes,key,()=>{},()=>false),/motionlab-bridge/);
  assert.ok(!state.commands.includes('BEGIN'));
});

test('rejects truncated, wrong chip, wrong project and oversized firmware before BEGIN',async t=>{
  const {link,state}=await connect(t,'usb');
  for(const bytes of [fixture().subarray(0,287), fixture().fill(0,0,1), fixture().fill(0,12,14),
    fixture().fill(0,80,90), Buffer.concat([fixture(),Buffer.alloc(0x1f0000)])]) {
    await assert.rejects(link.upgrade(bytes,'',()=>{},()=>false),/leanclub_lab\.bin/);
  }
  assert.deepEqual(state.commands,['INFO']);
});

for (const hz of [50,100]) test('vertical glitches and sustained lifts at '+hz+' Hz',()=>{
  const q=[Math.SQRT1_2,0,Math.SQRT1_2,0];
  const tracker=new Motion.Tracker();
  let i=0;
  function sample(z){
    const a=Motion.rotate(q,[0,0,z],true);
    const frame=tracker.push({q,a,g:[0,0,.7],seq:i,us:i++*1e6/hz,hz});
    assert.deepEqual(frame.a,a);
    return frame.p[2];
  }
  for(let j=0;j<hz;j++)sample(.994);
  for(const bad of [0,.25,.93]){
    sample(bad);
    for(let j=0;j<hz;j++)assert.ok(Math.abs(sample(.994))<1e-6);
  }
  for(let j=0;j<hz/4;j++)sample(1.15);
  assert.ok(sample(1.15)>.025);
  tracker.reset();
  assert.equal(sample(.25),0);
});
