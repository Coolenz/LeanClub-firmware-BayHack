'use strict';
// Keep the original bookmark. Capture, storage and analysis all use the
// same wrist server so two processes cannot allocate conflicting set numbers.
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const entry = '/bay-hack/simulation/fusion_showcase/';
const assets = new Map([
  ['train/', 'index.html'], ['train/index.html','index.html'],
  ['train/app.js','app.js'], ['train/recorder.js','recorder.js'],
  ['train/attitude.js','attitude.js'],
  ['solver.js','../solver.js'],['vendor/fusion-wasm.js','../vendor/fusion-wasm.js'],
  ['train/styles.css','styles.css'], ['train/favicon.svg','favicon.svg'],
  ['train/plot.js','plot.js'],['train/avatar.js','avatar.js'],['train/fit.js','fit.js']
]);
// The body mesh and skeleton are passive assets. No animation or sample
// capture is served. Only the current raw recording drives the rig.
const portableAssets=path.resolve(__dirname,'../../assets');
const modelRoot=fs.existsSync(path.join(portableAssets,'model_studio/export/athletic_male.glb'))
  ?portableAssets:path.resolve(__dirname,'../../../bay-hack');
const bodyFiles=/^(?:simulation\/viewer\/vendor\/three\.(?:core|module)\.js|model_studio\/(?:viewer\/(?:rig|vendor\/loaders\/GLTFLoader|vendor\/utils\/(?:BufferGeometryUtils|SkeletonUtils))\.js|metadata\/(?:morph_drivers|muscle_masks_male)\.json|export\/athletic_male\.glb))$/;
function serve(res, name) {
  if (name==='train' || '/'+name===entry) {
    res.writeHead(302,{Location:'/train/'}).end();
    return true;
  }
  if(name.startsWith('rig/') && bodyFiles.test(name.slice(4))){
    const file=path.join(modelRoot,name.slice(4));
    if(!fs.existsSync(file))return false;
    res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.json')?'application/json':'model/gltf-binary');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.end(fs.readFileSync(file));
    return true;
  }
  const file=assets.get(name);
  if (!file) return false;
  const content=fs.readFileSync(path.join(__dirname,'../web/showcase',file));
  const types={'.html':'text/html;charset=utf-8','.js':'text/javascript;charset=utf-8',
    '.css':'text/css','.svg':'image/svg+xml'};
  res.setHeader('Content-Type',types[path.extname(file)]);
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.end(content);
  return true;
}
function server(){
  return http.createServer((req,res)=>{
    const host='127.0.0.1:'+req.socket.localPort;
    if (req.headers.host!==host || !['GET','HEAD'].includes(req.method) ||
        (req.headers.origin && req.headers.origin!=='http://'+host)) return res.writeHead(403).end();
    if(!['/',entry,entry.slice(0,-1),entry+'index.html'].includes(req.url.split('?')[0]))
      return res.writeHead(404).end();
    res.writeHead(302,{Location:'http://127.0.0.1:8767/train/','Cache-Control':'no-store'}).end();
  });
}
module.exports={server,serve,entry};
if(require.main===module) {
  if(process.argv[2]==='--ensure'){
    fetch('http://127.0.0.1:8766'+entry,{redirect:'manual',signal:AbortSignal.timeout(1500)}).catch(()=>{
      require('node:child_process').spawn(process.execPath,[__filename],{
        windowsHide:true, detached:true, stdio:'ignore'
      }).unref();
    });
  } else server().listen(8766,'127.0.0.1');
}
