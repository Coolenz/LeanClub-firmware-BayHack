// The host loads motion.js, wrist_live.js, wire.js and wrist_moves.js first.
// /batch owns the set number. A UUID identifies one capture across retries.
const rejected = s => s.crc + s.malformed + s.duplicates + s.outOfOrder;
const staleMs = 1200;
const empty = () => ({
  exercise: '', wrist: '', set: null, frames: 0, written: 0, missing: 0,
  rejected: 0, count: 0, events: [], ms: 0, error: '', message: '', id: null, end: ''
});

// Same-origin serial bridge for browsers without Web Serial. Never trust
// the stream's envelope as evidence of a live or CRC-valid IMU sample.
class LocalLink {
  constructor(onFrame, onStatus, onLost, onReject) {
    Object.assign(this, {onFrame, onStatus, onLost, onReject});
    this.controller = new AbortController();
    this.type = 'usb';
    this.protocol = 2;
  }

  async open() {
    const signal = this.controller.signal;
    const timeout = setTimeout(() => this.controller.abort(Error('本机 USB 等待设备超时')), 15000);
    try {
      const res = await fetch('/usb-stream', {method:'POST', signal,
        headers:{'Content-Type':'application/json'}, body:'{}'});
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw Error(body.error || body.message || '本机 USB 服务不可用');
      }
      const stream = this.lines(res.body);
      const first = (await stream.next()).value;
      if (first?.type !== 'info' || !first.version)
        throw Error(first?.message || '未收到手环版本信息');
      this.info = first;
      this.listen(stream);
    } finally {
      clearTimeout(timeout);
    }
  }

  async *lines(body) {
    const reader = body.getReader(), decoder = new TextDecoder();
    let pending = '';
    try {
      while (!this.controller.signal.aborted) {
        const {value, done} = await reader.read();
        if (done) break;
        pending += decoder.decode(value, {stream:true});
        const parts = pending.split('\n');
        pending = parts.pop();
        if (pending.length > 8192) throw Error('本机 USB 消息过长');
        for (const text of parts) {
          if (text.trim()) yield JSON.parse(text);
        }
      }
      if (pending.trim()) yield JSON.parse(pending);
    } finally {
      reader.releaseLock();
    }
  }

  async listen(stream) {
    let reason = '本机 USB 已断开';
    try {
      for await (const msg of stream) {
        if (this.controller.signal.aborted) return;
        if (msg.type === 'error') throw Error(msg.message || reason);
        if (msg.type === 'status') this.onStatus(msg.status);
        if (msg.type === 'reject' && ['crc','malformed','duplicates','outOfOrder'].includes(msg.reason))
          this.onReject(msg.reason);
        if (msg.type !== 'frame') continue;
        if (typeof msg.line !== 'string' || !/^M2 [A-Za-z0-9+/]{64}$/.test(msg.line)) {
          this.onReject('malformed');
          continue;
        }
        const f = Motion.decode(msg.line.slice(3), this.onReject);
        if (f) this.onFrame(f, msg.line);
      }
    } catch (err) { reason = err.message; }
    if (!this.controller.signal.aborted) {
      this.close();
      this.onLost(reason);
    }
  }

  close() { this.controller.abort(); }
}

export class Recorder {
  constructor(onChange) {
    this.onChange = onChange;
    this.state = {
      ...empty(), sensor: '', transport: '', connected: false, connecting: false, ready: false,
      recording: false, saving: false, retryable: false, frame: null, hz: 0
    };
    this.last = -Infinity;
    this.warn = event => {
      event.preventDefault();
      event.returnValue = true;
    };
    this.leave = () => {
      const dev = this.link;
      if (!dev) return;
      this.detached('');
      if (this.run && !this.run.end) this.stop('lost').catch(() => {});
      dev.close();
    };
  }

  update(changes) {
    this.state = {...this.state, ...changes};
    // Rendering errors must never escape the serial reader.
    try { this.onChange?.(this.state); }
    catch (err) { console.error('采集界面更新失败', err); }
  }

