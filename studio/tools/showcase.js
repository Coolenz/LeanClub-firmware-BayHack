'use strict';
// Share only the assets used by this demo. Never serve the workspace or recordings.
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const {pipeline} = require('node:stream');
const entry = '/bay-hack/simulation/fusion_showcase/';
const web = path.resolve(__dirname, '../web');
const types = {'.js':'text/javascript', '.json':'application/json', '.bin':'application/octet-stream',
  '.glb':'model/gltf-binary', '.svg':'image/svg+xml', '.css':'text/css', '.html':'text/html'};
const assets = [
  /^simulation\/studio\/(scene|pose|athlete)\.js$/,
  /^simulation\/viewer\/vendor\/(three\.core|three\.module|OrbitControls)\.js$/,
  /^simulation\/viewer\/demo\/(index\.json|[a-z0-9_-]+\.(bin|json))$/,
  /^model_studio\/viewer\/(rig|pose|vendor\/loaders\/GLTFLoader|vendor\/utils\/(BufferGeometryUtils|SkeletonUtils))\.js$/,
  /^model_studio\/metadata\/(morph_drivers|muscle_masks_(male|female))\.json$/,
  /^model_studio\/export\/athletic_(male|female)\.glb$/
];
function resolveFile(url, root) {
  if (url.startsWith(entry)) {
    const file = url.slice(entry.length) || 'index.html';
    if (['index.html','app.js','styles.css','favicon.svg'].includes(file)) return path.join(web,'showcase',file);
  }
  if (['/motion.js','/solver.js','/vendor/fusion-wasm.js'].includes(url)) return path.join(web,url);
  if (!url.startsWith('/bay-hack/')) return;
  const file = url.slice('/bay-hack/'.length);
  if (assets.some(re => re.test(file))) return path.join(root,file);
}
function server(root = path.resolve(__dirname,'../../../bay-hack')) {
  return http.createServer((req,res)=>{
    const host = '127.0.0.1:'+req.socket.localPort;
    if (req.headers.host!==host || !['HEAD','GET'].includes(req.method) ||
        (req.headers.origin && req.headers.origin!=='http://'+host)) return res.writeHead(403).end();
    const url = req.url.split('?')[0];
    if (url==='/' || url===entry.slice(0,-1)) return res.writeHead(302, {Location:entry}).end();
    const file = resolveFile(url,root);
    if (!file || !fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':types[path.extname(file)],'Cache-Control':'no-cache',
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','X-Frame-Options':'DENY'});
    if (req.method==='HEAD') return res.end();
    pipeline(fs.createReadStream(file),res,()=>{});
  });
}
module.exports={server,resolveFile,entry};
if (require.main===module) {
  const root = path.resolve(__dirname,'../../../bay-hack');
  if (process.argv[2]==='--ensure') {
    if (fs.existsSync(path.join(root,'simulation/viewer/demo/index.json'))) {
      fetch('http://127.0.0.1:8766'+entry,{signal:AbortSignal.timeout(1500)}).catch(()=>{
        require('node:child_process').spawn(process.execPath,[__filename],{
          windowsHide:true, detached:true, stdio:'ignore'
        }).unref();
      });
    }
  } else {
    server(process.argv[2]).listen(8766,'127.0.0.1',()=>console.log('http://127.0.0.1:8766'+entry));
  }
}
