const $=id=>document.getElementById(id);
const sum=(a,f)=>a.reduce((t,v)=>t+f(v),0);
const pct=v=>v==null?'—':(100*v).toFixed(1)+'%';
const sec=t=>(t/1000).toFixed(2);
const moves=[...new Set(sets.map(r=>r.exercise))];
const name=r=>r.exercise+' · '+r.setNo;
const score=x=>s.groups?x.exact+' / '+s.groups+' 组吻合':'暂无人工次数';
const ms=t=>t==null?'—':Math.round(t)+' ms';
const median=arr=>{
 if(!arr.length)return null;
 const v=arr.slice().sort((a,b)=>a-b);
 return (v[v.length>>1]+v[(v.length-1)>>1])/2;
};
function el(tag,text){const e=document.createElement(tag);e.textContent=text;return e}
function button(text,picked,fn){
 const e=el('button',text);e.setAttribute('aria-pressed',String(picked));e.onclick=fn;return e;
}
$('intro').textContent=sets.length+' 组 · '+sum(sets,r=>r.frames).toLocaleString()+' 帧 · 缺失 '+sum(sets,r=>r.missing)+' 帧　'+(s.groups?'已确认 '+s.groups+' 组，前三项仅统计已确认的组，延迟基于全部匹配峰。':'尚无人工标注，以下为算法结果。');
for(const [label,value,context] of [
 ['人工次数',s.groups?s.actual:'—',s.groups+' 组已确认'],
 ['V2.2 实时计次',s.groups?s.realtime.total:sum(sets,r=>r.realtime),score(s.realtime)],
 ['V2.1 离线复核',s.groups?s.wrist.total:sum(sets,r=>r.count),score(s.wrist)],
 ['相对离线峰的延迟',ms(s.timing.medianLagMs),'中位数 · P90 '+ms(s.timing.p90LagMs)]]){
 const wrap=el('div',''),n=el('b',value);
 wrap.append(el('small',label),n,el('small',context));$('stats').append(wrap);
}
// Focus the first sustained change in a batch, unless the link picks a group.
const linked=/^#\d+$/.test(location.hash)&&sets[Number(location.hash.slice(1))];
let current=linked||sets.find(r=>r.change.strokes)||sets[0],selected=0,topView=false;
const actions=()=>current[$('basis').value];
const isLive=()=>actions()===current.strokes;
const when=e=>e.detectedMs??e.peakMs;
const blockOf=e=>e&&current.blocks.findLast(b=>b.start<=e.peakMs);
const fits=(e,other)=>e?.start!=null&&other?.start!=null&&blockOf(e)===blockOf(other);
const at=i=>current.trace[i][0];
const cm=n=>Number.isFinite(n)?n.toFixed(1)+' cm':'—';
const nth=i=>'第 '+(i+1)+' 次';
// Keep both axes fixed while filtering the overview. A short recording
// occupies only its own columns, not the full width of a long set.
const allStrokes=sets.flatMap(r=>r.strokes);
const height=10*Math.ceil(allStrokes.reduce((max,e)=>Math.max(max,e.spanCm??0),1)/10);
const columns=sets.reduce((n,r)=>Math.max(n,r.strokes.length),1);
$('table').style.setProperty('--columns',columns);
$('scale').textContent='按实时发力顺序绘制，各组共用 0–'+height+' cm 比例尺。紫色标出持续缩幅的后段，橙色短线表示折返点不明。点组名或图形查看。';
const tableRows=sets.map(r=>{
 const row=el('tr',''),cell=el('td',''),b=button(name(r),false,()=>{select(r);$('panel').scrollIntoView({block:'start'})});
 cell.append(b);row.append(cell);
 [r.actual??'—',r.realtime,r.count,ms(median(r.matches.map(m=>m.lagMs))),
  r.matches.length+' / '+r.count,r.live,r.old,r.reps.filter(e=>e.returned).length].forEach((v,i)=>{
   const td=el('td',v);if(i>=3)td.className='extra';
   if((i===1||i===2)&&r.actual!=null&&v!==r.actual)td.classList.add('mismatch');
   row.append(td);
 });
 const graph=el('td',''),link=el('button','');
 graph.className='spark';
 const change=r.change.strokes;
 link.setAttribute('aria-label',name(r)+'，查看逐次幅度'+(change?'，从'+nth(change.split)+'起缩幅':''));
 link.onclick=b.onclick;
 r.strokes.forEach((e,i)=>{
   const bar=el('i','');
   if(e.spanCm==null)bar.className='missing';
   else bar.style.height=(100*e.spanCm/height)+'%';
   if(change&&i>=change.split&&i<=change.end)bar.classList.add('after');
   bar.title=nth(i)+'　'+cm(e.spanCm);
   link.append(bar);
 });
 if(!r.strokes.length)link.textContent='—';
 graph.append(link);row.append(graph);
 return row;
});
const filters=[['全部记录',()=>true],['计数有差异',r=>r.realtime!==r.count],
 ['持续缩幅',r=>r.change.strokes],...moves.map(m=>[m,r=>r.exercise===m])];
