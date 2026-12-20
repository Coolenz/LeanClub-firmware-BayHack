import { model, bind, pose, draw, reset } from '../studio/scene.js';
import * as THREE from 'three';

const $ = id => document.getElementById(id);
const G = 9.80665, D2R = Math.PI / 180, R2D = 180 / Math.PI;
const fmt = (v, n = 3) => Array.isArray(v) ? v.map(x => (+x).toFixed(n)).join(' ') : '—';
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/* ============ bay-hack 3D 演示回放 ============ */
const DEMO_BASE = '../viewer/demo/';
let catalog = null, capture = null, avatar = null;
let playMs = 0, playing3d = false, lastNow = performance.now(), dirty3d = true, currentRep = null;

function unpack(entry, raw) {
  const frames = new Int16Array(raw, 0, entry.frame_count * 9);
  const residual = new Int8Array(raw, entry.frame_count * 18);
  const n = entry.duration_ms / 10 + 1;
  if (residual.length !== 3 * n && !(catalog.schema_version === '1.0.0' && !residual.length))
    throw new Error('100 Hz 轨迹数据不完整');
  const ring = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const j = Math.min(Math.floor(i / 4), entry.frame_count - 2);
    const u = (i - 4 * j) / Math.min(4, n - 1 - j * 4);
    for (let k = 0; k < 3; k++) {
      const a = j * 9 + 6 + k;
      ring[i * 3 + k] = .001 * (frames[a] * (1 - u) + frames[a + 9] * u + (residual[i * 3 + k] ?? 0) * .2);
    }
  }
  const rawRing = ring.slice();
  for (let i = 3; i < ring.length - 3; i++) ring[i] = .8 * rawRing[i] + .1 * (rawRing[i - 3] + rawRing[i + 3]);
  return { frames, ring };
}

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('读取失败 ' + url);
  return r.json();
}
async function fetchBin(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('读取失败 ' + url);
  return r.arrayBuffer();
}

