import {Recorder} from './recorder.js';
import {alignCurls,bodyCurve,LivePose} from './fit.js';
import {wave,spatial,posture,profile} from './plot.js';
// Older desktop servers can still record and replay while a device is
// connected. An unavailable comparison must never stop the main workflow.
const fusion=typeof LeanSolver==='undefined'?null:await import('./attitude.js').catch(()=>null);
const newObserver=()=>fusion?new fusion.Attitude():null;

// macOS connects through the browser's device chooser with a user gesture.
// The native serial helper is Windows-only.
const macDesktop=navigator.userAgentData?.platform==='macOS'||/^Mac/.test(navigator.platform);
const $=id=>document.getElementById(id);
const supported=new Set([...$('exercise').options].map(x=>x.value));
supported.add('器械推胸');
const recorder=new Recorder(update);
let preview=[],captured=[],previous=null,firstUs,processedID=null,busy=false,request=0;
let result=null,historyMode=false,viewID=null,postError='',uiError='',scheduled=false;
let rep=null,index=0,playing=false,continuous=false,playBase=0,yaw=.68,pitch=.38;
let livePose=null,trace=null,lastLiveDraw=-Infinity,liveVisible=true;
let aligned=null,rawView=false;
let observer=newObserver(),instant=null,log=null,inspect=null,rate=1;
const resetObserver=()=>{observer=newObserver();instant=null;};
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
function renderRig(meta,live){
  $('trajectory').hidden=false;
  if(live && rig && !rigError && liveVisible){
    const s=recorder.state;
    $('avatar').hidden=false;$('trajectory').hidden=true;
    const now=performance.now();
    if(drawn===live && now-lastLiveDraw<32)return;
    try{
      rig.draw(live,live.samples.length-1,s.exercise,s.wrist,yaw,pitch);
      drawn=live;lastLiveDraw=now;
    }catch{useSkeleton();}
    return;
  }
  const active=Boolean(rep && inspect===null && showRig && rig && !rigError);
  $('avatar').hidden=!active;
  $('trajectory').classList.toggle('inset',active);
  $('view').disabled=!rig||rigError;
  setText('view',active?'只看轨迹':'查看人偶');
  if(!rep){drawn=null;return;}
  if(inspect!==null){
    drawn=null;
    setText('fitNote','这里没有完整动作，选择下方次数可继续回放');
    return;
  }
  if(!active){
    setText('fitNote',rigError?'人偶资源或 WebGL 不可用，保留三维轨迹':rig?'手环单次相对位移':'正在加载人偶…');
    return;
  }
  const key=[index,yaw,pitch,panel.clientWidth,panel.clientHeight].join();
  if(drawn===rep && key===drawKey)return;
  try{
    const gap=rig.draw(rep,index,meta.exercise,meta.wrist,yaw,pitch);
    if(!Number.isFinite(gap))throw Error('佩戴点无效');
    setText('fitNote','白点是手环估计位置，橙点是人偶佩戴位置，相距 '+(gap*100).toFixed(1)+' cm');
    drawn=rep;drawKey=key;
  }catch{useSkeleton();}
}
const clock=ms=>[Math.floor(ms/60000),Math.floor(ms/1000)%60].map(x=>String(x).padStart(2,'0')).join(':');

