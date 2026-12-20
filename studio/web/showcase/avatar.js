import * as T from 'three';
import {athlete} from '/rig/model_studio/viewer/rig.js';
import {fitRep} from './fit.js';

const vec=(...p)=>new T.Vector3(...p);
const cloth=new T.MeshBasicMaterial({color:0xffffff,transparent:true,depthTest:false});
function marker(radius,material){
  const m=new T.Mesh(new T.SphereGeometry(radius,18,12), material);
  m.renderOrder=9;
  return m;
}
export async function createRig(canvas){
  const rig=await athlete('male');
  const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true});
  renderer.setPixelRatio(Math.min(2,devicePixelRatio));
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(30,1,.02,12);
  camera.up.set(0,0,1);
  scene.add(rig.mesh,new T.AmbientLight(0xc2dcff,1.25));
  for(const [c,n,x,y,z] of [[0xfff0e0,2.2,2,-3,4],[0xd9ebff,1.5,-3,-1,2],[0x96edff,2.6,0,3,2]]){
    const light=new T.DirectionalLight(c,n);
    light.position.set(x,y,z);scene.add(light);
  }
  const sensor=marker(.012,cloth),mount=marker(.021,new T.MeshBasicMaterial({color:0xffab4e,transparent:true,depthTest:false}));
  mount.renderOrder=8;
  const lines=new T.Group();
  scene.add(sensor,mount,lines);
  let selected,trail,alignment,origin,sign,action,arm,focus,span;
  function load(rep,exercise,wrist){
    alignment=rep.live?rep:fitRep(rep,exercise,wrist);
    sign=wrist.startsWith('右')?-1:1;
    arm=wrist.includes('大臂');
    action=({'二头弯举':'dumbbell_curl','哑铃推肩':'dumbbell_shoulder_press',
      '哑铃侧平举':'dumbbell_lateral_raise','卧推':'seated_cable_row',
      '器械推胸':'seated_cable_row'})[exercise]||'dumbbell_curl';
    origin=rig.S.clone();origin.x*=sign;
    const points=alignment.samples.map(s=>vec(...s.anchor).add(origin));
    for(const obj of lines.children){obj.geometry.dispose();obj.material.dispose();}
    lines.clear();
    sensor.visible=!rep.live;
    if(rep.live){
      const path=new T.BufferGeometry();
      const positions=new T.BufferAttribute(new Float32Array(240*3),3).setUsage(T.DynamicDrawUsage);
      path.setAttribute('position',positions);
      trail=new T.Line(path,new T.LineBasicMaterial({color:0x65ecd7,transparent:true,opacity:.92,depthTest:false}));
      trail.frustumCulled=false;trail.renderOrder=6;lines.add(trail);
      const high=exercise==='引体向上'||exercise==='哑铃推肩';
      focus=vec(.16*sign,-.10,high?1.46:1.31);
      span=high?1.58:1.22;
      selected=rep;return;
    }
    const top=rep.xyz.findIndex(p=>p[0]>=rep.peak-1e-6);
    for(const [a,b,color] of [[0,top,0x5afde5],[top,points.length-1,0xc7a7ff]]){
      if(b<=a)continue;
      const path=new T.BufferGeometry().setFromPoints(points.slice(a,b+1));
      const stroke=new T.Line(path,new T.LineBasicMaterial({color,transparent:true,depthTest:false}));
      stroke.renderOrder=6;lines.add(stroke);
      // Each dot is an actual solver sample. No fitted path replaces the IMU trace.
      const dots=new T.Points(path.clone(),new T.PointsMaterial({color,transparent:true,depthTest:false,size:.011}));
      dots.renderOrder=7;lines.add(dots);
    }
    const bounds=new T.Box3().setFromPoints(points);
    bounds.expandByPoint(vec(0,0,1.8));bounds.expandByPoint(vec(0,0,.86));
    focus=bounds.getCenter(vec());span=Math.max(1.1,bounds.getSize(vec()).length()*.96);
    selected=rep;
  }
  function draw(rep,index,exercise,wrist,yaw,pitch){
    if(selected!==rep)load(rep,exercise,wrist);
    const sample=alignment.samples[index];
    if(rep.live){
      const attr=trail.geometry.attributes.position;
      alignment.samples.forEach(({anchor:[x,y,z]},i)=>attr.setXYZ(i,x+origin.x,y+origin.y,z+origin.z));
      attr.needsUpdate=true;trail.geometry.setDrawRange(0,index+1);
    }
    const local=p=>rig.S.clone().add(vec(sign*p[0],p[1],p[2]));
    rig.pose(action,sign,local(sample.elbow),local(sample.hand),0);
    const suffix=sign>0?'_L':'_R';
    const joint=name=>rig.bones[name+suffix].node.getWorldPosition(vec());
    const actual=arm?joint('UpperArm').lerp(joint('Forearm'),2/3):joint('Hand');
    mount.position.copy(actual);
    sensor.position.copy(origin).add(vec(...sample.anchor));
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(canvas.width!==Math.floor(w*renderer.getPixelRatio())||canvas.height!==Math.floor(h*renderer.getPixelRatio())){
      renderer.setSize(w,h,false);
    }
    camera.aspect=w/h;camera.updateProjectionMatrix();
    const distance=span*2.05/Math.min(1,camera.aspect);
    const angle=sign*(yaw+(exercise==='哑铃侧平举'?.08:.22));
    camera.position.copy(focus).addScaledVector(vec(Math.sin(angle)*Math.cos(pitch),
      -Math.cos(angle)*Math.cos(pitch),Math.sin(pitch)),distance);
    camera.lookAt(focus);
    renderer.render(scene,camera);
    return actual.distanceTo(sensor.position);
  }
  return {draw};
}
