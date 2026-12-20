"""Dumbbell shoulder press, offline. Count sufficient vertical excursions
with a consistent orientation at lockout to reject equipment handling.
Use a common transfer function for all world axes with a 3 Hz rolloff.
"""
import numpy as np

RHO = 0.5            # 高通转折频率 / 动作基频
F_HI = 3.0           # 低通转折频率 Hz
MIN_REP_S = 1.0      # 周期搜索下限 s
MAX_REP_S = 12.0     # 周期搜索上限 s
MIN_SEP = 0.5        # 相邻主峰最小间隔（倍周期）
WIN_REL = 0.75       # 计算上推幅度的窗口（倍周期）
KEEP_REL = 0.5       # 相对典型幅度的最低比例
KEEP_ABS = 0.10      # 幅度绝对下限 m
POSTURE_DEG = 30.0   # 与其余主峰中位姿态的最大夹角
FC_FALLBACK = 0.15   # 找不到周期时的高通转折 Hz


# ----------------------------------------------------------------------------- 基础工具
def _uniform(t, x):
    dt = float(np.median(np.diff(t)))
    n = int(np.floor((t[-1] - t[0]) / dt + 1e-6)) + 1
    g = t[0] + dt * np.arange(n)
    x = np.asarray(x, float)
    if x.ndim == 1:
        return g, dt, np.interp(g, t, x)
    return g, dt, np.column_stack([np.interp(g, t, c) for c in x.T])


def _filt(x, dt, gain):
    """偶对称延拓后在频域做零相位滤波（记录两端等价于零速度边界）。"""
    n = len(x)
    xe = np.concatenate([x, x[::-1]], axis=0)
    f = np.fft.rfftfreq(len(xe), dt)
    g = np.asarray(gain(f), float).reshape((-1,) + (1,) * (x.ndim - 1))
    return np.fft.irfft(np.fft.rfft(xe, axis=0) * g, len(xe), axis=0)[:n]


def _disp_gain(fc, fh):
    wc4 = (2 * np.pi * fc) ** 4

    def gain(f):
        w = 2 * np.pi * f
        h = -(w ** 2) / (w ** 4 + wc4 + 1e-30)
        if fh > 0:
            h = h / (1 + (f / fh) ** 4)
        h[0] = 0.0
        return h
    return gain

def _autocorr(x):
    x = np.asarray(x, float) - np.mean(x)
    n = len(x)
    s = np.fft.rfft(x, 2 * n)
    r = np.fft.irfft(np.abs(s) ** 2)[:n]
    return r / (r[0] + 1e-30)