$('filter').replaceChildren(...filters.map(([label,test],i)=>{
 const n=sets.filter(test).length,option=new Option(label+'（'+n+' 组）',i);
 option.disabled=!n;return option;
}));
$('filter').hidden=sets.length===1;
function filterRows(){
 const valid=filters[+$('filter').value][1],rows=sets.filter(valid);
 rows.sort((a,b)=>moves.indexOf(a.exercise)-moves.indexOf(b.exercise)||a.setNo-b.setNo);
 $('table').replaceChildren(...rows.map(r=>tableRows[sets.indexOf(r)]));
 $('total').textContent='表内 '+rows.length+' 组　实时 '+sum(rows,r=>r.realtime)+' 次　离线 '+sum(rows,r=>r.count)+' 次';
 const paired=sum(rows,r=>r.matches.length);
 $('labelNote').textContent=rows.filter(r=>r.source==='confirmed').map(r=>r.exercise+'第 '+r.setNo+' 组由用户补充确认为 '+r.actual+' 次。').join('')+
   '表内发力峰配对 '+paired+' 次，只有实时检出 '+(sum(rows,r=>r.realtime)-paired)+' 次，只有离线检出 '+(sum(rows,r=>r.count)-paired)+' 次。配对只衡量两种算法的一致性。';
}
$('filter').onchange=filterRows;
filterRows();
const col=k=>getComputedStyle(document.documentElement).getPropertyValue('--'+k).trim();
function surface(id){
 const c=$(id),w=c.clientWidth,h=c.clientHeight,d=devicePixelRatio||1;
 if(c.width!==Math.floor(w*d)||c.height!==Math.floor(h*d)){c.width=w*d;c.height=h*d;}
 const ctx=c.getContext('2d');ctx.setTransform(d,0,0,d,0,0);ctx.clearRect(0,0,w,h);ctx.font='12px system-ui';ctx.lineJoin=ctx.lineCap='round';
 const line=(p,color,width=1,dash=[])=>{
   ctx.strokeStyle=col(color);ctx.lineWidth=width;ctx.setLineDash(dash);ctx.beginPath();
   p.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.stroke();ctx.setLineDash([]);
 };
 const txt=(s,x,y,align='center',color='muted')=>{ctx.fillStyle=col(color);ctx.textAlign=align;ctx.fillText(s,x,y)};
 const dot=(x,y,r,k,hollow=false)=>{
   ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fillStyle=col(hollow?'paper':k);ctx.fill();
   ctx.strokeStyle=col(k);ctx.lineWidth=2;ctx.stroke();
 };
 return {ctx,w,h,line,txt,dot};
}