  async connect(type) {
    if (this.link || this.run || this.state.connecting) throw Error('请先结束当前连接和保存');
    if (!['usb', 'ble', 'local'].includes(type)) throw Error('请选择 USB 或蓝牙');
    const Link = type === 'local' ? LocalLink : DeviceLink;
    const dev = new Link(
      (frame, line) => {
        if (this.link !== dev || frame.us == null || this.state.sensor !== 'ready') return;
        this.receive(frame, line);
      },
      status => {
        if (this.link !== dev) return;
        if (status === 'ready') this.update({sensor: status});
        else this.stale(status === 'missing' ? 'missing' : 'error');
      },
      reason => {
        if (this.link !== dev) return;
        this.detached(reason || '设备连接已中断');
        if (this.run && !this.run.end) this.stop('lost').catch(() => {});
      },
      why => {
        const run = this.run;
        if (this.link !== dev || !run || run.end) return;
        if (why === 'duplicates' || why === 'outOfOrder') run.stats.stats[why]++;
        else run.stats.reject(why);
        this.update({rejected: rejected(run.stats.stats)});
      }
    );
    this.link = dev;
    globalThis.addEventListener?.('pagehide', this.leave);
    this.update({connecting: true, transport: type, message: '', error: ''});
    try {
      await dev.open(type);
      if (dev.protocol !== 2) throw Error('需要支持 V2 的固件');
      if (this.link !== dev) throw Error('设备已断开');
      const info = this.state.sensor || dev.info.status;
      const sensor = ['ready', 'missing'].includes(info) ? info : 'error';
      this.update({connecting: false, connected: true, sensor,
                   ready: sensor === 'ready' && performance.now()-this.last < staleMs});
    } catch (err) {
      await dev.close();
      const error = err.name === 'NotFoundError' ? '未选择设备' : err.message;
      if (this.link === dev) this.detached(error);
      throw Error(error);
    }
  }

  stale(sensor = this.state.sensor) {
    this.last = -Infinity;
    clearTimeout(this.watchdog);
    this.update({sensor, ready: false, hz: 0, frame: null});
  }

  detached(error) {
    globalThis.removeEventListener?.('pagehide', this.leave);
    this.link = null;
    clearTimeout(this.watchdog);
    this.last = -Infinity;
    this.update({sensor: '', connected: false, connecting: false, ready: false, transport: '',
                 frame: null, hz: 0, error});
  }

  async disconnect() {
    if (this.state.connecting && this.state.transport !== 'local') throw Error('请先完成设备选择');
    if (this.run) throw Error('请先停止并保存本组');
    if (!this.link) return;
    const dev = this.link;
    this.detached('');
    await dev.close();
  }

  fresh() {
    // Check the clock too, as background tabs can delay the watchdog.
    return this.state.connected && this.state.ready && performance.now()-this.last < staleMs;
  }

  start({exercise, wrist, set}) {
    if (this.run) throw Error('本组正在录制或保存');
    if (!this.fresh()) throw Error('请等待有效的手环数据');
    if (!Object.values(wristGroups).flat().includes(exercise)) throw Error('请选择支持的动作');
    const arm = exercise === '引体向上';
    if (!(arm ? ['左大臂', '右大臂'] : ['左腕', '右腕']).includes(wrist))
      throw Error(arm ? '引体向上请选择佩戴大臂' : '请选择佩戴手腕');
    const version = this.link.info.version;
    if (typeof version !== 'string' || version.length > 80) throw Error('固件版本信息异常');
    const run = {
      meta: {id: crypto.randomUUID(), exercise, wrist, version, transport: this.link.type, note: ''},
      offset: 0, lines: [], stats: new Motion.Integrity(), end: '', retryMs: 1000
    };
    try { run.counter = new WristLive.Counter(); }
    catch { run.counter = null; }
    this.run = run;
    globalThis.addEventListener?.('beforeunload', this.warn);
    this.update({...empty(), exercise, wrist, set: set ?? null, recording: true,
                 count: run.counter?.count ?? null});
  }