let stopAt = null, loadId = 0;
const trace = $('trace');
function repDetails(rep,idx) {
  $('reps').value = idx;
  $('repTitle').textContent = '第 '+rep.set_index+' 组  /  第 '+rep.rep_index+' 次';
  const percent = Math.round(100*rep.range_fraction);
  const out = (rep.concentric_end_ms-rep.start_ms)/1000;
  const back = (rep.end_ms-rep.eccentric_start_ms)/1000;
  $('up').textContent = out.toFixed(2)+' s';
  $('down').textContent = back.toFixed(2)+' s';
  $('range').textContent = percent+'%';
  let title = back>out ? '回程比发力慢' : '回程比发力快';
  let message = '两段相差 '+Math.abs(back-out).toFixed(2)+' 秒。白点标出手环位置，观察它在哪一段移动得更快。';
  if (Math.abs(back-out)<.1) title='发力和回程接近等时';
  if (percent<90) {
    title = '这次幅度偏小';
    message = '手环只走了参考幅度的 '+percent+'%。切回标准动作，对比两次的折返点。';
  } else if (rep.midway_pause_s>.15) {
    title='动作中途有停顿';
    message='中途停了 '+rep.midway_pause_s.toFixed(2)+' 秒。把播放速度调到 0.5 倍，观察曲线上变平的部分。';
  } else if (rep.path_rmse_m>.04) {
    title='轨迹偏离参考线';
    message='与参考路径的均方根偏差约 '+(rep.path_rmse_m*100).toFixed(1)+' 厘米。旋转人物，看看两条路径在哪里分开。';
  }
  $('headline').textContent=title;
  $('takeaway').textContent=message;
  const {ring}=capture;
  const first=Math.round(rep.start_ms/10)*3;
  const values=[];
  for(let j=first;j<=Math.round(rep.end_ms/10)*3 && j<ring.length;j+=3)
    values.push(100*Math.hypot(...[0,1,2].map(k=>ring[j+k]-ring[first+k])));
  const scale = Math.max(1,...values,Math.max(...values)/Math.max(.3,rep.range_fraction));
  trace.series={values,scale};
}
function plot(rep) {
  const {values,scale}=trace.series;
  const rect=trace.getBoundingClientRect(), w=rect.width,h=rect.height;
  const dpi=Math.min(2,devicePixelRatio);
  if(trace.width!==Math.round(w*dpi)||trace.height!==Math.round(h*dpi)){
    trace.width=Math.round(w*dpi);trace.height=Math.round(h*dpi);
  }
  const g=trace.getContext('2d');
  g.setTransform(dpi,0,0,dpi,0,0);g.clearRect(0,0,w,h);
  const x=i=>6+(w-12)*i/(values.length-1), y=i=>h-10-(h-20)*values[i]/scale;
  g.lineWidth=1;g.strokeStyle='#334359';
  for(let j=0;j<4;j++){
    const h0=10+(h-20)*j/3;
    g.beginPath();g.moveTo(6,h0);g.lineTo(w-6,h0);g.stroke();
  }
  const peak=Math.round((rep.peak_ms-rep.start_ms)/10);
  const current=clamp(Math.round((playMs-rep.start_ms)/10),0,values.length-1);
  for(let [lo,hi,c] of [[0,peak,'#69f2dd'],[peak,values.length-1,'#c7a7ff']]){
    g.beginPath();
    for(let i=lo;i<=hi;i++)g.lineTo(x(i),y(i));
    g.strokeStyle=c;g.lineWidth=2.5;g.stroke();
    g.lineTo(x(hi),h-10);g.lineTo(x(lo),h-10);g.fillStyle=c+'13';g.fill();
  }
  g.beginPath();g.arc(x(current),y(current),4.5,0,2*Math.PI);g.fillStyle='#fff';g.fill();
  $('distance').textContent=values[current].toFixed(1)+' cm';
}
function single(index) {
  const rep=capture.analysis.reps[index];
  $('syncPose').checked=false;
  playMs=rep.start_ms;
  stopAt=rep.end_ms;
  dirty3d=true;
  setPlaying3d(true);
}
$('once').onclick=()=>{
  if(stopAt!==null && playing3d){setPlaying3d(false);return;}
  if(stopAt!==null){setPlaying3d(true);return;}
  single(Number($('reps').value));
};
$('contrast').onclick=()=>{
  $('condition').value=capture.condition==='standard'?'incomplete_range':'standard';
  loadCapture(false,true);
};
$('reps').onchange=()=>single(Number($('reps').value));
trace.onclick=e=>{
  if(!currentRep)return;
  $('syncPose').checked=false;
  stopAt=null;setPlaying3d(false);
  playMs=currentRep.start_ms+clamp((e.offsetX-6)/(trace.clientWidth-12),0,1)*(currentRep.end_ms-currentRep.start_ms);
  dirty3d=true;
};
$('wear').onclick=()=>$('device').showModal();
window.addEventListener('resize',()=>dirty3d=true);
document.addEventListener('visibilitychange',()=>{if(document.hidden){setPlaying3d(false);if(synthTimer)stopSynthetic('已暂停');}});