function update(s){
  if(s.frame && s.frame!==previous){
    previous=s.frame;
    instant=observer?.push(s.frame);
    const current=[s.frame.us/1e6,...s.frame.a];
    preview.push(current);
    if(preview.length>2000)preview.shift();
    if(s.recording && s.frames>captured.length){
      firstUs??=s.frame.us;
      captured.push([(s.frame.us-firstUs)/1e6,...s.frame.a]);
      // Do not let a renderer or bad posture sample interrupt acquisition.
      try{trace=livePose?.push(s.frame)||null;}catch{trace=null;}
    }
  }
  if(!s.recording||!s.ready)trace=null;
  if(s.connected&&s.ready&&!requested)initRig();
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
    setText('libraryCount',records.length?'本机共 '+records.length+' 组可回放':'训练记录仅保存在本机');
    const pick=[];
    for(const m of records){
      if(m.frames<150||pick.some(x=>x.exercise===m.exercise))continue;
      pick.push(m);
      if(pick.length===3)break;
    }
    $('recent').replaceChildren(...pick.map(m=>{
      const btn=document.createElement('button');
      btn.textContent=m.exercise+' '+m.set+' 组';
      btn.onclick=()=>{$('history').value=m.id;$('openSet').click();};
      return btn;
    }));
    if(selected && records.some(m=>m.id===selected))$('history').value=selected;
    if(!records.length)$('history').add(new Option('还没有可分析的记录',''));
  }catch{uiError='无法加载采集记录，请确认本机采集服务已启动。';}
  invalidate();
}
function resetResult(){
  ++request;
  log=inspect=aligned=null;$('compare').hidden=true;
  result=null;rep=null;historyMode=false;viewID=null;postError='';busy=false;playing=false;
  $('rep').replaceChildren();
  document.body.classList.remove('expanded');
}
function selectRep(i){
  inspect=null;
  rep=result?.analysis.reps[i]||null;
  aligned=rep&&result.meta.exercise==='二头弯举'?bodyCurve(rep):null;
  if(aligned)aligned.side=result.meta.wrist[0];
  playing=false;continuous=false;index=rep?rep.xyz.length-1:0;
  $('rep').selectedIndex=i;
  $('seek').max=index;
  if(rep){
    initRig();
    setText('reach','离起点最远 '+(100*rep.reach).toFixed(1)+' cm');
    setText('offset','起终点相距 '+(100*rep.offset).toFixed(1)+' cm');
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
    const [data,poses]=await Promise.all([json('/trajectory/'+id),deviceLog(id).catch(()=>null)]);
    if(token!==request)return;
    if(data.meta.id!==id)throw Error('回传组号不匹配');
    result=data;log=poses;
    if(data.meta.exercise==='二头弯举')alignCurls(data.analysis.reps);
    rawView=false;
    yaw=data.meta.exercise==='二头弯举'?1.06:.68;
    pitch=data.meta.exercise==='二头弯举'?.18:.38;
    if(poses && poses.samples.length!==data.signal.length)log=null;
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
  document.body.classList.toggle('history',historyMode);
  document.body.classList.toggle('reviewing',reviewing);
  $('recent').hidden=reviewing||locked||s.connected||s.connecting;
  setText('liveLabel',historyMode?'实时算法回算':'实时次数');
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
    $(id).hidden=s.connected||s.connecting||(macDesktop&&id==='serial');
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
  setText('record',s.recording?'结束并保存':s.saving?'保存中…':busy?'正在复核…':reviewing?'开始新一组':'开始录制');
  const instruction=s.saving?['正在保存这组数据','请保持页面打开，等待写入完成。']:
    s.recording?[data?'正在录制':'手环数据中断',data?'完成本组后静止约 2 秒，再点「结束并保存」。':'可结束并保存已收到的数据。检查连接和传感器状态。']:
    busy?['正在复核次数','正在用手环记录计算每次动作的轨迹。']:
    s.connecting?['正在识别手环','等待设备回应。']:
    !s.connected?['先连接你的手环',macDesktop?'用 Chrome 点「连接 USB」，选择手环串口。也可以连接蓝牙。':'有线直连点「连接 USB」，也可在 Chrome 或 Edge 中连接蓝牙。']:
    !data?['设备已连接，'+status,'请检查传感器连接。收到有效数据之前无法录制。']:
    !$('wrist').value?['选择实际佩戴位置','请按佩戴的身体一侧选择，位置错误会影响结果。']:
    ['准备好后点击开始','录制开始后先静止约 2 秒，再做一组完整动作。'];
  setText('step',instruction[0]);setText('hint',instruction[1]);
  setError(s.error||uiError||postError);
  setText('source',historyMode?(meta?meta.exercise+' 第 '+meta.set+' 组 · '+meta.wrist:'历史记录'):
    hasGroup?s.exercise+' · '+s.wrist+(s.set?' · 第 '+s.set+' 组':''):'本组采集');
  setText('quality',busy?'整组复核中':historyMode?'历史回放':s.recording?'正在录制':s.saving?'正在保存':
    reviewing?s.message:data?'实时预览 · 尚未录制':'等待手环');
  $('quality').className=s.recording?'ready':'';
  setText('liveCount',s.recording||hasGroup&&frames?live??'—':'—');
  setText('postCount',scan?.count??'—');
  setText('clock',clock(hasGroup?ms:0));
  let verdict='点「开始录制」后显示实时次数。结束后会重新数一遍。';
  if(s.recording)verdict='实时次数会随动作更新。结束后再检查每次往返。';
  if(busy)verdict='数据已保存，正在计算每次动作。';
  if(scan)verdict=
    (live==null?'实时计次不可用。':live===scan.count?scan.count?'两次计数一致。点击波形或下方时间，查看对应动作。':'没有识别到完整往返，保留手环原始记录。':'两次计数相差 '+Math.abs(live-scan.count)+' 次。点击波形或下方时间，核对每次往返。');
  if(!historyMode&&s.end==='lost'&&reviewing)verdict='采集中断。收到的数据已保存，本组不做完整复核。';
  setText('verdict',verdict);
  $('export').hidden=!result;
  $('download').hidden=!viewID;
  if(viewID)$('download').href='/raw-set/'+viewID;
  const missing=meta?.missing??s.missing,rejected=meta?.rejected??s.rejected;
  setText('stats',hasGroup?'收到 '+frames+' 帧'+(locked?'，已保存 '+s.written:'')+'，缺 '+missing+' 帧，未通过 '+rejected+' 帧':'尚未录制');
  const shownEvents=hasGroup?events:[];
  const key=Boolean(result)+'/'+shownEvents.map(e=>e.detectedMs).join();
  if($('events').dataset.key!==key){
    $('events').dataset.key=key;
    $('events').replaceChildren(...shownEvents.map(e=>{
      const tag=document.createElement('span');tag.textContent=(e.detectedMs/1000).toFixed(2);
      if(result){
        const btn=document.createElement('button');
        btn.append(tag);btn.title='查看计次时刻 '+tag.textContent+' 秒';
        btn.onclick=()=>seekTime(e.detectedMs/1000);return btn;
      }
      return tag;
    }));
    if(!shownEvents.length)setText('events','—');
    $('events').scrollTop=$('events').scrollHeight;
  }
  const display=s.ready&&!reviewing?s.frame:null;
  const windowed=reviewing?samples:samples.filter(p=>p[0]>=end-12);
  if(playing&&rep){
    const time=rep.start+(performance.now()-playBase)*rate/1000;
    while(index+1<rep.xyz.length&&rep.xyz[index+1][0]<=time)index++;
    if(index===rep.xyz.length-1){
      const next=$('rep').selectedIndex+1;
      if(continuous && next<scan.reps.length){
        // Each repetition starts from its own measured origin. Leave gaps unfilled.
        selectRep(next);
        playing=continuous=true;index=0;playBase=performance.now();
      }else if($('loop').checked){
        const all=continuous;
        if(all)selectRep(0);
        playing=true;continuous=all;index=0;playBase=performance.now();
      }else playing=continuous=false;
    }
    if(playing)invalidate();
  }
  const point=rep?.xyz[index],time=inspect??point?.[0]??(result?end:null);
  const reading=result?log?.at(time):display?instant:null;
  const row=result?sampleAt(samples,time):windowed.at(-1);
  const position=inspect===null?rep:null;
  const compare=!!reading;
  const frame=display||(reading?{q:reading.qModule}:null);
  setText('axisRead',row?'XYZ   '+row.slice(1).map(x=>x.toFixed(2)).join('   ')+' g':result?'这里有数据中断':'尚未收到数据');
  setText('window',samples.length?(reviewing?'整组 '+end.toFixed(1)+' 秒':'最近 12 秒'):'');
  $('wave').classList.toggle('scrubbable',!!result);
  wave($('wave'),windowed,shownEvents,position,time);
  const realtime=s.recording&&data&&trace;
  renderRig(meta,realtime);
  const showingLive=!!realtime&&!$('avatar').hidden;
  $('switchLive').hidden=!(realtime&&rig&&!rigError);
  setText('switchLive',showingLive?'看手环姿态':'看实时人偶');
  const body=position&&aligned&&!rawView;
  const curl=position&&meta?.exercise==='二头弯举';
  $('axes').hidden=!curl||!aligned;
  setText('axes',rawView?'看人体坐标':'看原始方向');
  if(!showingLive){
    if(body&&!$('avatar').hidden)profile($('trajectory'),aligned,index);
    else spatial($('trajectory'),yaw,pitch,frame,body?aligned:position,index,reading);
  }
  $('axisMode').hidden=!curl;
  setText('axisMode',body?'人体前方 +Y':aligned?($('avatar').hidden?'原始 IMU 方向':'小图为原始 IMU 方向'):'弧向不明确');
  $('compare').hidden=!compare;
  if(compare){
    posture($('orient'),reading);
    setText('angle','倾角差 '+reading.tiltDeg.toFixed(1)+'°');
    setText('reading','转速 '+Math.round(reading.speedDps)+'°/秒'+(reading.gyroWarning?'，'+reading.gyroWarning+' 轴读数较粗':''));
    setText('ref','实线是手环姿态，虚线是本机估计');
  }
  $('empty').hidden=!!(frame||position||showingLive);
  $('resetView').hidden=!$('empty').hidden;
  $('playback').hidden=!rep;
  $('expand').hidden=!rep;
  setText('expand',document.body.classList.contains('expanded')?'收起':'放大');
  $('reanalyze').hidden=!postError;
  setText('plotTitle',showingLive?'实时动作重建':position?($('avatar').hidden?'单次三维轨迹':basic?'轨迹与骨架估计':'轨迹与人偶回放'):reviewing?'手环姿态回放':'手环实时姿态');
  setText('plotMode',showingLive?'青色为最近 1.8 秒的估计轨迹':position?'青色去程 · 紫色回程':compare?'手环实线 · 本机虚线':frame?'手环姿态':'');
  $('phase').hidden=!position&&!showingLive;
  if(showingLive)setText('phase','实时估计  /  '+s.wrist);
  if(position)setText('phase','第 '+($('rep').selectedIndex+1)+' 次  /  '+(index===rep.xyz.length-1?'结束':point[0]<rep.peak?(curl?'抬起':'去程'):(curl?'放下':'回程')));
  setText('emptyTitle',busy?'正在计算这组动作':reviewing?'此刻没有可用的姿态':s.recording?'等待手环数据':'转动手腕，看看手环的方向');
  setText('emptyHint',reviewing?'仅显示有数据支持的动作。':s.connected?'收到有效数据后，这里会跟着手环转动。':'连接手环后试一试，也可以先看最近的真实训练。');
  setText('method',showingLive?'橙点为估计的佩戴位置，拖动可换角度。结束后将用整组数据重新计算。':position?curl?
    (aligned?(aligned.source==='neighbours'?'弧度较小，参考同组方向。':'按抬起和放下的弧线确定前方，保留原始行程。'):'无法可靠判断朝向，仅作示意。')+'肩、肘为估计位置。':
    '每次从自己的起点算起。人偶的肩、肘位置是估计值，拖动可换角度。':
    reviewing?'波形保留整组数据，只有识别出完整动作才会显示位移。':'开始和结束时各静止约 2 秒。录制期间请保持页面打开。');
  $('details').hidden=!(result||display||reviewing);
  if(!$('details').hidden){
    const stat=result?log?.stats:observer?.stats;
    const gaps=meta?.gaps??stat?.gaps;
    setText('packets',(gaps==null?'':('采样间隔异常 '+gaps+' 次。'))+
      (reading?'当前每秒 '+reading.hz+' 帧。':'')+'缺帧和未通过校验的帧可能重合。原始文件保留通过检查的 M2 帧。');
    setText('attitudeInfo',(reading?'这帧计算重力方向时采用'+(reading.source==='module'?'手环姿态':'本机姿态')+'。倾角差不含水平朝向，不能用来判断真实误差。':'当前没有两套姿态可对照。')+
      (stat?'本段切换参考 '+stat.switches+' 次。':''));
    setText('algorithm',showingLive?'实时人偶根据手环倾斜和短时间内的加速度估计动作。身体朝向和臂长是假设值，实时轨迹不参与最终复核。':scan?scan.method+'。白点和橙点的距离只反映拟合偏差。手环无法单独测出整个身体的位置。':'姿态对照不改变计次。结束后根据所选动作独立计算位移。');
  }
  setText('warning',scan?.warnings.join(' ')||'');
  $('warning').hidden=!scan?.warnings.length;
  if(rep){
    $('seek').value=index;
    setText('elapsed',inspect!==null?'组内 '+inspect.toFixed(2)+' s':(point[0]-rep.start).toFixed(2)+' / '+(rep.end-rep.start).toFixed(2)+' s');
    setText('play',playing&&!continuous?'暂停':'回放单次');
    setText('playAll',continuous?(playing?'暂停连播':'继续连播'):'整组连播');
    $('playAll').disabled=scan.reps.length<2;
  }
}
for(const [id,type] of [['usb',macDesktop?'usb':'local'],['serial','usb'],['ble','ble']]){
  $(id).onclick=invoke(async()=>{
    preview=[];previous=null;resetObserver();
    await recorder.connect(type);
  });
}
$('disconnect').onclick=invoke(async()=>{await recorder.disconnect();preview=[];previous=null;});
$('exercise').onchange=placement;
$('wrist').onchange=invalidate;
$('record').onclick=invoke(async()=>{
  if(recorder.state.recording){await recorder.finish();return;}
  recorder.start({exercise:$('exercise').value,wrist:$('wrist').value});
  livePose=new LivePose(recorder.state.exercise,recorder.state.wrist);
  liveVisible=true;trace=null;showRig=true;
  yaw=recorder.state.exercise==='二头弯举'?1.06:.68;
  pitch=recorder.state.exercise==='二头弯举'?.18:.38;
  initRig();
  if(location.hash.startsWith('#set='))history.replaceState(null,'',location.pathname);
  resetResult();captured=[];firstUs=undefined;resetObserver();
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
function seekTime(seconds){
  if(!result)return;
  playing=continuous=false;
  const i=result.analysis.reps.findIndex(r=>seconds>=r.start-1e-6 && seconds<=r.end+1e-6);
  if(i<0){inspect=seconds;invalidate();return;}
  if(i!==$('rep').selectedIndex)selectRep(i);
  inspect=null;
  const at=sampleAt(rep.xyz,seconds);
  index=Math.max(0,rep.xyz.indexOf(at));
  invalidate();
}
function seekWave(e){
  if(!result)return;
  const b=$('wave').getBoundingClientRect();
  const x=Math.max(0,Math.min(1,(e.clientX-b.left-35)/(b.width-44)));
  seekTime(result.signal.at(-1)[0]*x);
}
$('wave').onpointerdown=e=>{
  if(result){$('wave').setPointerCapture(e.pointerId);seekWave(e);}
};
$('wave').onpointermove=e=>{if($('wave').hasPointerCapture(e.pointerId))seekWave(e);};
$('export').onclick=invoke(()=>{
  if(!result)return;
  const events=historyMode?result.events:recorder.state.events;
  saveReport(report(result,log,events,historyMode?events.length:recorder.state.count,historyMode));
});
$('rewind').onclick=()=>{index=0;inspect=null;playing=continuous=false;invalidate();};
$('speed').onchange=()=>{
  rate=Number($('speed').value);
  if(playing)playBase=performance.now()-1000*(rep.xyz[index][0]-rep.start)/rate;
};
$('rep').onchange=()=>selectRep(Number($('rep').value));
$('play').onclick=()=>{
  if(!rep)return;
  if(inspect!==null){inspect=null;index=0;}
  playing=continuous||!playing;
  continuous=false;
  if(playing){
    if(index===rep.xyz.length-1)index=0;
    playBase=performance.now()-1000*(rep.xyz[index][0]-rep.start)/rate;
  }
  invalidate();
};
$('playAll').onclick=()=>{
  if(!rep)return;
  if(!continuous){
    selectRep(0);index=0;continuous=true;playing=true;
  }else playing=!playing;
  if(playing)playBase=performance.now()-1000*(rep.xyz[index][0]-rep.start)/rate;
  invalidate();
};
$('expand').onclick=()=>{document.body.classList.toggle('expanded');invalidate();};
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){document.body.classList.remove('expanded');invalidate();}
});
$('seek').oninput=()=>{inspect=null;playing=continuous=false;index=Number($('seek').value);invalidate();};
const panel=$('trajectory').parentElement;
$('view').onclick=()=>{if(inspect!==null){inspect=null;showRig=true;}else showRig=!showRig;drawn=null;invalidate();};
panel.addEventListener('pointerdown',e=>{if(e.target.tagName==='CANVAS')panel.setPointerCapture(e.pointerId);});
panel.onpointermove=e=>{
  if(!panel.hasPointerCapture(e.pointerId))return;
  yaw+=e.movementX*.01;pitch=Math.max(-1.55,Math.min(1.55,pitch+e.movementY*.01));invalidate();
};
$('switchLive').onclick=()=>{liveVisible=!liveVisible;drawn=null;invalidate();};
$('axes').onclick=()=>{rawView=!rawView;invalidate();};
$('resetView').onclick=()=>{
  const curl=!!aligned||(recorder.state.recording&&recorder.state.exercise==='二头弯举');
  yaw=curl?1.06:.68;pitch=curl?.18:.38;invalidate();
};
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

