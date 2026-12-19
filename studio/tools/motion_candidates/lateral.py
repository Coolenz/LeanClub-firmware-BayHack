"""Lateral-raise (left wrist) per-rep displacement. Pure numpy, IMU-only.
Physics: arm elevation changes the gravity direction seen in the body frame
(R^T z). Its dominant principal component is a 1-D elevation proxy, robust to
mirroring and mounting. Peaks of that proxy = top of each rep; valleys between
reps = rest at bottom (zero velocity) -> per-rep reset. Position = double
integral of world linear acc with ZUPT: velocity drift removed linearly so
v=0 at both bottom endpoints. Position is NOT forced to close; all 3 axes kept.
Raw gyro X is never used (low byte corrupted)."""
import numpy as np

MODE = "B"  # A: ZUPT linear velocity de-drift; B: + lowpass & rest-window bias removal


def _smooth(x, n):
    n = max(1, int(n) | 1)
    if n == 1:
        return x.copy()
    k = np.ones(n) / n
    pad = n // 2
    xp = np.pad(x, ((pad, pad),) + ((0, 0),) * (x.ndim - 1), mode="edge")
    if x.ndim == 1:
        return np.convolve(xp, k, "valid")
    return np.stack([np.convolve(xp[:, i], k, "valid") for i in range(x.shape[1])], 1)


def _proxy(t, R):
    fs = 1.0 / np.median(np.diff(t))
    g = np.einsum("nji,j->ni", R, np.array([0.0, 0.0, 1.0]))  # world z in body
    g = _smooth(g, 0.15 * fs)
    gc = g - np.median(g, 0)
    w, v = np.linalg.eigh(gc.T @ gc)
    s = gc @ v[:, -1]
    # orient so that rest (most common state, bottom) is low
    if np.median(s) > 0.5 * (s.max() + s.min()):
        s = -s
    return s, fs


def _period(s, fs):
    x = s - s.mean()
    n = len(x)
    f = np.fft.rfft(x, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    ac /= ac[0] + 1e-12
    lo, hi = int(1.0 * fs), min(n - 1, int(8.0 * fs))
    if hi <= lo:
        return 2.0
    return (lo + int(np.argmax(ac[lo:hi]))) / fs


def _peaks(t, R):
    s, fs = _proxy(t, R)
    T = _period(s, fs)
    lo, hi = np.percentile(s, 5), np.percentile(s, 95)
    thr = lo + 0.5 * (hi - lo)
    mind = int(0.5 * T * fs)
    cand = np.where((s[1:-1] >= s[:-2]) & (s[1:-1] > s[2:]) & (s[1:-1] > thr))[0] + 1
    cand = cand[np.argsort(-s[cand])]
    keep = []
    for c in cand:
        if all(abs(c - k) >= mind for k in keep):
            keep.append(c)
    keep = np.array(sorted(keep), int)
    # prominence: must drop well below threshold on both sides (excludes prep fidgets)
    out = []
    for i, p in enumerate(keep):
        a = keep[i - 1] if i > 0 else max(0, p - int(T * fs))
        b = keep[i + 1] if i + 1 < len(keep) else min(len(s) - 1, p + int(T * fs))
        if s[p] - s[a:p + 1].min() > 0.4 * (hi - lo) and s[p] - s[p:b + 1].min() > 0.4 * (hi - lo):
            out.append(p)
    return np.array(out, int), s, fs, T


def _starts_from(peaks, s, fs, T):
    st = []
    for i, p in enumerate(peaks):
        a = peaks[i - 1] if i > 0 else max(0, p - int(T * fs))
        st.append(a + int(np.argmin(s[a:p + 1])))
    return np.array(st, int)


def starts(t, acc, gyr, R, lin):
    pk, s, fs, T = _peaks(np.asarray(t, float), np.asarray(R, float))
    return _starts_from(pk, s, fs, T)


def _seg(t, a, mode, fs):
    n = len(t)
    if mode == "B":
        a = _smooth(a, 0.1 * fs)          # drop sensor/tremor noise above ~5 Hz
        w = max(2, int(0.1 * fs))          # rest windows at both ends (v~0, a~0)
        a = a - 0.5 * (a[:w].mean(0) + a[-w:].mean(0))  # residual bias at rest
    dt = np.diff(t)[:, None]
    v = np.vstack([np.zeros((1, 3)), np.cumsum(0.5 * (a[1:] + a[:-1]) * dt, 0)])
    tau = (t - t[0]) / max(t[-1] - t[0], 1e-9)
    v = v - tau[:, None] * v[-1]  # ZUPT: zero velocity at both rest ends
    p = np.vstack([np.zeros((1, 3)), np.cumsum(0.5 * (v[1:] + v[:-1]) * dt, 0)])
    return p


def solve(t, acc, gyr, R, lin, mode=None):
    mode = mode or MODE
    t = np.asarray(t, float); lin = np.asarray(lin, float)
    pk, s, fs, T = _peaks(t, np.asarray(R, float))
    st = _starts_from(pk, s, fs, T)
    N = len(t)
    P = np.zeros((N, 3))
    if len(pk) == 0:
        return P, pk
    # segment ends: next rep start, or for last rep the following valley
    ends = list(st[1:])
    p = pk[-1]
    b = min(N - 1, p + int(T * fs))
    ends.append(p + int(np.argmin(s[p:b + 1])))
    for a, e in zip(st, ends):
        if e - a < 3:
            continue
        P[a:e + 1] = _seg(t[a:e + 1], lin[a:e + 1], mode, fs)
        if e + 1 < N:
            P[e + 1:] = 0.0
    return P, pk
