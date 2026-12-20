import {Recorder} from './recorder.js';
import {wave,spatial} from './plot.js';

const $=id=>document.getElementById(id);
const supported=new Set([...$('exercise').options].map(x=>x.value));
supported.add('器械推胸');
const recorder=new Recorder(update);
let preview=[],captured=[],previous=null,firstUs,processedID=null,busy=false,request=0;
let result=null,historyMode=false,viewID=null,postError='',uiError='',scheduled=false;
let rep=null,index=0,playing=false,continuous=false,playBase=0,yaw=.68,pitch=.38;
let rig,basic=false,rigError=false,requested=false,showRig=true,drawn=null,drawKey='';
async function useSkeleton(){
  if(basic){rigError=true;invalidate();return;}
  basic=true;rig=null;drawn=null;
  const canvas=$('avatar').cloneNode(false);
  $('avatar').replaceWith(canvas);
  try{
    const {createSkeleton}=await import('./plot.js');
    rig=createSkeleton(canvas);
  }catch{rigError=true;}
  invalidate();
}
async function initRig(){
  if(requested)return;
  requested=true;
  try{
    if(!document.createElement('canvas').getContext('webgl2'))return useSkeleton();
    const {createRig}=await import('./avatar.js');
    rig=await createRig($('avatar'));
    $('avatar').addEventListener('webglcontextlost',useSkeleton,{once:true});
  }catch{await useSkeleton();}
  invalidate();
}
function renderRig(meta){
  const active=Boolean(rep && showRig && rig && !rigError);
  $('avatar').hidden=!active;
  $('trajectory').classList.toggle('inset',active);
  $('view').disabled=!rig||rigError;
  setText('view',active?'只看轨迹':'查看人偶');
  if(!rep){drawn=null;return;}
  if(!active){
    setText('fitNote',rigError?'人偶资源或 WebGL 不可用，保留三维轨迹':rig?'手环单次相对位移':'正在加载人偶…');
    return;
  }
  const key=[index,yaw,pitch,panel.clientWidth,panel.clientHeight].join();
  if(drawn===rep && key===drawKey)return;
  try{
    const gap=rig.draw(rep,index,meta.exercise,meta.wrist,yaw,pitch);
    if(!Number.isFinite(gap))throw Error('佩戴点无效');
    setText('fitNote','白点为 IMU 估计，橙点为佩戴位 · 相距 '+(gap*100).toFixed(1)+' cm');
    drawn=rep;drawKey=key;
  }catch{useSkeleton();}
}
const clock=ms=>[Math.floor(ms/60000),Math.floor(ms/1000)%60].map(x=>String(x).padStart(2,'0')).join(':');

