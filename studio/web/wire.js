class DeviceLink {
  constructor(onFrame,onStatus,onLost,onReject,onStats,{ackMs=3000,retries=2}={}) {
    this.retry={ackMs,retries};
    Object.assign(this,{onFrame,onStatus,onLost,onReject,onStats,partial:'',mtu:20,encoder:new TextEncoder(),decoder:new TextDecoder()});
  }
  open(type){
    if(this.closed) return Promise.reject(Error('连接已断开'));
    if(this.opening&&this.type!==type) return Promise.reject(Error('当前连接正在使用另一种传输方式'));
    return this.opening??=this.openTransport(type).catch(async e=>{await this.close();throw e});
  }
  async retryOpen(start,delays){
    for(let i=0;;i++){
      if(this.closed) throw Error('连接已断开');
      try{return await start()}catch(e){
        if(this.closed||i>=delays.length||['AbortError','SecurityError','NotAllowedError','TypeError'].includes(e.name))throw e;
        await new Promise(resolve=>setTimeout(resolve,delays[i]));
      }
    }
  }
  async openTransport(type){
    this.type=type;
    this.onDisconnect=()=>{if(!this.device?.gatt.connected)this.lost()};
    if(type==='usb'){
      if(!navigator.serial) throw Error('请在电脑的 Chrome 或 Edge 中通过本地页面使用 USB');
      const port=await navigator.serial.requestPort({filters:[{usbVendorId:0x303a,usbProductId:0x1001}]});
      // Windows may still be releasing the previous handle. Only close a port we opened.
      await this.retryOpen(()=>port.open({baudRate:115200,bufferSize:8192}),[250,750]);
      if(this.closed){await port.close();throw Error('连接已断开')}
      this.port=port;
      port.addEventListener?.('disconnect',this.onDisconnect);
      this.writer=this.port.writable.getWriter();
      const stream=this.port.readable;
      this.reader=stream.getReader();
      this.reading=this.readLoop(stream);
    }else{
      if(!navigator.bluetooth) throw Error('当前浏览器未提供 Web Bluetooth，请用 Chrome 或 Edge 并开启蓝牙');
      const uuid=n=>'70f9000'+n+'-7b93-4e9c-a237-61ff9833ab10';
      const device=await navigator.bluetooth.requestDevice({filters:[{services:[uuid(1)]}]});
      // Rediscover on the same live GATT connection if only discovery failed.
      await this.retryOpen(async()=>{
        const gatt=device.gatt;
        if(gatt.connected&&!this.device) throw new DOMException('蓝牙设备已连接，请先断开原连接','InvalidStateError');
        if(!gatt.connected) await gatt.connect();
        if(this.closed){gatt.disconnect();throw Error('连接已断开')}
        this.device=device;
        const svc=await gatt.getPrimaryService(uuid(1));
        this.rx=await svc.getCharacteristic(uuid(2));
        this.tx=await svc.getCharacteristic(uuid(3));
        await this.tx.startNotifications();
        if(!gatt.connected) throw Error('蓝牙连接已断开');
      },[500]);
      if(this.closed) throw Error('连接已断开');
      this.onNotify=e=>this.feed(e.target.value);
      device.addEventListener('gattserverdisconnected',this.onDisconnect);
      this.tx.addEventListener('characteristicvaluechanged',this.onNotify);
    }
    // The ESP32 may still be discarding the previous BLE session's input.
    // Repeat only the delimiter when the first ATT write was rejected.
    await this.retryOpen(()=>this.write('\n'),type==='ble'?[150]:[]);
    const info=await this.ask('INFO','INFO MotionLab ',4500);
    const [,,version,status,sda,scl,slot,ble,mtu,...capabilities]=info.split(' ');
    this.mtu=Math.min(512,Math.max(20,Number(mtu)||20));
    this.leanOta=capabilities.includes('LEAN_OTA');
    this.project=capabilities.find(v=>v.startsWith('PROJECT='))?.slice(8);
    this.idempotent=type==='ble' && capabilities.includes('IDEM1');
    const block=Number(capabilities.find(v=>v.startsWith('BLOCK='))?.slice(6));
    this.blockBytes=Number.isInteger(block)&&block>0?Math.min(768,block):768;
    this.supportsV2=capabilities.includes('V2');
    if(this.supportsV2) await this.ask('STREAM 2','OK 2');
    this.info={version,status,sda,scl,slot,ble:ble==='1'};
    return this.info;
  }
  async readLoop(stream){
    try {
      for(;;){
        let packet;
        try {packet=await this.reader.read()}
        catch(e){
          // Web Serial may replace a failed stream after a nonfatal overrun.
          // Keep the same port, writer, subscription and recording.
          if(this.closed)return;
          const next=this.port.readable;
          if(!next||next===stream)throw e;
          this.reader.releaseLock();
          this.reader=null;
          this.partial='';this.decoder=new TextDecoder();
          this.onReject?.('malformed');
          stream=next;this.reader=stream.getReader();
          continue;
        }
        const {done,value}=packet;
        if(done) break;
        this.feed(value);
      }
    } catch(e) {
      if(!this.closed) console.warn('USB 流已中断',e.message);
    } finally {
      this.reader?.releaseLock();
      this.reader=null;
      this.lost();
    }
  }
  lost(){
    if(this.closed) return;
    this.close();
    this.onLost?.();
  }
  close(){
    if(this.closed) return this.closing;
    this.closed=true;
    this.wait?.fail(Error('连接已断开'));
    return this.closing=this.release();
  }
  async release(){
    this.port?.removeEventListener?.('disconnect',this.onDisconnect);
    this.device?.removeEventListener?.('gattserverdisconnected',this.onDisconnect);
    this.tx?.removeEventListener?.('characteristicvaluechanged',this.onNotify);
    if(this.device?.gatt.connected) this.device.gatt.disconnect();
    try {await this.reader?.cancel()} catch{}
    await this.reading;
    try {this.writer?.releaseLock()} catch{}
    try {await this.port?.close()} catch{}
  }
  static telemetry(data){
    if(!['wait','sent','failed'].includes(data?.mode)||!['base','trial','pass','fallback'].includes(data.health)) return;
    const result={mode:data.mode,health:data.health};
    for(const key of ['hz','ok','fail','skip','overflow','usb','ble','repeat']){
      const n=Number(data[key]);
      if(!/^\d+$/.test(data[key])||!Number.isSafeInteger(n)) return;
      result[key]=n;
    }
    for(const key of ['idle','cost_us','peak_us']){
      const n=Number(data[key]);
      if(/^\d+$/.test(data[key])&&Number.isSafeInteger(n)) result[key]=n;
    }
    if([50,100].includes(result.hz)) return result;
  }
  feed(value){
    if(this.closed) return;
    this.partial+=this.decoder.decode(value,{stream:true});
    const lines=this.partial.split('\n');
    this.partial=lines.pop().slice(-300);
    for(let line of lines){
      line=line.trim();
      if(line.startsWith('M ')||line.startsWith('M2 ')){
        const v2=line.startsWith('M2 ');
        if(this.protocol!==(v2?2:1)) continue;
        const payload=line.slice(v2?3:2);
        if(payload.length!==(v2?64:52)){this.onReject?.('malformed');continue}
        const frame=Motion.decode(payload,this.onReject);
        if(frame) this.onFrame(frame,line);
      }else if(line.startsWith('T ')&&this.protocol===2){
        const stats=DeviceLink.telemetry(Object.fromEntries(line.slice(2).split(' ').map(part=>part.split('='))));
        if(stats){this.stats=stats;this.onStats?.(stats)}
      }else if(/^S (ready|missing|error)$/.test(line)) this.onStatus(line.slice(2));
      else if(this.wait && line.startsWith('ERR ')) this.wait.fail(Error('设备返回 '+line));
      else if(this.wait && line.startsWith(this.wait.prefix)){
        // Commit the negotiated format before processing the next line, even
        // when INFO, OK and samples share a USB read or BLE notification.
        if(this.wait.prefix==='INFO MotionLab '&&!line.split(' ').slice(9).includes('V2')) this.protocol=1;
        if(this.wait.prefix==='OK 2'){
          if(line!=='OK 2') continue;
          this.protocol=2;
        }
        this.wait.ok(line);
      }
    }
  }
  async write(text){
    const data=this.encoder.encode(text);
    if(this.type==='usb') return this.writer.write(data);
    for(let i=0;i<data.length;i+=this.mtu) await this.rx.writeValueWithResponse(data.subarray(i,i+this.mtu));
  }
  ask(cmd,prefix,timeout=10000){
    if(this.wait || this.closed) return Promise.reject(Error('设备忙或已断开'));
    return new Promise((resolve,reject)=>{
      const op=cmd.split(' ')[0];
      // INFO and selecting an advertised stream format are safe to repeat on both transports.
      const handshake=!this.info&&(cmd==='INFO'||(cmd==='STREAM 2'&&this.supportsV2));
      const retryable=handshake||(this.idempotent&&['CHALLENGE','BEGIN','DATA','STREAM','STOP'].includes(op));
      const ackMs=handshake?Math.min(this.retry.ackMs,timeout/(1+this.retry.retries)):this.retry.ackMs;
      const offset=op==='DATA'?Number(cmd.split(' ')[1]):-1;
      let remaining=retryable?this.retry.retries:0,timer,writing=false,reply;
      const done=(fn,v)=>{if(this.wait!==req)return;this.wait=null;clearTimeout(timer);fn(v)};
      const req=this.wait={prefix,ok:v=>{
        // A late duplicate ACK from the last block cannot advance this one.
        if(retryable&&op==='DATA'&&Number(v.slice(4))<=offset)return;
        if(writing)reply=v;else done(resolve,v);
      },fail:e=>done(reject,e)};
      const expired=()=>req.fail(Error('设备未响应，请确认已安装 LeanClub Lab 固件'));
      const send=async()=>{
        writing=true;
        timer=setTimeout(expired,timeout);
        try{await this.write(cmd+'\n')}catch(e){req.fail(e);return}
        if(this.wait!==req)return;
        clearTimeout(timer);
        writing=false;
        if(reply!==undefined){done(resolve,reply);return}
        // Only retransmit a complete command, never a single GATT fragment.
        timer=setTimeout(()=>{
          if(remaining>0 && !this.closed){
            remaining--; this.partial=''; send();
          }else expired();
        },retryable?ackMs:timeout);
      };
      send();
    });
  }
  async upgrade(bytes,secret,progress,cancel){
    const hex=data=>Array.from(new Uint8Array(data),b=>b.toString(16).padStart(2,'0')).join('');
    const size=bytes.length;
    const project=new TextDecoder().decode(bytes.slice(80,112)).split('\0')[0];
    if(size<288 || size>0x1f0000 || bytes[0]!==0xe9 || bytes[12]!==9 || bytes[13]!==0 ||
      !['motionlab','leanclub_lab'].includes(project))
      throw Error('请选择 ESP32-S3 的 leanclub_lab.bin 应用固件');
    if(project==='leanclub_lab'&&!this.leanOta)
      throw Error('先升级过渡版 motionlab-bridge.bin（v1.1.4），重连后再升级 leanclub_lab.bin');
    if(project==='motionlab'&&this.project==='leanclub_lab')
      throw Error('此设备已迁移，请使用 leanclub_lab.bin');
    const sha=hex(await crypto.subtle.digest('SHA-256',bytes));
    let start='BEGIN '+size+' '+sha;
    if(this.type==='ble'){
      if(!/^[a-fA-F0-9]{64}$/.test(secret)) throw Error('请先用 USB 获取 64 位十六进制升级密钥');
      const nonce=(await this.ask('CHALLENGE','CHALLENGE ')).split(' ')[1];
      const k=Uint8Array.from(secret.match(/../g),x=>parseInt(x,16));
      const key=await crypto.subtle.importKey('raw',k,{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const msg=this.encoder.encode(nonce+':'+size+':'+sha);
      start+=' '+hex(await crypto.subtle.sign('HMAC',key,msg));
    }
    let started=false;
    try {
      // An explicit rejection has no session to cancel. A lost first ACK may
      // leave an active writer on the device, so also abort on timeout.
      const initial=await this.ask(start,'ACK ').catch(e=>{
        started=!e.message.includes('ERR ');
        throw e;
      });
      started=true;
      if(initial!=='ACK 0') throw Error('起始偏移不匹配');
      for(let i=0;i<size;){
        if(cancel()) throw Error('升级已取消，保留当前固件');
        const part=bytes.subarray(i,i+this.blockBytes);
        const ack=await this.ask('DATA '+i+' '+btoa(String.fromCharCode(...part)),'ACK ');
        i+=part.length;
        if(ack!=='ACK '+i) throw Error('写入偏移不匹配');
        progress(i/size);
      }
      if(cancel()) throw Error('升级已取消，保留当前固件');
      await this.ask('END','DONE',15000);
    } catch(e){
      if(started && !this.closed){
        try {await this.ask('\nABORT','OK',2500)} catch{}
      }
      throw e;
    }
  }
}
if(typeof module!=='undefined') module.exports=DeviceLink;
