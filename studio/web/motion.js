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
  function crc16(bytes){
    let crc=0xffff;
    for(const b of bytes){
      crc^=b<<8;
      for(let i=0;i<8;i++) crc=((crc<<1)^((crc&0x8000)?0x1021:0))&0xffff;
    }
    return crc;
  }
  function decode(payload,onReject) {
    const reject=(why='malformed')=>{onReject?.(why)};
    if (!/^(?:[a-zA-Z0-9+/]{51}=|[a-zA-Z0-9+/]{64})$/.test(payload)) return reject();
    const bytes=Uint8Array.from(atob(payload), c=>c.charCodeAt(0));
    const d=new DataView(bytes.buffer);
    const v2=bytes.length===48, base=v2?14:6;
    let meta;
    if(v2){
      if(crc16(bytes.subarray(0,46))!==d.getUint16(46,true)) return reject('crc');
      const us=Number(d.getBigUint64(0,true)), hz=d.getUint16(12,true);
      if(!Number.isSafeInteger(us)||![50,100].includes(hz)) return reject();
      meta={t:us/1000,us,seq:d.getUint32(8,true),hz};
    }else meta={t:d.getUint32(0,true),seq:d.getUint16(4,true)};
    const vals=(n,offset,scale) => Array.from({length:n},(_,i)=>d.getInt16(base+offset+2*i,true)*scale);
    const q=vals(4,18,1/16384), l=norm(q);
    if (Math.abs(l-1)>.005) return reject();
    return {...meta,a:vals(3,0,16/32767),g:vals(3,6,2000/32767),m:vals(3,12,800/32767),
      q:q.map(x=>x/l),r:vals(3,26,.01)};
  }

  // Only legacy millisecond clocks wrap. Subtract integer microseconds first.
  function elapsed(f,prev){
    return f.us===undefined?(f.t-prev.t)>>>0:(f.us-prev.us)/1000;
  }
  function step(f,prev){
    const mod=f.us===undefined?65536:4294967296;
    return (f.seq-prev.seq+mod)%mod;
  }
  function gap(f,prev,dt){return dt>1500/Math.min(f.hz||50,prev.hz||50)}
  class Integrity {
    constructor(){
      this.stats={frames:0,missing:0,duplicates:0,outOfOrder:0,crc:0,malformed:0,gaps:0};
      this.prev=null;
    }
    reject(reason){this.stats[reason==='crc'?'crc':'malformed']++}
    push(f){
      const prev=this.prev, s=this.stats;
      if(prev){
        const mod=f.us===undefined?65536:4294967296;
        const advance=step(f,prev), dt=elapsed(f,prev);
        if(!advance){s.duplicates++;return false}
        if(advance>=mod/2||dt<=0||(f.us===undefined&&dt>=0x80000000)){
          s.outOfOrder++;return false;
        }
        s.missing+=advance-1;
        if(gap(f,prev,dt)) s.gaps++;
      }
      s.frames++;
      this.prev=f;
      return true;
    }
  }

  // A valid packet CRC cannot detect a partial sensor register read.
  // After quiet samples, wait one sample for a vertical impulse to persist.
  // Compare in world coordinates so mounting angle does not matter.
  class VerticalGuard {
    constructor(){this.quiet=0;this.pending=null}
    push(f,reset){
      const z=rotate(f.q,f.a)[2], speed=norm(f.g);
      if(reset){this.quiet=0;this.pending=null;this.z=undefined}
      const delta=z-this.z;
      // Gross discontinuities (including zeroed axes) need less history.
      const gross=speed<8 && Math.abs(delta)>.38;
      // Small impulses during rotation can be the start of a real lift.
      const threshold=speed<.3 ? .022 : .05;
      const subtle=this.quiet>=3 && speed<1.5 && Math.abs(delta)>threshold;
      if((gross || subtle) &&
         (!this.pending || (this.pending.count<2 &&
           (delta*this.pending.delta<0 || Math.abs(delta-this.pending.delta)>.12)))){
        this.pending={delta,count:(this.pending?.count||0)+1};
        return this.last;
      }
      this.pending=null;
      this.quiet=speed<1.5 && Math.abs(z-1)<.035 && Math.abs(delta)<.012 ? this.quiet+1 : 0;
      this.z=z;this.last=f.a;
      return f.a;
    }
  }
  // Start on frame one. Estimate gravity in the background when stationary.
  class Tracker {
    constructor(){this.reset()}
    reset(){
      this.bias=v3(); this.p=v3(); this.v=v3(); this.still=0;
      this.ready=false; this.prev=null; this.time=0; this.guard=new VerticalGuard();
    }
    push(f){
      const diff=this.prev?elapsed(f,this.prev):0;
      if(this.prev && diff<=0) return;
      // A missing slot at the 50/100 Hz transition can look like a normal
      // 20 ms interval. Never integrate through a known sequence gap.
      const interrupted=this.prev&&(gap(f,this.prev,diff)||
        (f.seq!==undefined&&this.prev.seq!==undefined&&step(f,this.prev)!==1));
      if(!this.prev) this.startUs=f.us;
      this.time=f.us===undefined?this.time+diff:(f.us-this.startUs)/1000;
      this.prev=f;
      const a=rotate(f.q,this.guard.push(f,interrupted));
      const still=norm(f.g)<3 && Math.abs(norm(a)-1)<.035;
      if(!this.ready){
        this.bias=still?a.slice():[0,0,1];
        this.ready=true;
      } else if(interrupted){
        // Hold position across the gap. Keep momentum for an isolated loss.
        if(diff>100) this.v=v3();
        this.still=0;
      } else {
        const dt=diff/1000;
        if(still&&this.still>=180){
          const gain=1-Math.exp(-dt/2);
          this.bias=this.bias.map((b,i)=>b+gain*(a[i]-b));
        }
        const linear=a.map((x,i)=>x-this.bias[i]);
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
      if(!Number.isFinite(t)||t<=last||t>86400000||(last===-1&&t!==0)||
        (row.us===undefined&&!Number.isInteger(t))) throw Error('记录时间戳无效');
      last=t;
      const f={t};
      if((row.us===undefined)!==(data.frames[0].us===undefined)) throw Error('记录的时间单位不一致');
      if(row.us!==undefined){
        if(!Number.isSafeInteger(row.us)||row.us<0||t!==(row.us-data.frames[0].us)/1000||
          ![50,100].includes(row.hz)||row.seq===undefined) throw Error('微秒时间戳或采样率无效');
        f.us=row.us;f.hz=row.hz;
      }
      if(row.seq!==undefined){
        if(!Number.isInteger(row.seq)||row.seq<0||row.seq>(f.us===undefined?65535:0xffffffff)) throw Error('记录序号无效');
        f.seq=row.seq;
      }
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
    const meta=['us','seq','hz'].filter(k=>frames.some(f=>f[k]!==undefined));
    const fields={us:'t_us',seq:'seq',hz:'hz'};
    const header='t_ms,ax_g,ay_g,az_g,gx_deg_s,gy_deg_s,gz_deg_s,mx_uT,my_uT,mz_uT,qw,qx,qy,qz,roll_deg,pitch_deg,yaw_deg,x_m,y_m,z_m';
    return [[header,...meta.map(k=>fields[k])].join(','),
      ...frames.map(f=>[f.t,...Object.keys(keys).flatMap(k=>f[k].map(x=>x.toFixed(6))),...meta.map(k=>f[k])].join(','))].join('\r\n');
  }
  return {Tracker,VerticalGuard,Integrity,elapsed,rotate,decode,validate,demo,csv};
})();
if(typeof module!=='undefined') module.exports=Motion;