function update(s){
  if(s.frame && s.frame!==previous){
    previous=s.frame;
    const current=[s.frame.us/1e6,...s.frame.a];
    preview.push(current);
    if(preview.length>2000)preview.shift();
    if(s.recording && s.frames>captured.length){
      firstUs??=s.frame.us;
      captured.push([(s.frame.us-firstUs)/1e6,...s.frame.a]);
    }
  }
  if(s.id && s.id!==processedID){
    processedID=s.id;
    viewID=s.id;
    if(s.end==='saved') load(s.id,false);
    refresh(s.id);
  }
  invalidate();
}
function invalidate(){
  if(!scheduled){scheduled=true;requestAnimationFrame(render);}
}
function setText(id,value){
  if($(id).textContent!==String(value))$(id).textContent=value;
}
function setError(message){
  $('error').hidden=!message;
  setText('error',message||'');
}
function invoke(fn){
  return async()=>{
    uiError='';
    try{await fn();}catch(e){uiError=e.message||'操作失败，请重试';}
    invalidate();
  };
}
async function json(url){
  const r=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(40000)});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'记录未找到');
  return data;
}
async function refresh(selected){
  try{
    const records=(await json('/history')).filter(m=>m.end==='saved'&&supported.has(m.exercise));
    $('history').replaceChildren(...records.map(m=>new Option(
      m.exercise+' · 第 '+m.set+' 组 · '+m.wrist+' · '+new Date(m.started).toLocaleString('zh-CN'),m.id)));
    if(selected && records.some(m=>m.id===selected))$('history').value=selected;
    if(!records.length)$('history').add(new Option('还没有可分析的记录',''));
  }catch{uiError='无法加载采集记录，请确认本机采集服务已启动。';}
  invalidate();
}
function resetResult(){
  ++request;
  result=null;rep=null;historyMode=false;viewID=null;postError='';busy=false;playing=false;
  $('rep').replaceChildren();
  document.body.classList.remove('expanded');
}
function selectRep(i){
  rep=result?.analysis.reps[i]||null;
  playing=false;continuous=false;index=rep?rep.xyz.length-1:0;
  $('rep').selectedIndex=i;
  $('seek').max=index;
  if(rep){
    initRig();
    setText('reach','峰距 '+(100*rep.reach).toFixed(1)+' cm');
    setText('offset','回程偏差 '+(100*rep.offset).toFixed(1)+' cm');
    setText('tempo','用时 '+(rep.end-rep.start).toFixed(2)+' s');
  }
  invalidate();
}
async function load(id,history){
  if(!id||recorder.state.recording||recorder.state.saving)return;
  resetResult();
  viewID=id;historyMode=history;busy=true;uiError='';
  const token=request;
  invalidate();
  try{
    const data=await json('/trajectory/'+id);
    if(token!==request)return;
    if(data.meta.id!==id)throw Error('回传组号不匹配');
    result=data;
    if(history && !$('wrist').value && !recorder.state.connected && !recorder.state.connecting){
      $('exercise').value=data.meta.exercise==='器械推胸'?'卧推':data.meta.exercise;
      placement();
    }
    $('rep').replaceChildren(...data.analysis.reps.map((r,i)=>new Option('第 '+(i+1)+' 次',i)));
    selectRep(0);
  }catch(e){if(token===request)postError='原始帧已保存。后处理失败，'+e.message;}
  finally{if(token===request){busy=false;invalidate();}}
}
function placement(){
  const arm=$('exercise').value==='引体向上';
  const current=$('wrist').value;
  const options=arm?['左大臂','右大臂']:['左腕','右腕'];
  $('wrist').replaceChildren(new Option('请选择',''),...options.map(x=>new Option(x,x)));
  if(options.includes(current))$('wrist').value=current;
  invalidate();
}
function render(){
  scheduled=false;
  const s=recorder.state, locked=s.recording||s.saving;
  document.body.classList.toggle('recording',s.recording);
  const label=s.transport==='ble'?'蓝牙':'USB';
  const data=s.ready&&s.connected;
  const reviewing=historyMode||!!viewID;
  const meta=result?.meta;
  const hasGroup=locked||reviewing;
  const events=historyMode?(result?.events||[]):s.events;
  const live=historyMode?(result?events.length:null):s.count;
  const scan=result?.analysis;
  const frames=historyMode?(meta?.frames||0):s.frames;
  const samples=result?.signal||(historyMode?[]:hasGroup?captured:preview);
  const end=samples.at(-1)?.[0]||0;
  const ms=historyMode?end*1000:s.ms;
  const status=s.sensor==='missing'?'未检测到 IMU':s.sensor==='error'?'传感器异常':'等待有效帧';
  setText('device',s.connecting?'正在连接…':s.connected?label+' · '+(data?s.hz+' Hz':status):'未连接');
  $('device').className=data?'ready':s.connected?'warn':'';
  for(const id of ['usb','serial','ble']){
    $(id).hidden=s.connected||s.connecting;
    $(id).disabled=locked;
  }
  $('disconnect').hidden=!s.connected&&!(s.connecting&&s.transport==='local');
  $('disconnect').disabled=locked;
  setText('disconnect',s.connecting?'取消连接':'断开连接');
  for(const id of ['exercise','wrist','history','refresh'])$(id).disabled=locked||busy;
  $('openSet').disabled=locked||busy||!$('history').value;
  $('retry').hidden=!s.retryable;
  $('back').hidden=!reviewing||locked||busy;
  $('record').disabled=!s.recording&&(s.saving||busy||!data||!$('wrist').value);
  $('record').classList.toggle('stop',s.recording);
  setText('record',s.recording?'结束并保存':s.saving?'保存中…':busy?'复核中…':reviewing?'开始新一组':'开始采集');
  const instruction=s.saving?['正在保存原始帧','请保持页面打开，等待写入完成。']:
    s.recording?[data?'正在采集':'手环数据中断',data?'完成本组后静止约 2 秒，再点「结束并保存」。':'可结束并保存已收到的数据。检查连接和传感器状态。']:
    busy?['正在进行整组复核','读取已保存的原始帧，逐次解算三维位移。']:
    s.connecting?['正在识别手环','等待设备回应。']:
    !s.connected?['先连接你的手环','有线直连点「连接 USB」，也可在 Chrome 或 Edge 中连接蓝牙。']:
    !data?['设备已连接，'+status,'请检查传感器连接。收到有效数据之前无法录制。']:
    !$('wrist').value?['选择实际佩戴位置','请按佩戴的身体一侧选择，位置错误会影响结果。']:
    ['准备好后点击开始','录制开始后先静止约 2 秒，再做一组完整动作。'];
  setText('step',instruction[0]);setText('hint',instruction[1]);
  setError(s.error||uiError||postError);
  setText('source',historyMode?(meta?'历史 · '+meta.exercise+' 第 '+meta.set+' 组 · '+meta.wrist:'历史记录'):
    hasGroup?s.exercise+' · '+s.wrist+(s.set?' · 第 '+s.set+' 组':''):'本组采集');
  setText('quality',busy?'整组复核中':historyMode?'原始帧重放':s.recording?'正在录制':s.saving?'正在保存':
    reviewing?s.message:data?'实时预览 · 尚未录制':'等待手环');
  $('quality').className=s.recording?'ready':'';
  setText('liveCount',s.recording||hasGroup&&frames?live??'—':'—');
  setText('postCount',scan?.count??'—');
  setText('clock',clock(hasGroup?ms:0));
  let verdict='结束后自动用本组原始帧复核次数和轨迹。';
  if(s.recording)verdict='实时计次按发力峰值判断，完整往返以结束后的复核为准。';
  if(busy)verdict='已写入原始数据，正在解算每次动作。';
  if(scan)verdict=(historyMode?'按原始帧回算实时计次。':'')+
    (live==null?'实时计次不可用。':live===scan.count?'两套算法计数一致。':'两套算法相差 '+Math.abs(live-scan.count)+' 次，请复核起始和回程。');
  if(!historyMode&&s.end==='lost'&&reviewing)verdict='中途断连，已保留收到的原始帧，不按完整组评分。';
  setText('verdict',verdict);
  $('download').hidden=!viewID;
  if(viewID)$('download').href='/raw-set/'+viewID;
  setText('stats',hasGroup?frames+' 帧 · 已写入 '+(historyMode?frames:s.written)+' · 缺失 '+(meta?.missing??s.missing)+' · 拒收 '+(meta?.rejected??s.rejected):'尚未录制');
  const shownEvents=hasGroup?events:[];
  const key=shownEvents.map(e=>e.detectedMs).join();
  if($('events').dataset.key!==key){
    $('events').dataset.key=key;
    $('events').replaceChildren(...shownEvents.map(e=>{
      const tag=document.createElement('span');tag.textContent=(e.detectedMs/1000).toFixed(2);return tag;
    }));
    if(!key)setText('events','—');
    $('events').scrollTop=$('events').scrollHeight;
  }
  const display=s.ready&&!reviewing?s.frame:null;
  const windowed=reviewing?samples:samples.filter(p=>p[0]>=end-12);
  const row=windowed.at(-1);
  setText('axisRead',row?'XYZ   '+row.slice(1).map(x=>x.toFixed(2)).join('   ')+' g':'尚未收到数据');
  setText('window',samples.length?(reviewing?'整组':'最近 12 秒'):'');
  if(playing&&rep){
    const time=rep.start+(performance.now()-playBase)/1000;
    while(index+1<rep.xyz.length&&rep.xyz[index+1][0]<=time)index++;
    if(index===rep.xyz.length-1){
      const next=$('rep').selectedIndex+1;
      if(continuous && next<scan.reps.length){
        // Each repetition starts from its own measured origin. Leave gaps unfilled.
        selectRep(next);
        playing=continuous=true;index=0;playBase=performance.now();
      }else playing=continuous=false;
    }
    if(playing)invalidate();
  }
  const point=rep?.xyz[index];
  wave($('wave'),windowed,shownEvents,rep,point?.[0]);
  renderRig(meta);
  spatial($('trajectory'),yaw,pitch,display,rep,index);
  $('empty').hidden=!!(display||rep);
  $('resetView').hidden=$('empty').hidden===false;
  $('playback').hidden=!rep;
  $('expand').hidden=!rep;
  setText('expand',document.body.classList.contains('expanded')?'收起':'放大');
  $('reanalyze').hidden=!postError;
  setText('plotTitle',!$('avatar').hidden?(basic?'单次轨迹与骨架估计':'单次轨迹与姿态估计'):reviewing?'单次三维位移':'手环实时姿态');
  setText('plotMode',rep?'青色去程 · 紫色回程':display?'设备姿态 · XYZ 轴':reviewing?'整组后处理':'等待实时数据');
  setText('emptyTitle',busy?'正在解算本组轨迹':reviewing?'暂无可用轨迹':'这里将显示手环姿态');
  setText('emptyHint',reviewing?'仅显示有完整数据支持的动作。':'采集结束后，可逐次查看三维轨迹。');
  setText('method',scan?scan.method+'。每次起点归零，保留回程偏差。'+
    (!$('avatar').hidden?'固定肩部示意，朝向、起点和关节由模型估计，不能还原躯干升降。':'位移为估计值。'):
    '原始帧保存在本机。录制前后各静止约 2 秒，结束后再查看单次位移。');
  setText('warning',scan?.warnings.join(' ')||'');
  $('warning').hidden=!scan?.warnings.length;
  if(rep){
    $('seek').value=index;
    setText('elapsed',(point[0]-rep.start).toFixed(2)+' s');
    setText('play',playing&&!continuous?'暂停':'回放单次');
    setText('playAll',continuous?(playing?'暂停连播':'继续连播'):'整组连播');
    $('playAll').disabled=scan.reps.length<2;
  }
}
for(const [id,type] of [['usb','local'],['serial','usb'],['ble','ble']]){
  $(id).onclick=invoke(async()=>{
    preview=[];previous=null;
    await recorder.connect(type);
  });
}
$('disconnect').onclick=invoke(async()=>{await recorder.disconnect();preview=[];previous=null;});
$('exercise').onchange=placement;
$('wrist').onchange=invalidate;
$('record').onclick=invoke(async()=>{
  if(recorder.state.recording){await recorder.finish();return;}
  recorder.start({exercise:$('exercise').value,wrist:$('wrist').value});
  if(location.hash.startsWith('#set='))history.replaceState(null,'',location.pathname);
  resetResult();captured=[];firstUs=undefined;
});
$('retry').onclick=invoke(()=>recorder.retry());
$('refresh').onclick=invoke(()=>refresh());
$('history').onchange=invalidate;
$('openSet').onclick=invoke(()=>{
  const id=$('history').value;
  if(id)history.replaceState(null,'','#set='+id);
  return load(id,true);
});
$('reanalyze').onclick=invoke(()=>load(viewID,historyMode));
$('back').onclick=()=>{
  if(location.hash.startsWith('#set='))history.replaceState(null,'',location.pathname);
  resetResult();uiError='';invalidate();
};
$('rep').onchange=()=>selectRep(Number($('rep').value));
$('play').onclick=()=>{
  if(!rep)return;
  playing=continuous||!playing;
  continuous=false;
  if(playing){
    if(index===rep.xyz.length-1)index=0;
    playBase=performance.now()-1000*(rep.xyz[index][0]-rep.start);
  }
  invalidate();
};
$('playAll').onclick=()=>{
  if(!rep)return;
  if(!continuous){
    selectRep(0);index=0;continuous=true;playing=true;
  }else playing=!playing;
  if(playing)playBase=performance.now()-1000*(rep.xyz[index][0]-rep.start);
  invalidate();
};
$('expand').onclick=()=>{document.body.classList.toggle('expanded');invalidate();};
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){document.body.classList.remove('expanded');invalidate();}
});
$('seek').oninput=()=>{playing=continuous=false;index=Number($('seek').value);invalidate();};
const panel=$('trajectory').parentElement;
$('view').onclick=()=>{showRig=!showRig;drawn=null;invalidate();};
panel.addEventListener('pointerdown',e=>{if(e.target.tagName==='CANVAS')panel.setPointerCapture(e.pointerId);});
panel.onpointermove=e=>{
  if(!panel.hasPointerCapture(e.pointerId))return;
  yaw+=e.movementX*.01;pitch=Math.max(-1.55,Math.min(1.55,pitch+e.movementY*.01));invalidate();
};
$('resetView').onclick=()=>{yaw=.68;pitch=.38;invalidate();};
new ResizeObserver(invalidate).observe(panel);
window.addEventListener('resize',invalidate);
placement();
// A bookmark can only review an existing set, never start a device.
async function openBookmark(){
  if(recorder.state.recording||recorder.state.saving||busy)return;
  const id=/^#set=([0-9a-f-]{36})$/.exec(location.hash)?.[1];
  await refresh(id);
  if(id && $('history').value===id && !busy)load(id,true);
}
window.addEventListener('hashchange',openBookmark);
openBookmark();
