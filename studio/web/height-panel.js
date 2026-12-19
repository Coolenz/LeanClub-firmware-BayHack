// UI is scoped to a single offline dialog. A pinned reference lasts for this tab only.
function installHeightReview(){
 const id=s=>document.getElementById('vh'+s),dialog=$('heightDialog'),phaseButtons=id('Phase').querySelectorAll('button');
 let source,result,profile,pin,delta,phase='all',mount,name,anchor=null;
 const notes={range:'请选择从早到晚的有效时间范围。',short:'选区太短，请选至少 0.4 秒和 15 帧。',
  gap:'这个区间包含采样断点，请在断点同一侧选取。',invalid:'位置数据无效。',
  height:'有效升降不足 8 cm，暂不按高度分析。',direction:'水平跨度不足 3 cm，无法可靠区分主方向与侧向。仅显示速度。',
  scatter:'顶部或底部的水平位置较分散，方向不稳定。仅显示速度。',
   axis:'两组轨迹的观察方向依据不同，请重新选择参考。',mount:'参考与当前记录的安装位置不同，请统一选用器材或人体模式。'};
 const fmt=(v,k=100,u=' cm',sign=false)=>Number.isFinite(v)?(sign&&v>0?'+':'')+(v*k).toFixed(k===1?2:1)+u:'—';
 const text=(x,y,s,align='middle')=>'<text x="'+x+'" y="'+y+'" fill="#586b86" font-size="11" font-weight="400" text-anchor="'+align+'">'+s+'</text>';
 const line=(x,y,u,v,color='#e4eaf2',width=1)=>'<path d="M'+x+' '+y+'L'+u+' '+v+'" stroke="'+color+'" stroke-width="'+width+'"/>';
 const path=(d,c,w=2,dash='')=>'<path d="'+d+'" stroke="'+c+'" stroke-width="'+w+'" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="'+dash+'"/>';
 const sec=t=>+(t/1000).toFixed(6);
 const timeline=()=>result.frames.at(-1).t;
 function selectAll(){id('Start').value=0;id('End').value=sec(timeline())}
 function inputTime(k){return Math.round(id(k).valueAsNumber*1e6)/1000}
 function wave(){
   const f=result.frames,svg=id('Wave'),w=svg.clientWidth,h=svg.clientHeight,d=timeline()||1;
   if(!w)return;
   svg.setAttribute('viewBox','0 0 '+w+' '+h);
   const step=Math.max(1,Math.ceil(f.length/(2*w)));
   let max=-Infinity,min=Infinity;
   for(const row of f){max=Math.max(max,row.p[2]);min=Math.min(min,row.p[2])}
   const X=t=>t*(w-2)/d+1,Y=z=>h-21-(h-31)*(z-min)/(max-min||1);
   let marks='',curve='',broken=true;
   for(let i=0;i<f.length;i++){
     const row=f[i];
     if(row.quality.cut){broken=true;marks+=line(X(row.t),0,X(row.t),h-18,'#d44755',2)}
     if(i%step&&i!==f.length-1)continue;
     curve+=(broken?'M':'L')+X(row.t).toFixed(1)+' '+Y(row.p[2]).toFixed(1);
     broken=false;
   }
   let s=path(curve,'#8b9bb5',1.35);
   const a=X(inputTime('Start')),b=X(inputTime('End'));
   if(b>a&&a>=0&&b<=w){
     const box='<rect x="'+a+'" y="0" width="'+(b-a)+'" height="'+(h-17)+'"';
     s+=box+' fill="#e6efff" opacity=".68"/><clipPath id="vhClip">'+box+'/></clipPath><g clip-path="url(#vhClip)">'+path(curve,'#295ff5',1.8)+'</g>';
     s+=line(a,0,a,h-17,'#295ff5',2)+line(b,0,b,h-17,'#295ff5',2);
   }
   for(let j=0;j<=4;j++)s+=text(6+(w-12)*j/4,h-4,(d*j/4000).toFixed(1)+'s',!j?'start':j===4?'end':'middle');
   svg.innerHTML=s+marks;
 }
 function chart(key,title,ticks,ref,change){
   const area=document.createElement('div');id('Plots').append(area);
   const k=key==='speed'?1:100,u=k===1?' m/s':' cm';
   const i=Number(id('Level').value)/5;
   let html='<h3>'+title+'<span>'+fmt(ticks[i][key],k,u)+'</span></h3><svg role="img" aria-label="'+title+'随高度变化"></svg>';
   if(ref)html+='<small>参考 '+fmt(ref[i][key],k,u)+'　差 '+fmt(change[i][key],k,u,true)+'</small>';
   area.innerHTML=html;
   const svg=area.querySelector('svg');
   svg.onclick=e=>{
     const y=e.clientY-svg.getBoundingClientRect().top;
     id('Level').value=5*Math.min(20,Math.max(0,Math.round((1-(y-14)/(svg.clientHeight-40))*20)));
     draw();
   };
   return ()=>{
    const w=svg.clientWidth,h=svg.clientHeight;
    if(!w||!h)return;
    svg.setAttribute('viewBox','0 0 '+w+' '+h);
    const values=[...ticks,...(ref||[])].map(x=>x[key]).filter(Number.isFinite).map(v=>v*k);
    if(!values.length){svg.innerHTML=text(w/2,h/2,'无有效采样');return}
    const range=Math.max(...values.map(Math.abs),k===1?.05:1);
    const grid=k===1?Math.max(.1,Math.ceil(range*10)/10):Math.ceil(range);
    const lo=key==='y'?-grid:Math.min(0,Math.floor(Math.min(...values))),hi=key==='y'?grid:Math.max(1*k/100,grid);
    const X=v=>40+(w-54)*(v-lo)/(hi-lo),Y=h0=>14+(1-h0)*(h-40);
    let s='';
    for(let n=0;n<=4;n++)s+=line(38,Y(n/4),w-12,Y(n/4))+text(32,Y(n/4)+4,25*n+'%','end');
    for(let n=0;n<=2;n++){
      const x=lo+(hi-lo)*n/2;
      s+=line(X(x),14,X(x),h-26)+text(X(x),h-8,+x.toFixed(k===1?2:1));
    }
    if(lo<0)s+=line(X(0),14,X(0),h-26,'#b4c1d2');
    s+=line(36,Y(i/20),w-8,Y(i/20),'#a4baf8');
    for(const [rows,color,dash] of [[ref,'#00856c','5 4'],[ticks,'#245ee6','']]){
     if(!rows)continue;
     let d='',pen=false;
     for(const row of rows){
       if(!Number.isFinite(row[key])){pen=false;continue}
       d+=(pen?'L':'M')+X(row[key]*k).toFixed(2)+' '+Y(row.h);
       pen=true;
     }
     s+=path(d,color,2.35,dash);
     if(Number.isFinite(rows[i][key]))s+='<circle cx="'+X(rows[i][key]*k)+'" cy="'+Y(i/20)+'" r="4.5" fill="'+color+'" stroke="white" stroke-width="1.6"/>';
    }
    svg.innerHTML=s;
   };
 }
 function draw(){
   wave();
   const p=profile,ref=delta?.valid?pin.height.curves[phase]:null,selected=p.curves?.[phase];
   id('Value').textContent=id('Level').value+'%';
   id('Pin').disabled=!p.valid;id('Download').disabled=!p.valid;
   id('Clear').hidden=!pin;id('Legend').hidden=!ref;
   id('Reference').textContent=pin?'参考 · '+pin.name+'　'+sec(pin.height.startMs)+'–'+sec(pin.height.endMs)+' s':'参考只在本页保留';
   id('Reference').title=id('Reference').textContent;
   const msg=[notes[p.reason],notes[delta?.reason],delta?.reason==='version'?'算法不同，请用同一版本重新设置参考。':'',selected&&!selected.count?'当前方向没有有效采样。':''].filter(Boolean).join(' ');
   id('Warn').textContent=msg;id('Warn').hidden=!msg;
   id('Plots').replaceChildren();id('Stats').replaceChildren();
   const blocks=result.params.blocks.filter(b=>b.startMs<=p.endMs&&b.endMs>=p.startMs);
   const b=blocks[0];
   id('Method').textContent=blocks.length!==1?'分段处理':b.period?'节奏约 '+b.period.toFixed(1)+' 秒　水平 '+b.xyHz.toFixed(3)+' Hz　竖直 '+b.zHz.toFixed(3)+' Hz'+(b.edgeZ?'　两端修正':''):
    ({endVelocity:'短行程 · 端点速度约束',belowNoise:'低于运动门限',insufficient:'数据不足'})[b.reason]||'节奏不可靠 · 沿用 V4';
   id('Level').disabled=!p.valid;
   if(!p.valid){id('Info').textContent='选择一段包含完整升降的连续记录。';return}
   const stats=[['竖直行程',fmt(p.range)],['高低点水平差',fmt(p.span)],['中段侧偏',fmt(selected.bend)]];
   if(ref)stats.push(['侧偏差',fmt(delta.curves[phase].bend,100,' cm',true)]);
   if(Number.isFinite(p.tiltP90))stats.push(['倾角分歧 P90',fmt(p.tiltP90,1,'°')]);
   id('Stats').innerHTML=stats.map(([title,v])=>'<span>'+title+'<strong>'+v+'</strong></span>').join('');
   const types=p.angle===null?[['speed','速度 · m/s']]:[['x','主方向 · cm'],['y','侧向 · cm'],['speed','速度 · m/s']];
   const render=types.map(([k,title])=>chart(k,title,selected.bins,ref?.bins,delta?.curves?.[phase].bins));
   render.forEach(f=>f());
   const direction=p.axisSource==='curl'?'主方向取整组弯举向外凸出的方向。':'主方向从低位指向高位。';
   id('Info').textContent='高度按选区的 5%–95% 分位归一化。'+direction+'侧向与其垂直。中段侧偏取 40%–60% 高度的中位数。倾角分歧表示模块与 Fusion 的差异。'+(ref?' 差值为当前减参考。':'');
 }
 function update(){
   profile=LeanHeight.profile(result.frames,{startMs:inputTime('Start'),endMs:inputTime('End'),mount,curlAngle:result.params.curl?.angle});
   delta=pin&&pin.revision!==result.params.revision?{valid:false,reason:'version'}:LeanHeight.compare(profile,pin?.height);draw();
 }
 $('heightReview').onclick=()=>{
   if(isLive||recording||!clip.frames.length)return;
   playing=false;controls();
   try{
     if(source!==clip){
       result=[5,6].includes(clip.solverParams?.revision)&&clip.frames[0].qFusion?
        {frames:clip.frames,params:clip.solverParams}:LeanAdaptive.solve(clip.frames);
       id('Version').textContent='V'+result.params.revision+' 离线分析';
       source=clip;selectAll();
     }
     const chosen=lifts.selection();
     if(chosen){
       id('Start').value=sec(chosen.startMs);id('End').value=sec(chosen.endMs);
     }
     name=clip.name;mount=clip.mount||$('mount').value;
     id('Name').textContent=name+' · '+(mount==='body'?'手腕 / 小臂':'器材');
     dialog.showModal();update();
   }catch(e){dialog.close();toast(e.message)}
 };
 $('heightClose').onclick=()=>dialog.close();
 id('Full').onclick=()=>{selectAll();update()};
 id('Start').onchange=id('End').onchange=update;
 id('Level').oninput=draw;
 for(const btn of phaseButtons)btn.onclick=()=>{
   phase=btn.dataset.part;
   for(const el of phaseButtons){el.classList.toggle('selected',el===btn);el.setAttribute('aria-pressed',el===btn)}
   draw();
 };
 const waveTime=e=>Math.round(timeline()*Math.max(0,Math.min(1,(e.clientX-id('Wave').getBoundingClientRect().left)/id('Wave').clientWidth)));
 id('Wave').onpointerdown=e=>{
   if(e.button!==0)return;
   anchor=waveTime(e);id('Wave').setPointerCapture(e.pointerId);
 };
 id('Wave').onpointermove=e=>{
   if(anchor===null)return;
   const t=waveTime(e);
   id('Start').value=sec(Math.min(anchor,t));id('End').value=sec(Math.min(timeline(),Math.max(anchor,t)));wave();
 };
 id('Wave').onpointercancel=id('Wave').onpointerup=()=>{anchor=null;update()};
 id('Pin').onclick=()=>{pin={name,height:profile,revision:result.params.revision};update()};
 id('Clear').onclick=()=>{pin=null;update()};
 id('Download').onclick=()=>{
   const doc={format:'LeanClub-Height-1',name,params:result.params,height:profile,reference:pin,delta};
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(doc)],{type:'application/json'}));
   a.download='LeanClub-Lab-height-'+Date.now()+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);
 };
 window.addEventListener('resize',()=>{if(dialog.open)draw()});
}