  receive(frame, line) {
    const run = this.run;
    const changes = {frame, hz: frame.hz, ready: this.state.connected};
    if (run && !run.end) {
      const s = run.stats.stats;
      if (!run.stats.push(frame)) {
        this.update({rejected: rejected(s)});
        return;
      }
      run.lines.push(line);
      run.first ??= frame.us;
      try { run.counter?.push(frame); }
      catch { run.counter = null; }
      // peakMs and detectedMs are relative to this recording's first frame.
      changes.events = run.counter?.events.slice() ?? [];
      Object.assign(changes, {ms: (frame.us-run.first)/1000, frames: s.frames,
                              count: run.counter?.count ?? null, missing: s.missing});
      // Small sets also go to disk promptly, even if the feed stalls.
      if (!run.sending && !run.retryTimer) {
        if (run.lines.length >= 50) this.backgroundFlush(run);
        else this.schedule(run);
      }
    }
    this.last = performance.now();
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.stale(), staleMs);
    this.update(changes);
  }

  schedule(run) {
    run.timer ??= setTimeout(() => this.backgroundFlush(run), 500);
  }

  backgroundFlush(run) {
    if (this.run === run) this.flush(run).catch(() => {});
  }

  finish() {
    // The transport can stay open while IMU samples have stopped arriving.
    return this.stop(this.fresh() ? 'saved' : 'lost');
  }

  async stop(end) {
    const run = this.run;
    if (!run) return this.state.id;
    if (!run.end) {
      run.end = end;
      if (!run.lines.length && !run.offset) {
        this.release(run);
        this.update({recording: false, message: '没有收到数据，未保存'});
        return null;
      }
      this.update({recording: false, saving: true});
    }
    const id = await this.flush(run);
    // A previous automatic flush may already be settling without a final
    // marker. In that case explicitly seal the same UUID at its new offset.
    if (!id && this.run === run) return this.flush(run);
    return id;
  }

  async retry() {
    if (!this.run) return this.state.id;
    return this.flush(this.run);
  }

  release(run) {
    clearTimeout(run.timer);
    clearTimeout(run.retryTimer);
    globalThis.removeEventListener?.('beforeunload', this.warn);
    this.run = null;
  }

  flush(run) {
    if (run.sending) return run.sending;
    clearTimeout(run.timer);
    clearTimeout(run.retryTimer);
    run.timer = run.retryTimer = null;
    run.sending = this.write(run).catch(err => {
      // Keep the same serialized packet and the whole queue until ack.
      run.retryTimer = setTimeout(() => this.backgroundFlush(run), run.retryMs);
      run.retryMs = Math.min(15000, 2*run.retryMs);
      this.update({retryable: true, error: '写入失败，将自动重试，请勿关闭页面。' + err.message});
      throw err;
    }).finally(() => {
      run.sending = null;
      if (this.run === run && !run.retryTimer && run.lines.length) this.schedule(run);
    });
    return run.sending;
  }

  async write(run) {
    while (run.end || run.lines.length) {
      // Never amend an in-flight batch, even if a stop request arrives.
      const batch = run.pending ??= {
        ...run.meta, offset: run.offset, lines: run.lines.slice(0, 500),
        rejected: rejected(run.stats.stats), end: run.lines.length <= 500 ? run.end : ''
      };
      const res = await fetch('/batch', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(batch), signal: AbortSignal.timeout(5000),
        keepalive: batch.end === 'lost'
      });
      const m = await res.json();
      if (!res.ok || m.id !== batch.id || m.frames !== batch.offset + batch.lines.length ||
          m.end !== batch.end || !Number.isSafeInteger(m.set) || m.set < 1)
        throw Error(m.error || '保存回执不一致');
      run.pending = null;
      run.offset = m.frames;
      run.lines.splice(0, batch.lines.length);
      run.retryMs = 1000;
      const ack = {set: m.set, written: m.frames, error: '', retryable: false};
      if (m.end) {
        this.release(run);
        this.update({...ack, saving: false, end: m.end, id: m.id,
                     message: m.end === 'lost' ? '数据中断前收到的帧已保留' : '本组已保存'});
        return m.id;
      }
      this.update(ack);
      if (!run.end && run.lines.length < 50) break;
    }
    return null;
  }
}