async function loadCapture(keepTime = false, compare = false) {
  if (!catalog) return;
  const token=++loadId;
  stopAt=null;setPlaying3d(false);
  $('syncPose').checked=false;
  for(const id of ['once','contrast','reps','play','rewind','seek'])$(id).disabled=true;
  const action = $('action').value, condition = $('condition').value;
  const side = $('side').value, gender = $('gender').value;
  const entry = catalog.captures.find(c => c.exercise_code === action && c.condition === condition && c.side === side && c.sample === 1)
    || catalog.captures.find(c => c.exercise_code === action && c.condition === condition && c.side === side);
  if (!entry) { $('load').textContent = '找不到对应的演示数据'; $('load').hidden = false; return; }
  $('load').hidden = false; $('load').textContent = '正在加载三维人物与轨迹…';
  try {
    const body = await model(gender);
    if(token!==loadId)return;
    const [analysis, raw] = await Promise.all([
      fetchJson(DEMO_BASE + entry.stem + '.json'),
      fetchBin(DEMO_BASE + entry.stem + '.bin')]);
    if(token!==loadId)return;
    avatar=body;
    if (entry.capture_id !== analysis.capture_id) throw new Error('回放数据不匹配');
    capture = { ...entry, analysis, ...unpack(entry, raw) };
    const link=document.querySelector('aside a');
    const matched=action!=='seated_cable_row';
    link.href=document.querySelector('nav a').href+(matched?'#'+action:'');
    link.textContent=matched?'看同类动作实测':'查看实测动作库';
    bind(avatar, capture);
    currentRep = null;
    $('reps').replaceChildren(...analysis.reps.map((r,i)=>new Option('第 '+r.set_index+' 组 · 第 '+r.rep_index+' 次',i)));
    $('contrast').textContent=condition==='standard'?'对比幅度不足':'对比标准动作';
    for(const id of ['once','contrast','reps','play','rewind','seek'])$(id).disabled=false;
    $('total').textContent = fmtTime(capture.duration_ms);
    $('seek').max = capture.duration_ms;
    if (!keepTime) {
      const rep = analysis.reps[0];
      playMs = rep ? rep.start_ms + (rep.concentric_end_ms - rep.start_ms) * .72 : 0;
    }
    $('load').hidden = true;
    dirty3d = true;
    if(compare){
      const idx=condition==='standard'?0:analysis.reps.reduce((m,r,i,rs)=>r.range_fraction<rs[m].range_fraction?i:m,0);
      single(idx);
    }
    render3d(true);
  } catch (e) {
    if(token!==loadId)return;
    console.error(e);
    $('load').textContent = '无法加载人物或轨迹，请检查本机 bay-hack 资源。';
    $('load').hidden = false;
  }
}

function fmtTime(ms) {
  ms = Math.max(0, ms || 0);
  return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' +
    String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '.' + Math.floor(ms / 100) % 10;
}

function render3d(force = false) {
  if (!capture) return;
  const reps = capture.analysis.reps;
  const idx = Math.max(0, reps.findLastIndex(r => r.start_ms <= playMs));
  const rep = reps[idx] || reps[0];
  if (!rep) return;
  const idle = playMs < rep.start_ms || playMs > rep.end_ms;
  const pause = (rep.pauses_ms || []).some(([s, e]) => playMs >= s && playMs <= e);
  const lowering = playMs >= rep.eccentric_start_ms;
  const phase = idle ? '准备' : pause ? '中途停顿' : lowering ? '放下' : playMs >= rep.concentric_end_ms ? '停在顶部' : '用力抬起';
  $('eyebrow').textContent = '模拟 · 第 '+rep.rep_index+' 次';
  $('phase').textContent = idle?'准备':capture.exercise_code==='seated_cable_row'&&!pause?(lowering?'向前还原':'向后拉'):phase;
  $('phase').style.color = lowering ? '#d5b9ff' : '#67fcff';
  $('seek').value = playMs;
  $('time').textContent = fmtTime(playMs);
  if (currentRep !== rep || force) {
    currentRep = rep;
    repDetails(rep,idx);
    const score = capture.analysis.scoring?.reps?.[idx];
    $('scoreChip').textContent = score ? `模拟评分 ${score.score.toFixed(1)}` : '评分 —';
  }
  plot(rep);
  const heat = !idle && !pause ? (lowering ? .58 : .96) : 0;
  pose(playMs, rep, heat, true, true);
  draw();
  dirty3d = false;
}

function setPlaying3d(v) {
  playing3d = v;
  $('once').textContent=stopAt===null?'▶  体验一次':v?'暂停回放':'继续回放';
  $('play').textContent = v ? 'Ⅱ' : '▶';
  $('play').setAttribute('aria-pressed', String(v));
  lastNow = performance.now();
}

/* ============ MotionLab 融合会话（架构契约） ============ */
const session = {
  active: false, frozen: false, id: null, segmentId: 0,
  integrity: null, tracker: null, firstUs: null, prevSource: null, prevStill: false,
  records: [], wave: [], rejects: { crc: 0, malformed: 0 },
  usedSynthetic: false, usedManual: false,
  peakCount: 0, lastPeakMs: -1e9, prevGyroNorm: 0, gizmoTick: 0
};