def _smooth(x, w):
    w = max(1, int(w))
    if w == 1:
        return np.asarray(x, float)
    x = np.asarray(x, float)
    if x.ndim == 1:
        k = np.ones(w) / w
        return np.convolve(np.pad(x, (w // 2, w - 1 - w // 2), mode="edge"), k, "valid")
    return np.column_stack([_smooth(c, w) for c in x.T])


# ----------------------------------------------------------------------------- 周期估计
def _period(lin_u, gyr_u, dt):
    pz = _filt(lin_u[:, 2], dt, _disp_gain(RHO * FC_FALLBACK, F_HI))
    az = np.abs(_filt(lin_u[:, 2], dt, lambda f: 1.0 / (1 + (f / F_HI) ** 4)))
    gm = _smooth(np.linalg.norm(gyr_u, axis=1), max(1, int(round(0.2 / dt))))  # gyr_u is Y/Z only
    r = _autocorr(pz) + _autocorr(az) + _autocorr(gm)
    lo = int(MIN_REP_S / dt)
    hi = min(int(MAX_REP_S / dt), len(r) // 2)
    if hi <= lo + 2 or not np.isfinite(r[lo:hi]).all():
        return None, 0.0
    k = lo + int(np.argmax(r[lo:hi]))
    frac = float(k)
    if 1 <= k < len(r) - 1:
        den = r[k - 1] - 2 * r[k] + r[k + 1]
        if den < 0:
            frac = k + 0.5 * (r[k - 1] - r[k + 1]) / den
    strength = float(r[k] / 3.0)
    return float(frac * dt), strength


# ----------------------------------------------------------------------------- 主峰检测
def _topo_peaks(x, prom):
    idx = np.flatnonzero((x[1:-1] > x[:-2]) & (x[1:-1] >= x[2:])) + 1
    keep = []
    for p in idx:
        l = p
        while l > 0 and x[l - 1] <= x[p]:
            l -= 1
        r = p
        while r < len(x) - 1 and x[r + 1] <= x[p]:
            r += 1
        if x[p] - max(x[l:p + 1].min(), x[p:r + 1].min()) >= prom:
            keep.append(int(p))
    return np.array(keep, dtype=int)


def _greedy(peaks, scores, min_sep):
    order = np.argsort(-scores)
    sel = []
    for k in order:
        if all(abs(int(peaks[k]) - s) >= min_sep for s in sel):
            sel.append(int(peaks[k]))
    return np.array(sorted(sel), dtype=int)


def _median_postures(R_u, peaks):
    if len(peaks) == 0:
        return np.empty(0), np.empty(0, dtype=int)
    # world-up vector expressed in the body frame = third row of R
    ups = R_u[:, 2, :]
    ups = ups / np.maximum(np.linalg.norm(ups, axis=1, keepdims=True), 1e-30)
    med = np.median(ups[peaks], axis=0)
    nrm = np.linalg.norm(med)
    if nrm < 1e-12:
        return np.zeros(len(peaks)), peaks
    med = med / nrm
    ang = np.degrees(np.arccos(np.clip(ups[peaks] @ med, -1.0, 1.0)))
    return ang, peaks


def _detect(t_u, dt, P_u, R_u, T):
    z = P_u[:, 2]
    n = len(z)
    win = max(3, int(round(WIN_REL * T / dt)))
    peaks = _topo_peaks(z, KEEP_ABS)
    if len(peaks) == 0:
        return np.empty(0, dtype=int), np.empty(0)
    rise = np.empty(len(peaks))
    for k, p in enumerate(peaks):
        lo = max(0, p - win)
        hi = min(n, p + win + 1)
        rise[k] = z[p] - max(z[lo:p + 1].min(), z[p:hi].min())
    ang, _ = _median_postures(R_u, peaks)

    # robust "typical" press amplitude from the upper half of candidates
    strong = rise[rise >= KEEP_ABS]
    typical = float(np.median(strong)) if len(strong) else float(rise.max())
    thresh = max(KEEP_ABS, KEEP_REL * typical)
    keep = (rise >= thresh)
    # posture gate: a candidate far from the median press posture is not a press top
    if len(ang) >= 3:
        med_ang = float(np.median(ang))
        keep &= ang <= max(POSTURE_DEG, 2.0 * med_ang + 5.0)

    peaks = peaks[keep]
    if len(peaks) == 0:
        return peaks, rise[keep]
    scores = np.array([z[p] - z[max(0, p - win):p + 1].min() for p in peaks])
    peaks = _greedy(peaks, scores, max(3, int(round(MIN_SEP * T / dt))))
    return peaks, scores


def _bounds_from_events(P_u, events, dt, T):
    z = P_u[:, 2]
    n = len(z)
    if len(events) == 0:
        return np.array([0], dtype=int)
    win = max(3, int(round(WIN_REL * T / dt)))
    starts = []
    for k, e in enumerate(events):
        lo = int(events[k - 1]) if k else max(0, int(e) - win)
        starts.append(lo + int(np.argmin(z[lo:int(e) + 1])))
    e = int(events[-1])
    starts.append(min(n - 1, e + int(np.argmin(z[e:min(n, e + win)]))))
    return np.unique(np.array(starts, dtype=int))


# ----------------------------------------------------------------------------- 主接口
def _prepare(t, acc, gyr, R, lin):
    t = np.asarray(t, float).ravel()
    R = np.asarray(R, float)
    lin = np.asarray(lin, float)
    gyr = np.asarray(gyr, float)
    n = len(t)
    if n < 8 or lin.shape != (n, 3) or R.shape != (n, 3, 3) or gyr.shape != (n, 3):
        return None
    if not (np.all(np.isfinite(t)) and np.all(np.isfinite(lin)) and np.all(np.isfinite(R))
            and np.all(np.isfinite(gyr[:, 1:3]))):
        return None
    dt_t = np.diff(t)
    if not np.all(dt_t > 0):
        return None
    g, dt, lin_u = _uniform(t, lin)
    _, _, gyr_u = _uniform(t, gyr[:, 1:3])   # GX column is never read (low byte corrupted)
    R_u = np.empty((len(g), 3, 3))
    for i in range(3):
        for j in range(3):
            R_u[:, i, j] = np.interp(g, t, R[:, i, j])
    # re-orthonormalize interpolated rotations (batched polar factor)
    U, _, Vt = np.linalg.svd(R_u)
    M = U @ Vt
    neg = np.linalg.det(M) < 0
    if np.any(neg):
        U[neg, :, -1] *= -1
        M[neg] = U[neg] @ Vt[neg]
    R_u = M
    T, strength = _period(lin_u, gyr_u, dt)
    fc = RHO * (1.0 / T) if T else FC_FALLBACK
    P_u = _filt(lin_u, dt, _disp_gain(fc, F_HI))
    return dict(t=t, g=g, dt=dt, lin_u=lin_u, gyr_u=gyr_u, R_u=R_u, P_u=P_u, T=T, strength=strength)


def _detect_consistent(ctx):
    """Detect events on the uniform grid; if >=4 events agree with a median
    interval within 35% of the autocorrelation period, refilter once at that
    period and redetect (shared by solve() and starts())."""
    g, dt, P_u, R_u, T = ctx["g"], ctx["dt"], ctx["P_u"], ctx["R_u"], ctx["T"]
    if T is None:
        return P_u, np.empty(0, dtype=int), T
    ev_u, _ = _detect(g, dt, P_u, R_u, T)
    if len(ev_u) >= 4:
        med = float(np.median(np.diff(g[ev_u])))
        if med > 0 and abs(med - T) / T <= 0.35 and abs(med - T) > 0.05 * T:
            P_u = _filt(ctx["lin_u"], dt, _disp_gain(RHO / med, F_HI))
            ev_u, _ = _detect(g, dt, P_u, R_u, med)
            T = med
    return P_u, ev_u, T


def replay(t, acc, gyr, R, lin):
    ctx = _prepare(t, acc, gyr, R, lin)
    if ctx is None:
        n = len(np.asarray(t).ravel()) if np.asarray(t).size else 0
        return np.zeros((n, 3)), np.empty(0, dtype=int), np.empty(0, dtype=int)
    g, dt = ctx["g"], ctx["dt"]
    P_u, ev_u, T = _detect_consistent(ctx)
    P = np.column_stack([np.interp(ctx["t"], g, P_u[:, i]) for i in range(3)])
    P = P - P[0]
    if len(ev_u):
        ev = np.searchsorted(ctx["t"], g[ev_u])
        ev = np.clip(ev, 0, len(ctx["t"]) - 1).astype(int)
        # keep the genuinely higher original sample if interpolation shifted by one
        for k, e in enumerate(ev):
            cand = [x for x in (e - 1, e, e + 1) if 0 <= x < len(ctx["t"])]
            ev[k] = cand[int(np.argmax(P[cand, 2]))]
        ev = np.unique(ev)
    else:
        ev = np.empty(0, dtype=int)
    if not len(ev) or T is None:
        return P, np.empty(0, int), np.empty(0, int)
    edges = _bounds_from_events(P_u, ev_u, dt, T)
    idx = np.searchsorted(ctx["t"], g[edges])
    return P, ev, np.unique(np.clip(idx, 0, len(P)-1).astype(int))


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
