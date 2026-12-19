"""Y字侧平举 IMU 位移与事件检测 (纯numpy, 仅用传入IMU)。
物理假设: 手腕沿手臂摆动, 世界系去重力加速度 lin 含真实三轴贡献;
 每次动作由"下垂->抬起至Y位->放下"组成, 起止近似静止, 因此每段起点速度=0, 终点速度=0(速度线性去漂移),
 位置只在段起点归零, 不强制闭合, 不设臂长/路径。
滤波: 高斯低通(~0.03s)抑制IMU噪声; 相位信号用 0.15s-1.2s 带通后的垂直位移,滤掉姿态/重力残差漂移。
"""
import numpy as np

def _fs(t): return 1.0/np.median(np.diff(t))

def _smooth(x,fs,sec):
    n=max(1,int(round(sec*fs)))
    if n<2: return np.array(x,float)
    s=n/2.0; k=np.arange(-2*n,2*n+1); w=np.exp(-0.5*(k/s)**2); w/=w.sum(); pad=len(k)//2
    xp=np.pad(x,((pad,pad),)+((0,0),)*(x.ndim-1),mode='edge')
    if x.ndim==1: return np.convolve(xp,w,'valid')
    return np.stack([np.convolve(xp[:,j],w,'valid') for j in range(x.shape[1])],1)

def _phase(t,lin,fs):
    """垂直位移相位信号: 世界z加速度 -> 带通 -> 两次积分 -> 去漂移"""
    a=_smooth(lin[:,2],fs,0.06)
    a=a-_smooth(a,fs,2.0)
    dt=1.0/fs
    v=np.cumsum(a)*dt; v-=_smooth(v,fs,1.5)
    h=np.cumsum(v)*dt; h-=_smooth(h,fs,1.5)
    return _smooth(h,fs,0.1)

def _period(x,fs):
    n=len(x); y=x-x.mean(); ac=np.correlate(y,y,'full')[n-1:]; ac/=ac[0]+1e-12
    lo=int(1.0*fs); hi=min(n-1,int(8*fs))
    return lo+int(np.argmax(ac[lo:hi]))

def _peaks(x,fs):
    n=len(x); per=_period(x,fs); mind=int(0.55*per)
    cand=np.where((x[1:-1]>x[:-2])&(x[1:-1]>=x[2:]))[0]+1
    amp=np.percentile(x,95)-np.percentile(x,5)
    pr=[]
    for i in cand:
        a=max(0,i-per); b=min(n,i+per+1)
        pr.append(x[i]-max(x[a:i+1].min(),x[i:b].min()))
    pr=np.array(pr)
    if len(cand)==0: return np.array([],int)
    ok=pr>0.3*amp
    c=cand[ok]; p=pr[ok]
    order=np.argsort(-p); sel=[]
    for k in order:
        if all(abs(c[k]-s)>=mind for s in sel): sel.append(c[k])
    sel=np.array(sorted(sel),int)
    if len(sel)>=3:   # 排除准备动作: 幅度远小于典型主动作的峰
        pp=np.array([p[list(c).index(s)] for s in sel])
        sel=sel[pp>0.5*np.median(pp)]
    return sel

def events(t,acc,gyr,R,lin):
    fs=_fs(t); return _peaks(_phase(t,np.asarray(lin,float),fs),fs)

def starts(t,acc,gyr,R,lin):
    fs=_fs(t); x=_phase(t,np.asarray(lin,float),fs); pk=_peaks(x,fs)
    if len(pk)==0: return np.array([0],int)
    per=_period(x,fs); s=[]
    for k,p in enumerate(pk):
        a=pk[k-1] if k>0 else max(0,p-per)
        s.append(a+int(np.argmin(x[a:p+1])))     # 两峰之间的谷=下垂静止位
    return np.array(s,int)

def _seg(dt,a):
    v=np.cumsum(a*dt[:,None],0); v-=v[:1]
    T=np.cumsum(dt); T=T/max(T[-1],1e-9)
    v=v-T[:,None]*(v[-1:]-v[:1])            # 终点速度归零, 线性漂移校正
    p=np.cumsum(v*dt[:,None],0); return p-p[:1]

def solve(t,acc,gyr,R,lin,mode='seg'):
    t=np.asarray(t,float); lin=np.asarray(lin,float); fs=_fs(t); N=len(t)
    a=_smooth(lin,fs,0.04); ev=events(t,acc,gyr,R,lin)
    P=np.zeros((N,3)); dt=np.diff(t,prepend=t[0]); dt[0]=dt[1] if N>1 else 0
    if mode=='seg':
        s=list(starts(t,acc,gyr,R,lin)); x=_phase(t,lin,fs); per=_period(x,fs)
        for k,i in enumerate(s):
            pk=ev[k] if k<len(ev) else i
            # 段终点: 峰后下一个谷(最后一次取峰后最多一个周期内的谷)
            j=s[k+1] if k+1<len(s) else min(N-1,pk+int(0.6*per))
            if k+1==len(s) and pk+2<min(N,pk+per): j=pk+int(np.argmin(x[pk:min(N,pk+per)]))
            j=max(min(j,N-1),i+3)
            P[i:j+1]=_seg(dt[i:j+1],a[i:j+1]); P[j+1:]=P[j]
    else:  # 对照: 全局积分+高通
        v=np.cumsum(a*dt[:,None],0); v-=_smooth(v,fs,1.5)
        p=np.cumsum(v*dt[:,None],0); P=p-_smooth(p,fs,1.5)
    return P,ev