function updateSourceBadge() {
  const b = $('sourceBadge');
  if (session.usedSynthetic && session.usedManual) { b.textContent = '演示和真实数据混在一起了'; }
  else if (session.usedManual) { b.textContent = '已导入 M2 数据'; }
  else if (session.usedSynthetic) { b.textContent = '模拟弯举信号'; }
  else { b.textContent = '等待数据'; }
  b.classList.toggle('ok', session.usedManual);
}

/* ============ 姿态指示器（qUsed 实心 / qFusion 线框） ============ */
let gizmo = null;
function initGizmo() {
  const cv = $('gizmo');
  if (!cv || gizmo) return;
  const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true });
  renderer.setSize(cv.width, cv.height, false);
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(42, cv.width / cv.height, .1, 100);
  cam.position.set(2.4, 1.7, 2.9); cam.lookAt(0, 0, 0);
  scene.add(new THREE.AxesHelper(0.68));
  const geo = new THREE.BoxGeometry(.86, .86, .86);
  const used = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xd8ff4d, transparent: true, opacity: .72 }));
  const fus = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x54e0d4 }));
  fus.scale.setScalar(1.22);
  scene.add(used, fus);
  gizmo = { renderer, scene, cam, used, fus };
  updateGizmo([1, 0, 0, 0], [1, 0, 0, 0]);
}
function setQuat(obj, q) {
  if (!q || q.some(v => !Number.isFinite(v))) return;
  obj.quaternion.set(q[1], q[2], q[3], q[0]).normalize();
}
function updateGizmo(qUsed, qFusion) {
  if (!gizmo) return;
  setQuat(gizmo.used, qUsed);
  setQuat(gizmo.fus, qFusion);
  gizmo.renderer.render(gizmo.scene, gizmo.cam);
}

function beginSession() {
  if (session.active) return;
  session.id = 's' + Math.random().toString(36).slice(2, 8);
  session.segmentId = 0;
  session.integrity = new Motion.Integrity();
  session.tracker = new LeanSolver.Tracker();
  session.firstUs = null; session.prevSource = null; session.prevStill = false;
  session.records = []; session.wave = []; session.rejects = { crc: 0, malformed: 0 };
  session.usedSynthetic = false; session.usedManual = false; updateSourceBadge();
  session.peakCount = 0; session.lastPeakMs = -1e9; session.prevGyroNorm = 0; session.gizmoTick = 0;
  $('stPeaks').textContent = '0'; updateGizmo([1, 0, 0, 0], [1, 0, 0, 0]);
  session.active = true; session.frozen = false;
  $('btnBegin').disabled = true; $('btnEnd').disabled = false; $('btnReset').disabled = false;
  $('btnSynthetic').disabled = false; $('btnPush').disabled = false;
  $('sessionBadge').textContent = '正在接收中';
  $('events').innerHTML = '<li class="dim">已开始接收，等传感器数据进来…</li>';
  updateStats();
}

function endSession() {
  if (!session.active) return;
  stopSynthetic('已停止');
  session.frozen = true;
  $('btnEnd').disabled = true; $('btnSynthetic').disabled = true; $('btnPush').disabled = true;
  $('sessionBadge').textContent = `已停止 · 一共收到 ${session.records.length} 帧`;
  logEvent(`已停止接收，一共收到 ${session.records.length} 帧；想清掉点「清空重来」`);
}

function resetSession() {
  stopSynthetic('还没播放');
  synthIndex=0;session.rejects={crc:0,malformed:0};$('m2text').value='';$('m2file').value='';$('syncPose').checked=false;
  session.active = false; session.frozen = false; session.id = null;
  session.integrity = null; session.tracker = null;
  session.records = []; session.wave = []; session.firstUs = null; session.prevSource = null; session.prevStill = false;
  session.usedSynthetic = false; session.usedManual = false; updateSourceBadge();
  session.peakCount = 0; session.lastPeakMs = -1e9; session.prevGyroNorm = 0; session.gizmoTick = 0;
  $('stPeaks').textContent = '0'; updateGizmo([1, 0, 0, 0], [1, 0, 0, 0]); $('btnExport').disabled = true;
  $('btnBegin').disabled = false; $('btnEnd').disabled = true; $('btnReset').disabled = true;
  $('btnSynthetic').disabled = true; $('btnPush').disabled = true;
  $('sessionBadge').textContent = '还没开始';
  $('events').innerHTML = '<li class="dim">已经清空，可以重新开始</li>';
  for (const id of ['vTime', 'vAccel', 'vGyro', 'vQm', 'vQf', 'vQu', 'vLin', 'vQuality']) $(id).textContent = '—';
  updateStats(); drawWave();
}

