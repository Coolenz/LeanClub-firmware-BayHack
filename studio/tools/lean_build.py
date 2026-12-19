"""Assemble an offline LeanClub Lab viewer from the current transport and UI."""
from pathlib import Path
import re,base64
root=Path(__file__).resolve().parents[1]
web=root/'web'
def read(name):return (web/name).read_text(encoding='utf-8')
def replace(s,old,new):
    if s.count(old)!=1:raise RuntimeError('Changed upstream hook / '+old)
    return s.replace(old,new)
page=read('index.html').replace('MotionLab 九轴运动工作台','LeanClub Lab').replace('>MotionLab<','>LeanClub Lab<').replace('九轴运动工作台','三维运动工作台')
page=page.replace('<button data-view="top">','<button data-view="main">主平面</button><button data-view="top">').replace('>侧视<','>侧向<')
page=replace(page,'<div class="right hint">','''<label class="row"><input type="checkbox" id="trail">3 秒拖尾</label>
<select id="mount" aria-label="安装位置"><option value="equipment">器材</option><option value="body">手腕 / 小臂</option></select>
<button id="orient" class="plain">重新定向</button><button id="clearPath" class="plain">清空轨迹</button>
<div class="right hint">''')
page=replace(page,'<h2>九轴数据</h2>','<h2>同步投影</h2><button id="signals" class="plain">九轴数据</button>')
page=replace(page,'<div id="attitude"></div>\n      <div id="graphs"></div>','''<div id="planes">
<div><h3>主运动平面 <small>X–Z</small></h3><canvas id="xz"></canvas></div>
<div><h3>侧向运动 <small>Y–Z</small></h3><canvas id="yz"></canvas></div></div>
<div id="raw" hidden><div id="attitude"></div><div id="graphs"></div></div>''')
page=page.replace('<button id="load"','<select id="algorithm" aria-label="轨迹解算方式"><option value="offline">V4 双向重建</option><option value="module">V4 模块姿态</option><option value="stream">V3 实时积分</option></select><button id="solve" class="plain">重新解算</button><button id="load"')
page=page.replace('<button id="csvOut">','<button id="solution">解算 JSON</button><button id="csvOut">')
page=replace(page,'<option value="offline">V4 双向重建</option>','<option value="offline">V4 双向重建</option><option value="adaptive">V5 自适应</option><option value="curl">V6 弯举侧视</option>')
page=replace(page,'<button id="load"','<button id="heightReview" class="plain" title="使用当前 V5 或 V6 结果，其他模式按 V5 分析">高度对比</button><button id="load"')
page=replace(page,'<dialog id="modal">',read('height-panel.html')+'\n<dialog id="modal">')
page=page.replace('JSON 可重新导入回放，CSV 用于表格和数据分析。','记录 JSON 保留原始传感器帧和兼容位移。解算 JSON 独立保存重力参考来源、姿态和轨迹。')
page=page.replace('首帧即可开始记录','器材模式跟踪固定点，人体模式跟踪佩戴点。传感器可倾斜安装，请避免滑动。X 为本组水平主方向，Y 为侧向，Z 为竖直方向。首帧即可开始记录')
page=page.replace('示例 · 空间曲线','模拟卧推')
css=read('style.css')+"""
#planes,#raw{flex:1;min-height:0;display:flex;flex-direction:column}
#planes>div{flex:1;position:relative;min-height:174px}
#planes>div+div{border-top:1px solid var(--line)}
#planes canvas{position:absolute;inset:34px 0 8px;width:100%;height:calc(100% - 42px);background:#f9fbfe;border-radius:8px}
#planes h3{margin:8px 0;font-size:14px}#planes small{color:#607490;margin-left:6px;font-weight:400}
#signals{color:var(--blue);font-size:13px}.readout.panel{display:flex;flex-direction:column}
#raw #graphs{display:flex;flex-direction:column;flex:1}
.foot{flex-wrap:wrap;gap:6px;height:auto;min-height:56px;padding-block:7px;font-size:13px}
.foot button.plain{font-size:13px;padding:0 4px}.foot select{font-size:13px}
#trail{accent-color:#295ff5}.foot .hint{display:none}
#exporter .row{flex-wrap:wrap}
#stage:after{content:'早                        晚';white-space:pre;position:absolute;bottom:14px;left:20px;background:linear-gradient(90deg,#0dc7b8,#244cfa) center/74% 4px no-repeat;font-size:11px;color:#536781;pointer-events:none}
@media(max-width:900px){#planes{flex-direction:row;gap:12px}#planes>div+div{border:0}.commands{flex-wrap:wrap}.readout .datahead{min-height:48px}.foot{justify-content:center}.scenehead{flex-wrap:wrap;height:auto;min-height:64px}}
@media(max-width:570px){.scenehead h1{font-size:14px}.scenehead .tag{font-size:10px}.scenehead{padding:5px 9px;gap:4px}.switch button{font-size:12px}.commands{padding:6px;gap:3px}.commands .files{margin-left:auto}#solve{font-size:12px}#stage{min-height:275px}.foot{gap:3px}.brand{font-size:19px}}
"""
css+=read('height-panel.css')+read('lifts.css')
page=page.replace('三维运动工作台','重复升降监看').replace('<h1>运动轨迹</h1>','<h1>升降轨迹</h1>')
page=replace(page,'<h2>同步投影</h2>', '<h2 id="liftTitle">升降监看</h2><button id="projection" class="plain">投影</button>')
page=replace(page,'<div id="planes">',read('lifts.html')+'<div id="planes" hidden>')
page=replace(page,'<div class="tools">','''<button id="focusLift" hidden aria-label="返回全部轨迹"></button>
        <div id="liftHud"></div>
        <div class="liftLegend" id="liftLegend"><span>上升</span><span>下降</span><span>当前位置</span></div>
        <div class="tools">''')
