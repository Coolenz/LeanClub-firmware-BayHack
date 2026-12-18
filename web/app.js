'use strict';
const $=id=>document.getElementById(id);
const icons={
  usb:'M12 20V3m-3 3 3-3 3 3M12 17l-6-4V9m6 5 6-4V7M4 9h4M16 6h4v2h-4z M10 20a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  ble:'M6 6l12 12-6 4V2l6 4L6 18', off:'M12 2v10M6 5a9 9 0 1 0 12 0',
  chip:'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 9h6v6H9zM9 1v3m6 0V1M1 9h3m0 6H1m22-6h-3m0 6h3M9 20v3m6 0v-3',
  full:'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5',close:'M6 6l12 12M18 6 6 18',
  plus:'M5 12h14m-7-7v14',minus:'M5 12h14',target:'M4 12a8 8 0 1 1 16 0a8 8 0 1 1-16 0M12 2v4m0 12v4M2 12h4m12 0h4M10 12a2 2 0 1 1 4 0a2 2 0 1 1-4 0',
  route:'M3 17a3 3 0 1 1 6 0a3 3 0 1 1-6 0M15 6a3 3 0 1 1 6 0a3 3 0 1 1-6 0M9 17h8a2.75 2.75 0 0 0 0-5.5H7A2.75 2.75 0 0 1 7 6h8',
  help:'M2 12a10 10 0 1 1 20 0a10 10 0 1 1-20 0M9 9q0-3 3-3t3 3q0 1.5-2 2.5-1 .5-1 2M12 17h.01',
  mouse:'M5 9a7 7 0 0 1 14 0v6a7 7 0 0 1-14 0ZM12 6v4', signal:'M2 12h4l3-8 5 16 3-8h5',
  folder:'M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM4 10h16',down:'M6 9l6 6 6-6',
  import:'M4 15v5h16v-5M12 15V3M7 8l5-5 5 5',export:'M4 15v5h16v-5M12 3v12m-5-5 5 5 5-5',
  loop:'m15 2 4 4-4 4M19 6H8q-5 0-5 5m6 11-4-4 4-4m-4 4h11q5 0 5-5',
  back:'M5 5v14M19 5 8 12l11 7z',play:'M6 4.6q0-2 1.7-1l12 7.3q1.7 1.1 0 2.2l-12 7.3q-1.7 1-1.7-1z',
  pause:'M6 4h4v16H6zM14 4h4v16h-4z'
};
function svg(icon){return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+icons[icon]+'" '+(['play','pause','back'].includes(icon)?'fill="currentColor" stroke-width="1"':'')+' /></svg>'}
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=svg(el.dataset.icon));
const graphs=[['a','加速度','g'],['g','角速度','°/s'],['m','磁场强度','µT']];
$('graphs').innerHTML=graphs.map(([k,title,unit])=>'<div class="graph"><div class="row"><h3>'+title+'<small>'+unit+'</small></h3><div class="axis" id="'+k+'"></div></div><div class="plot"><canvas id="plot'+k+'" aria-label="'+title+'曲线"></canvas></div></div>').join('');
$('attitude').innerHTML=['横滚 Roll','俯仰 Pitch','偏航 Yaw'].map((lbl,i)=>'<div class="'+'xyz'[i]+'"><span>'+lbl+'</span><strong id="r'+i+'"></strong></div>').join('');
let dirty=true;
const scene=new Scene($('path'),()=>dirty=true);
const demo={name:'示例 · 空间曲线',simulated:true,frames:Motion.demo()};
const tracker=new Motion.Tracker();
let clip=demo, cursor=14400, playing=false, looping=false, recording=false, isLive=false;
let link=null, connecting=false, sensor='missing', busy=false, cancel=false, lastFrame=0;
let liveFrames=[], take=[], origin, simIndex=0, started=0, liveName='', timer, lastTick=performance.now();
let session, takeCheck;
let wiring='';
const clips=new Map();
const duration=frames=>frames.at(-1)?.t||0;
const time=t=>[Math.floor(t/60000),Math.floor(t/1000)%60].map(n=>String(n).padStart(2,'0')).join(':')+'.'+String(Math.floor(t%1000/10)).padStart(2,'0');
const axes=(v,dp,suffix='')=>v.map((x,i)=>'<span><b class="'+'xyz'[i]+'">'+'XYZ'[i]+'</b>'+(x==null?'—':x.toFixed(dp)+suffix)+'</span>').join('');
function toast(message){
  clearTimeout(timer); $('toast').textContent=message;$('toast').hidden=false;
  timer=setTimeout(()=>$('toast').hidden=true,4600);
}
function modal(section,title){
  document.querySelectorAll('#modal>section').forEach(el=>el.hidden=el.id!==section);
  $('modalTitle').textContent=title;$('modal').showModal();
}
$('close').onclick=()=>$('modal').close();
$('modal').oncancel=e=>{if(busy)e.preventDefault()};
$('help').onclick=()=>modal('explain','如何看轨迹');
$('mode').onchange=()=>{scene.set('3d');dirty=true};
$('views').onclick=e=>{if(e.target.dataset.view){scene.set(e.target.dataset.view);dirty=true}};
$('reset').onclick=()=>{scene.set('3d');dirty=true};
$('in').onclick=()=>scene.zoomBy(1.25);
$('out').onclick=()=>scene.zoomBy(.8);
$('full').onclick=()=>{
  const big=$('scene').classList.toggle('expanded');
  $('full').innerHTML=svg(big?'close':'full');
  $('full').setAttribute('aria-label',$('full').title=big?'收起视图':'展开视图');
};
new ResizeObserver(()=>dirty=true).observe($('path'));
function controls(){
  const ready=!!link?.info;
  $('statusText').textContent=connecting?'连接中…':!ready?'设备未连接':(link.type==='usb'?'USB':'蓝牙')+' · '+(sensor==='ready'?'IMU 在线':sensor==='error'?'数据异常':'等待 IMU');
  $('status').className=ready?(sensor==='ready'?'ready':'wait'):'';
  $('usb').hidden=$('ble').hidden=ready;
  $('disconnect').hidden=!ready;
  $('usb').disabled=$('ble').disabled=connecting||recording;
  $('update').disabled=recording||connecting;
  $('live').hidden=!ready||isLive||recording;
  $('clips').disabled=$('load').disabled=recording;
  $('save').disabled=recording||isLive||!clip.frames.length;
  $('record').disabled=connecting||(!recording&&ready&&(sensor!=='ready'||!tracker.ready));
  $('recordText').textContent=recording?'停止记录':'开始记录';
  $('record').classList.toggle('active',recording);
  $('clipName').textContent=recording?liveName:isLive?'实时采集':clip.name;
  $('source').textContent=recording?(link?'正在记录':'模拟记录'):isLive?'实时数据':clip.simulated?'演示数据':'记录回放';
  $('source').style.color=recording?'#cf3749':'';
  $('source').style.background=recording?'#fff0f2':'';
  $('footnote').textContent=(recording?!link:!isLive&&clip.simulated)?'演示使用模拟轨迹。实测位移由加速度积分估算，会随时间漂移。':'位移为短时相对估算，存在积分漂移。查看转动时可切换到朝向轨迹。';
  for(const id of ['play','seek','back','speed','loop']) $(id).disabled=isLive||recording||clip.frames.length<2;
  $('play').innerHTML=svg(playing?'pause':'play');
  $('play').setAttribute('aria-label',$('play').title=playing?'暂停':'播放');
  $('loop').setAttribute('aria-pressed',String(looping));
  dirty=true;
}
function view(other){
  clip=other;isLive=false;playing=false;cursor=0;
  scene.set('3d'); controls();
}
function goLive(){playing=false;isLive=true;scene.set('3d');controls()}
$('live').onclick=goLive;
$('play').onclick=()=>{
  if(!playing&&cursor>=duration(clip.frames))cursor=0;
  playing=!playing;lastTick=performance.now();controls();
};
$('loop').onclick=()=>{looping=!looping;controls()};
$('back').onclick=()=>{cursor=0;playing=false;controls()};
$('seek').oninput=e=>{cursor=Number(e.target.value);playing=false;controls()};
window.onkeydown=e=>{
  if($('modal').open)return;
  if(e.key==='Escape'&&$('scene').classList.contains('expanded'))$('full').click();
  if(e.code==='Space'&&e.target===document.body){e.preventDefault();$('play').click()}
};