function logEvent(text) {
  const ul = $('events');
  const first = ul.querySelector('.dim'); if (first) first.remove();
  const li = document.createElement('li');
  li.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' ' + text;
  ul.prepend(li);
  while (ul.children.length > 10) ul.lastChild.remove();
}

function updateStats() {
  const s = session.integrity?.stats || { frames: 0, missing: 0, gaps: 0, duplicates: 0, outOfOrder: 0 };
  $('stFrames').textContent = s.frames;
  $('stMissing').textContent = s.missing;
  $('stGaps').textContent = s.gaps;
  $('stDup').textContent = s.duplicates + s.outOfOrder;
  $('stCrc').textContent = (s.crc || 0) + session.rejects.crc;
  $('stBad').textContent = (s.malformed || 0) + session.rejects.malformed;
  $('btnExport').disabled = !session.records.length;
}

/** push 一条完整 M2 行（'M2 <base64>' 或裸 base64），返回派生帧或 null。 */
function pushM2(line) {
  if (!session.active || session.frozen) return null;
  line = (line || '').trim();
  if (!line || line.startsWith('#')) return null;
  const payload = line.startsWith('M2 ') ? line.slice(3).trim() : line;
  const f = Motion.decode(payload, why => {
    if (why === 'crc') session.rejects.crc++; else session.rejects.malformed++;
    logEvent('这一帧没通过：' + (why === 'crc' ? '校验没过，可能是传坏了' : '看不懂这一帧的格式'));
    updateStats();
  });
  if (!f) return null;
  if (f.us == null) { session.rejects.malformed++; updateStats(); return null; }
  if (!session.integrity.push(f)) { updateStats(); return null; }

  const out = session.tracker.push(f);
  if (!out) return null;
  if (session.firstUs == null) session.firstUs = f.us;
  const cut = !!out.quality?.cut;
  if (cut && session.records.length) session.segmentId++;
  const source = out.quality?.gravitySource || 'fusion';
  const sourceName = source === 'module' ? '传感器自带算法' : '本机算法';
  const sourceChanged = session.prevSource != null && session.prevSource !== source;
  if (sourceChanged) {
    session.segmentId++;
    logEvent(`改用${sourceName}的结果了（两种算法不一样时会自动换），从第 ${session.segmentId + 1} 段重新算`);
  }
  session.prevSource = source;
  const qUsed = source === 'module' ? f.q : out.qFusion;
  // 局部去重力线加速度：R(qUsed)·fBody − [0,0,g]，尖峰时派生值不可信置空
  let linearLocal = null;
  if (!out.quality?.spike) {
    const w = Motion.rotate(qUsed, f.a);
    linearLocal = [(w[0]) * G, w[1] * G, (w[2] - 1) * G];
  }
  const rec = {
    sessionId: session.id, segmentId: session.segmentId,
    us: f.us, t_ms: (f.us - session.firstUs) / 1000, seq: f.seq, hz: f.hz,
    ax: f.a[0] * G, ay: f.a[1] * G, az: f.a[2] * G,
    gx: f.g[0] * D2R, gy: f.g[1] * D2R, gz: f.g[2] * D2R,
    qModule: f.q, qFusion: out.qFusion, qUsed,
    linearLocal_mps2: linearLocal,
    quality: { ...out.quality, sourceChanged, valid: linearLocal !== null, gravitySource: source }
  };
  session.records.push(rec);
  if (session.records.length > 20000) session.records.shift();
  const gyroNorm = Math.hypot(f.g[0], f.g[1], f.g[2]);
  const linMag = linearLocal ? Math.hypot(...linearLocal) : null;
  session.wave.push({ linMag, gyroNorm });
  if (session.wave.length > 400) session.wave.shift();
  // 演示峰计数：|ω| 上升沿越过 80 °/s，1100 ms 不应期；切段后重置上升沿基线
  if (cut) session.prevGyroNorm = gyroNorm;
  else {
    if (session.prevGyroNorm < 80 && gyroNorm >= 80 && rec.t_ms - session.lastPeakMs >= 1100) {
      session.peakCount++; session.lastPeakMs = rec.t_ms;
      $('stPeaks').textContent = session.peakCount;
    }
    session.prevGyroNorm = gyroNorm;
  }
  if (sourceChanged || cut || (session.gizmoTick++ % 3) === 0) updateGizmo(rec.qUsed, rec.qFusion);

  const q = rec.quality;
  const flags = [];
  if (q.gap) flags.push('中间断了一下');
  if (q.cut) flags.push('断得比较久，重新开始算');
  if (q.spike) flags.push('数据跳了一下，这帧先不用');
  if (q.still) flags.push('静止中');
  if (q.realigned) flags.push('方向已校正');
  if (q.verticalHold) flags.push('沿用上一帧的速度');
  const eventFlags = flags.filter(f => f !== '静止中');
  if (q.still && !session.prevStill) eventFlags.push('静止中');
  session.prevStill = !!q.still;
  if (eventFlags.length) logEvent(`第 ${rec.segmentId + 1} 段 · 第 ${rec.seq} 帧：${eventFlags.join('；')}`);

  $('vTime').textContent = `${(rec.t_ms / 1000).toFixed(2)}秒 · 第${rec.seq}帧 · ${rec.hz}次/秒 · 第${rec.segmentId + 1}段`;
  $('vAccel').textContent = fmt([rec.ax, rec.ay, rec.az]) + ' m/s²';
  $('vGyro').textContent = fmt([rec.gx, rec.gy, rec.gz]) + ' rad/s';
  $('vQm').textContent = fmt(rec.qModule, 3);
  $('vQf').textContent = fmt(rec.qFusion, 3);
  $('vQu').textContent = sourceName + ' ' + fmt(rec.qUsed, 2);
  $('vLin').textContent = linearLocal ? fmt(linearLocal) + ' m/s²' : '这帧跳得太厉害，先不用';
  $('vQuality').textContent = flags.join('；') || (q.valid ? '这帧能用' : '这帧不太靠谱') + ` · ${sourceName}`;
  updateStats();
  drawWave();
  return rec;
}

