const $=id=>document.getElementById(id);
const moves=Object.values(wristGroups).flat();
let exercise=moves[0], records=[], link, ready=false, last=-Infinity, trace=[], run, message='', storage=false;
let lastDuration=0;
const colors=['#63d7ff','#ffbe73','#77e3ba'];
function placement(){
  const arm=exercise==='引体向上';
  const key=arm?'upperArm':'wrist', select=$('wrist');
  if(select.dataset.placement===key)return;
  const choices=arm?['左大臂','右大臂']:['左腕','右腕'];
  select.replaceChildren(new Option(arm?'选择大臂':'选择手腕',''),
    ...choices.map(value=>new Option(value,value)));
  select.dataset.placement=key;
  select.value=choices.includes(localStorage[key])?localStorage[key]:'';
  select.onchange=()=>localStorage[key]=select.value;
}
for(const [name,items] of Object.entries(wristGroups)){
  $('muscle').add(new Option(name+' · '+items.length+' 项',name));
}
$('muscle').onchange=()=>{
  const items=wristGroups[$('muscle').value]||moves;
  if(!items.includes(exercise)){
    exercise=items[0];message='';$('note').value='';
  }
  summary();
  const selected=$('moves').querySelector('.selected');
  $('moves').scrollTop=selected.offsetTop-$('moves').firstElementChild.offsetTop-30;
};
function summary(){
  placement();
  const scroll=$('moves').scrollTop;
  $('muscle').disabled=!!run;
  $('moves').replaceChildren();
  for(const [name,items] of Object.entries(wristGroups)){
    if($('muscle').value && $('muscle').value!==name)continue;
    const heading=document.createElement('strong');
    heading.textContent=name;
    $('moves').append(heading);
    for(const move of items){
      const group=records.filter(r=>r.exercise===move);
      const count=group.filter(r=>r.end==='saved').length;
      const b=document.createElement('button');
      b.innerHTML='<div class="row">'+move+'<small>'+count+' / 4</small></div><div class="track">'+
        [0,1,2,3].map(i=>'<i class="'+(i<count?'done':'')+'"></i>').join('')+'</div>';
      if(move===exercise){
        b.className='selected';
        $('title').textContent=move+' · 第 '+(run?.set||1+Math.max(0,...group.map(r=>r.set)))+' 组';
      }
      b.disabled=!!run;
      b.onclick=()=>{exercise=move;message='';$('note').value='';summary()};
      $('moves').append(b);
    }
  }
  $('moves').scrollTop=scroll;
  $('note').disabled=$('wrist').disabled=!!run;
  const saved=records.filter(r=>r.end==='saved');
  const confirmed=saved.filter(r=>r.actualReps!=null);
  $('totals').textContent='已保存 '+saved.length+' 组 · 已确认 '+confirmed.reduce((n,r)=>n+r.actualReps,0)+' 次 · 待确认 '+(saved.length-confirmed.length)+' 组';
  $('logs').textContent='';
  if(!records.length) $('logs').textContent='尚未采集';
  for(const r of records){
    const div=document.createElement('div');
    div.className='log';
    const parts=[r.exercise+' · 第 '+r.set+' 组',r.wrist,new Date(r.started).toLocaleString(),
      r.frames+' 帧',((r.lastUs-r.firstUs||0)/1e6).toFixed(1)+' 秒',
      '缺失 '+r.missing+' · 拒收 '+(r.rejected||0)+' · 间断 '+r.gaps+' · 异序 '+r.irregular,
      r.end==='saved'?'已保存':r.end==='lost'?'断连 · 部分保存':'未完成',r.note];
    parts.forEach((s,i)=>{
      const el=document.createElement(!i?'b':i===6&&r.end!=='saved'?'em':'small');
      el.textContent=s;div.append(el);
    });
    if(r.end==='saved'){
      if(!run){
        const review=document.createElement('a');
        review.href='/review/'+encodeURIComponent(r.id);
        review.target='_blank';review.rel='noopener';
        review.textContent='查看计次与轨迹';
        div.append(review);
      }
      const form=document.createElement('form');
      form.innerHTML='<span></span><input aria-label="实际次数" type="number" min="0" max="100" required><button></button><small></small>';
      const [label,input,button,error]=form.children;
      label.textContent=r.actualReps==null?'待确认实际次数':'已确认 '+r.actualReps+' 次';
      input.value=r.actualReps??r.targetReps??'';
      button.textContent=r.actualReps==null?'确认次数':'更正次数';
      input.disabled=button.disabled=!!run;
      form.onsubmit=async e=>{
        e.preventDefault();
        button.disabled=true;
        try{
          const res=await fetch('/count',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({id:r.id,count:input.valueAsNumber})});
          const updated=await res.json();
          if(!res.ok)throw Error(updated.error);
          Object.assign(r,updated);
          summary();
        }catch(err){error.textContent=err.message;button.disabled=false}
      };
      div.append(form);
    }
    $('logs').append(div);
  }
}
async function historyList(){
  try{
    const res=await fetch('/history');
    if(!res.ok) throw Error();
    records=await res.json();storage=true;summary();
  }catch{storage=false;setTimeout(historyList,2000)}
}
function frame(f,line){
  if(!f.us && f.us!==0) return;
  if(run&&!run.end&&!run.stats.push(f))return;
  last=performance.now();
  trace.push(f);
  if(trace.length>300) trace.shift();
  if(!run||run.end) return;
  run.lines.push(line);
  run.first??=f.us;
  run.ms=(f.us-run.first)/1000;
  if(run.counter){
    // Never let an estimator error escape the serial reader or stop saving.
    try{
      const before=run.counter.count;
      run.counter.push(f);
      if(run.counter.count!==before){
        $('liveCount').value=run.counter.count;
        for(let i=before;i<run.counter.count;i++){
          const item=document.createElement('li'),label=document.createElement('small');
          label.textContent='第 '+(i+1)+' 次';
          item.append(label,(run.counter.events[i].detectedMs/1000).toFixed(2));
          $('ticks').append(item);
        }
      }
    }catch(err){
      console.warn('实时计次不可用，继续采集',err);
      run.counter=null;
      $('liveCount').value='—';
    }
  }
  if(run.lines.length>=50) flush();
}
const rejected=s=>s.crc+s.malformed+s.duplicates+s.outOfOrder;
async function connect(type){
  message='';last=-Infinity;trace=[];
  const dev=new DeviceLink(frame,s=>{if(s!=='ready') last=-Infinity},()=>{
    if(link!==dev)return;
    ready=false;link=null;message='连接中断，请重新连接';
    if(run&&!run.end)stop('lost');
  },why=>{if(run&&!run.end)run.stats.reject(why)});
  link=dev;update();
  try{
    await dev.open(type);
    if(dev.protocol!==2)throw Error('需要支持 V2 的固件');
    ready=true;
  }catch(e){
    await dev.close();
    if(link===dev){link=null;message=e.name==='NotFoundError'?'未选择设备':e.message}
  }
}
$('ble').onclick=()=>connect('ble');
$('usb').onclick=()=>connect('usb');
$('disconnect').onclick=async()=>{
  ready=false;last=-Infinity;trace=[];message='';
  await link.close();link=null;
};
const fresh=()=>ready&&performance.now()-last<1200;
$('record').onclick=()=>{
  if(run){if(!run.end)stop('saved');return}
  if(!fresh()||!storage||!$('wrist').value)return;
  message='';
  lastDuration=0;
  run={meta:{id:crypto.randomUUID(),exercise,wrist:$('wrist').value,note:$('note').value,
    transport:link.type,version:link.info.version},lines:[],offset:0,ms:0,stats:new Motion.Integrity(),end:''};
  try{run.counter=new WristLive.Counter()}
  catch(err){console.warn('实时计次不可用，继续采集',err)}
  $('strokeSummary').hidden=true;
  $('strokeSummary').replaceChildren();
  $('comparison').hidden=true;
  $('comparison').replaceChildren();
  $('ticks').replaceChildren();
  $('ticksTitle').textContent='实时计次时刻';
  $('countLabel').textContent='实时发力计次';
  $('timeLabel').textContent='本组用时';
  $('liveCount').value=run.counter?.count??'—';
  summary();update();
};
function stop(end){
  run.end=end;
  if(!run.lines.length&&!run.offset){
    run=null;message='本组没有收到数据，未保存';summary();
  }else flush();
  update();
}
function showStrokes(data,id,live){
  const panel=$('strokeSummary');
  const {version,methods,strokes}=data;
  const names={period:'周期漂移校正',adaptive:'自适应滤波',fixed:'固定滤波'};
  const title=document.createElement('b'),note=document.createElement('p');
  const list=document.createElement('ol'),review=document.createElement('a');
  title.textContent=version+' · 上组主程幅度估计';
  review.href='/review/'+encodeURIComponent(id);
  review.target='_blank';review.rel='noopener';
  review.textContent='查看上组轨迹';
  const valid=strokes.filter(s=>Number.isFinite(s.spanCm));
  const returned=valid.filter(s=>s.returned).length;
  const scale=Math.max(1,...valid.map(s=>s.spanCm));
  const source=live===strokes.length?'实时发力':'原始帧重放';
  note.textContent=strokes.length
    ? source+' '+strokes.length+' 次，回程达标 '+returned+' 次，无法分段 '+(strokes.length-valid.length)+' 次。'
    : '未检测到发力，请核对原始记录。';
  const legend=document.createElement('p');
  legend.textContent=[...new Set(methods.map(m=>names[m]))].join(' / ');
  if(valid.length)legend.textContent+=' · 幅度为起点到折返点的直线距离';
  strokes.forEach(({spanCm,returned,detectedMs},i)=>{
    const item=document.createElement('li'),bar=document.createElement('i'),label=document.createElement('small');
    const measured=Number.isFinite(spanCm);
    item.textContent='第 '+(i+1)+' 次　'+(measured?spanCm.toFixed(1)+' cm':'—');
    bar.style.width=(measured?100*spanCm/scale:0)+'%';
    label.textContent=(detectedMs/1000).toFixed(2)+' 秒 · '+(!measured?'无法分段':returned?'回程达标':'回程证据不足');
    if(!returned)label.className='uncertain';
    item.append(bar,label);list.append(item);
  });
  panel.replaceChildren(title,note,legend,list,review);
  panel.hidden=false;
}
async function compareCount(id,live){
  // The result only updates this set's node. Starting another set detaches it.
  const result=document.createElement('b');
  result.textContent='正在离线复核…';
  $('comparison').replaceChildren('上组实时 '+(live??'—')+' 次　·　',result);
  $('comparison').hidden=false;
  try{
    const key=encodeURIComponent(id),signal=AbortSignal.timeout(30000);
    const res=await fetch('/offline/'+key,{signal});
    let count,trajectory;
    if(res.status===404){
      // A running V2.1 service still spawns the current review worker.
      // Use only its numeric metadata, never execute the returned page.
      const review=await fetch('/review/'+key,{signal});
      if(!review.ok)throw Error('报告不可用');
      const match=(await review.text()).match(/<meta name="leanclub-offline-count" content="(\d+)">/);
      count=match?Number(match[1]):null;
    }else{
      if(!res.ok)throw Error('离线分析未完成');
      ({count,trajectory}=await res.json());
    }
    if(!Number.isSafeInteger(count)||count<0)throw Error('无有效计数');
    if(!result.isConnected)return;
    result.textContent='离线复核 '+count+' 次';
    if(live!=null&&live!==count)result.textContent+=' · 计次有差异，请核对';
    if(trajectory)showStrokes(trajectory,id,live);
    else result.textContent+=' · 幅度请查看回放';
  }catch{
    result.textContent='离线复核失败，可在采集记录中重试';
  }
}
async function flush(){
  if(!run||run.busy||performance.now()<run.retryAt||(!run.lines.length&&!run.end))return;
  run.busy=true;
  const s=run.stats.stats;
  // Retain the exact batch until acknowledged, including its end marker.
  const batch=run.pending??={...run.meta,offset:run.offset,lines:run.lines.slice(0,500),
    rejected:rejected(s),end:run.lines.length<=500?run.end:''};
  try{
    const res=await fetch('/batch',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(batch),signal:AbortSignal.timeout(5000)});
    const m=await res.json();
    if(!res.ok||m.frames!==batch.offset+batch.lines.length)throw Error(m.error||'帧数不一致');
    run.pending=null;run.error='';run.offset=m.frames;run.lines.splice(0,batch.lines.length);
    if(!run.set){run.set=m.set;summary()}
    if(m.end){
      message=m.exercise+' 第 '+m.set+' 组'+(m.end==='lost'?'断连，已保留 ':'已保存 ')+m.frames+' 帧'+(m.end==='saved'?'，请在下方确认实际次数':'');
      lastDuration=run.ms;
      $('ticksTitle').textContent='上组计次时刻';
      $('countLabel').textContent='上组实时发力计次';
      $('timeLabel').textContent=m.exercise+' 第 '+m.set+' 组用时';
      if(m.end==='saved')compareCount(m.id,run.counter?.count);
      run=null;storage=false;$('note').value='';await historyList();return;
    }
  }catch(e){run.retryAt=performance.now()+1000;run.error='写盘失败，正在重试，请勿关闭页面 · '+e.message}
  run.busy=false;
  if(run.end&&!run.error)flush();
}
function update(){
  const live=fresh(), s=run?.stats.stats;
  $('status').textContent=!link?'手表未连接':!ready?'连接中…':(link.type==='ble'?'蓝牙':'USB')+'已连接'+(live?'':' · 等待 IMU');
  $('status').className=live?'live':'';
  $('ble').hidden=$('usb').hidden=!!link;
  $('disconnect').hidden=!ready;
  $('disconnect').disabled=$('ble').disabled=$('usb').disabled=!!run;
  $('record').disabled=run?!!run.end:!live||!$('wrist').value||!storage;
  $('record').className=run?'stop':'';
  $('record').textContent=!run?'●　开始采集':run.end?'正在保存…':'■　停止并保存';
  $('phase').textContent=run?'已写入 '+run.offset+' 帧':live?'实时预览':'准备采集';
  const t=Math.floor((run?.ms??lastDuration)/100), pad=n=>String(n).padStart(2,'0');
  $('timer').innerHTML=pad(Math.floor(t/600))+':'+pad(Math.floor(t/10)%60)+'<span>.'+t%10+'</span>';
  const warning=run?.error||(!storage?'正在连接本机存储服务':ready&&!live?
    (run&&!run.end?'本组仍在录制，IMU 恢复后自动续采':'等待 IMU 有效数据，无需重新连接'):'');
  $('hint').className=warning?'warn':'';
  $('hint').textContent=warning||(run?(run.counter?'采集中请保持此页打开':'实时计次不可用，仍在保存原始数据'):message||(!link?'请连接手表':!$('wrist').value?'请选择佩戴位置':'准备就绪，点击开始采集'));
  $('quality').textContent=(run?run.offset+run.lines.length:0)+' 帧 · 缺失 '+(s?.missing||0)+' · 拒收 '+(s?rejected(s):0);
  plot(live);
}
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
function plot(live){
  const w=canvas.width=canvas.clientWidth*2,h=canvas.height=250;
  ctx.strokeStyle='#284361';ctx.lineWidth=1;
  for(let i=0;i<=12;i++)ctx.strokeRect(i*w/12,0,0,h);
  for(let i=0;i<=4;i++)ctx.strokeRect(0,i*h/4,w,0);
  const f=trace.at(-1), raw=(f,k)=>Math.round(f.a[k]*32767/16);
  const start=trace.at(-Math.min(trace.length,51));
  $('rate').textContent=live&&f.us>start.us?Math.round((Math.min(trace.length,51)-1)*1e6/(f.us-start.us))+' Hz · 最近 3 秒':'等待数据';
  $('values').innerHTML=colors.map((c,k)=>'<span style="color:'+c+'">'+'XYZ'[k]+' '+(live?raw(f,k):'—')+'</span>').join('   ');
  if(!live)return;
  const scale=Math.max(3000,...trace.flatMap(p=>p.a.map(x=>Math.abs(x)*2100)));
  colors.forEach((color,k)=>{
    ctx.beginPath();ctx.strokeStyle=color;ctx.lineWidth=3;
    trace.forEach((p,i)=>{
      const x=w*(1-(f.us-p.us)/3e6),y=h*(.5-.45*raw(p,k)/scale);
      if(!i||p.us-trace[i-1].us>35000)ctx.moveTo(x,y);else ctx.lineTo(x,y);
    });
    ctx.stroke();
  });
}
window.onbeforeunload=e=>{if(run){e.preventDefault();e.returnValue=true}};
summary();historyList();update();
setInterval(update,150);
setInterval(flush,500);