// Persist each recording independently. If local browser storage is unavailable,
// the current session is still exportable.
const db=new Promise(resolve=>{
  try {
    const req=indexedDB.open('motionlab',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('clips',{keyPath:'id'});
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>resolve(null);
  } catch{resolve(null)}
});
const store=(db,mode='readonly')=>db.transaction('clips',mode).objectStore('clips');
async function keep(item){
  clips.set(item.id,item);
  const local=await db;
  const fail=()=>toast('浏览器未能保存记录，请及时导出 JSON');
  if(!local)return fail();
  try {store(local,'readwrite').put(item).transaction.onabort=fail} catch{fail()}
}
$('clips').onclick=async()=>{
  const el=$('entries');el.replaceChildren();
  const local=await db;
  if(local) await new Promise(resolve=>{
    const req=store(local).getAll();
    req.onsuccess=()=>{req.result.forEach(x=>clips.set(x.id,x));resolve()};
    req.onerror=()=>resolve();
  });
  for(const item of [demo,...Array.from(clips.values()).sort((a,b)=>b.id-a.id)]){
    const row=document.createElement('div'), open=document.createElement('button'),info=document.createElement('span');
    row.className='row';open.className='plain';open.textContent=item.name;
    open.onclick=()=>{$('modal').close();view(item);$('play').click()};
    info.textContent=time(duration(item.frames));row.append(open,info);
    if(item.id){
      const del=document.createElement('button');del.className='plain';del.textContent='删除';
      del.onclick=()=>{
        if(del.textContent==='删除'){del.textContent='确认删除';return}
        clips.delete(item.id);row.remove();
        if(local)store(local,'readwrite').delete(item.id);
      };row.append(del);
    }
    el.append(row);
  }
  modal('library','记录列表');
};
$('load').onclick=()=>$('json').click();
$('json').onchange=async e=>{
  const file=e.target.files[0];e.target.value='';if(!file)return;
  try{
    if(file.size>50*1024*1024)throw Error('记录超过 50 MB');
    const data=JSON.parse(await file.text());
    const item={id:Date.now(),name:file.name.replace(/\.json$/i,'').slice(0,55),simulated:data.simulated===true,frames:Motion.validate(data)};
    if(!item.simulated&&data.quality){
      const counters=new Motion.Integrity().stats;
      for(const k in counters){
        const value=data.quality.link?.[k];
        if(!Number.isSafeInteger(value)||value<0) throw Error('采集统计无效');
        counters[k]=value;
      }
      if(counters.frames!==item.frames.length) throw Error('采集帧数不符');
      item.quality={link:counters,device:DeviceLink.telemetry(data.quality.device)??null};
    }
    if(recording)return;
    keep(item);view(item);cursor=duration(item.frames);toast('已导入 '+item.frames.length+' 帧');
  }catch(err){toast('导入失败，'+err.message)}
};
$('save').onclick=()=>modal('exporter','导出记录');
function save(ext){
  const contents=ext==='json'?JSON.stringify({format:'MotionLab-1',...clip}):'\uFEFF'+Motion.csv(clip.frames);
  const url=URL.createObjectURL(new Blob([contents],{type:ext==='json'?'application/json':'text/csv'}));
  const a=document.createElement('a');a.href=url;a.download='MotionLab-'+(clip.simulated?'demo-':'')+(clip.id||Date.now())+'.'+ext;
  a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);$('modal').close();
}
$('jsonOut').onclick=()=>save('json');$('csvOut').onclick=()=>save('csv');