let cursor=0,playing='',paused='',raf=0,lastTick=0;
const duration=()=>Math.max(1,current.durationMs??current.trace.at(-1)?.[0]??1);
function stopPlayback(pause=false){
 paused=pause?playing:'';
 playing='';cancelAnimationFrame(raf);
 $('play').textContent=paused==='all'?'继续整组':'播放整组';
 $('playOne').textContent=paused==='one'?'继续单次':'播放单次';
}
function seek(value,lock=false){
 const r=current,total=duration();
 cursor=Math.max(0,Math.min(total,value));
 $('scrub').value=Math.round(cursor);
 $('clock').textContent=sec(cursor)+' / '+sec(total)+' 秒';
 // A peak can occur well after movement begins. Track its actual window.
 if(!lock){
   const index=Math.max(0,actions().findLastIndex(e=>(e.start==null?e.peakMs:at(e.start))<=cursor));
   if(selected!==index)highlight(index);
 }
 drawPath();
 const live=r.events.map(e=>e.detectedMs),offline=r.reps.map(e=>e.peakMs);
 const count=a=>a.filter(t=>t<=cursor).length;
 const l=count(live),o=count(offline),delta=l-o;
 $('nowLive').textContent=l+' 次';$('nowOffline').textContent=o+' 次';
 $('diff').textContent=delta===0?'此刻计次相同':'此刻实时'+(delta>0?'多':'少')+Math.abs(delta)+' 次';
 const c=surface('steps'),L=30,W=c.w-14,T=19,H=c.h-26;
 const limit=Math.max(1,live.length,offline.length),X=t=>L+t/total*(W-L),Y=n=>H-(H-T)*n/limit;
 const grid=Math.max(1,Math.ceil(limit/6));
 for(let n=0;n<=limit;n+=grid){
   c.line([[L,Y(n)],[W,Y(n)]],'rule');c.txt(n,L-9,Y(n)+4,'right');
 }
 if(limit%grid&&limit%grid/grid>.45)c.txt(limit,L-9,T+4,'right');
 const dt=[250,500,1000,2000,3000,5000,10000,20000,60000,120000,300000].find(t=>total/t<(W-L)/48)||600000;
 for(let t=0;t<total;t+=dt)c.txt(t/1000+'s',X(t),H+20);
 for(const m of r.matches){
   const x=X(r.reps[m.rep].peakMs),x2=X(r.events[m.event].detectedMs);
   c.ctx.fillStyle=col('wash');c.ctx.fillRect(x,Y(m.rep+1),x2-x,Y(m.rep)-Y(m.rep+1));
 }
 function stairs(times,k,dash){
   const pts=[[L,H]];
   times.forEach((t,i)=>pts.push([X(t),Y(i)],[X(t),Y(i+1)]));
   pts.push([W,Y(times.length)]);
   c.line(pts,k,dash?1.9:2.5,dash?[5,4]:[]);
   if(times.length<38)times.forEach((t,i)=>c.dot(X(t),Y(i+1),2.4,k,dash));
 }
 stairs(live,'live',false);stairs(offline,'out',true);
 c.line([[X(cursor),7],[X(cursor),H+4]],'ink',1.3);
 c.dot(X(cursor),Y(o),5,'out',true);c.dot(X(cursor),Y(l),3,'live');
 $('steps').onclick=evt=>jump((evt.clientX-$('steps').getBoundingClientRect().left-L)/(W-L)*total);
}

function jump(t){
 stopPlayback();
 seek(t);
 if(cursor>0&&cursor<duration()){
   paused='all';
   $('play').textContent='继续整组';
 }
}
function tick(now){
 if(!playing)return;
 const one=playing==='one',limit=one?at(actions()[selected].end):duration();
 const next=Math.min(limit,cursor+(now-lastTick)*Number($('speed').value));
 lastTick=now;seek(next,one);
 if(next>=limit)stopPlayback();else raf=requestAnimationFrame(tick);
}
function play(kind){
 if(playing===kind){stopPlayback(true);return}
 const resume=paused===kind;
 stopPlayback();
 if(kind==='one'){
   const e=actions()[selected];
   if(e?.start==null)return;
   if(!resume)seek(at(e.start),true);
   $('playOne').textContent='暂停单次';
 }else{
   if(!resume)seek(0);
   $('play').textContent='暂停整组';
 }
 playing=kind;lastTick=performance.now();raf=requestAnimationFrame(tick);
}
$('play').onclick=()=>play('all');
$('playOne').onclick=()=>play('one');
$('scrub').oninput=()=>jump(+$('scrub').value);
document.addEventListener('visibilitychange',()=>{if(document.hidden&&playing)stopPlayback(true)});

