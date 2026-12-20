"""Bent-over row. Count repeated changes in grip posture, then verify motion.

Estimate the pull axis from the actual 3D motion only for peak timing and
excursion checks. The three displacement axes stay independent. A partial
Y/Z correction limits the impact of gyro noise on estimated tilt.
"""
import numpy as np

if __package__:
    from .inertial_reps import displacement
else:
    from inertial_reps import displacement


def _smooth_ma(x, n):
    n = max(1, int(n))
    if n == 1:
        return np.array(x, float, copy=True)
    k = np.ones(n) / n
    pad = (n // 2, n - 1 - n // 2)
    if x.ndim == 1:
        return np.convolve(np.pad(x, pad, mode="edge"), k, "valid")
    return np.column_stack([_smooth_ma(x[:, i], n) for i in range(x.shape[1])])


def _acf_period(x, dt, lo_s=0.8, hi_s=6.0):
    x = np.asarray(x, float)
    x = x - x.mean()
    n = len(x)
    if n < 16 or not np.isfinite(x).all():
        return None
    ac = np.fft.irfft(np.abs(np.fft.rfft(x, 2 * n)) ** 2)[:n]
    if ac[0] <= 0:
        return None
    ac = ac / ac[0]
    a, b = int(lo_s / dt), min(int(hi_s / dt), n - 1)
    if b <= a + 2:
        return None
    return float((a + int(np.argmax(ac[a:b]))) * dt)


def _local_peaks(y, min_dist):
    idx = np.flatnonzero((y[1:-1] > y[:-2]) & (y[1:-1] >= y[2:])) + 1
    if len(idx) == 0:
        return np.empty(0, int)
    keep = []
    for i in idx[np.argsort(-y[idx], kind="stable")]:
        if all(abs(i - j) >= min_dist for j in keep):
            keep.append(int(i))
    return np.array(sorted(keep), int)


def _prominence(y, i, lim):
    n = len(y)
    l = i
    while l > max(0, i - lim) and y[l - 1] <= y[i]:
        l -= 1
    r = i
    while r < min(n - 1, i + lim) and y[r + 1] <= y[i]:
        r += 1
    return float(y[i] - max(y[l:i + 1].min(), y[i:r + 1].min()))


def _strong_peaks(y, period, dt, rel=0.4):
    pk = _local_peaks(y, int(.35 * period / dt))
    if len(pk) == 0:
        return pk, np.empty(0)
    pr = np.array([_prominence(y, i, int(1.5 * period / dt)) for i in pk])
    sel = pr > rel * np.percentile(pr, 75)
    return pk[sel], pr[sel]


# --------------------------------------------------------------------------- posture cycle
def _posture_signal(t, R, dt):
    """Normalised posture cycle: PC1 of the device-frame gravity direction, smoothed ~0.09 s,
    oriented so the opening pose is at the low extreme (phases() convention)."""
    x = R[:, 2, :] - np.median(R[:, 2, :], axis=0)
    if len(x) < 8 or not np.isfinite(x).all():
        return None, None, 0.0
    ax = np.linalg.svd(x, full_matrices=False)[2][0]
    w = max(1, int(round(.09 / dt)))
    s = _smooth_ma(x @ ax, 2 * w + 1)
    lo, hi = np.percentile(s, [8, 92])
    rng = float(hi - lo)
    if rng < 1e-9:
        return s, None, rng
    y = (s - lo) / rng
    if np.median(y[:3 * w]) > .5:
        s = -s
        lo2, hi2 = np.percentile(s, [8, 92])
        y = (s - lo2) / max(hi2 - lo2, 1e-9)
    return s, y, rng


def _phases_peaks(t, y, period, dt):
    """Posture peaks: local maxima above 0.70, separated by a valley below 0.32."""
    idx = np.flatnonzero((y[1:-1] > y[:-2]) & (y[1:-1] >= y[2:]) & (y[1:-1] > .70)) + 1
    peaks = []
    for i in idx:
        if not peaks or (t[i] - t[peaks[-1]] > .45 * period and y[peaks[-1]:i + 1].min() < .32):
            peaks.append(int(i))
        elif y[i] > y[peaks[-1]]:
            peaks[-1] = int(i)
    return np.array(peaks, int)


def _cyclic_ok(t, peaks, period):
    """A group is 'clearly cyclic' if intervals are regular: median |interval change| and
    interval MAD both <= 20% of the period (a single pause does not break this)."""
    if len(peaks) < 4:
        return False
    iv = np.diff(t[peaks])
    if len(iv) < 3 or np.median(iv) <= 0:
        return False
    mad = np.median(np.abs(iv - np.median(iv))) / np.median(iv)
    dmed = np.median(np.abs(np.diff(iv))) / period if len(iv) >= 3 else 0.0
    return bool(mad <= 0.20 and dmed <= 0.20)


def _grip_angles(R, peaks):
    """Angle (deg) between the device-frame gravity direction at each peak and the median
    grip direction of all peaks. Put-down events rotate the device far from the rep grip."""
    if len(peaks) == 0:
        return np.empty(0)
    gb = R[peaks, 2, :]
    med = np.median(gb, axis=0)
    med = med / max(np.linalg.norm(med), 1e-12)
    return np.degrees(np.arccos(np.clip(gb @ med, -1, 1)))


def _fallback_peaks(t, R, s, period, dt):
    """Strong posture peaks, cleaned of put-down-the-weight events by two physical rules:
    (1) close-pair resolution: two peaks <0.65T apart cannot both be reps; drop the one
        whose grip posture is farther from the rep grip (tie-break: prominence farther
        from the median prominence).
    (2) edge trim: an outermost peak is dropped only if BOTH its grip angle (>35 deg and
        >5x the median grip angle) and its prominence (>2x median) are extreme, as when
        the device is stood up / put down rather than pulled. Interior peaks are kept
        even with large grip angles (end-of-set swing), so counts are not forced.
    """
    pk, pr = _strong_peaks(s, period, dt)
    if len(pk) == 0:
        return pk
    ang = _grip_angles(R, pk)
    pk = list(pk); pr = list(pr); ang = list(ang)
    changed = True
    while changed and len(pk) > 2:
        changed = False
        iv = np.diff(t[pk]) / period
        bad = np.where(iv < 0.65)[0]
        if len(bad):
            i = int(bad[np.argmin(iv[bad])])
            med_pr = np.median(pr)
            if abs(ang[i] - ang[i + 1]) >= 5.0:
                drop = i if ang[i] > ang[i + 1] else i + 1
            else:
                drop = i if abs(np.log(max(pr[i], 1e-12) / med_pr)) > abs(np.log(max(pr[i + 1], 1e-12) / med_pr)) else i + 1
            del pk[drop], pr[drop], ang[drop]
            changed = True
    while len(pk) > 3:
        med_a = np.median(ang); med_pr = np.median(pr)
        drop_first = ang[0] > max(35.0, 5 * med_a) and pr[0] > 2 * med_pr
        drop_last = ang[-1] > max(35.0, 5 * med_a) and pr[-1] > 2 * med_pr
        if drop_first:
            del pk[0], pr[0], ang[0]
        elif drop_last:
            del pk[-1], pr[-1], ang[-1]
        else:
            break
    return np.array(pk, int)


def _refine_to_displacement(t, P, peaks, period, dt):
    """Move each posture peak to the local extremum of P along its principal axis (+-0.2T),
    axis oriented so the selected peaks are the maximum side."""
    n = len(t)
    if len(peaks) == 0:
        return peaks
    lo = max(0, int(peaks[0] - .5 * period / dt))
    hi = min(n, int(peaks[-1] + .5 * period / dt) + 1)
    X = P[lo:hi] - P[lo:hi].mean(0)
    if not np.isfinite(X).all() or (X ** 2).sum() < 1e-12:
        return peaks
    u = np.linalg.svd(X, full_matrices=False)[2][0]
    pc = P @ u
    # orient: selected peaks should sit on the maximum side relative to the block median
    if np.median(pc[peaks]) < np.median(pc[lo:hi]):
        pc = -pc
    half = int(.2 * period / dt)
    out = []
    for k in peaks:
        a, b = max(0, k - half), min(n, k + half + 1)
        out.append(a + int(np.argmax(pc[a:b])))
    out = np.array(sorted(set(out)), int)
    if len(out) >= 2 and np.diff(t[out]).min() < .3 * period:
        return peaks
    return out


def _find_events(t, R, P, s, y, period, dt):
    if s is None or y is None or period is None:
        return np.empty(0, int)
    pk = _phases_peaks(t, y, period, dt)
    if _cyclic_ok(t, pk, period):
        chosen = pk
    else:
        chosen = _fallback_peaks(t, R, s, period, dt)
    if len(chosen) == 0:
        return chosen
    return _refine_to_displacement(t, P, chosen, period, dt)


def _estimate(t, acc, gyr, R, lin):
    t = np.asarray(t, float).ravel()
    n = len(t)
    if n < 8:
        return np.zeros((n, 3)), np.empty(0, int)
    gyr = np.nan_to_num(np.asarray(gyr, float).reshape(n, 3))
    R = np.nan_to_num(np.asarray(R, float).reshape(n, 3, 3))
    lin = np.nan_to_num(np.asarray(lin, float).reshape(n, 3))
    if not np.all(np.isfinite(t)) or not np.all(np.diff(t) > 0):
        return np.zeros((n, 3)), np.empty(0, int)
    dt = float(np.median(np.diff(t)))

    s, y, rng = _posture_signal(t, R, dt)
    period = _acf_period(s, dt) if s is not None else None
    if period is None:
        # fall back to the dominant axis of the linear acceleration itself
        X = lin - np.median(lin, axis=0)
        if np.isfinite(X).all() and (X ** 2).sum() > 0:
            ax = np.linalg.svd(X[::max(1, n // 400)], full_matrices=False)[2][0]
            period = _acf_period(X @ ax, dt)
    valid = period is not None and period >= 4 * dt
    # If posture is uninformative, retain the continuous position estimate
    # but do not infer any events from it.
    P = displacement(t, gyr, R, lin, period if valid else 2., tilt_gain=.5)
    P -= P[0].copy()
    if not valid or rng < .12:
        return P, np.empty(0, int)
    events = _find_events(t, R, P, s, y, period, dt)
    events = events[(events >= 0) & (events < n)] if len(events) else events
    return P, np.asarray(events, int)


def replay(t, acc, gyr, R, lin):
    """Mark return valleys for display without artificially closing the paths."""
    p, peaks = _estimate(t, acc, gyr, R, lin)
    t = np.asarray(t, float)
    if not len(peaks):
        return p, peaks, np.empty(0, int)
    dt = np.median(np.diff(t))
    period = np.median(np.diff(t[peaks])) if len(peaks) > 1 else 2.0
    radius = max(3, int(.75 * period / dt))
    # A rotation at a fixed point can mimic posture peaks. Require a
    # translation on BOTH sides of the peak, using the measured pull axis.
    centered = p - np.median(p, axis=0)
    axis = np.linalg.svd(centered, full_matrices=False)[2][0]
    x = centered @ axis
    if np.median(x[peaks]) < np.median(x):
        x = -x
    edges = []
    keep = []
    for i, peak in enumerate(peaks):
        a = max(0, peak - radius, peaks[i - 1] + 1 if i else 0)
        b = min(len(t) - 1, peak + radius, peaks[i + 1] - 1 if i + 1 < len(peaks) else len(t) - 1)
        if a >= peak or b <= peak:
            continue
        lo = a + int(np.argmin(x[a:peak]))
        hi = peak + 1 + int(np.argmin(x[peak + 1:b + 1]))
        if x[peak] - max(x[lo], x[hi]) >= .045:
            keep.append(peak)
            edges.append((lo, hi))
    if not keep:
        return p, np.empty(0, int), np.empty(0, int)
    starts = np.array([edge[0] for edge in edges] + [edges[-1][1]], int)
    return p, np.array(keep, int), starts


def starts(*args):
    return replay(*args)[2]


def solve(*args):
    return replay(*args)[:2]
