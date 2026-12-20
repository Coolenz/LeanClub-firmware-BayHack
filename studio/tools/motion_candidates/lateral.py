"""Dumbbell lateral raise (left wrist): IMU-only relative displacement. Pure numpy.

Inputs follow the task contract: t [s], acc [g, body], gyr [deg/s, body], R [body->world],
lin [m/s^2, world, gravity removed].  Raw gyro X (low byte corrupted) is never read.

Physical model
--------------
1. Events.  Arm elevation changes the direction of gravity seen in the body frame (R^T z).
   Its first principal component is a 1-D elevation proxy that does not depend on mounting
   or mirroring.  Tops of that proxy are the main peaks; the valley before each top is the
   start of that action.  Low or short excursions (preparation, release) fail a prominence test.
2. Attitude glitches.  R contains isolated out-and-back spikes (1-3 samples, tens of degrees)
   that immediately reverse. They are replaced by the geodesic interpolation of their
   neighbours and `lin` is rebuilt there from the unchanged accelerometer.
3. Position. Use all three measured world axes after repairing attitude outliers.
   Zero-phase regularized double integration uses a cutoff of 0.5 * rep frequency.
   Its fundamental gain is 0.941. Slow drift and absolute position are unobservable.
4. The vertical component distinguishes a raise from a lowering or a pure twist.
   Boundaries mark origins for display only. No end is forced back to its start.
"""
import numpy as np

if __package__:
    from .inertial_reps import integrate
else:
    from inertial_reps import integrate


G0 = 9.80665
_Z = np.array([0.0, 0.0, 1.0])


# --------------------------------------------------------------------------- SO(3)
def _hat(w):
    out = np.zeros(w.shape[:-1] + (3, 3))
    out[..., 0, 1] = -w[..., 2]
    out[..., 0, 2] = w[..., 1]
    out[..., 1, 0] = w[..., 2]
    out[..., 1, 2] = -w[..., 0]
    out[..., 2, 0] = -w[..., 1]
    out[..., 2, 1] = w[..., 0]
    return out


def _exp(w):
    th = np.linalg.norm(w, axis=-1)
    small = th < 1e-8
    ths = np.where(small, 1.0, th)
    a = np.where(small, 1.0 - th ** 2 / 6.0, np.sin(ths) / ths)
    b = np.where(small, 0.5 - th ** 2 / 24.0, (1.0 - np.cos(ths)) / ths ** 2)
    K = _hat(w)
    return np.eye(3) + a[..., None, None] * K + b[..., None, None] * (K @ K)


def _log(Rm):
    c = np.clip((np.trace(Rm, axis1=-2, axis2=-1) - 1.0) / 2.0, -1.0, 1.0)
    th = np.arccos(c)
    v = 0.5 * np.stack([Rm[..., 2, 1] - Rm[..., 1, 2],
                        Rm[..., 0, 2] - Rm[..., 2, 0],
                        Rm[..., 1, 0] - Rm[..., 0, 1]], -1)
    s = np.sin(th)
    k = np.where(th < 1e-6, 1.0 + th ** 2 / 6.0, th / np.where(s == 0, 1.0, s))
    return v * k[..., None]


def _rel(A, B):
    """Body-frame relative rotation A^T B for stacks."""
    return np.einsum("nji,njk->nik", A, B)


# --------------------------------------------------------------------------- sanitising
def _repair_attitude(t, R, acc, lin):
    """Replace isolated out-and-back attitude spikes; rebuild lin only at those samples.
    A step is implausible when its implied rate exceeds 400 deg/s (wrist motion here is
    below ~200 deg/s); the out-and-back geometry confirmation protects real fast moves."""
    N = len(R)
    R = R.copy()
    lin = lin.copy()
    fixed = np.zeros(N, bool)
    if N < 8:
        return R, lin, fixed
    step = np.linalg.norm(_log(_rel(R[:-1], R[1:])), axis=1)
    bad = step > np.deg2rad(400.0) * np.diff(t)          # per-step rate threshold
    i = 1
    while i < N - 1:
        done = False
        for L in (1, 2, 3):
            j = i + L                         # first good sample after the block
            if j >= N:
                break
            a_in, a_out = step[i - 1], step[j - 1]
            if bad[i - 1] and bad[j - 1]:
                skip = np.linalg.norm(_log(R[i - 1].T @ R[j]))
                if skip < 0.5 * min(a_in, a_out):
                    rv = _log(R[i - 1].T @ R[j])
                    for m in range(i, j):
                        R[m] = R[i - 1] @ _exp(rv * (m - i + 1) / (L + 1))
                        lin[m] = R[m] @ (acc[m] * G0) - G0 * _Z
                        fixed[m] = True
                    i = j
                    done = True
                    break
        if not done:
            i += 1
    return R, lin, fixed