function capture(f){
  if(!take.length) origin=f;
  const t=f.us===undefined?f.t-origin.t:(f.us-origin.us)/1000;
  take.push({...f,t,p:f.p.map((v,i)=>v-origin.p[i])});
  dirty=true;
  if(take.length>=90000) finish('已达到 90,000 帧记录上限');
}
function finish(message=''){
  if(!recording)return;
  recording=false;
  if(take.length){
    const item={id:Date.now(),name:liveName,simulated:!link,frames:take};
    if(link) item.quality={link:{...takeCheck.stats},device:link.stats??null};
    keep(item);view(item);cursor=duration(take);
    toast((message?message+'，':'')+'已保存 '+take.length+' 帧，点击播放可回看');
  }else {controls();toast('未收到数据，未生成记录')}
}
$('record').onclick=()=>{
  if(recording)return finish();
  recording=true;playing=false;isLive=false;take=[];started=performance.now();simIndex=0;
  takeCheck=new Motion.Integrity();
  liveName=(link?'实测':'模拟')+' · '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
  if(!link)toast('正在记录 16 秒模拟动作，可随时停止');
  controls();
};
function status(value){
  const changed=sensor!==value;
  if(changed)wiring='';
  sensor=value;
  if(value!=='ready'&&changed){
    if(recording) finish('IMU 信号中断');
    tracker.reset();liveFrames=[];
  }
  if(changed) controls();
}
function rejected(reason){
  session.reject(reason);
  if(recording) takeCheck.reject(reason);
  dirty=true;
}
function sample(raw){
  if(!session.push(raw)){
    if(recording) takeCheck.stats[raw.seq===session.prev.seq?'duplicates':'outOfOrder']++;
    dirty=true;return;
  }
  lastFrame=performance.now();
  if(tracker.prev&&Motion.elapsed(raw,tracker.prev)>120000){
    if(recording) finish('设备时间中断');
    tracker.reset();liveFrames=[];
  }
  const was=tracker.ready,f=tracker.push(raw);
  if(!f)return;
  status('ready');
  if(tracker.ready!==was)controls();
  liveFrames.push(f);
  while(liveFrames.length>3000||f.t-liveFrames[0].t>30000)liveFrames.shift();
  if(recording){takeCheck.push(raw);capture(f)}
  if(isLive)dirty=true;
}
function clearLink(){
  wiring='';
  if(recording)finish('设备断开');
  link=null;connecting=false;tracker.reset();liveFrames=[];lastFrame=0;sensor='missing';
  if(isLive)view(clip);else controls();
  if($('modal').open&&!$('firmware').hidden&&!busy)firmwareInfo();
}
async function connect(type){
  connecting=true;controls();
  session=new Motion.Integrity();
  const dev=new DeviceLink(sample,status,()=>{
    if(dev!==link)return;
    clearLink();if(!busy)toast('设备连接已断开');
  },rejected,()=>dirty=true);
  link=dev;
  try{
    const info=await dev.open(type);
    if(link!==dev)return;
    if(!lastFrame) sensor=info.status;
    connecting=false;goLive();
  }catch(err){
    await dev.close();
    if(link===dev)clearLink();
    if(err.name!=='NotFoundError')toast('连接失败，'+err.message);
  }
}
$('usb').onclick=()=>connect('usb');$('ble').onclick=()=>connect('ble');
$('busCheck').onclick=async()=>{
  const dev=link;
  if(!dev?.info||dev.type!=='usb'||busy||recording||sensor==='ready')return;
  $('busCheck').disabled=true;
  try{
    const d=await dev.ask('DIAG','DIAG ',2500);
    if(dev!==link||sensor==='ready')return;
    const low=[];
    if(d.includes('scl=0'))low.push('SCL (GPIO'+dev.info.scl+')');
    if(d.includes('sda=0'))low.push('SDA (GPIO'+dev.info.sda+')');
    wiring=low.length?low.join('、')+' 为低电平，请断电检查线序、供电和共地。':
      d.includes('probe=261')?'0x23 无应答，请确认 IMU 型号和连接。':
      d.includes('probe=263')?'I²C 探测超时，请检查供电和上拉。':
      '采集阶段 '+(d.match(/stage=(\w+)/)?.[1]||'未知')+'，请检查传感器状态。';
    dirty=true;
  }catch(e){toast('诊断失败，'+e.message)}
  finally{$('busCheck').disabled=false}
};
$('disconnect').onclick=async()=>{
  const dev=link;
  if(recording)finish();
  if(!dev)return;
  try{await dev.ask('STOP','OK',600)}catch{}
  await dev.close();if(link===dev)clearLink();
};
function firmwareInfo(){
  const info=link?.info;
  $('deviceInfo').textContent=info?('MotionLab '+info.version+' · '+(link.type==='usb'?'USB':'蓝牙')+' · '+info.slot+' · SDA '+info.sda+' / SCL '+info.scl):'设备未连接，请先通过 USB 或蓝牙连接已安装固件的开发板。';
  $('otaForm').hidden=!info;$('getKey').hidden=link?.type!=='usb';
  $('key').readOnly=link?.type==='usb';
  $('key').placeholder=link?.type==='usb'?'仅蓝牙升级需要，USB 升级可跳过':'请粘贴 USB 读取的 64 位密钥';
  $('otaStatus').textContent='';$('progress').value=0;
}
$('update').onclick=()=>{firmwareInfo();modal('firmware','固件升级')};
$('clearKey').onclick=()=>{
  $('key').value='';
  $('otaStatus').textContent='已清除本页密钥，设备上的密钥保持不变。';
};
$('copyKey').onclick=async()=>{
  if(!/^[a-fA-F0-9]{64}$/.test($('key').value)){
    $('otaStatus').textContent='请先通过 USB 读取密钥。';return;
  }
  try {
    await navigator.clipboard.writeText($('key').value);
    $('otaStatus').textContent='已复制。请妥善保管密钥，之后可直接粘贴进行蓝牙升级。';
  } catch {
    $('otaStatus').textContent='剪贴板不可用，可在当前页面切换到蓝牙进行升级。';
  }
};
$('getKey').onclick=async()=>{
  try{
    $('key').value=(await link.ask('KEY','KEY ')).slice(4);
    $('otaStatus').textContent='密钥仅保存在当前页面。断开 USB 后可切换蓝牙进行升级，刷新会清除密钥。';
  }catch(e){$('otaStatus').textContent=e.message}
};
$('cancelOTA').onclick=()=>{cancel=true};
$('startOTA').onclick=async()=>{
  const file=$('bin').files[0],dev=link;
  if(!file||file.size>0x1f0000){$('otaStatus').textContent='请选择不超过 1984 KiB 的应用固件';return}
  cancel=false;busy=true;
  const lock=()=>{for(const id of ['close','bin','key','getKey','copyKey','clearKey','startOTA'])$(id).disabled=busy;$('cancelOTA').hidden=!busy};
  lock();$('otaStatus').textContent='正在校验固件…';$('progress').value=0;
  try{
    await dev.upgrade(new Uint8Array(await file.arrayBuffer()),$('key').value.trim(),p=>{
      $('progress').value=p;
      $('otaStatus').textContent=p===1?'正在验证分区，请勿断电…':'正在写入备用分区 '+(p*100).toFixed(1)+'%';
      if(p===1)$('cancelOTA').hidden=true;
    },()=>cancel);
    await dev.close();if(dev===link)clearLink();
    $('modal').close();toast('固件校验通过，设备正在自动重启。请重新连接确认版本。');
  }catch(e){
    $('otaStatus').textContent=e.message;
    if(!link){$('modal').close();toast(e.message+'，重新连接后请检查固件版本')}
  }finally{busy=false;lock()}
};
window.addEventListener('beforeunload',e=>{if(busy||recording){e.preventDefault();e.returnValue=''}});

