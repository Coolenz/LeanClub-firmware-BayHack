'use strict';

// wrist.js enforces the loopback Host and same-origin boundary before routing.
const {spawn} = require('node:child_process');
const path = require('node:path');
const {createInterface} = require('node:readline');
const Motion = require('../web/motion');

const failures = {
  absent: '未找到手环，请连接 USB 数据线后重试。',
  ambiguous: '检测到多个设备，请只连接一只手环。',
  protocol: '设备未确认 MotionLab V2 协议。',
  busy: 'USB 正在使用，请先断开其他页面或串口工具。',
  timeout: '手环没有响应，请重新连接。',
  device: 'USB 连接中断，请检查数据线后重试。'
};

function openReader() {
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'local_usb.ps1')], {stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true});
}

function bridge(open) {
  let owner = null;
  function start(res) {
    if (res.destroyed || res.writableEnded) return;
    const fail = message => res.end(JSON.stringify({type:'error',message}) + '\n');
    if (!open) return fail('本机 USB 桥需要 Windows，请改用 Chrome 或 Edge 的 USB 连接。');
    if (owner) return fail(failures.busy);
    let child;
    try { child = owner = open(); } catch { return fail(failures.device); }
    const reader = createInterface({input:child.stdout});
    const integrity = new Motion.Integrity();
    let state, ended = false, forceClose, lastFrame = 0;
    const handshake = setTimeout(() => finish(failures.timeout), 14000);
    const freshness = setInterval(() => {
      if (state === 'ready' && Date.now() - lastFrame >= 2000) status('missing');
    }, 250);

    function finish(message) {
      if (ended) return;
      ended = true;
      clearTimeout(handshake);
      clearInterval(freshness);
      reader.close();
      // EOF runs STOP + Dispose in the helper even when the browser disappears.
      child.stdin.end();
      if (owner === child) forceClose = setTimeout(() => child.kill(), 2000).unref();
      if (message && !res.destroyed && !res.writableEnded) fail(message);
    }
    function send(value) {
      if (ended || res.destroyed) return;
      if (!res.write(JSON.stringify(value) + '\n')) {
        // Don't buffer stale readings if a client stops consuming the stream.
        finish('页面接收过慢，请重新连接。');
      }
    }
    function status(value) {
      if (value === state) return;
      state = value;
      send({type:'status',status:value});
    }
    // Forward reasons only. A rejected packet cannot restore sensor readiness.
    const reject = reason => send({type:'reject',reason});
    res.once('close', () => finish());
    child.stdin.on('error', () => finish(failures.device));
    reader.on('error', () => finish(failures.device));
    child.once('error', () => finish('未能启动本机 USB 读取程序。'));
    child.once('close', () => {
      if (owner === child) owner = null;
      clearTimeout(forceClose);
      finish(failures.device);
    });
    reader.on('line', line => {
      if (ended) return;
      const failure = /^FAIL ([a-z]+)$/.exec(line);
      if (failure) return finish(failures[failure[1]] || failures.device);
      if (!state) {
        const info = /^INFO ([A-Za-z0-9._+-]{1,64}) (ready|missing|error)$/.exec(line);
        if (!info) return;
        clearTimeout(handshake);
        state = info[2];
        lastFrame = Date.now();
        send({type:'info',version:info[1],status:state});
      } else if (/^S (ready|missing|error)$/.test(line)) {
        // A heartbeat alone cannot restore a stalled stream.
        if (line !== 'S ready') status(line.slice(2));
      } else if (/^M2 [A-Za-z0-9+/]{64}$/.test(line)) {
        const f = Motion.decode(line.slice(3), reject);
        if (!f) return;
        if (!integrity.push(f)) return reject(f.seq === integrity.prev.seq ? 'duplicates' : 'outOfOrder');
        lastFrame = Date.now();
        status('ready');
        send({type:'frame',line});
      } else if (line === 'REJECT malformed' || /^M2(?: |$)/.test(line)) {
        reject('malformed');
      }
    });
  }

  return function localUsb(req,res) {
    res.setHeader('Content-Type','application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if (req.method !== 'POST' || req.url !== '/usb-stream' ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      res.writeHead(400).end();
      return true;
    }
    let body = '';
    req.on('data', chunk => {
      if (body.length + chunk.length > 64) body = 'x'.repeat(65);
      else body += chunk.toString('utf8');
    });
    req.once('end', () => {
      if (!/^\s*\{\s*\}\s*$/.test(body)) return res.writeHead(400).end();
      res.flushHeaders();
      start(res);
    });
    return true;
  };
}

module.exports = bridge(process.platform === 'win32' ? openReader : null);
module.exports.bridge = bridge;
