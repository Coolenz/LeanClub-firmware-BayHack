// The live device buffer slides. Keep the counter outside it and consume every
// packet even while inspecting an older recording or when rendering is throttled.
const lifts=(()=>{
 let live=null,review=null,selected=0,lastList='',previousSource=null;
 const options=()=>({minCm:Number($('liftGate').value)});
 const state=source=>({source,frames:[],counter:new LeanRepetitions.Counter(options()),filter:new LeanRepetitions.Vertical(),index:-1});
 function liveState(source){
   const stream=state(source);
   // An unrecorded live view retains only 30 s of positions. Counting each
   // available threshold costs constant work per frame and keeps older totals.
   stream.gates=new Map(Array.from($('liftGate').options,o=>[o.value,new LeanRepetitions.Counter({minCm:Number(o.value)})]));
   return stream;
 }
 function receive(source,frame){
   if(live?.source!==source)live=liveState(source);
   const f=live.filter.push(frame);
   for(const counter of live.gates.values())counter.push(f);
   live.frames.push(f);
   while(live.frames.length>3000||f.t-live.frames[0].t>30000)live.frames.shift();
 }
 function open(item){
   selected=0;review=null;
   if([8,15,25,35].includes(item.liftMinCm))$('liftGate').value=String(item.liftMinCm);
   // Preserve known simulated positions. Legacy raw-only fixtures use zero p.
   if(item.frames.length<2||item.frames.at(-1).t<1000||
     (item.simulated&&item.frames.some(f=>f.p.some(v=>v!==0))))return item;
   try{
     const curl=$('algorithm').value==='curl';
     const out=curl?LeanCurl.solve(item.frames,options()):LeanAdaptive.solve(item.frames);
     $('algorithm').value=curl?'curl':'adaptive';
     return {...item,frames:out.frames,solverParams:out.params,angle:out.angle};
   }catch(e){toast('重建失败，保留原轨迹。'+e.message);return item}
 }
 function select(n){
   selected=n;
   if(n){
     playing=false;$('trail').checked=false;
     scene.clearAt=-1;$('clearPath').textContent='清空轨迹';$('mode').value='p';
     controls();
   }
   dirty=true;
 }
 function install(){
   $('record').addEventListener('click',()=>{
     if(!recording)return;
     $('mode').value='p';
     if(!$('raw').hidden)$('signals').click();
     if(!$('planes').hidden)$('projection').click();
   });
   $('liftChart').onclick=e=>{
     if(recording||isLive||!review)return;
     const w=$('liftChart').clientWidth;
     const ts=(e.offsetX-34)*Math.max(1000,duration(clip.frames))/(w-44);
     const r=review.counter.cycles.find(row=>row.startMs<=ts&&ts<=row.endMs);
     if(r)select(r.number===selected?0:r.number);
   };
   $('allLifts').onclick=()=>select(0);
   $('liftList').onclick=e=>{const n=Number(e.target.dataset.rep);if(n)select(selected===n?0:n)};
   $('liftGate').onchange=()=>{
     review=null;selected=0;
     if(!recording&&!isLive&&clip.solverParams?.revision===6){
       $('algorithm').value='curl';$('solve').click();
     }
     dirty=true;
   };
   $('liftReset').onclick=()=>{
     if(!isLive||recording)return;
     const first=live?.frames.at(-1);
     live=liveState(liveFrames);
     if(first)receive(liveFrames,first);
     selected=0;dirty=true;
   };
   for(const id of ['seek','back','play','clearPath','mode','trail'])
     $(id).addEventListener(id==='seek'?'input':id==='mode'||id==='trail'?'change':'click',()=>select(0));
   for(const id of ['signals','projection'])$(id).onclick=()=>{
     const target=id==='signals'?'raw':'planes',board=!$(target).hidden;
     for(const panel of ['raw','planes','liftBoard'])$(panel).hidden=panel!==(board?'liftBoard':target);
     $('signals').textContent=$('raw').hidden?'九轴数据':'返回监看';
     $('projection').textContent=$('planes').hidden?'投影':'返回监看';
     $('liftTitle').textContent=board?'升降监看':target==='raw'?'原始数据':'同步投影';
     dirty=true;
   };
 }
 let lastParams,lastWarning;
 function quality(params,signal){
   const warning=signal?.gyroWarning?'陀螺仪 '+signal.gyroWarning+' 轴疑似量化异常，'+
     (signal.gravitySource==='module'?'当前使用模块姿态':'请核对原始读数'):'';
   if(lastParams===params&&lastWarning===warning)return;
   lastParams=params;lastWarning=warning;
   const el=$('liftQuality'),notes=[],curl=params?.curl;
   if(warning)notes.push(warning);
   const checks=(params?.blocks||[]).map(b=>b.sensorCheck).filter(c=>c?.axes.length);
   const axes=[...new Set(checks.flatMap(c=>c.axes))].join('/');
   if(checks.length){
     const action=checks.some(c=>c.gravitySource!=='module')?'部分姿态未通过检查，请核对原始读数':'异常段已改用模块姿态';
     notes.push('陀螺仪 '+axes+' 轴疑似量化异常，'+action);
   }
   if(curl)notes.push(curl.reliable?'弯举侧视 · 已校正 '+curl.corrections.length+' / '+curl.detected+' 次':'重复弧线不足，沿用 V5');
   el.dataset.warn=String(!!checks.length||!!warning);
   el.textContent=notes.join('。');el.hidden=!notes.length;
 }
 function update(source,index){
   const rolling=isLive&&!recording,stream=recording&&!!link;
   if(previousSource!==source||playing||recording||rolling)selected=0;
   previousSource=source;
   let frames=source,counter;
   if(rolling){
     if(live?.source!==source){live=liveState(source);for(const f of source)receive(source,f)}
     frames=live.frames;index=frames.length-1;counter=live.gates.get($('liftGate').value);
   }else{
     if(review?.source!==source||index<review.index)review=state(source);
     counter=review.counter;
     while(review.index<index){
       const f=source[++review.index],sample=stream?review.filter.push(f):f;
       if(stream)review.frames.push(sample);
       counter.push(sample);
     }
     if(stream)frames=review.frames;
   }
   const cycles=counter.cycles,choice=cycles[selected-1],last=choice||cycles.at(-1);
   if(!choice)selected=0;
   const offline=!recording&&!rolling;
   quality(offline?clip.solverParams:null,offline&&clip.solverParams?null:frames[index]?.quality);
   $('liftReset').hidden=!rolling;
   $('liftRule').hidden=rolling;
   $('liftGate').disabled=recording;
   $('liftLabel').textContent=offline?'已完成':'实时计次';
   $('repCount').textContent=String(cycles.length);
   $('liftWhich').textContent=choice?'本次行程':'上次行程';
   $('liftRange').textContent=last?last.rangeCm.toFixed(1)+' cm':'—';
   $('liftTime').textContent=last?(last.durationMs/1000).toFixed(2)+' s':'—';
   const phase=choice?'第 '+choice.number+' 次':(rolling||stream)&&sensor!=='ready'?'等待数据':
     index<0?'等待升降':offline&&!playing&&index===frames.length-1?'已结束':counter.phase;
   $('liftPhase').textContent=phase;
   $('liftHud').textContent=cycles.length+' 次 · '+phase;
   $('liftLegend').hidden=$('mode').value!=='p';
   $('liftPhase').dataset.dir=phase==='上升'?'up':phase==='下降'?'down':'';
   $('liftChart').style.cursor=offline&&cycles.length?'pointer':'default';
   $('liftSelection').textContent=choice?time(choice.startMs)+' – '+time(choice.endMs):rolling?'开始记录可保存本组':recording?'停止记录后可逐次查看':cycles.length?'点选曲线或序号':'等待完整往返';
   $('allLifts').setAttribute('aria-pressed',String(!choice));
   const list=$('liftList'),key=[cycles.length,selected,offline].join('/');
   if(lastList!==key){
     lastList=key;
     const scroll=list.scrollLeft;
     list.replaceChildren();
     for(const r of cycles.slice(offline?0:-8)){
       const b=document.createElement('button');
       b.dataset.rep=r.number;b.textContent=String(r.number).padStart(2,'0');
       b.setAttribute('aria-label','第 '+r.number+' 次升降轨迹');
       b.setAttribute('aria-pressed',String(r===choice));b.disabled=!offline;
       list.append(b);
     }
     list.scrollLeft=choice?scroll:list.scrollWidth;
     const active=list.querySelector('[aria-pressed="true"]');
     if(active){
       const delta=active.getBoundingClientRect().left-list.getBoundingClientRect().left;
       if(delta<0||delta+active.offsetWidth>list.clientWidth)list.scrollLeft+=delta-list.clientWidth/2+active.offsetWidth/2;
     }
   }
   if(!$('liftBoard').hidden)plot(frames,index,cycles,choice,offline);
   $('focusLift').hidden=!choice;
   if(choice){
     $('focusLift').textContent='第 '+choice.number+' 次  ×';
     const slice=frames.slice(lower(frames,choice.startMs),lower(frames,choice.endMs)+1);
     return {frames:slice,index:slice.length-1};
   }
   return {frames,index};
 }
 function lower(frames,t){
   let l=0,h=frames.length;
   while(l<h){const mid=(l+h)>>>1;if(frames[mid].t<t)l=mid+1;else h=mid}
   return l;
 }
 function plot(frames,index,cycles,choice,offline){
   const {ctx:c,w,h}=setupCanvas($('liftChart'));
   if(!w||!h)return;
   const t=frames[index]?.t||0,begin=offline?0:Math.max(frames[0]?.t||0,t-20000);
   const end=Math.max(begin+1000,offline?frames.at(-1)?.t||0:t);
   const left=lower(frames,begin),step=Math.max(1,Math.ceil((index-left+1)/(w*2)));
   const points=[];let mn=Infinity,mx=-Infinity,cut=false;
   for(let i=left;i<=index;i++){
     const f=frames[i];cut||=!!f.quality?.cut||i>left&&f.t-frames[i-1].t>100;
     if((i-left)%step&&i!==index)continue;
     const z=f.p[2]*100;
     mn=Math.min(mn,z);mx=Math.max(mx,z);
     points.push({t:f.t,z,cut});cut=false;
   }
   const range=Math.max(10,Math.ceil((mx-mn)/10)*10),top=points.length?(mn+mx+range)/2:10;
   const x=t=>34+(w-44)*(t-begin)/(end-begin),y=z=>10+(h-34)*(top-z)/range;
   $('liftWindow').textContent=offline?'相对高度':'最近 20 秒';
   c.lineWidth=1;c.font='11px Segoe UI, sans-serif';c.fillStyle='#708199';
   c.textAlign='right';c.textBaseline='middle';
   for(let i=0;i<=2;i++){
     const v=top-i*range/2,py=y(v);
     c.strokeStyle='#e0e7f1';c.setLineDash([3,4]);
     c.beginPath();c.moveTo(34,py);c.lineTo(w-10,py);c.stroke();c.fillText(String(Math.round(v)),27,py);
   }
   c.setLineDash([]);
   for(let i=0;i<=4;i++){
     const ts=begin+i*(end-begin)/4;
     c.textAlign=i===4?'right':i===0?'left':'center';
     c.fillText(+(ts/1000).toFixed(1)+'s',x(ts),h-8);
   }
   if(!points.length)return;
   if(choice){
     c.fillStyle='#e5edff';c.fillRect(x(choice.startMs),1,x(choice.endMs)-x(choice.startMs),h-19);
   }
   const gradient=c.createLinearGradient(0,0,0,h);
   gradient.addColorStop(0,'#3268ff33');gradient.addColorStop(1,'#3268ff02');
   c.lineCap='round';c.lineJoin='round';
   for(let i=0;i<points.length;){
     const start=points[i];
     c.beginPath();c.moveTo(x(start.t),y(start.z));i++;
     while(i<points.length&&!points[i].cut){c.lineTo(x(points[i].t),y(points[i].z));i++}
     c.strokeStyle=choice?'#879ecb':'#2b60ed';c.lineWidth=2.3;c.stroke();
     c.lineTo(x(points[i-1].t),h-21);c.lineTo(x(start.t),h-21);c.closePath();c.fillStyle=gradient;c.fill();
   }
   function dot(t,z,color,r){
     c.fillStyle=color;c.strokeStyle='#fff';c.lineWidth=1.7;c.beginPath();c.arc(x(t),y(z),r,0,Math.PI*2);c.fill();c.stroke();
   }
   for(const r of cycles){
     if(r.turnMs<begin||r.turnMs>t)continue;
     const f=frames[lower(frames,r.turnMs)];
     if(f)dot(r.turnMs,100*f.p[2],choice&&r!==choice?'#9db1d6':'#0aaa91',4.6);
   }
   const current=choice?frames[lower(frames,choice.endMs)]:frames[index];
   dot(current.t,current.p[2]*100,'#ff7238',4.8);
 }
 function selection(){return review?.counter.cycles[selected-1]}
 return {receive,update,open,install,select,options,selection};
})();
