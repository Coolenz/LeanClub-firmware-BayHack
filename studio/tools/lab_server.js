'use strict';
// One USB reader and one estimator per session. No commands from HTTP reach USB.
const http=require('node:http'), fs=require('node:fs'), path=require('node:path');
const {spawn}=require('node:child_process'), {createInterface}=require('node:readline');
const {randomUUID}=require('node:crypto');
const Motion=require('../web/motion'), Solver=require('../web/solver');
const capacity=30000;
class Feed {
  constructor(){this.reset(null)}
  reset(info){
    this.id=randomUUID();this.info=info;this.stats=null;this.last=0;
    this.sensor=info?.state==='error'?'error':'missing';
    this.check=new Motion.Integrity();this.lab=new Solver.Tracker();this.lite=new Motion.Tracker();
    this.buffer=new Array(capacity);this.cursor=0;
  }
  ingest(line){
    if(line.startsWith('INFO MotionLab ')){
      const [,,version,state,sda,scl,slot]=line.split(' ');
      this.reset({version,state,sda,scl,slot});return;
    }
    if(line.startsWith('OFFLINE')){this.info=null;return}
    if(!this.info)return;
    if(line==='S error'||line==='S missing'){this.sensor=line.slice(2);return}
    // A ready status alone cannot make an old sample fresh again.
    if(line==='S ready'&&this.sensor==='error'){this.sensor='missing';return}
    if(line.startsWith('T ')){
      const fields=line.split(' ').slice(1).map(s=>s.split('='));
      this.stats=Object.fromEntries(fields.filter(([k])=>/^(mode|health|hz|ok|fail|skip|overflow|usb|ble|repeat|idle|cost_us|peak_us)$/.test(k))
        .map(([k,v])=>[k,/^[0-9]+$/.test(v)?Number(v):v]));return;
    }
    if(!line.startsWith('M2 '))return;
    const f=Motion.decode(line.slice(3),r=>this.check.reject(r));
    if(!f)return;
    if(f.us==null){this.check.reject('malformed');return}
    if(!this.check.push(f))return;
    const lab=this.lab.push(f),lite=this.lite.push(f);
    this.last=Date.now();this.sensor='ready';
    const id=++this.cursor;
    this.buffer[(id-1)%capacity]={...lab,id,receivedMs:this.last,liteP:lite.p,liteV:this.lite.v.slice()};
  }
  status(){
    const ageMs=this.last?Date.now()-this.last:null;
    const connected=!!this.info,online=connected&&this.sensor==='ready'&&ageMs!==null&&ageMs<1500;
    const sensor=!connected?null:online?'ready':this.sensor==='error'?'error':'missing';
    return {session:this.id,connected,online,sensor,ageMs,
      info:this.info,device:this.stats,quality:this.check.stats,cursor:this.cursor,
      oldest:Math.max(1,this.cursor-capacity+1),solver:Solver.params};
  }
  read(params){
    const s=this.status(),limit=Number(params.get('limit')??500);
    const after=Number(params.get('after')??Math.max(0,s.cursor-limit));
    if(!Number.isSafeInteger(limit)||limit<1||limit>5000||!Number.isSafeInteger(after)||after<0)
      throw RangeError('limit 1..5000, after >= 0');
    const reset=(params.has('session')&&params.get('session')!==s.session)||after>s.cursor;
    const start=reset?s.oldest:Math.max(s.oldest,after+1);
    const frames=[];
    for(let i=start;i<=s.cursor&&frames.length<limit;i++)frames.push(this.buffer[(i-1)%capacity]);
    const overrun=!reset&&after+1<s.oldest;
    if(overrun&&frames.length){
      // Only this reader missed samples. Never mark the shared buffer.
      const f=frames[0];
      frames[0]={...f,quality:{...f.quality,gap:true,cut:true}};
    }
    return {...s,reset,overrun,next:frames.at(-1)?.id??s.cursor,frames};
  }
}
function serve(feed,port){
  const server=http.createServer((req,res)=>{
    const host='127.0.0.1:'+server.address().port;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('X-Frame-Options','DENY');
    const send=(code,data,type='application/json')=>{
      res.writeHead(code,{'Content-Type':type+'; charset=utf-8'});
      res.end(type==='application/json'?JSON.stringify(data):data);
    };
    if(req.headers.host!==host||(req.headers.origin&&req.headers.origin!=='http://'+host)
      ||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'local only'});
    if(req.method!=='GET')return send(405,{error:'read only'});
    try{
      const u=new URL(req.url,'http://'+host);
      if(u.pathname==='/api/status')return send(200,feed.status());
      if(u.pathname==='/api/frames')return send(200,feed.read(u.searchParams));
      if(u.pathname==='/'){
        const page=fs.readFileSync(path.join(__dirname,'../LeanClub Lab.html'),'utf8');
        const client=fs.readFileSync(path.join(__dirname,'../web/lab_feed.js'),'utf8');
        return send(200,page.replace('</body>',()=>'<script>'+client+'</script></body>'),'text/html');
      }
      send(404,{error:'unknown path'});
    }catch(e){send(e instanceof RangeError?400:500,{error:e instanceof RangeError?e.message:'Lab unavailable'})}
  });
  return server.listen(port,'127.0.0.1');
}
module.exports={Feed,serve};
function python(){
  if(process.env.LAB_PYTHON)return process.env.LAB_PYTHON;
  const tools=process.env.IDF_TOOLS_PATH;
  const envs=tools&&path.join(tools,'python_env');
  const candidates=[process.env.IDF_PYTHON_ENV_PATH];
  if(envs&&fs.existsSync(envs)){
    for(const name of fs.readdirSync(envs).filter(x=>x.startsWith('idf5.5_py')))
      candidates.push(path.join(envs,name));
  }
  return candidates.filter(Boolean).map(p=>path.join(p,'Scripts','python.exe')).find(p=>fs.existsSync(p))||'python';
}
if(require.main===module){
  const feed=new Feed(),port=Number(process.env.LAB_PORT||8765);
  const server=serve(feed,port);
  server.once('listening',()=>{
    console.log('LeanClub Lab http://127.0.0.1:'+server.address().port+'/');
    const child=spawn(python(),['-B','-u',path.join(__dirname,'lab_usb.py'),...process.argv.slice(2)],
      {stdio:['ignore','pipe','inherit'],windowsHide:true});
    createInterface({input:child.stdout}).on('line',line=>feed.ingest(line));
    child.once('exit',()=>{process.exitCode=1;server.close()});
    process.once('exit',()=>child.kill());
    for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>process.exit(0));
  });
}
