"""Offline wrist curl. Use gravity for reversal candidates and a measured
vertical excursion to disambiguate the two signs of the principal axis.
The measured displacement is continuous across stroke boundaries.
"""
import numpy as np


if __package__:
    from .inertial_reps import integrate
else:
    from inertial_reps import integrate


def _options(t, R):
    x = R[:, 2, :]
    x = x - x.mean(0)
    axis = np.linalg.svd(x, full_matrices=False)[2][0]
    w = max(1, round(.12 / np.median(np.diff(t))))
    signal = np.convolve(np.pad(x @ axis, w, mode="edge"),
                         np.ones(2*w+1)/(2*w+1), "valid")
    low, high = np.percentile(signal, [6, 94])
    if high-low < .35:
        return
    normalized = (signal-low)/(high-low)
    for y in (normalized, 1-normalized):
        maxima = np.flatnonzero((y[1:-1] >= y[:-2]) &
                               (y[1:-1] > y[2:]) & (y[1:-1] > .73))+1
        peaks = []
        for i in maxima:
            if not peaks or (t[i]-t[peaks[-1]] > .85 and y[peaks[-1]:i].min() < .35):
                peaks.append(i)
            elif y[i] > y[peaks[-1]]:
                peaks[-1] = i
        if len(peaks) < 2:
            continue
        gaps = np.diff(t[peaks])
        period = np.median(gaps)
        groups = np.split(peaks, np.flatnonzero(gaps > 1.75*period)+1)
        events = max(groups, key=len)
        if len(events) < 2:
            continue
        bounds = []
        for j, i in zip([0, *events[:-1]], events):
            start = max(j, np.searchsorted(t, t[i]-.85*period))
            bounds.append(start+np.argmin(y[start:i+1]))
        if y[events[0]]-y[bounds[0]] < .15:
            bounds, events = bounds[1:], events[1:]
        if len(events) < 2:
            continue
        period = np.median(np.diff(t[events]))
        last = events[-1]
        stop = np.searchsorted(t, t[last]+.75*period)
        end = last + np.argmin(y[last:stop])
        if end <= last:
            end = len(t)-1
        yield events, np.array([*bounds, end], int), period


def replay(t, acc, gyr, R, lin):
    t, R, lin = (np.asarray(v, float) for v in (t, R, lin))
    if not all(np.isfinite(v).all() for v in (t, R, lin)) or not np.all(np.diff(t) > 0):
        raise ValueError("Expected finite IMU inputs and increasing sample times")
    empty = np.empty(0, dtype=int)
    result = np.zeros_like(lin), empty, empty
    if len(t) < 16 or t[-1]-t[0] < 1.5 or np.max(np.linalg.norm(lin, axis=1)) < .08:
        return result
    score = 0
    for events, bounds, period in _options(t, R):
        p = integrate(t, lin, period, .7)
        # A wrist merely rotating in place must not be counted. Require
        # measurable vertical ascent and descent around the flexion peak.
        height = p[events, 2] - np.maximum(p[bounds[:-1], 2], p[bounds[1:], 2])
        keep = height >= .06
        # A recording can start during the first lift. Reflected padding
        # assumes zero initial velocity and underestimates this ascent.
        # Retain its observed peak only when the full return matches the
        # complete strokes and the next reversal has a compatible cadence.
        if bounds[0] == 0 and not keep[0] and keep.sum() >= 2:
            descent = p[events, 2] - p[bounds[1:], 2]
            gap = t[events[1]] - t[events[0]]
            keep[0] = (.65*period <= gap <= 1.45*period and
                       .65 <= descent[0]/np.median(descent[keep]) <= 1.45)
        selected = events[keep]
        if len(selected) > score:
            result = p, selected, bounds
            score = len(selected)
    return result


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