page=replace(page,'<h3>位移轨迹</h3>','''<h3>重复升降</h3>
    <p>从一个端点开始记录。先升后降或先降后升均可。首程达到最小行程，回程达到首程的 70%，每程至少 0.22 秒，计 1 次。丢帧超过 100 毫秒会放弃未完成的动作。高度图的绿点标记折返，橙点标记当前采样。</p>
    <p>实时监看会检查回程减速。停止记录后按整组数据重建，次数和高度可能修正。回放按当前进度显示次数，点击序号查看单次轨迹。行程是传感器的估计竖直位移，不能用来判定动作是否达标。</p>
    <h3>弯举侧视</h3>
    <p>连续做几次弯举，停止后选择「V6 弯举侧视」并点击「重新解算」。主平面将沿重复的弧线方向显示，点击序号查看单次动作。至少两次轨迹弯曲方向一致才做有限的水平漂移校正。切回 V5 可检查真实前移是否被削弱。</p>
    <p>V5 和 V6 检查陀螺仪量化异常。出现警告时请核对模块姿态和传感器原始读数。录制中仍为实时预览。</p>
    <h3>位移轨迹</h3>''')
app=read('app.js').replace('new Scene(','new LabScene(').replace('new Motion.Tracker()','new LeanSolver.Tracker()').replace("name:'示例 · 空间曲线'","name:'模拟卧推'").replace('frames:Motion.demo()','frames:benchDemo()')
app=app.replace("'MotionLab '+info.version","'LeanClub Lab '+info.version").replace("a.download='MotionLab-'","a.download='LeanClub-Lab-'")
app=replace(app,'clip=other;isLive=',"""scene.clearAt=-1;scene.manual=null;$('clearPath').textContent='清空轨迹';
  if(other.mount)$('mount').value=other.mount;
  clip=other;isLive=""")
app=app.replace('function goLive(){','function goLive(){scene.manual=null;scene.clearAt=-1;')
app=app.replace("function goLive(){scene.manual=null;", "function goLive(){$('clearPath').textContent='清空轨迹';scene.manual=null;")
app=app.replace("format:'MotionLab-1',...clip,frames:raw","format:'MotionLab-1',...clip,frames:raw,mount:clip.mount||$('mount').value")
app=replace(app,'const ready=!!link?.info;',"""$('heightReview').disabled=$('algorithm').disabled=$('solve').disabled=recording||isLive;
  $('mount').disabled=recording;
  const ready=!!link?.info;""")
