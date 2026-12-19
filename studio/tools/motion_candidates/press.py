"""卧推轨迹候选算法（纯 numpy）。
物理假设：
- lin 为世界系去重力加速度；手腕主要沿推举主方向往返，主方向由数据 PCA 估计（不假设固定轴），
  其余两轴保留真实积分贡献（离轴偏移）。
- 每次动作底部与顶部锁定处速度近似为零（ZUPT，MODE B），以此消除加速度偏置造成的速度线性漂移；
  不强制位置闭合、不假设臂长或标准路径。
- 不使用 gyr（GX 低字节损坏）；旋腕已通过 R 转到世界系 lin，不把姿态变化当位移。
- 滤波：~6Hz 移动平均抑制冲击；3~4s 滑动均值去除慢漂，仅用于分段，不改输出积分。
"""
import numpy as np

MODE = "B"  # A: 仅底部 ZUPT；B: 底部+顶部 ZUPT


def _smooth(x, n):
    n = max(1, int(n))
    if n <= 1:
        return x.copy()
    k = np.ones(n) / n
    pad = n // 2
    if x.ndim == 1:
        xp = np.pad(x, (pad, n - 1 - pad), mode="edge")
        return np.convolve(xp, k, mode="valid")
    return np.stack([_smooth(x[:, i], n) for i in range(x.shape[1])], 1)


def _cumtrapz(a, t):
    out = np.zeros_like(a)
    dt = np.diff(t)
    if a.ndim == 1:
        out[1:] = np.cumsum(0.5 * (a[1:] + a[:-1]) * dt)
    else:
        out[1:] = np.cumsum(0.5 * (a[1:] + a[:-1]) * dt[:, None], 0)
    return out


def _prep(t, lin):
    t = np.asarray(t, float)
    lin = np.nan_to_num(np.asarray(lin, float))
    fs = 1.0 / np.median(np.diff(t))
    a = _smooth(lin, round(0.08 * fs))
    return t, fs, a


def _axis(a, fs):
    hp = a - _smooth(a, round(3.0 * fs))
    w, v = np.linalg.eigh(np.cov(hp.T))
    u = v[:, -1]
    if u[2] < 0:
        u = -u
    return u


def _period(x, fs):
    """第一个显著自相关峰，避免取到倍频周期。"""
    x = x - x.mean()
    n = len(x)
    f = np.fft.rfft(x, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    ac = ac / (ac[0] + 1e-12)
    lo, hi = int(0.8 * fs), min(n - 1, int(8 * fs))
    if hi <= lo + 2:
        return 2.0
    seg = ac[lo:hi]
    loc = np.where((seg[1:-1] > seg[:-2]) & (seg[1:-1] >= seg[2:]))[0] + 1
    if len(loc) == 0:
        return (lo + np.argmax(seg)) / fs
    good = loc[seg[loc] >= 0.6 * seg[loc].max()]
    return (lo + good[0]) / fs


def _main_pos(t, fs, a, u):
    am = a @ u
    am = am - _smooth(am, round(4 * fs))
    v = _cumtrapz(am, t)
    v = v - _smooth(v, round(4 * fs))
    p = _cumtrapz(v, t)
    p = p - _smooth(p, round(4 * fs))
    return p


def _peaks(x, mind):
    idx = np.where((x[1:-1] > x[:-2]) & (x[1:-1] >= x[2:]))[0] + 1
    idx = idx[np.argsort(-x[idx])]
    keep = []
    for i in idx:
        if all(abs(i - j) >= mind for j in keep):
            keep.append(i)
    return np.array(sorted(keep), int)


def _segment(t, acc, gyr, R, lin):
    t, fs, a = _prep(t, lin)
    u = _axis(a, fs)
    p = _main_pos(t, fs, a, u)
    T = _period(p, fs)
    mind = max(1, int(0.6 * T * fs))
    pk = _peaks(p, mind)
    if len(pk) == 0:
        return t, a, u, pk, np.array([0], int)
    prom = []
    for k, i in enumerate(pk):
        l = pk[k - 1] if k > 0 else max(0, i - mind * 2)
        r = pk[k + 1] if k + 1 < len(pk) else min(len(p) - 1, i + mind * 2)
        prom.append(p[i] - max(p[l:i + 1].min(), p[i:r + 1].min()))
    prom = np.array(prom)
    ref = np.median(prom[prom >= np.median(prom)])
    pk = pk[prom >= 0.35 * ref]  # 弱峰（准备动作/抖动）排除
    if len(pk) == 0:
        return t, a, u, pk, np.array([0], int)
    edges = np.concatenate([[max(0, pk[0] - mind * 2)], pk, [min(len(p) - 1, pk[-1] + mind * 2)]])
    bot = [edges[k] + int(np.argmin(p[edges[k]:edges[k + 1] + 1])) for k in range(len(pk) + 1)]
    return t, a, u, pk, np.array(bot, int)


def starts(t, acc, gyr, R, lin):
    _, _, _, pk, bot = _segment(t, acc, gyr, R, lin)
    return bot[:-1] if len(bot) > 1 else bot


def _integrate_zupt(a, t, knots):
    n = len(t)
    P = np.zeros((n, 3))
    for s, e in zip(knots[:-1], knots[1:]):
        if e - s < 2:
            continue
        tt, aa = t[s:e + 1], a[s:e + 1]
        v = _cumtrapz(aa, tt)
        v = v - np.outer((tt - tt[0]) / (tt[-1] - tt[0]), v[-1])
        P[s:e + 1] = _cumtrapz(v, tt) + P[s]
    return P


def solve(t, acc, gyr, R, lin):
    t, a, u, pk, bot = _segment(t, acc, gyr, R, lin)
    P = np.zeros((len(t), 3))
    if len(pk) == 0:
        return P, pk
    for k in range(len(pk)):
        s, e = bot[k], bot[k + 1]
        knots = [s, pk[k], e] if MODE == "B" else [s, e]
        Pk = _integrate_zupt(a, t, np.array(knots))
        P[s:e + 1] = Pk[s:e + 1] - Pk[s]
    return P, pk