# --------------------------------------------------------------------------- events
def _boxcar(x, n):
    n = max(1, int(n) | 1)
    if n == 1:
        return x.copy()
    pad = n // 2
    k = np.ones(n) / n
    xp = np.pad(x, ((pad, pad),) + ((0, 0),) * (x.ndim - 1), mode="edge")
    if x.ndim == 1:
        return np.convolve(xp, k, "valid")
    return np.stack([np.convolve(xp[:, i], k, "valid") for i in range(x.shape[1])], 1)


def _proxy(t, R):
    fs = 1.0 / np.median(np.diff(t))
    g = R[:, 2, :]                            # world z expressed in the body frame (R^T z)
    g = _boxcar(g, 0.15 * fs)
    gc = g - np.median(g, 0)
    _, v = np.linalg.eigh(gc.T @ gc)
    s = gc @ v[:, -1]
    if np.median(s) > 0.5 * (s.max() + s.min()):   # the rest pose (most of the time) is the bottom
        s = -s
    return s, fs


def _period(s, fs):
    x = s - s.mean()
    n = len(x)
    f = np.fft.rfft(x, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    ac /= ac[0] + 1e-12
    lo, hi = max(2, int(0.8 * fs)), min(n - 1, int(8.0 * fs))
    if hi - lo < 4:
        return 2.0
    seg = ac[lo:hi]
    cand = np.flatnonzero((seg[1:-1] >= seg[:-2]) & (seg[1:-1] > seg[2:])) + 1
    if len(cand) == 0:
        return (lo + int(np.argmax(seg))) / fs
    best = seg[cand].max()
    first = cand[seg[cand] >= 0.6 * best][0]      # fundamental, not a multiple of it
    return (lo + first) / fs


def _peaks(s, fs, T):
    lo, hi = np.percentile(s, 5), np.percentile(s, 95)
    rng = hi - lo
    if rng <= .12:
        return np.zeros(0, int)
    thr = lo + 0.5 * rng
    mind = int(0.5 * T * fs)
    cand = np.where((s[1:-1] >= s[:-2]) & (s[1:-1] > s[2:]) & (s[1:-1] > thr))[0] + 1
    cand = cand[np.argsort(-s[cand])]
    keep = []
    for c in cand:
        if all(abs(c - k) >= mind for k in keep):
            keep.append(c)
    keep = np.array(sorted(keep), int)
    out = []
    for i, p in enumerate(keep):
        a = keep[i - 1] if i > 0 else max(0, p - int(T * fs))
        b = keep[i + 1] if i + 1 < len(keep) else min(len(s) - 1, p + int(T * fs))
        if s[p] - s[a:p + 1].min() > 0.4 * rng and s[p] - s[p:b + 1].min() > 0.4 * rng:
            out.append(p)
    return np.array(out, int)


def _segments(t, s, fs):
    T = _period(s, fs)
    pk = _peaks(s, fs, T)
    if len(pk) == 0:
        e = np.zeros(0, int)
        return pk, e, e, s, fs, T
    if len(pk) >= 3:
        T = float(np.median(np.diff(t[pk])))      # movement period from the detected actions
    tol = 0.02 * float(np.ptp(s))               # near-bottom tolerance (fraction of proxy range)
    st = []
    for i, p in enumerate(pk):
        a = pk[i - 1] if i > 0 else max(0, p - int(T * fs))
        seg = s[a:p + 1]
        near = np.flatnonzero(seg <= seg.min() + tol)
        st.append(a + int(near[-1]))            # last near-bottom sample before the ascent
    st = np.array(st, int)
    en = list(st[1:])
    p = pk[-1]
    b = min(len(s) - 1, p + int(T * fs))
    seg = s[p:b + 1]
    near = np.flatnonzero(seg <= seg.min() + tol)
    en.append(p + int(near[0]))                 # first near-bottom sample after the last top
    return pk, st, np.array(en, int), s, fs, T


def replay(t, acc, gyr, R, lin):
    """Return the continuous position, accepted peaks, and per-raise bounds."""
    t, acc, R, lin = (np.asarray(x, float) for x in (t, acc, R, lin))
    empty = np.empty(0, int)
    none = np.zeros((len(t), 3)), empty, empty
    if (len(t) < 16 or np.any(np.diff(t) <= 0)
            or not all(np.isfinite(x).all() for x in (t, acc, R, lin))):
        return none
    R, lin, _ = _repair_attitude(t, R, acc, lin)
    s, fs = _proxy(t, R)
    if np.ptp(s) < .12:
        return none
    # PCA sign is arbitrary. Start with the longer resting posture; if the
    # sign is wrong, the detected "peaks" are actually low on the vertical axis.
    for proxy in (s, -s):
        pk, st, en, _, _, period = _segments(t, proxy, fs)
        if not len(pk):
            continue
        p = integrate(t, lin, period, .5)
        # A rotating wrist at a stationary position cannot produce a raise.
        ok = p[pk, 2] - np.maximum(p[st, 2], p[en, 2]) >= .08
        if ok.any():
            return p - p[0], pk[ok], np.r_[st, en[-1]]
    return none


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
