// Motion frame: t (ms), a (g), g (deg/s), m (µT), q (wxyz), r (RPY degrees), p (m).
const Motion = (() => {
  const D = Math.PI / 180, v3 = () => [0,0,0], norm = v => Math.hypot(...v);
  function quaternion([r,p,y]) {
    const [a,b,c] = [r,p,y].map(x => x*D/2), C=Math.cos,S=Math.sin;
    return [C(a)*C(b)*C(c)+S(a)*S(b)*S(c), S(a)*C(b)*C(c)-C(a)*S(b)*S(c),
      C(a)*S(b)*C(c)+S(a)*C(b)*S(c), C(a)*C(b)*S(c)-S(a)*S(b)*C(c)];
  }
  function rotate([w,x,y,z], [a,b,c],back=false) {
    if(back) w=-w;
    const i=2*(y*c-z*b), j=2*(z*a-x*c), k=2*(x*b-y*a);
    return [a+w*i+y*k-z*j, b+w*j+z*i-x*k, c+w*k+x*j-y*i];
  }
  function decode(payload) {
    if (!/^[a-zA-Z0-9+/]{51}=$/.test(payload)) return;
    const bytes=Uint8Array.from(atob(payload), c=>c.charCodeAt(0));
    const d=new DataView(bytes.buffer);
    const vals=(n,base,scale) => Array.from({length:n},(_,i)=>d.getInt16(base+2*i,true)*scale);
    const q=vals(4,24,1/16384), l=norm(q);
    if (Math.abs(l-1)>.005) return;
    return {t:d.getUint32(0,true),seq:d.getUint16(4,true),a:vals(3,6,16/32767),
      g:vals(3,12,2000/32767),m:vals(3,18,800/32767),q:q.map(x=>x/l),r:vals(3,32,.01)};
  }

  // Short-burst displacement only. Learn gravity + constant bias from an initial
  // still interval. Never integrate through a lost packet burst or across a reset.
  class Tracker {
    constructor(){this.reset()}
    reset(){
      this.bias=v3(); this.p=v3(); this.v=v3(); this.n=0; this.still=0;
      this.ready=false; this.last=null; this.time=0;
    }
    push(f){
      const diff=this.last===null?0:(f.t-this.last)>>>0;
      if(this.last!==null && (!diff || diff>120000)) return;
      this.time+=diff; this.last=f.t;
      const a=rotate(f.q,f.a);
      const still=norm(f.g)<3 && Math.abs(norm(a)-1)<.035;
      if(!this.ready){
        if(!still){this.n=0; this.bias=v3()}
        else {
          this.n++;
          this.bias=this.bias.map((x,i)=>x+(a[i]-x)/this.n);
          this.ready=this.n>=40;
        }
      } else if(diff>120){
        this.v=v3(); this.still=0;
      } else {
        const dt=diff/1000, linear=a.map((x,i)=>x-this.bias[i]);
        this.still=(still && norm(linear)<.035)?this.still+diff:0;
        for(let i=0;i<3;i++){
          const old=this.v[i], dv=(Math.abs(linear[i])>.015?linear[i]:0)*9.80665*dt;
          this.v[i]=this.still>=180?0:(old+dv)*Math.exp(-.35*dt);
          this.p[i]+=(old+this.v[i])*.5*dt;
        }
      }
      return {...f,t:this.time,p:[...this.p]};
    }
  }
  function demo() {
    const s=Math.sin, c=Math.cos, T=16, k=2*Math.PI/T;
    function pos(u) {
      return [-2.6+u*.86+1.06*s(2.45*u-.62), .94*s(2.45*u-1.8)+.25*s(u),
              .22+.31*u+(.43+.3*c(u+2))*s(2.45*u-2.3)];
    }
    function angles(u) {return [26*s(2*u+.25)+6*s(5*u), 18*c(3*u+.2)-5*s(u), -54*s(u-.45)+25*c(2*u)]}
    const frames=[];
    for(let i=0;i<=T*50;i++){
      const t=i*20,u=t/1000*k,h=.003,p=pos(u), r=angles(u), q=quaternion(r);
      const a=p.map((x,j)=>(pos(u+h)[j]+pos(u-h)[j]-2*x)*k*k/(9.80665*h*h));
      a[2]+=1;
      const [rr,pp]=r.map(x=>x*D),[dr,dp,dy]=r.map((_,j)=>(angles(u+h)[j]-angles(u-h)[j])*k/(2*h));
      const g=[dr-dy*s(pp), dp*c(rr)+dy*s(rr)*c(pp), dy*c(rr)*c(pp)-dp*s(rr)];
      const noise=(v,mag)=>v.map((x,j)=>x+mag*(.55*s(i*3+j)+.45*s(i*.79+2*j)));
      frames.push({t,a:noise(rotate(q,a,true),.007),g:noise(g,.4),m:noise(rotate(q,[25,6,-39],true),.5),q,r,p});
    }
    return frames;
  }
  const keys={a:3,g:3,m:3,q:4,r:3,p:3};
  function validate(data) {
    if(data?.format!=='MotionLab-1'||!Array.isArray(data.frames)||!data.frames.length||data.frames.length>90000) throw Error('请选择 MotionLab 导出的 JSON 记录');
    let last=-1;
    return data.frames.map(row=>{
      const t=row.t;
      if(!Number.isSafeInteger(t)||t<=last||t>86400000||(last===-1&&t!==0)) throw Error('记录时间戳无效');
      last=t;
      const f={t};
      for (const [key,len] of Object.entries(keys)){
        const v=row[key];
        if(!Array.isArray(v)||v.length!==len||!v.every(x=>Number.isFinite(x)&&Math.abs(x)<1e6)) throw Error('记录数据格式错误');
        f[key]=v;
      }
      if(Math.abs(norm(f.q)-1)>.02) throw Error('四元数无效');
      return f;
    });
  }
  function csv(frames) {
    return ['t_ms,ax_g,ay_g,az_g,gx_deg_s,gy_deg_s,gz_deg_s,mx_uT,my_uT,mz_uT,qw,qx,qy,qz,roll_deg,pitch_deg,yaw_deg,x_m,y_m,z_m',
      ...frames.map(f=>[f.t,...Object.keys(keys).flatMap(k=>f[k].map(x=>x.toFixed(6)))].join(','))].join('\r\n');
  }
  return {Tracker,rotate,decode,validate,demo,csv};
})();
if(typeof module!=='undefined') module.exports=Motion;
