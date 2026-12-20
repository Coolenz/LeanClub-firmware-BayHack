const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {Worker}=require('node:worker_threads');
const Motion = require('../web/motion');
const motionLab = require('./motion_lab');
const experience = require('./showcase');
const {Counter} = require('../web/wrist_live');
const exercises = Object.values(require('../web/wrist_moves')).flat();
const assets = ['capture.html','wrist_moves.js','capture.js','mark.svg','motion.js','wrist_live.js','wire.js'];

function analyzeInWorker(script,workerData){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(require.resolve(script),{workerData});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(Error('分析未完成')));
  });
}

function server(root = path.join(__dirname,'../recordings/wrist')) {
  fs.mkdirSync(root,{recursive:true});
  const index=require('./wrist_db')(root);
  const records = new Map();
  let reviewing=false;
  for (const dir of fs.readdirSync(root)) {
    const file = path.join(root,dir,'meta.json');
    if (!fs.existsSync(file)) continue;
    const meta = JSON.parse(fs.readFileSync(file,'utf8'));
    records.set(meta.id,{dir,meta});
    index.sync({dir,meta});
  }
  function save(entry) {
    const file = path.join(root,entry.dir,'meta.json');
    fs.writeFileSync(file+'.tmp',JSON.stringify(entry.meta,null,2),{flush:true});
    fs.renameSync(file+'.tmp',file);
  }
  function append({id,exercise,wrist,transport,version,note,offset,lines,end,rejected}) {
    if (!/^[a-f0-9-]{36}$/.test(id) || !Array.isArray(lines) || lines.length>500 ||
        !Number.isSafeInteger(offset) || offset<0 || !['','saved','lost'].includes(end) ||
        !Number.isSafeInteger(rejected) || rejected<0) throw Error('请求格式错误');
    let entry = records.get(id);
    if (entry && offset+lines.length===entry.meta.frames && (lines.length || entry.meta.end===end))
    {
      if(entry.meta.end) index.sync(entry);
      return entry.meta;
    }
    if (offset!==(entry?.meta.frames||0) || entry?.meta.end) throw Error('写入位置不一致');
    const rows = lines.map(line=>{
      if(typeof line!=='string'||!/^M2 [A-Za-z0-9+/]{64}$/.test(line)) throw Error('需要 V2 原始帧');
      const data=line.slice(3), f=Motion.decode(data);
      if(!f) throw Error('帧校验失败');
      const b=Buffer.from(data,'base64');
      return [f.us,f.seq,f.hz,...Array.from({length:9},(_,i)=>b.readInt16LE(14+i*2))];
    });
    if (!entry) {
      const placements=exercise==='引体向上'?['左大臂','右大臂']:['左腕','右腕'];
      if(!rows.length || !exercises.includes(exercise) || !placements.includes(wrist) ||
        !['usb','ble'].includes(transport) || typeof note!=='string'||note.length>150 ||
        typeof version!=='string'||version.length>80) throw Error('请检查分组信息');
      const started=new Date().toISOString();
      const set=1+Math.max(0,...Array.from(records.values(),r=>r.meta.exercise===exercise?r.meta.set:0));
      const dir=exercise+'-'+String(set).padStart(2,'0')+'-'+id.slice(0,8);
      fs.mkdirSync(path.join(root,dir));
      entry={dir,meta:{targetReps:8,actualReps:null,id,exercise,set,wrist,transport,version,note,started,frames:0,firstUs:rows[0][0],missing:0,gaps:0,irregular:0}};
      save(entry);
      records.set(id,entry);
    }
    const m={...entry.meta,rejected,end};
    for(const [us,seq,hz] of rows) {
      if(m.frames){
        const step=(seq-m.lastSeq)>>>0;
        if(!step || step>=2**31 || us<=m.lastUs) m.irregular++;
        else m.missing+=step-1;
        if(us-m.lastUs>1500000/Math.min(hz,m.lastHz)) m.gaps++;
      }
      Object.assign(m,{lastSeq:seq,lastUs:us,lastHz:hz,frames:m.frames+1});
    }
    if(rows.length){
      // Retry a partial disk write from the last committed byte.
      for(const [name,key,data] of [
        ['frames.txt','rawBytes',lines.join('\n')+'\n'],
        ['raw.csv','csvBytes',(offset?'':'t_us,seq,hz,ax,ay,az,gx,gy,gz,mx,my,mz\n')+rows.map(r=>r.join(',')).join('\n')+'\n']
      ]){
        const file=path.join(root,entry.dir,name);
        if(fs.existsSync(file)) fs.truncateSync(file,m[key]||0);
        fs.appendFileSync(file,data,{flush:true});
        m[key]=(m[key]||0)+data.length;
      }
    }
    save({...entry,meta:m});
    entry.meta=m;
    if(end) index.sync(entry);
    return m;
  }
  return http.createServer(async(req,res)=>{
    const host='127.0.0.1:'+req.socket.localPort;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Frame-Options','DENY');
    if(req.headers.host!==host || (req.headers.origin && req.headers.origin!=='http://'+host) ||
      req.headers['sec-fetch-site']==='cross-site') return res.writeHead(403).end();
    const name=req.url==='/'?'capture.html':req.url.slice(1);
    try{
      if(req.method==='GET' && experience.serve(res,name)) return;
      if(req.method==='POST' && name==='usb-stream' && req.headers['content-type']==='application/json'
          && req.headers.origin==='http://'+host) return await require('./local_usb')(req,res);
      const setPath=/^(trajectory|raw-set)\/([0-9a-f-]{36})$/.exec(name);
      if(req.method==='GET' && setPath){
        const entry=records.get(setPath[2]);
        if(!entry?.meta.end) return res.writeHead(404).end();
        const file=path.join(root,entry.dir,'frames.txt');
        if(setPath[1]==='raw-set'){
          res.setHeader('Content-Type','text/plain');
          res.setHeader('Content-Disposition','attachment; filename="motion-'+entry.meta.id+'.txt"');
          return res.end(fs.readFileSync(file));
        }
        res.setHeader('Content-Type','application/json;charset=utf-8');
        if(entry.meta.end!=='saved')throw Error('录制中断，已保留原始帧，不做完整组分析');
        if(reviewing)return res.writeHead(429).end(JSON.stringify({error:'正在处理上一组，请稍后重试'}));
        reviewing=true;
        try{
          const analysis=await require('./set_analysis')(file,entry.meta.exercise);
          const counter=new Counter(),signal=[];
          for(const line of fs.readFileSync(file,'utf8').trim().split(/\r?\n/)){
            const frame=Motion.decode(line.slice(3));
            if(!frame)continue;
            counter.push(frame);
            signal.push([(frame.us-entry.meta.firstUs)/1e6,...frame.a]);
          }
          return res.end(JSON.stringify({analysis,signal,events:counter.events,meta:entry.meta}));
        }finally{reviewing=false}
      }
        if(req.method==='GET' && motionLab(req,res,name,path.join(root,'../motion_lab'))) return;
        if(req.method==='GET' && assets.includes(name)){
        res.setHeader('Content-Type',name.endsWith('.html')?'text/html;charset=utf-8':name.endsWith('.svg')?'image/svg+xml':'text/javascript;charset=utf-8');
        return res.end(fs.readFileSync(path.join(__dirname,'../web',name)));
      }
      res.setHeader('Content-Type','application/json');
      if(req.method==='GET' && name==='history')
        return res.end(JSON.stringify(Array.from(records.values(),r=>r.meta).sort((a,b)=>b.started.localeCompare(a.started))));
      if(req.method==='GET' && (name.startsWith('review/')||name.startsWith('offline/'))){
        const entry=records.get(name.slice(name.indexOf('/')+1));
        if(entry?.meta.end!=='saved')return res.writeHead(404).end();
        const file=path.join(root,entry.dir,'frames.txt');
        // Saving a set may finish while another report is open. Run the
        // automatic count independently of the interactive report worker.
        if(name.startsWith('offline/')){
          const result=await analyzeInWorker('./wrist_offline',{file});
          return res.end(JSON.stringify(result));
        }
        if(reviewing)return res.writeHead(429).end(JSON.stringify({error:'上一组仍在分析，请稍后重试'}));
        reviewing=true;
        try{
          const page=await analyzeInWorker('./wrist_eval',{file,meta:entry.meta});
          res.setHeader('Content-Type','text/html;charset=utf-8');
          return res.end(page);
        }finally{reviewing=false}
      }
      if(req.method==='POST' && ['batch','count'].includes(name) && req.headers['content-type']==='application/json'){
        let body='';
        req.setEncoding('utf8');
        for await(const chunk of req) {
          body+=chunk;
          if(body.length>50000) return res.writeHead(413).end();
        }
        const data=JSON.parse(body);
        if(name==='count'){
          const entry=records.get(data.id);
          if(entry?.meta.end!=='saved'||!Number.isInteger(data.count)||data.count<0||data.count>100)
            throw Error('请输入 0 到 100 的实际次数');
          const updated={dir:entry.dir,meta:{...entry.meta,actualReps:data.count}};
          index.sync(updated);
          try{save(updated)}catch(e){index.sync(entry);throw e}
          records.set(data.id,updated);
          return res.end(JSON.stringify(updated.meta));
        }
        return res.end(JSON.stringify(append(data)));
      }
      res.writeHead(404).end();
    }catch(e){res.writeHead(400).end(JSON.stringify({error:e.message}))}
  }).on('close',index.close);
}
module.exports=server;
if(require.main===module) server().listen(8767,'127.0.0.1',()=>{
  const url='http://127.0.0.1:8767/';
  console.log('MotionLab '+url);
  if(process.argv.includes('--open')) require('node:child_process').execFile('explorer.exe',[url]);
});