function showQuality(frame){
  const live=isLive||recording;
  const s=live?(link&&(recording?takeCheck:session).stats):clip.quality?.link;
  $('quality').hidden=!s;
  if(!s)return;
  const d=live?link.stats:clip.quality.device;
  const v2=live?link.protocol===2:frame?.us!==undefined;
  // Health is reported for the rate in the most recent device snapshot.
  // The graph header independently measures frame rate at the playback cursor.
  const hz=d?.hz??frame?.hz;
  const health={base:'基准采集',trial:'验证中',pass:'验证通过',fallback:'已回退'};
  const mode={wait:'待发送',sent:'已发送',failed:'发送失败'};
  const state=!v2?'旧版毫秒协议':(hz?hz+' Hz · ':'')+(d?health[d.health]+' · 六轴命令'+mode[d.mode]:'等待设备统计');
  const scope=recording?'本次录制':isLive?'本次连接':'录制结束';
  $('qualityTitle').textContent=scope+' · '+state+' · 缺序 '+s.missing+(v2?' · CRC 拒收 '+s.crc:'');
  $('qualityLink').textContent='接收端　有效 '+s.frames+' 帧 · 重复 '+s.duplicates+' · 乱序 '+s.outOfOrder+
    ' · 格式错误 '+s.malformed+' · 时间缺口 '+s.gaps+' 次';
  $('qualityDevice').hidden=!d;
  if(d) $('qualityDevice').textContent='设备开机累计　采集 '+d.ok+' · 失败 '+d.fail+' · 跳过 '+d.skip+
    (d.idle==null?'':' · 等待 '+d.idle)+' · 缓冲溢出 '+d.overflow+' · USB 丢弃 '+d.usb+
    ' · 蓝牙丢弃 '+d.ble+' · 重复读数 '+d.repeat+
    (d.cost_us==null||d.peak_us==null?'':' · 最近 / 最长读取 '+d.cost_us+' / '+d.peak_us+' μs');
}