function drawSignal(){
 const r=current,list=actions(),e=list[selected],tr=r.trace,b=surface('time');
 const length=tr.at(-1)?.[0]||1;
 let extent=.05;for(const v of r.blocks)for(const q of v.signal)extent=Math.max(extent,Math.abs(q));
 extent=Math.ceil(extent*10)/10;
 const L=38,H=b.h-29,W=b.w-14,T=31,mid=(T+H)/2;
 const X=t=>L+(W-L)*t/length,Y=q=>mid-q*(H-T)*.46/extent;
 if(e?.start!=null){b.ctx.fillStyle=col('hover');b.ctx.fillRect(X(tr[e.start][0]),22,X(tr[e.end][0])-X(tr[e.start][0]),H-22)}
 for(const g of [-extent,0,extent]){
   b.line([[L,Y(g)],[W,Y(g)]],'rule');b.txt(g.toFixed(1),L-7,Y(g)+4,'right');
 }
 const dt=[500,1000,2000,5000,10000,30000,60000,300000].find(v=>length/v<(W-L)/39)||600000;
 for(let t=0;t<length;t+=dt)b.txt(t/1000+'s',X(t),b.h-8);
 for(const v of r.blocks)b.line(v.signal.map((q,i)=>[X(v.start+i*20),Y(q)]),'main',1.65);
 list.forEach((q,i)=>{
   const x=X(q.peakMs),blk=r.blocks.findLast(v=>v.start<=q.peakMs);
   const y=Y(blk?.signal[Math.round((q.peakMs-blk.start)/20)]||0);
   if(i===selected)b.line([[x,20],[x,H]],'out',1.3,[3,4]);
   if(i===selected||list.length*24<W-L)b.txt(i+1,x,15,'center',i===selected?'main':'muted');
   b.dot(x,y,i===selected?5:3,q.weak?'amber':'out',q.weak);
 });
 b.txt('g',8,15,'left');
 $('time').onclick=evt=>{
   const x=evt.clientX-$('time').getBoundingClientRect().left;
   if(e)choose(list.reduce((k,v,i)=>Math.abs(x-X(v.peakMs))<Math.abs(x-X(list[k].peakMs))?i:k,0));
 };
}

let paths=[],bounds;
function project(){
 const t=current.trace,[u,v]=topView?[4,5]:[1,2];
 let left=0,right=0,low=0,high=0;
 paths=actions().map(e=>{
   if(e.start==null)return [];
   const origin=t[e.start],pts=[];
   for(let i=e.start;i<=e.end;i++){
     const x=t[i][u]-origin[u],y=t[i][v]-origin[v];
     pts.push([x,y]);
     left=Math.min(left,x);right=Math.max(right,x);
     low=Math.min(low,y);high=Math.max(high,y);
   }
   return pts;
 });
 bounds={x:(left+right)/2,y:(low+high)/2,w:Math.max(right-left,10),h:Math.max(high-low,10)};
}
function miniature(i){
 const e=actions()[i],pts=paths[i],b=bounds,scale=Math.min(30/b.w,46/b.h);
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
 svg.setAttribute('viewBox','0 0 36 52');svg.setAttribute('aria-hidden','true');
 if(!pts.length)return svg;
 const cut=e.turn-e.start;
 for(const [segment,dash] of [[pts.slice(0,cut+1),false],[pts.slice(cut),true]]){
   const line=document.createElementNS(ns,'polyline');
   line.setAttribute('points',segment.map(([x,y])=>[(18+(x-b.x)*scale).toFixed(2),(26-(y-b.y)*scale).toFixed(2)].join(',')).join(' '));
   line.setAttribute('stroke','currentColor');line.setAttribute('fill','none');
   line.setAttribute('stroke-linejoin','round');line.setAttribute('stroke-width','1.5');
   if(dash)line.setAttribute('stroke-dasharray','2 2');
   svg.append(line);
 }
 return svg;
}
function drawPath(){
 const a=surface('path'),list=actions(),e=list[selected],ref=+$('reference').value;
 if(e?.start==null){
   a.txt(e?'本次保留计次，折返点不明':'未检出可显示的动作',a.w/2,a.h/2);
   return;
 }
 const b=bounds,k=Math.min((a.w-60)/b.w,(a.h-56)/b.h);
 const X=x=>a.w/2+10+(x-b.x)*k,Y=y=>a.h/2-3-(y-b.y)*k;
 const tick=[1,2,5,10,20,50,100,200,500,1000].find(n=>n*k>=32)||Math.ceil(32/k);
 if(!(k>0))return;
 for(let x=Math.ceil(((34-a.w/2-10)/k+b.x)/tick)*tick;X(x)<a.w-9;x+=tick){
   a.line([[X(x),18],[X(x),a.h-22]],x===0?'ghost':'rule');a.txt(x,X(x),a.h-5);
 }
 for(let y=Math.ceil(((20-a.h/2-3)/k+b.y)/tick)*tick;Y(y)>18;y+=tick){
   a.line([[33,Y(y)],[a.w-6,Y(y)]],y===0?'ghost':'rule');a.txt(y,27,Y(y)+4,'right');
 }
 a.txt(topView?'水平 Y · cm':'高度 · cm',2,12,'left');a.txt(topView?'水平 X · cm':'水平 · cm',a.w-3,12,'right');
 const px=i=>paths[i].map(([x,y])=>[X(x),Y(y)]);
 if($('overlay').checked){
   a.ctx.globalAlpha=.42;
   list.forEach((w,i)=>{if(i!==selected&&i!==ref&&fits(e,w))a.line(px(i),'ghost',1.35)});
   a.ctx.globalAlpha=1;
 }
 function plot(i,color,width){
   const pts=px(i),j=list[i].turn-list[i].start;
   a.line(pts.slice(0,j+1),color,width);a.line(pts.slice(j),color,width*.76,[5,4]);
   a.dot(...pts[j],4,color);
   return pts;
 }
 if(fits(e,list[ref])&&ref!==selected)plot(ref,'ref',2.4);
 const pts=plot(selected,'out',3.2);
 a.dot(X(0),Y(0),4,'ink',true);
 // Only mark an observed frame inside this stroke. Never bridge a sensor gap.
 if(cursor>=at(e.start)&&cursor<=at(e.end)){
   let lo=e.start,hi=e.end;
   while(lo<hi){
     const mid=(lo+hi+1)>>1;
     if(at(mid)<=cursor)lo=mid;else hi=mid-1;
   }
   const p=pts[lo-e.start];
   a.dot(...p,7,'paper');a.dot(...p,5,'ink');
 }
}