// Use the same timestamp for the graph, selected XYZ value, and posture.
// Do not invent values between separate recording segments.
function sampleAt(rows,time){
  if(!rows.length||!Number.isFinite(time))return null;
  let l=0,r=rows.length;
  while(l<r){
    const m=(l+r)>>>1;
    if(rows[m][0]<time)l=m+1;else r=m;
  }
  const a=rows[l-1],b=rows[l];
  if(b&&b[0]-time<=1e-6)return b;
  if(a&&time-a[0]<=1e-6)return a;
  if(!a||!b||b[0]-a[0]>.100001)return null;
  return time-a[0]<=b[0]-time?a:b;
}

async function deviceLog(id){
  if(!fusion)return null;
  const res=await fetch('/raw-set/'+id,{cache:'no-store',signal:AbortSignal.timeout(18000)});
  if(!res.ok)throw Error('原始记录暂时不可用');
  return fusion.replayAttitudes(await res.text());
}

function report(result,log,events,liveCount,historyMode){
  const {meta,signal,analysis}=result;
  return {
    format:'MotionLab-set-v1',
    recording:{exercise:meta.exercise,set:meta.set,wrist:meta.wrist,started:meta.started,
      frames:meta.frames,missing:meta.missing,gaps:meta.gaps,rejected:meta.rejected,seconds:signal.at(-1)?.[0]},
    units:{signal:['seconds','x_g','y_g','z_g'],xyz:['seconds','x_m','y_m','z_m'],
      times:'seconds from first recorded sample, except fields ending in Ms',
      quaternion:'w,x,y,z',tiltDeg:'degrees, yaw excluded',speedDps:'degrees/second',linearAcc:'m/s²'},
    counting:{liveCount,liveSource:historyMode?'recomputed':'captured',events,reviewCount:analysis.count},
    signal,analysis,
    ...(meta.exercise==='二头弯举'?{body:{axes:'+X right, +Y forward, +Z up',units:'s,m,m,m',
      reps:analysis.reps.map(rep=>bodyCurve(rep))}}:{}),
    posture:log?.samples.length?{samples:log.samples,stats:log.stats}:null,
    notes:['每次位移从零开始。xyz 是估计值，未对齐到人偶。','倾角差反映手环与本机估计的分歧，不代表真值误差。',
      'qUsed 为姿态对照所用的重力参考。次数和运动轨迹由各自算法独立计算。']
  };
}

function saveReport(payload){
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([JSON.stringify(payload)],{type:'application/json'}));
  const info=payload.recording;
  a.download=info.exercise+'-第'+info.set+'组-'+info.started.slice(0,10)+'.json';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
