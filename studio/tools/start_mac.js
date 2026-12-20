'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFile,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const studio=path.resolve(__dirname,'..');
const name='Trace刻迹——薄肌俱乐部BayHack分部';
const url='http://127.0.0.1:8767/train/';
const root=path.join(studio,'recordings','wrist');

async function start(){
  const check=process.argv.includes('--check');
  const python=process.env.LAB_PYTHON||'python3';
  const modules=path.join(__dirname,'motion_candidates');
  const version=execFileSync(python,['-B','-X','utf8','-c',
    'import sys, numpy, dispatch, set_analysis; [dispatch.select(k) for k in dispatch.MOVES]; print(sys.version.split()[0], numpy.__version__)'],
    {cwd:modules,encoding:'utf8',timeout:30000});
  console.log('Node',process.version,process.arch,'· Python / NumPy',version.trim());
  require('../web/solver');
  require('./wrist_eval');
  require('./set_analysis');
  const serve=require('./wrist');
  const scratch=check?fs.mkdtempSync(path.join(require('node:os').tmpdir(),'trace-check-')):null;
  const server=serve(scratch||root);
  try{
    server.listen(check?0:8767,'127.0.0.1');
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    for(const file of ['/train/','/train/attitude.js','/train/avatar.js','/train/fit.js',
      '/rig/model_studio/export/athletic_male.glb','/rig/simulation/viewer/vendor/three.module.js',
      '/rig/model_studio/viewer/rig.js','/vendor/fusion-wasm.js','/solver.js','/history']){
      const response=await fetch(base+file,{signal:AbortSignal.timeout(8000)});
      if(!response.ok)throw Error('缺少文件 '+file);
      if(file==='/train/' && !(await response.text()).includes(name))throw Error('页面版本不匹配');
      else if(!response.bodyUsed)await response.arrayBuffer();
    }
    if(check){console.log('自检通过。未访问手环或个人训练记录。');return;}
    console.log(name+'\n'+url+'\n训练数据存放在 '+root);
    console.log('结束并保存后，可用 Control + C 停止服务。请在训练时保持本窗口打开。');
    if(process.platform==='darwin')execFile('/usr/bin/open',['-a','Google Chrome',url],error=>{
      if(error)console.log('请在 Google Chrome 中手动打开 '+url);
    });
  }catch(error){
    if(server.listening)server.close();
    throw error;
  }finally{
    if(check){
      if(server.listening){server.close();server.closeAllConnections();await once(server,'close');}
      fs.rmSync(scratch,{recursive:true,force:true});
    }
  }
}
start().catch(error=>{
  console.error(error.code==='EADDRINUSE'?
    '8767 端口已被占用。如果已经启动本项目，请在 Chrome 打开 '+url+' 。否则请先关闭占用端口的程序。':
    '启动检查失败，请完整解压后再试。\n'+error.message);
  process.exitCode=1;
});