app=app.replace('frames:Motion.validate(data)','mount:data.mount==="body"?"body":"equipment",frames:Motion.validate(data)')
app=replace(app,'function save(ext){',"""function save(ext){
  const raw=clip.frames.map(({qFusion,linearAcc,velocity,plane,quality,...f})=>f);""")
app=app.replace("format:'MotionLab-1',...clip","format:'MotionLab-1',...clip,frames:raw")
app=app.replace('simulated:!link,frames:take',"simulated:!link,mount:$('mount').value,angle:scene.angle,frames:take")
app=replace(app,'recording=true;playing=',"""scene.manual=null;scene.clearAt=-1;$('clearPath').textContent='清空轨迹';
  if(link){tracker.window=[];tracker.angle=null;tracker.check=0}
  recording=true;playing=""")
app=replace(app,'scene.draw(frames,idx,mode);',"""scene.angle=scene.manual??((recording||isLive)?tracker.angle:clip.angle)??0;
  scene.draw(frames,idx,mode);""")
app=app.replace("mode==='p'?f.p:Motion.rotate(f.q,[1,0,0])","LeanSolver.project(mode==='p'?f.p:Motion.rotate(labAttitude(f),[1,0,0]),scene.angle)")
app=replace(app,'controls();requestAnimationFrame(tick);','installLab();controls();requestAnimationFrame(tick);')
app=replace(app,'cursor=14400','cursor=demo.frames.at(-1).t')
app=replace(app,"simulated:!link,mount:", "simulated:!link,liftMinCm:lifts.options().minCm,mount:")
app=replace(app,'frames:Motion.validate(data)','liftMinCm:data.liftMinCm,frames:Motion.validate(data)')
app=replace(app,'...clip,frames:raw','...clip,liftMinCm:lifts.options().minCm,frames:raw')
app=replace(app,'clip=other;isLive=', 'clip=lifts.open(other);isLive=')
app=replace(app,"scene.set('3d'); controls();","scene.set(clip.solverParams?.curl?.reliable?'main':'3d'); controls();")
app=replace(app,'liveFrames.push(f);','lifts.receive(liveFrames,f);liveFrames.push(f);')
app=replace(app,'scene.draw(frames,idx,mode);','''const shown=lifts.update(frames,idx);
  scene.draw(shown.frames,shown.index,mode);
  const marker=shown.frames[shown.index];''')
app=replace(app,"$('coords').innerHTML=f?axes(LeanSolver.project(mode==='p'?f.p:Motion.rotate(labAttitude(f)", "$('coords').innerHTML=marker?axes(LeanSolver.project(mode==='p'?marker.p:Motion.rotate(labAttitude(marker)")
app=app.replace('位移为短时相对估算，存在积分漂移。查看转动时可切换到朝向轨迹。', '实时计次为估计值，结束记录后会整组重建。相对位移可能漂移。')
page=page.replace('<link rel="stylesheet" href="style.css">','<style>'+css+'</style>').replace('"mark.svg"','"data:image/svg+xml;base64,'+base64.b64encode((web/'mark.svg').read_bytes()).decode()+'"')
scripts=[read(n) for n in ['motion.js','wire.js','visual.js','vendor/fusion-wasm.js','solver.js','reconstruct.js','adaptive.js','height.js','vendor/three.js','repetitions.js','curl.js','lifts.js','lab.js','height-panel.js']]+[app]
page=re.sub(r'<script src="motion.js".*?</script>\s*</body>',lambda m:'\n'.join('<script>'+s.replace('</script','<\\/script')+'</script>' for s in scripts)+'\n</body>',page,flags=re.S)
licenses=read('vendor/fusion/LICENSE.md')+'\n'+read('vendor/THREE-LICENSE.txt')
page=page.replace('</head>','<!--'+licenses+'--></head>')
dst=root/'LeanClub Lab.html'
dst.write_text(page,encoding='utf8')
