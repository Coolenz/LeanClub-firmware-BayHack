"""Bent-over row IMU solver (pure numpy).

Physics:
- GX low byte corrupt -> body angular rate is re-derived from consecutive R:
  w_k = vee(log(R_k^T R_{k+1}))/dt ; raw gyr is not used.
- Torso is inclined, so the pull direction is NOT world Z: the motion axis
  is the 3D principal axis of band-passed world linear acceleration during
  active time. All three world axes are integrated (no projection squeeze).
- Rest vs preparation: rest = |acc|~1g and low rotation rate; preparation =
  motion before the rhythmic block (amplitude/period inconsistent reps).
- Drift: per-rep segments (starts()) begin at velocity ~0 (bottom of row);
  inside a segment velocity is integrated then a linear trend is removed so
  v(end)=0 (ZUPT-like, accel bias assumption). Position is NOT forced closed.
"""
import numpy as np

MODE = "A"  # "A": global highpass integration, "B": per-rep ZUPT segments


def _smooth(x, n):
    n = max(1, int(n))
    if n <= 1:
        return x.copy()
    k = np.ones(n) / n
    if x.ndim == 1:
        return np.convolve(np.pad(x, (n // 2, n - 1 - n // 2), mode="edge"), k, "valid")
    return np.stack([_smooth(x[:, i], n) for i in range(x.shape[1])], 1)


def _rate_from_R(t, R):
    dt = np.diff(t)
    Rr = np.einsum("nji,njk->nik", R[:-1], R[1:])
    c = np.clip((np.trace(Rr, axis1=1, axis2=2) - 1) / 2, -1, 1)
    ang = np.arccos(c)
    v = np.stack([Rr[:, 2, 1] - Rr[:, 1, 2], Rr[:, 0, 2] - Rr[:, 2, 0], Rr[:, 1, 0] - Rr[:, 0, 1]], 1)
    s = np.sin(ang)
    f = np.where(s > 1e-9, ang / (2 * np.maximum(s, 1e-9)), 0.5)
    w = v * f[:, None] / np.maximum(dt, 1e-6)[:, None]
    w = np.vstack([w, w[-1:]])
    return np.degrees(w)


def _fs(t):
    return 1.0 / np.median(np.diff(t))


def _analyse(t, acc, gyr, R, lin):
    t = np.asarray(t, float); acc = np.asarray(acc, float)
    R = np.asarray(R, float); lin = np.asarray(lin, float)
    lin = np.nan_to_num(lin)
    fs = _fs(t)
    w = _rate_from_R(t, R)  # replaces corrupted GX (whole gyro re-derived)
    # band-pass: remove slow bias (2 s mean) and high freq noise (~0.1 s)
    lb = lin - _smooth(lin, 2.0 * fs)
    lb = _smooth(lb, 0.1 * fs)
    # rest detection
    still = (_smooth(np.abs(np.linalg.norm(acc, axis=1) - 1.0), 0.3 * fs) < 0.04) & \
            (_smooth(np.linalg.norm(w, axis=1), 0.3 * fs) < 15)
    energy = _smooth(np.linalg.norm(lb, axis=1), 0.5 * fs)
    act = (~still) & (energy > 0.25 * np.percentile(energy, 90))
    sel = act if act.sum() > fs else np.ones(len(t), bool)
    C = np.cov(lb[sel].T)
    ev, evec = np.linalg.eigh(C)
    ax = evec[:, -1]
    # orient axis: positive = pull direction; take sign so that it opposes
    # gravity component (rows lift against gravity even with tilted torso)
    if ax[2] < 0:
        ax = -ax
    # displacement proxy along axis via highpassed double integration
    a1 = lb @ ax
    v1 = np.cumsum(a1) / fs; v1 = v1 - _smooth(v1, 2.0 * fs)
    p1 = np.cumsum(v1) / fs; p1 = p1 - _smooth(p1, 2.0 * fs)
    return dict(fs=fs, lb=lb, still=still, act=act, ax=ax, p1=p1, w=w, t=t, lin=lin)


def _period(x, fs):
    x = x - x.mean()
    n = len(x)
    f = np.fft.rfft(x, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    lo, hi = int(0.8 * fs), min(int(8 * fs), n - 1)
    if hi <= lo:
        return 2.0
    return (lo + np.argmax(ac[lo:hi])) / fs


def _peaks(x, mind, prom):
    i = np.where((x[1:-1] > x[:-2]) & (x[1:-1] >= x[2:]))[0] + 1
    i = i[x[i] > prom]
    keep = []
    for k in i[np.argsort(-x[i])]:
        if all(abs(k - j) >= mind for j in keep):
            keep.append(k)
    return np.array(sorted(keep), int)


def _events(d):
    fs, p1, act = d["fs"], d["p1"], d["act"]
    x = p1.copy()
    x[~act] = np.minimum(x[~act], 0)
    T = _period(np.where(act, p1, 0.0), fs)
    pk = _peaks(x, int(0.55 * T * fs), 0.0)
    if len(pk) == 0:
        return pk, T
    amp = x[pk]
    med = np.median(amp)
    pk = pk[amp > 0.6 * med]
    # trim preparation (head) and lowering/settling (tail): an edge peak is
    # dropped when its interval to the neighbour deviates from the median
    # cadence or its amplitude is far below the block median.
    def bad(i, j):
        di = np.diff(pk) / fs
        md = np.median(di)
        return abs(di[j] - md) > 0.35 * md or x[pk[i]] < 0.6 * np.median(x[pk])
    while len(pk) > 3 and bad(0, 0):
        pk = pk[1:]
    while len(pk) > 3 and bad(-1, -1):
        pk = pk[:-1]
    return pk, T


def starts(t, acc, gyr, R, lin):
    d = _analyse(t, acc, gyr, R, lin)
    pk, T = _events(d)
    p1, fs = d["p1"], d["fs"]
    s = []
    half = int(0.6 * T * fs)
    for k in pk:
        a = max(0, k - half)
        s.append(a + int(np.argmin(p1[a:k + 1])))
    return np.array(sorted(set(s)), int)


def _integrate_seg(a, fs):
    v = np.cumsum(a, 0) / fs
    n = len(v)
    if n > 1:
        r = np.arange(n)[:, None] / (n - 1)
        v = v - r * v[-1]           # linear velocity-drift removal, v_end=0
    v[0] = 0
    p = np.cumsum(v, 0) / fs
    return p - p[0]


def solve(t, acc, gyr, R, lin):
    d = _analyse(t, acc, gyr, R, lin)
    pk, T = _events(d)
    fs, n = d["fs"], len(d["t"])
    a = d["lin"] - _smooth(d["lin"], 4.0 * fs)  # slow bias removal, all 3 axes
    a = _smooth(a, 0.05 * fs)
    P = np.zeros((n, 3))
    if MODE == "A":
        v = np.cumsum(a, 0) / fs; v -= _smooth(v, 2 * fs)
        p = np.cumsum(v, 0) / fs; p -= _smooth(p, 2 * fs)
        P = p
    else:
        s = list(starts(t, acc, gyr, R, lin))
        b = s + [n]
        for i in range(len(s)):
            P[b[i]:b[i + 1]] = _integrate_seg(a[b[i]:b[i + 1]], fs)
    P[d["still"]] = P[d["still"]] * 0.0 if MODE == "B" else P[d["still"]]
    return P, np.asarray(pk, int)
