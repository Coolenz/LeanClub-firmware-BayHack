"""Offline tilt-corrected displacement. Input axes and units follow dispatch.py.
No video samples, target repetitions, assumed paths or endpoint positions.
"""
import numpy as np


def phases(t, R, *, single=False, full_recovery=False):
    """Use device-frame gravity to delimit excursions from the starting pose."""
    empty = np.empty(0, dtype=int)
    if len(t) < 8 or t[-1]-t[0] < 1.5:
        return empty, empty
    x = R[:, 2, :] - np.median(R[:, 2, :], axis=0)
    axis = np.linalg.svd(x, full_matrices=False)[2][0]
    w = max(1, round(.09 / np.median(np.diff(t))))
    a = np.convolve(np.pad(x @ axis, w, mode="edge"),
                    np.ones(2*w+1) / (2*w+1), "valid")
    lo, hi = np.percentile(a, [8, 92])
    if hi-lo < .12:
        return empty, empty
    y = (a-lo)/(hi-lo)
    if np.median(y[:3*w]) > .5:
        y = 1-y
    idx = np.flatnonzero((y[1:-1] > y[:-2]) & (y[1:-1] >= y[2:]) & (y[1:-1] > .70))+1
    peaks = []
    for i in idx:
        if not peaks or (t[i]-t[peaks[-1]] > .95 and min(y[peaks[-1]:i]) < .32):
            peaks.append(i)
        elif y[i] > y[peaks[-1]]:
            peaks[-1] = i
    peaks = np.array(peaks, int)
    if len(peaks) == 0 or (not single and len(peaks) < 2):
        return empty, empty
    if len(peaks) == 1:
        p = peaks[0]
        left, right = np.argmin(y[:p+1]), p + np.argmin(y[p:])
        period = t[right] - t[left]
        if period <= 0:
            return empty, empty
    else:
        period = np.median(np.diff(t[peaks]))
    anchors = []
    for i, j in zip([0, *peaks[:-1]], peaks):
        left = max(i, np.searchsorted(t, t[j]-.65*period))
        anchors.append(left+np.argmin(y[left:j+1]))
    # End the final segment on recovery. The following release is not a rep.
    last = peaks[-1]
    stop = min(len(t), np.searchsorted(t, t[last]+.75*period))
    if stop <= last + 1:
        return empty, empty
    if full_recovery:
        end = last + np.argmin(y[last:stop])
    else:
        idx = np.flatnonzero(y[last:stop] < .15)
        end = last+idx[0] if len(idx) else stop-1
    if end <= last:
        return empty, empty
    return peaks, np.array(anchors+[end], int)


def integrate(t, lin, period, corner):
    """Regularize world acceleration directly, without inferring any tilt."""
    return displacement(t, None, None, lin, period, corner=corner, tilt_gain=0.)


def _correct_tilt(t, gyr, R, a, uniform, omega, cutoff, tilt_gain):
    # Compare attitude increments to gyro Y/Z in the device frame.
    # No dynamic correction is inferred about the faulty device X axis.
    gyz = np.deg2rad(gyr[:, 1:3])
    delta = R[:-1].transpose(0, 2, 1) @ R[1:]
    y = (delta[:, 0, 2]-delta[:, 2, 0])*.5
    z = (delta[:, 1, 0]-delta[:, 0, 1])*.5
    err = (gyz[1:]+gyz[:-1])*.5 - np.stack([y, z], axis=1)/np.diff(t)[:, None]
    dw = np.einsum("nij,nj->ni", R[:-1, :, 1:], err)
    w = uniform(np.vstack([dw, dw[-1]]))
    # Suppress sub-cycle gyro bias before correcting the world specific force.
    band = omega**4 / (omega**4 + (.6*cutoff)**4)
    transfer = -1j*omega / (omega**2 + (.5*cutoff)**2) * band
    theta = np.fft.irfft(np.fft.rfft(w, axis=0)*transfer[:, None], n=len(w), axis=0)
    theta *= tilt_gain
    angle = np.linalg.norm(theta, axis=1, keepdims=True)
    axis = theta / np.maximum(angle, 1e-12)
    cross = np.cross(axis, a + [0, 0, 9.80665])
    a += np.sin(angle)*cross + (1-np.cos(angle))*np.cross(axis, cross)
    return a


def displacement(t, gyr, R, lin, period, *, corner=.6, tilt_gain=1.):
    """Regularized double integration on a uniform time grid, in metres."""
    dt = np.median(np.diff(t))
    grid = np.arange(t[0], t[-1]+.5*dt, dt)
    pad = max(1, round(2*period/dt))

    def uniform(x):
        values = np.column_stack([np.interp(grid, t, col) for col in x.T])
        return np.pad(values, ((pad, pad), (0, 0)), mode="reflect")

    a = uniform(lin)
    freq = np.fft.rfftfreq(len(a), dt)
    omega = 2*np.pi*freq
    cutoff = 2*np.pi/period

    if tilt_gain:
        a = _correct_tilt(t, gyr, R, a, uniform, omega, cutoff, tilt_gain)
    # Identical response on all three axes. At the fundamental the gain
    # relative to ideal integration is 1/(1+corner**4). DC is unobservable.
    H = -omega**2 / (omega**4 + (corner*cutoff)**4)
    q = np.fft.irfft(np.fft.rfft(a, axis=0)*H[:, None], n=len(a), axis=0)[pad:-pad]
    return np.column_stack([np.interp(t, grid, col) for col in q.T])


def analyze(t, gyr, R, lin, vertical=False, *, full_recovery=False, corner=.6):
    """Shared posture-based replay. The defaults retain the previous solver."""
    if not np.all(np.diff(t) > 0) or not all(np.isfinite(x).all() for x in (t, gyr[:, 1:], R, lin)):
        raise ValueError("Expected finite IMU inputs and increasing sample times")
    events, bounds = phases(t, R, single=full_recovery, full_recovery=full_recovery)
    empty = np.empty(0, dtype=int)
    if not len(events) or np.max(np.linalg.norm(lin, axis=1)) < .08:
        return np.zeros_like(lin), empty, empty
    period = (np.median(np.diff(t[events])) if len(events) > 1
              else t[bounds[-1]] - t[bounds[0]])
    if period <= 0:
        return np.zeros_like(lin), empty, empty
    p = displacement(t, gyr, R, lin, period, corner=corner)
    valid = []
    for i, (lo, hi) in enumerate(zip(bounds, bounds[1:])):
        if hi-lo < 3:
            continue
        segment = p[lo:hi+1]
        if vertical:
            # An upper-arm pull must produce a vertical peak above both ends.
            j = np.argmax(segment[:, 2])
            rise = segment[j, 2] - max(segment[0, 2], segment[-1, 2])
            if rise < .04:
                continue
            events[i] = lo+j
        elif np.linalg.norm(np.ptp(segment[:, :2], axis=0)) < .04:
            continue
        valid.append(i)
    # Keep unmodified boundaries so a rejected interval is never spliced
    # into a neighbour. Consumers match each event to the enclosing interval.
    return p, events[valid], bounds