function display(){
  const frames=recording?take:isLive?liveFrames:clip.frames;
  const total=duration(frames),cur=recording||isLive?total:cursor;
  let lo=0,hi=frames.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].t<=cur)lo=mid+1;else hi=mid}
  const idx=lo-1,f=frames[idx],mode=$('mode').value;
  showQuality(f);
  scene.draw(frames,idx,mode);
  const warn=$('notice');
  warn.textContent=!isLive?'':sensor==='error'?'IMU 数据异常，请检查 I²C 接线和模块型号':sensor!=='ready'?'等待 IMU · SDA 接 GPIO'+link.info.sda+'，SCL 接 GPIO'+link.info.scl:!tracker.ready?'请保持静止约 1 秒，正在估计重力与零偏':'';
  $('busCheck').hidden=!(isLive&&link?.type==='usb'&&sensor!=='ready'&&!busy);
  if(!$('busCheck').hidden && wiring)warn.textContent=wiring;
  warn.hidden=!warn.textContent;
  $('coords').innerHTML=f?axes(mode==='p'?f.p:Motion.rotate(f.q,[1,0,0]),2,mode==='p'?' m':''):'';
  for(let i=0;i<3;i++)$('r'+i).textContent=f?f.r[i].toFixed(1)+'°':'—';
  for(const [k] of graphs){
    $(k).innerHTML=axes(f?f[k]:[null,null,null],k==='a'?2:1);
    graph($('plot'+k),frames,k,idx);
  }
  const n=idx,j=Math.max(0,n-(f?.hz||50)),dt=frames[n]?.t-frames[j]?.t;
  $('rate').textContent=dt?Math.round(1000*(n-j)/dt)+' Hz':'— Hz';
  $('count').textContent=frames.length.toLocaleString()+' 帧';
  $('seek').max=total||1;$('seek').value=cur;
  $('seek').style.setProperty('--percent',(100*cur/(total||1))+'%');
  $('current').textContent=time(cur);$('duration').textContent=time(total);
  const ticks=$('ticks'),num=ticks.clientWidth>640?8:4;
  const stamp=total+'-'+num;
  if(ticks.dataset.stamp!==stamp){
    ticks.dataset.stamp=stamp;
    ticks.innerHTML=Array.from({length:num+1},(_,i)=>'<span>'+time(total*i/num).split('.')[0]+'</span>').join('');
  }
}
function tick(now){
  if(recording&&!link){
    while(simIndex<demo.frames.length&&demo.frames[simIndex].t<=now-started) capture(demo.frames[simIndex++]);
    if(simIndex>=demo.frames.length) finish();
  }
  if(link?.info && sensor==='ready' && lastFrame && now-lastFrame>1800 && !busy)status('missing');
  if(playing){
    const t=duration(clip.frames);cursor+=Math.max(0,now-lastTick)*Number($('speed').value);
    if(cursor>=t){
      if(looping)cursor%=t;
      else {cursor=t;playing=false;controls()}
    }
    dirty=true;
  }
  lastTick=now;
  if(dirty){dirty=false;display()}
  requestAnimationFrame(tick);
}
controls();requestAnimationFrame(tick);
