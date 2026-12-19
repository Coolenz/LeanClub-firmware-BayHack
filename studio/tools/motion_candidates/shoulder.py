import numpy as np
# 哑铃推肩：世界系去重力加速度 lin 为主信号；不用原始 GX（gyr[:,0]）。
MODE = "hp"   # "hp" 全局零相位高通双积分（默认，漂移小） / "zupt" 分段端点零速修正（对照）

def _fs(t):
    return 1.0 / np.median(np.diff(t))

def _band(x, fs, lo, hi):
    # 零相位 FFT 带通（含平滑过渡），去直流/低频漂移和高频抖动
    n = len(x); m = 1 << int(np.ceil(np.log2(2 * n)))
    pad = np.concatenate([x, x[::-1]])[:m] if 2 * n >= m else np.pad(np.concatenate([x, x[::-1]]), [(0, m - 2 * n)] + [(0, 0)] * (x.ndim - 1))
    F = np.fft.rfft(pad, axis=0); f = np.fft.rfftfreq(m, 1 / fs)
    g = np.ones_like(f)
    if lo > 0: g *= 1 / (1 + (lo / np.maximum(f, 1e-9)) ** 4)
    if hi > 0: g *= 1 / (1 + (f / hi) ** 4)
    sh = (-1,) + (1,) * (x.ndim - 1)
    return np.fft.irfft(F * g.reshape(sh), m, axis=0)[:n]

def _cumint(x, t):
    dt = np.diff(t); out = np.zeros_like(x)
    out[1:] = np.cumsum(0.5 * (x[1:] + x[:-1]) * dt.reshape((-1,) + (1,) * (x.ndim - 1)), axis=0)
    return out

def _period(z, fs):
    z = z - z.mean(); n = len(z)
    ac = np.fft.irfft(np.abs(np.fft.rfft(z, 2 * n)) ** 2)[:n]
    lo, hi = int(1.2 * fs), min(int(8 * fs), n - 1)   # 推肩单次 1.2–8 s
    if hi <= lo: return 2.5
    return (lo + int(np.argmax(ac[lo:hi]))) / fs

def _peaks(x, dist, prom_frac):
    i = np.where((x[1:-1] > x[:-2]) & (x[1:-1] >= x[2:]))[0] + 1
    if len(i) == 0: return i
    # 拓扑显著度
    prom = np.empty(len(i))
    for k, p in enumerate(i):
        l = x[max(0, p - dist):p + 1].min(); r = x[p:p + dist + 1].min()
        prom[k] = x[p] - max(l, r)
    keep = prom > prom_frac * np.percentile(prom, 90)
    i, prom = i[keep], prom[keep]
    order = np.argsort(-prom); sel = []
    for k in order:
        if all(abs(i[k] - s) >= dist for s in sel): sel.append(i[k])
    return np.array(sorted(sel), dtype=int)

def _vertical(t, lin):
    fs = _fs(t)
    a = _band(lin, fs, 0.12, 3.0)
    v = _band(_cumint(a, t), fs, 0.12, 0)
    p = _band(_cumint(v, t), fs, 0.12, 0)
    return a, v, p, fs

def solve(t, acc, gyr, R, lin):
    t = np.asarray(t, float); lin = np.asarray(lin, float)
    a, v, p, fs = _vertical(t, lin)
    T = _period(p[:, 2], fs)
    dist = max(int(0.55 * T * fs), int(0.8 * fs))
    ev = _peaks(p[:, 2], dist, 0.35)
    # 排除准备动作/手腕转动：要求峰处竖直位移的上推幅度达到典型动作幅度的一半，
    # 手腕旋转只产生角速度和微小线加速度，不会产生竖直位移峰
    if len(ev):
        amp = np.array([p[e, 2] - p[max(0, e - dist):e + 1, 2].min() for e in ev])
        ev = ev[amp > 0.45 * np.median(amp)]
    if MODE == "hp":
        return p - p[0], ev
    st = starts(t, acc, gyr, R, lin, _ev=ev, _p=p, _dist=dist)
    # 分段：每段起点(推举底部)位置归零；段内速度按端点零速(底部静止)线性去漂移，
    # 不强制位置闭合，慢回收保留其真实残差
    raw_a = _band(lin, fs, 0.0, 3.0)
    P = np.zeros_like(lin)
    bounds = list(st) + [len(t)]
    for k in range(len(bounds) - 1):
        s, e = bounds[k], bounds[k + 1]
        if e - s < 3: continue
        tt = t[s:e]; aa = raw_a[s:e] - raw_a[s:e].mean(axis=0) * 0  # 保留三轴真实贡献
        vv = _cumint(aa, tt)
        w = (tt - tt[0]) / (tt[-1] - tt[0])
        vv = vv - w[:, None] * vv[-1]          # 端点零速修正（ZUPT）
        P[s:e] = _cumint(vv, tt)
    if bounds[0] > 0:
        P[:bounds[0]] = 0.0
    return P, ev

def starts(t, acc, gyr, R, lin, _ev=None, _p=None, _dist=None):
    t = np.asarray(t, float)
    if _ev is None:
        a, v, _p, fs = _vertical(t, np.asarray(lin, float))
        T = _period(_p[:, 2], fs); _dist = max(int(0.55 * T * fs), int(0.8 * fs))
        _, _ev = solve(t, acc, gyr, R, lin)
    z = _p[:, 2]; out = []
    for k, e in enumerate(_ev):
        lo = _ev[k - 1] if k else max(0, e - _dist)
        out.append(lo + int(np.argmin(z[lo:e + 1])))
    if len(_ev):
        e = _ev[-1]; hi = min(len(z), e + _dist)
        out.append(e + int(np.argmin(z[e:hi])))
    return np.unique(np.array(out, dtype=int))
