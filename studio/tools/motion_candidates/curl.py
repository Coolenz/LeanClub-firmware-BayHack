import numpy as np

def detect(t,R):
    # Gravity in the device frame. No dependence on yaw or GX.
    x=R[:,2,:]
    x=x-x.mean(0)
    y=x@np.linalg.svd(x,full_matrices=False)[2][0]
    w=max(1,round(.12/np.median(np.diff(t))))
    a=np.convolve(np.pad(y,w,mode='edge'),np.ones(2*w+1)/(2*w+1),'valid')
    lo,hi=np.percentile(a,[6,94])
    if hi-lo<.35:return np.array([],int),np.array([],int)
    # Choose sign with sustained cycles, rejecting an isolated setup movement
    opts=[]
    for b in ((a-lo)/(hi-lo),(hi-a)/(hi-lo)):
        ii=np.where((b[1:-1]>=b[:-2])&(b[1:-1]>b[2:])&(b[1:-1]>.73))[0]+1
        peaks=[]
        for i in ii:
            if not peaks or (t[i]-t[peaks[-1]]>.85 and b[peaks[-1]:i].min()<.35):peaks.append(i)
            elif b[i]>b[peaks[-1]]:peaks[-1]=i
        if len(peaks)<2:continue
        dt=np.diff(t[peaks]);T=np.median(dt)
        groups=np.split(peaks,np.where(dt>1.75*T)[0]+1)
        p=max(groups,key=len)
        starts=np.array([max(0,np.searchsorted(t,t[i]-.85*T),int(j)) for i,j in zip(p,[0,*p[:-1]])])
        starts=np.array([j+np.argmin(b[j:i+1]) for i,j in zip(p,starts)])
        if b[p[0]]-b[starts[0]]<.15:p,starts=p[1:],starts[1:]
        opts.append((len(p)-np.std(np.diff(t[p]))/T if len(p)>1 else 0,p,starts))
    return max(opts,key=lambda o:o[0])[1:] if opts else (np.array([],int),np.array([],int))

def starts(t,acc,gyr,R,lin):
    return detect(t,R)[1]

def _smooth(x,n):
    return np.convolve(np.pad(x,(n//2,n-1-n//2),mode='edge'),np.ones(n)/n,'valid')

def solve(t, acc, gyr, R, lin):
    t = np.asarray(t, float); lin = np.asarray(lin, float); gyr = np.asarray(gyr, float)
    N = len(t)
    pk, st = detect(t,R)

    P = np.zeros((N, 3))
    if len(pk) == 0:
        return P, pk
    end = min(N - 1, st[-1] + (int(np.median(np.diff(st))) if len(st) > 1 else N - 1))
    bounds = list(st) + [end]
    for s0, s1 in zip(bounds[:-1], bounds[1:]):
        if s1 <= s0 + 2:
            continue
        seg = slice(s0, s1 + 1)
        tt = t[seg] - t[s0]
        # per-segment constant accel bias removal (gravity residual); all 3 axes kept unscaled
        aa = lin[seg] - lin[seg].mean(0)
        dt = np.diff(tt)
        v = np.vstack([np.zeros(3), np.cumsum(0.5 * (aa[1:] + aa[:-1]) * dt[:, None], 0)])
        v = v - np.outer(tt / tt[-1], v[-1])                 # ZUPT: rest at both ends
        w = max(3, int(len(tt) * 0.6))                       # high-pass: remove slow velocity drift
        v = v - np.stack([_smooth(v[:, k], w) for k in range(3)], 1)
        P[seg] = np.vstack([np.zeros(3), np.cumsum(0.5 * (v[1:] + v[:-1]) * dt[:, None], 0)])
    if end < N - 1:
        P[end + 1:] = P[end]
    return P, pk