function finding(list,change){
 const title=el('strong',''),note=el('p','');
 const valid=list.filter(e=>Number.isFinite(e.ratio)&&Number.isFinite(e.spanCm)).map(e=>e.spanCm);
 if(change){
   const {start,split,end,before,after}=change;
   title.append('从第 '+(split+1)+' 次起，幅度',el('b','下降约 '+Math.round((1-after/before)*100)+'%'));
   note.append('幅度中位数　',el('span','第 '+(start+1)+'–'+split+' 次 '+cm(before)),'　→　',el('span','第 '+(split+1)+'–'+(end+1)+' 次 '+cm(after)));
 }else if(valid.length){
   title.append('幅度中位数 ',el('b',cm(median(valid))));
   note.textContent='可比较 '+valid.length+' / '+list.length+' 次。'+
     (valid.length>1?'范围 '+cm(Math.min(...valid))+' 至 '+cm(Math.max(...valid))+'。':'样本较少，暂不比较前后段。');
 }else{
   title.textContent=list.length?'主行程证据不足':'未检出稳定的发力峰';
   note.textContent='可在下方检查加速度波形和采样情况。';
 }
 $('finding').replaceChildren(title,note);
}
function exceptions(){
 const box=$('exceptions'),r=current;
 box.replaceChildren();
 for(const [key,field,label] of [['strokes','event','仅实时'],['reps','rep','仅离线']]){
   const matched=new Set(r.matches.map(m=>m[field]));
   r[key].forEach((e,i)=>{
     if(matched.has(i))return;
     const b=el('button',label+' '+nth(i));
     b.onclick=()=>{
       if($('basis').value!==key){$('basis').value=key;showActions(i)}
       else choose(i);
     };
     box.append(b);
   });
 }
 if(!box.childElementCount)box.textContent=r.matches.length?'实时与离线的 '+r.matches.length+' 次发力均已配对。':'暂无可配对的发力峰。';
}
function updateReadout(){
 const r=current,list=actions(),e=list[selected],ref=+$('reference').value,other=list[ref];
 const box=$('readout');
 Array.from($('rep').children).forEach((b,k)=>{
   b.dataset.reference=String(k===ref);
   b.setAttribute('aria-pressed',String(k===selected));
 });
 if(!e){box.textContent='未检出稳定重复节奏。';return}
 const match=r.matches.find(m=>isLive()?m.event===selected:m.rep===selected);
 const live=r.events[isLive()?selected:match?.event],offline=r.reps[isLive()?match?.rep:selected];
 box.replaceChildren(el('b',nth(selected)+'　'+(e.start==null?'折返点不明':cm(e.spanCm))));
 if(fits(e,other)&&ref!==selected){
   const delta=e.spanCm-other.spanCm,span=el('span',delta===0?'与'+nth(ref)+'相同':'比'+nth(ref)+(delta>0?'多 ':'少 ')+cm(Math.abs(delta)));
   span.className='delta';box.append(span);
 }
 if(e.start!=null){
   box.append(el('span','去程 '+sec(at(e.turn)-at(e.start))+' 秒　回程 '+sec(at(e.end)-at(e.turn))+' 秒'),
     el('span',e.ratio==null?'主程证据不足':e.returned?'回程达标':'未观察到足够回程'));
 }
 const timing=el('small',(e.weak?'弱峰　':'')+(live?'实时加一 '+sec(live.detectedMs)+' 秒':'未配对到实时计次')+
  '　'+(offline?'离线峰 '+sec(offline.peakMs)+' 秒':'未配对到离线峰')+(match?'　延迟 '+ms(match.lagMs):'')+
  (e.start==null?'':'　折返 '+sec(at(e.turn))+' 秒　去程偏离 '+pct(e.ratio)));
 timing.style.flexBasis='100%';box.append(timing);
}
function highlight(i,ref=+$('reference').value){
 const list=actions(),e=list[i],old=selected;
 selected=i;
 const method=blockOf(e)?.trajectory;
 const methods={period:'B 周期约束',adaptive:'节拍自适应',fixed:'固定 0.22 Hz'};
 $('method').textContent=method?'整组解算　'+methods[method]:'暂无可用分段';
 $('focus').textContent=e?nth(i)+'　'+cm(e.spanCm):'暂无轨迹';
 $('playOne').disabled=e?.start==null;
 // Selecting the pinned repetition switches the two traces instead of
 // hiding one under an identical copy. Never compare across a gap.
 if(ref===i)ref=old;
 $('reference').replaceChildren(new Option('无对照','-1'),...list.map((v,j)=>{
   const option=new Option(nth(j)+' · '+cm(v.spanCm),String(j));
   option.disabled=j===i||!fits(e,v);
   return option;
 }));
 $('reference').value=ref!==i&&fits(e,list[ref])?String(ref):'-1';
 $('reference').disabled=!list.some((v,j)=>j!==i&&fits(e,v));
 updateReadout();
 const column=$('rep').children[i],chart=$('chart');
 if(column){
   const rect=column.getBoundingClientRect(),area=chart.getBoundingClientRect();
   if(rect.left<area.left||rect.right>area.right)chart.scrollLeft+=rect.left-area.left-(area.width-rect.width)/2;
 }
 drawSignal();
}
function choose(i,ref){
 stopPlayback();
 highlight(i,ref);
 const e=actions()[i];
 seek(e?when(e):0,true);
}
function showActions(index){
 const r=current,list=actions(),change=r.change[$('basis').value];
 const peak=list.reduce((m,e)=>Math.max(m,e.spanCm??0),1);
 const paired=new Set(r.matches.map(m=>isLive()?m.event:m.rep));
 project();
 finding(list,change);
 $('rep').replaceChildren(...list.map((e,i)=>{
   const b=button('',false,()=>choose(i)),bar=el('span',''),fill=el('i',''),n=el('span',i+1);
   bar.className='amount';n.className='number';
   if(!paired.has(i))n.classList.add('unpaired');
   if(i===change?.split)b.classList.add('split');
   fill.style.height=(100*(e.spanCm??0)/peak)+'%';
   const value=el('span',e.spanCm?.toFixed(1)??'—');
   value.dataset.round=e.spanCm==null?'—':String(Math.round(e.spanCm));
   bar.append(fill,value);
   b.append(bar,n,miniature(i));
   b.title=nth(i)+'　'+(e.start==null?'无折返点':cm(e.spanCm))+(paired.has(i)?'':'　未配对');
   b.setAttribute('aria-label',b.title);
   return b;
 }));
 const chosen=index??change?.split??0;
 const ref=change&&chosen===change.split?chosen-1:list.findIndex((v,j)=>j!==chosen&&fits(list[chosen],v));
 $('chart').scrollLeft=0;
 choose(chosen,ref);
}
$('reference').onchange=()=>{updateReadout();drawPath()};
$('overlay').onchange=drawPath;
function view(top){
 topView=top;
 $('side').setAttribute('aria-pressed',String(!top));
 $('top').setAttribute('aria-pressed',String(top));
 project();
 Array.from($('rep').children).forEach((b,i)=>b.lastChild.replaceWith(miniature(i)));
 drawPath();
}
$('side').onclick=()=>view(false);
$('top').onclick=()=>view(true);
$('basis').onchange=()=>{
 const key=isLive()?'rep':'event',other=isLive()?'event':'rep';
 const pair=current.matches.find(m=>m[key]===selected);
 showActions(pair?.[other]);
};
$('moves').replaceChildren(...moves.map(m=>new Option(m,m)));
$('moves').onchange=()=>select(sets.find(r=>r.exercise===$('moves').value));
$('moves').hidden=moves.length<2;
function select(r){
 current=r;
 $('moves').value=r.exercise;
 const rows=sets.filter(v=>v.exercise===r.exercise).sort((a,b)=>a.setNo-b.setNo);
 $('sets').replaceChildren(...rows.map(v=>button('第 '+v.setNo+' 组',v===r,()=>select(v))));
 $('sets').hidden=rows.length<2;
 $('title').textContent=r.exercise+'　/　第 '+r.setNo+' 组';
 const entries=[['实时',r.realtime+' 次'],['离线',r.count?r.count+' 次':'未检出稳定节奏'],['人工',r.actual==null?'未标注':r.actual+' 次'],['时长',sec(duration())+' 秒']];
 $('detail').replaceChildren(...entries.map(([label,value])=>{
   const x=el('span',label);x.append(el('b',value));return x;
 }));
 $('timing').textContent='本组峰值配对 '+r.matches.length+' 次　·　出数延迟中位数 '+ms(median(r.matches.map(m=>m.lagMs)))+'　·　仅实时 '+(r.realtime-r.matches.length)+' 次　·　仅离线 '+(r.count-r.matches.length)+' 次';
 const turns=r.matches.map(m=>r.events[m.event].detectedMs-r.trace[r.reps[m.rep].turn][0]);
 $('stepSummary').textContent='实线在计数器实际加一时上升。虚线标出整组结束后识别出的发力峰，浅色区显示两者的时间差。'+
   (turns.length?'本组有 '+turns.filter(t=>t<0).length+' 次在估计折返前已加一。':'')+'计次表示发力，不要求完成回程。';
 $('scrub').max=Math.ceil(duration());
 for(const opt of $('basis').options)opt.disabled=!r[opt.value].length;
 $('basis').value=r.strokes.length||!r.reps.length?'strokes':'reps';
 $('hint').textContent=r.frames+' 帧　·　'+sec(r.trace.at(-1)?.[0]||0)+' 秒　·　缺失 '+r.missing+' 帧　·　剔除 '+r.dropped+' 帧全零加速度　·　抑制 '+sum(r.blocks,b=>b.spikes)+' 处孤立姿态跳变'+(r.coarse.length?'　·　陀螺仪 '+r.coarse.join('/')+' 轴疑似量化异常':'');
 tableRows.forEach((row,i)=>{row.classList.toggle('active',sets[i]===r);row.querySelector('button').setAttribute('aria-pressed',String(sets[i]===r))});

 $('stepSummary').textContent+=' 离线分段下回程达标 '+r.reps.filter(e=>e.returned).length+' 次，偏离度中位数 '+pct(r.ratio)+'。';
 exceptions();
 showActions();
}
if(sets[0].stress){
 $('robust').hidden=false;
 const tests={shorter:'时长缩短 15%',longer:'时长拉长 15%',loss:'每 25 帧删 1 帧',late:'晚开始 0.4 秒',early:'早结束 0.4 秒',trim800:'早结束 0.8 秒'};
 for(const [k,label] of Object.entries(tests)){
   const box=el('div','');
   box.append(el('b',label),el('span','实时 '+sets.filter(r=>r.liveStress[k]===r.realtime).length+'/'+sets.length,'live'),
     el('span','　离线 '+sets.filter(r=>r.stress[k]===r.count).length+'/'+sets.length,'offline'));
   $('stress').append(box);
 }
 const changed=sets.filter(r=>r.liveStress.trim800!==r.realtime);
 $('cutNote').textContent='提前 0.8 秒结束后，实时共 '+sum(sets,r=>r.liveStress.trim800)+' 次，离线共 '+sum(sets,r=>r.stress.trim800)+' 次。'+
   (changed.length?'实时计次变化的组为 '+changed.map(r=>r.exercise+r.setNo).join('、')+'。':'')+'裁剪可能删掉真实动作，以上只比较同一组的变化。';
}
select(current);

function redraw(){drawSignal();seek(cursor,true)}
new ResizeObserver(redraw).observe($('panel'));
matchMedia('(prefers-color-scheme:dark)').addEventListener('change',redraw);
