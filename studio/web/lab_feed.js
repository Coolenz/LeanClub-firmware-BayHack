// Hosted Lab only. The USB service keeps sampling when a tab closes.
(()=>{
  for(const id of ['usb','ble','disconnect','update','busCheck'])$(id).style.display='none';
  let cursorId=0,sessionId='',attached=false;
  function detached(){
    if(attached){clearLink();attached=false}
    cursorId=0;sessionId='';
    $('statusText').textContent='本地接口 · 等待 IMU';
    $('record').disabled=true;
  }
  async function poll(){
    try{
      const query=attached?'after='+cursorId+'&session='+sessionId+'&limit=500':'limit=1500';
      const response=await fetch('/api/frames?'+query,{signal:AbortSignal.timeout(2500)});
      if(!response.ok)throw Error('feed unavailable');
      const data=await response.json();
      if(!Array.isArray(data.frames)||typeof data.session!=='string')throw Error('invalid response');
      if(data.connected===false||data.info===null||data.reset||(attached&&data.session!==sessionId)){
        detached();return;
      }
      if(!attached){
        if(!data.online){
          $('statusText').textContent='USB 已连接 · 等待 IMU';
          return;
        }
        session=new Motion.Integrity();
        link={type:'usb',protocol:2,info:data.info,stats:data.device};
        sensor='ready';tracker.ready=true;
        liveFrames=[];attached=true;sessionId=data.session;goLive();
      }
      link.stats=data.device;
      const nextSensor=data.online?'ready':data.sensor==='error'?'error':'missing';
      if(sensor!==nextSensor)status(nextSensor);
      if(recording)for(const reason of ['crc','malformed','duplicates','outOfOrder']){
        takeCheck.stats[reason]+=Math.max(0,data.quality[reason]-session.stats[reason]);
      }
      Object.assign(session.stats,data.quality);
      for(const {id,receivedMs,liteP,liteV,...frame} of data.frames){
        if(id<=cursorId)continue;
        if(typeof lifts!=='undefined')lifts.receive(liveFrames,frame);
        liveFrames.push(frame);
        if(recording&&takeCheck.push(frame))capture(frame);
        cursorId=id;
      }
      while(liveFrames.length>3000||liveFrames.at(-1)?.t-liveFrames[0]?.t>30000)liveFrames.shift();
      if(data.frames.length)lastFrame=performance.now();
      dirty=true;
    }catch(e){
      // A missed poll says nothing about the USB session. Resume at the
      // same cursor and let the next response confirm any actual reset.
      if(attached)status('missing');
      else $('statusText').textContent='本地接口 · 等待响应';
    }
    finally{setTimeout(poll,attached?60:600)}
  }
  detached();poll();
})();