/* ============ 合成二头弯举 → M2 编码 ============ */
function smootherstep(u) { u = clamp(u, 0, 1); return u * u * u * (u * (u * 6 - 15) + 10); }
function curlPhiDeg(t) {
  // 约 1 秒静止开场，随后 3.2s/次：向心1.2 顶停0.3 离心1.4 底停0.3
  const LO = 4, HI = 124;
  if (t < 1) return LO;
  const u = (t - 1) % 3.2;
  if (u < 1.2) return LO + (HI - LO) * smootherstep(u / 1.2);
  if (u < 1.5) return HI;
  if (u < 2.9) return HI - (HI - LO) * smootherstep((u - 1.5) / 1.4);
  return LO;
}
function curlPoint(t) {
  const phi = curlPhiDeg(t) * D2R, L = 0.245;
  return [0, -L * Math.sin(phi), -L * Math.cos(phi)];
}
function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
function encodeM2(f) {
  const buf = new ArrayBuffer(48), d = new DataView(buf), u8 = new Uint8Array(buf);
  d.setBigUint64(0, BigInt(f.us), true);
  d.setUint32(8, f.seq >>> 0, true);
  d.setUint16(12, f.hz, true);
  const put = (off, vals, scale) => vals.forEach((v, i) =>
    d.setInt16(14 + off + 2 * i, clamp(Math.round(v / scale), -32768, 32767), true));
  put(0, f.a, 16 / 32767);
  put(6, f.g, 2000 / 32767);
  put(12, [0, 0, 0], 800 / 32767);
  put(18, f.q, 1 / 16384);
  put(26, [0, curlPhiDeg(f.us / 1e6 - (session.firstUs || 0) / 1e6) || 0, 0], .01);
  d.setUint16(46, crc16(u8.subarray(0, 46)), true);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return 'M2 ' + btoa(s);
}
function synthFrame(index, hz = 50) {
  const dt = 1 / hz, t = index * dt, h = 0.002;
  const phi = curlPhiDeg(t) * D2R;
  const phidot = (curlPhiDeg(t + h) - curlPhiDeg(t - h)) * D2R / (2 * h);
  const p0 = curlPoint(t), pp = curlPoint(t + h), pm = curlPoint(t - h);
  const aw = p0.map((v, i) => (pp[i] - 2 * v + pm[i]) / (h * h));
  aw[2] += G; // 比力 = a − g_vec，g_vec = [0,0,−G]
  const q = [Math.cos(-phi / 2), Math.sin(-phi / 2), 0, 0]; // 绕 X 轴 −phi
  const aBodyG = Motion.rotate(q, aw, true).map(v => v / G);
  const noise = i => .004 * Math.sin(index * 1.7 + i * 2.1) + .002 * Math.sin(index * .37 + i);
  const a = aBodyG.map((v, i) => v + noise(i) + [0.002, -0.001, 0.001][i]);
  const g = [-phidot * R2D + .3 * Math.sin(13 * t), .2 * Math.sin(17 * t + 1), .2 * Math.sin(11 * t + 2)];
  return { us: 100000000 + Math.round(index * 1e6 / hz), seq: index + 1, hz, a, g, q };
}

let synthTimer = null, synthIndex = 0, synthHzActive = 50;
function stopSynthetic(stateText) {
  if (synthTimer) { clearInterval(synthTimer); synthTimer = null; }
  $('btnSynthetic').textContent = '▶ 播放模拟弯举';
  $('synthState').textContent = stateText || '还没播放';
}
function applySyncPose(tSec) {
  if (!$('syncPose').checked || !capture?.analysis?.reps?.length) return;
  if(capture.exercise_code!=='dumbbell_curl'){$('syncPose').checked=false;logEvent('请先选择哑铃弯举再同步');return;}
  stopAt=null;
  const rep = capture.analysis.reps[0];
  const phase = tSec < 1 ? 0 : ((tSec - 1) % 3.2) / 3.2;
  playMs = rep.start_ms + phase * (rep.end_ms - rep.start_ms);
  setPlaying3d(false); dirty3d = true;
}
function toggleSynthetic() {
  if (synthTimer) { stopSynthetic('已暂停（播到第 ' + synthIndex + ' 帧）'); return; }
  if (!session.active || session.frozen) return;
  const hz = Number($('synthHz').value) || 50;
  synthHzActive = hz;
  const maxFrames = 31 * hz;
  if(synthIndex>=maxFrames || (synthIndex && session.records[0]?.hz!==hz)){logEvent('请先清空再开始新一组');return;}
  $('btnSynthetic').textContent = 'Ⅱ 暂停演示';
  $('synthState').textContent = `正在播放演示（每秒 ${hz} 帧）`;
  session.usedSynthetic = true; updateSourceBadge(); $('btnPush').disabled=true;
  synthTimer = setInterval(() => {
    const idx = synthIndex++;
    pushM2(encodeM2(synthFrame(idx, hz)));
    applySyncPose(idx / hz);
    if (synthIndex >= maxFrames) stopSynthetic('演示播完了，点「停止接收」收尾');
  }, 1000 / hz);
}
function exportSession() {
  if (!session.records.length) return;
  const payload = {
    sessionId: session.id, exportedAt: new Date().toISOString(),
    usedSynthetic: session.usedSynthetic, usedManual: session.usedManual,
    peakCountDemo: session.peakCount, records: session.records
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `leanclub-session-${session.id || 'export'}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  logEvent(`已把结果存成文件（共 ${session.records.length} 帧）`);
}

/* ============ 波形 ============ */
function drawWave() {
  const cv = $('wave'), ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.fillStyle = '#101614'; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,.08)';
  for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(0, H * i / 4); ctx.lineTo(W, H * i / 4); ctx.stroke(); }
  const pts = session.wave;
  if (pts.length < 2) return;
  const span = Math.max(1, Math.min(399, pts.length - 1));
  const plot = (key, color, scale) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.beginPath();
    let started = false;
    pts.forEach((p, i) => {
      if (p[key] == null) { started = false; return; }
      const x = i / span * W, y = H - clamp(p[key] / scale, 0, 1) * (H - 12) - 4;
      started ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      started = true;
    });
    ctx.stroke();
  };
  plot('gyroNorm', '#8affc1', 400);   // °/s
  plot('linMag', '#ffd166', 12);      // m/s²
}

/* ============ 控件绑定 ============ */
function bindControls() {
  for (const id of ['action', 'condition', 'side', 'gender'])
    $(id).addEventListener('change', () => loadCapture(false));
  $('focus').addEventListener('click', () => reset($('focus').textContent === '局部放大'));
  $('play').addEventListener('click', () => {
    if (!capture) return;
    $('syncPose').checked = false;
    if (playMs >= capture.duration_ms) playMs = 0;
    setPlaying3d(!playing3d);
  });
  $('rewind').addEventListener('click', () => { stopAt=null; $('syncPose').checked = false; playMs = 0; setPlaying3d(false); dirty3d = true; });
  $('seek').addEventListener('input', () => { stopAt=null; $('syncPose').checked = false; playMs = Number($('seek').value); setPlaying3d(false); dirty3d = true; });
  $('btnBegin').addEventListener('click', beginSession);
  $('btnEnd').addEventListener('click', endSession);
  $('btnReset').addEventListener('click', resetSession);
  $('btnSynthetic').addEventListener('click', toggleSynthetic);
  $('synthHz').addEventListener('change', () => {
    if (synthTimer) stopSynthetic(`已停下，换好快慢后重新播放（播到第 ${synthIndex} 帧）`);
    logEvent(`演示快慢改成每秒 ${$('synthHz').value} 帧（下次播放生效）`);
  });
  $('syncPose').addEventListener('change', () =>
    logEvent($('syncPose').checked ? '已开启：左边人物会跟着演示动作一起动（演示用法）' : '已关闭：左边人物不再跟着演示动'));
  $('btnExport').addEventListener('click', exportSession);
  $('btnPush').addEventListener('click', () => {
    if(session.usedSynthetic){logEvent('请先清空模拟数据');return;}
    const lines = $('m2text').value.split(/\r?\n/).filter(x => x.trim());
    let n = 0;
    for (const line of lines) if (pushM2(line)) n++;
    if (n > 0) { session.usedManual = true; updateSourceBadge(); $('btnSynthetic').disabled=true; }
    logEvent(`这批处理完了：共 ${lines.length} 行，成功 ${n} 帧`);
  });
  $('m2file').addEventListener('change', async e => {
    const file = e.target.files[0]; if (!file) return;
    $('m2text').value = await file.text();
    logEvent('已载入文件 ' + file.name);
  });
  window.addEventListener('keydown', e => {
    if(e.target!==document.body)return;
    if (e.code === 'Space') { e.preventDefault(); $('play').click(); }
  });
}

function animate(now) {
  requestAnimationFrame(animate);
  const delta = Math.min(100, now - lastNow); lastNow = now;
  if (capture && playing3d) {
    playMs += delta * Number($('speed').value);
    if(stopAt!==null && playMs>=stopAt){
      playMs=stopAt;stopAt=null;setPlaying3d(false);
      $('once').textContent='▶  再看一次';
    } else if (playMs >= capture.duration_ms) {
      if ($('loop').checked) {
        playMs = 0;
      } else { playMs = capture.duration_ms; setPlaying3d(false); }
    }
    dirty3d = true;
  }
  if (dirty3d && capture) render3d();
}

async function init() {
  bindControls();
  $('btnPush').disabled = true;
  drawWave();
  initGizmo();
  const q = new URLSearchParams(location.search);
  if (q.get('action')) $('action').value = q.get('action');
  if (q.get('condition')) $('condition').value = q.get('condition');
  if (q.get('side')) $('side').value = q.get('side');
  if (q.get('gender')) $('gender').value = q.get('gender');
  requestAnimationFrame(animate);
  try {
    catalog = await fetchJson(DEMO_BASE + 'index.json');
    await loadCapture(false);
  } catch (e) {
    console.error(e);
    $('load').textContent = '尚未找到模拟动作，请检查本机 bay-hack 资源。';
  }
}
init();
