"""Local video-pose analysis and IMU time alignment (research tool).

Reads pose JSON files written by the local MediaPipe pipeline (never uploads
anything) plus a local pack cache, derives wrist motion features, estimates
repetition cycles independently of the IMU counters and aligns candidate
recordings by cross-correlating comparable physical envelopes.

Usage:
  python -B tools/wrist_video_sync.py --pose-dir DIR --probe videos-probe.json \
      --packs cache/packs.json --out OUT_DIR [--config candidate.json]

Outputs (anonymous ids only in stdout, full local paths only inside OUT_DIR):
  sync.json, pairings.csv, video_events.csv
"""
import argparse
import base64
import csv
import hashlib
import json
import math
import os
import struct
from pathlib import Path

import numpy as np

DT = 0.02  # 50 Hz analysis grid
PACK_ARMS = {'Ls': 11, 'Rs': 12, 'Le': 13, 'Re': 14, 'Lw': 15, 'Rw': 16, 'Lh': 23, 'Rh': 24}


def smooth(x, sigma_s, dt=DT):
    if len(x) < 2:
        return x
    sig = sigma_s / dt
    half = int(math.ceil(3 * sig))
    w = np.exp(-0.5 * (np.arange(-half, half + 1) / sig) ** 2)
    w /= w.sum()
    return np.convolve(np.pad(x, (half, half), mode='edge'), w, mode='valid')


def resample(t, x, dt=DT, duration=None):
    t = np.asarray(t, float)
    x = np.asarray(x, float)
    if duration is None:
        duration = t[-1] - t[0]
    n = int(math.floor((duration) / dt)) + 1
    grid = np.arange(n) * dt
    rel = t - t[0]
    return np.interp(grid, rel, x, left=x[0], right=x[-1])


def zscore(x):
    x = np.asarray(x, float)
    s = x.std()
    if s <= 1e-9:
        return np.zeros_like(x)
    return (x - x.mean()) / s


def rotate_quat(q, v):
    w, x, y, z = q
    a, b, c = v
    i = 2 * (y * c - z * b)
    j = 2 * (z * a - x * c)
    k = 2 * (x * b - y * a)
    return (a + w * i + y * k - z * j,
            b + w * j + z * i - x * k,
            c + w * k + x * j - y * i)


def decode_m2(line):
    raw = base64.b64decode(line[3:])
    us, seq, hz, *vals = struct.unpack('<QIH16h', raw[:-2])
    a = [vals[k] * 16 / 32767 for k in range(3)]
    g = [vals[3 + k] * 2000 / 32767 for k in range(3)]
    q = [vals[9 + k] / 16384 for k in range(4)]
    n = math.sqrt(sum(v * v for v in q)) or 1.0
    q = [v / n for v in q]
    return us, seq, hz, a, g, q


def imu_signals(lines):
    us0 = None
    ts, amag, gyro, lin = [], [], [], []
    for line in lines:
        if not line.startswith('M2 '):
            continue
        us, seq, hz, a, g, q = decode_m2(line)
        if us0 is None:
            us0 = us
        t = (us - us0) / 1e6
        amag.append(abs(math.sqrt(sum(v * v for v in a)) - 1.0))
        gyro.append(math.sqrt(sum(v * v for v in g)))
        w = rotate_quat(q, a)
        lin.append((w[0], w[1], w[2] - 1.0))
        ts.append(t)
    lin = np.array(lin) if lin else np.zeros((0, 3))
    if len(lin):
        lin = lin - np.median(lin, axis=0)
    duration = ts[-1] if ts else 0.0
    out = {
        't': np.array(ts),
        'duration': duration,
        'amag': resample(ts, amag, DT, duration) if ts else np.zeros(0),
        'gyro': resample(ts, gyro, DT, duration) if ts else np.zeros(0),
    }
    if len(lin):
        lm = np.sqrt((lin ** 2).sum(axis=1))
        out['lin'] = resample(ts, lm, DT, duration)
    else:
        out['lin'] = np.zeros(0)
    return out


def pose_frames(path):
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    frames = data['frames']
    t = np.array([f['t'] for f in frames], float)
    n = len(frames)
    W = np.zeros((n, 33, 3))
    V = np.zeros((n, 33))
    for k, f in enumerate(frames):
        if f.get('w'):
            W[k] = np.array(f['w'])[:, :3]
            V[k] = np.array(f['w'])[:, 3]
        elif k:
            W[k] = W[k - 1]
            V[k] = V[k - 1]
    return {'t': t, 'w': W, 'v': V, 'meta': {k: v for k, v in data.items() if k != 'frames'}}


def acf_peak(x, dt, lo=0.8, hi=4.5):
    y = x - x.mean()
    e = float((y * y).sum())
    if e <= 0:
        return 0.0, 0.0
    best = (0.0, 0.0)
    for lag in range(max(1, int(lo / dt)), min(int(hi / dt), len(x) // 2)):
        c = float((y[lag:] * y[:-lag]).sum()) / (e * (len(x) - lag) / len(x))
        if c > best[0]:
            best = (c, lag * dt)
    return best


def _omega(pose, a_idx, b_idx, sigma=0.10):
    """Angular speed (deg/s) of the direction a->b from world landmarks."""
    w = pose['w']
    t = pose['t']
    d = w[:, b_idx, :] - w[:, a_idx, :]
    d = np.column_stack([smooth(d[:, c], sigma, 1 / 30.0) for c in range(3)])
    n = np.sqrt((d ** 2).sum(axis=1))
    n[n < 1e-6] = 1e-6
    u = d / n[:, None]
    dt = np.gradient(t)
    dt[dt <= 0] = np.median(dt[dt > 0]) if (dt > 0).any() else 1 / 30.0
    dot = (u[1:] * u[:-1]).sum(axis=1)
    ang = np.arccos(np.clip(dot, -1, 1))
    out = np.zeros(len(t))
    out[1:] = ang / dt[1:] * 180.0 / math.pi
    return smooth(out, 0.08, 1 / 30.0)


def video_side_signal(pose, side):
    w = pose['w']
    wi, si, ei = (15, 11, 13) if side == 'L' else (16, 12, 14)
    vv = pose.get('v')
    vis = float(np.mean(vv[:, wi])) if vv is not None else 1.0
    p = w[:, wi, :].copy()
    base = np.column_stack([smooth(p[:, c], 4.0, 1 / 30.0) for c in range(3)])
    p = p - base
    ps = np.column_stack([smooth(p[:, c], 0.20, 1 / 30.0) for c in range(3)])
    vel = np.gradient(ps, pose['t'], axis=0)
    speed = np.sqrt((vel ** 2).sum(axis=1))
    acc = np.sqrt((np.gradient(vel, pose['t'], axis=0) ** 2).sum(axis=1))
    Xc = ps - ps.mean(axis=0)
    _, s, vt = np.linalg.svd(Xc, full_matrices=False)
    proj = Xc @ vt[0]
    span = float(np.percentile(proj, 95) - np.percentile(proj, 5))
    corr, period = acf_peak(smooth(proj, 0.15, 1 / 30.0), float(np.median(np.diff(pose['t']))))
    return {'vis': vis, 'span': span, 'corr': corr, 'period': period,
            'speed': speed, 'acc': acc, 'proj': proj,
            'forearm_omega': _omega(pose, ei, wi),
            'upperarm_omega': _omega(pose, si, ei),
            'shoulder_omega': _omega(pose, 23 if side == 'L' else 24, si)}


def video_features(pose):
    sides = {s: video_side_signal(pose, s) for s in ('L', 'R')}
    score = {s: sides[s]['vis'] * (abs(sides[s]['corr']) * sides[s]['span'] + 0.1 * sides[s]['span']) for s in sides}
    side = 'L' if score['L'] >= score['R'] else 'R'
    sig = sides[side]
    duration = float(pose['t'][-1] - pose['t'][0])
    t = pose['t'] - pose['t'][0]
    out = {'side': side, 'side_score': {s: round(v, 4) for s, v in score.items()},
           'duration': duration, 'meta': {
               'side': side, 'span': round(sig['span'], 3), 'acf': round(sig['corr'], 3),
               'period': round(sig['period'], 3), 'vis': round(sig['vis'], 3)}}
    for key in ('speed', 'acc', 'forearm_omega', 'upperarm_omega', 'shoulder_omega'):
        out[key] = resample(t, smooth(sig[key], 0.12, 1 / 30.0), DT, duration)
    return out


def xcorr_lags(a, b, min_overlap_frac=0.8, lag_limit_s=None):
    """Pearson r for shift s: imu index = video index + s (t_imu = t_video + s*DT)."""
    a = np.asarray(a, float)
    b = np.asarray(b, float)
    na, nb = len(a), len(b)
    if na < 10 or nb < 10:
        return None
    min_ov = int(min_overlap_frac * min(na, nb))
    if min_ov > min(na, nb) - 10:
        return None
    s_lo = -(na - min_ov)
    s_hi = nb - min_ov
    if lag_limit_s is not None:
        lim = int(lag_limit_s / DT)
        s_lo = max(s_lo, -lim)
        s_hi = min(s_hi, lim)
        if s_hi < s_lo:
            return None
    shifts = np.arange(s_lo, s_hi + 1)
    i0 = np.maximum(0, -shifts)
    i1 = np.minimum(na, nb - shifts)
    n = i1 - i0
    valid = n >= min_ov
    if not valid.any():
        return shifts, np.full(len(shifts), np.nan)
    ae = np.concatenate([[0.0], np.cumsum(a)])
    ae2 = np.concatenate([[0.0], np.cumsum(a * a)])
    be = np.concatenate([[0.0], np.cumsum(b)])
    be2 = np.concatenate([[0.0], np.cumsum(b * b)])
    nfft = 1 << (na + nb - 1).bit_length()
    r = np.fft.irfft(np.fft.rfft(a, nfft) * np.conj(np.fft.rfft(b, nfft)), nfft)
    cross = r[(-shifts) % nfft]
    sa = ae[i1] - ae[i0]
    sa2 = ae2[i1] - ae2[i0]
    sb = be[i1 + shifts] - be[i0 + shifts]
    sb2 = be2[i1 + shifts] - be2[i0 + shifts]
    corr = np.full(len(shifts), np.nan)
    nf = n[valid].astype(float)
    va = sa2[valid] - sa[valid] ** 2 / nf
    vb = sb2[valid] - sb[valid] ** 2 / nf
    ok = (va > 1e-12) & (vb > 1e-12)
    vals = np.full(len(nf), np.nan)
    vals[ok] = (cross[valid][ok] - sa[valid][ok] * sb[valid][ok] / nf[ok]) / np.sqrt(va[ok] * vb[ok])
    corr[valid] = vals
    return shifts, corr


def top_peaks(shifts, corr, k=4, sep_s=0.6):
    sep = int(sep_s / DT)
    order = np.argsort(np.nan_to_num(corr, nan=-2))[::-1]
    out = []
    for idx in order:
        if not np.isfinite(corr[idx]):
            continue
        s = int(shifts[idx])
        if all(abs(s - o[0]) >= sep for o in out):
            out.append((s, float(corr[idx])))
        if len(out) >= k:
            break
    return out


def envelope_anchors(x, dt=DT, min_sep_s=0.6, top_n=12):
    """Local maxima of a smoothed envelope with prominence ranking."""
    x = np.asarray(x, float)
    if len(x) < 5:
        return []
    w = max(3, int(round(min_sep_s / dt / 2)))
    cands = []
    for i in range(1, len(x) - 1):
        if x[i] > x[i - 1] and x[i] >= x[i + 1]:
            lo = max(0, i - w)
            hi = min(len(x), i + w + 1)
            prom = x[i] - min(x[lo:i + 1].min(), x[i:hi].min())
            cands.append((prom, i * dt, i))
    cands.sort(reverse=True)
    chosen = []
    for prom, t, i in cands:
        if prom <= 0:
            continue
        if all(abs(t - c[1]) >= min_sep_s for c in chosen):
            chosen.append((prom, t, i))
        if len(chosen) >= top_n:
            break
    return sorted(chosen, key=lambda v: v[1])


def match_anchors(v_anchors, i_anchors, a, b, tol_s=0.35):
    used = set()
    matches = []
    for vp, vt, vi in v_anchors:
        target = a * vt + b
        best = None
        for j, (ip, it, ii) in enumerate(i_anchors):
            if j in used:
                continue
            d = abs(it - target)
            if d <= tol_s and (best is None or d < best[0]):
                best = (d, j, it)
        if best:
            used.add(best[1])
            matches.append({'video_s': round(vt, 3), 'imu_s': round(best[2], 3), 'residual_ms': round(1000 * (best[2] - target), 1)})
    return matches


def analyse_sync(video, imu):
    """Compare independent physical envelopes; return lag candidates and fits."""
    pairs = [
        ('speed', 'gyro', video['speed'], imu['gyro']),
        ('forearm_omega', 'gyro', video['forearm_omega'], imu['gyro']),
        ('upperarm_omega', 'gyro', video['upperarm_omega'], imu['gyro']),
        ('shoulder_omega', 'gyro', video['shoulder_omega'], imu['gyro']),
        ('acc', 'lin', video['acc'], imu.get('lin', np.zeros(0))),
        ('speed', 'amag', video['speed'], imu['amag']),
    ]
    dv, di = float(video['duration']), float(imu['duration'])
    full_mode = di >= 0.4 * dv
    if full_mode:
        short = min(dv, di)
        lag_limit = abs(di - dv) + 0.15 * short + 0.6
        min_ov_frac = 0.80
    else:
        lag_limit = max(0.0, dv - 0.85 * di)
        min_ov_frac = 0.85
    results = []
    for vn, iname, vs, isig in pairs:
        if len(isig) < 10:
            continue
        a_sig = zscore(smooth(vs, 0.12))
        b_sig = zscore(smooth(isig, 0.12))
        xc = xcorr_lags(a_sig, b_sig, min_overlap_frac=min_ov_frac, lag_limit_s=lag_limit)
        if xc is None:
            continue
        shifts, corr = xc
        peaks = top_peaks(shifts, corr, 4)
        if not peaks:
            continue
        s1, r1 = int(peaks[0][0]), float(peaks[0][1])
        unique = True
        if len(peaks) > 1 and peaks[1][1] > r1 - 0.08:
            unique = False
        b = float(s1 * DT)
        v_an = envelope_anchors(a_sig, top_n=9)
        i_an = envelope_anchors(b_sig, top_n=9)
        matches = match_anchors(v_an, i_an, 1.0, b, tol_s=0.20)
        i0 = max(0, -s1)
        i1 = min(len(a_sig), len(b_sig) - s1)
        overlap_s = round((i1 - i0) * DT, 2) if i1 > i0 else 0.0
        results.append({'video_feature': vn, 'imu_feature': iname, 'corr': round(r1, 4),
                        'b_s': round(b, 4), 'overlap_s': overlap_s,
                        'peaks': [(round(s * DT, 3), round(float(r), 4)) for s, r in peaks],
                        'unique': unique, 'anchors': matches})
    if not results:
        return {'level': 'unusable', 'pairs': []}
    # Vote for a lag cluster across independent feature pairs.
    votes = []
    for r in results:
        if r['corr'] < 0.30 or r['overlap_s'] <= 0:
            continue
        placed = False
        for v in votes:
            if abs(v['b'] - r['b_s']) <= 0.40:
                v['items'].append(r)
                v['b'] = float(np.median([float(x['b_s']) for x in v['items']]))
                placed = True
                break
        if not placed:
            votes.append({'b': float(r['b_s']), 'items': [r]})
    if votes:
        votes.sort(key=lambda v: (len(v['items']), max(x['corr'] for x in v['items'])), reverse=True)
        chosen = votes[0]
        primary = max(chosen['items'], key=lambda r: r['corr'])
        consensus = len(chosen['items'])
        b_consensus = float(chosen['b'])
    else:
        results.sort(key=lambda r: -r['corr'])
        primary = results[0]
        consensus = 1
        b_consensus = primary['b_s']
    # Anchors: use primary pair; also allow anchors from every pair in cluster.
    anchor_pool = []
    for r in (chosen['items'] if votes else [primary]):
        anchor_pool.extend(r['anchors'])
    anchors = anchor_pool
    fit = {'a': 1.0, 'b_s': round(b_consensus, 4), 'anchors': len(anchors), 'consensus': consensus}
    if len(anchors) >= 3:
        vt = np.array([m['video_s'] for m in anchors])
        it = np.array([m['imu_s'] for m in anchors])
        # cluster anchors around consensus b to drop outlier pairs
        keep = np.abs(it - (vt + b_consensus)) <= 0.45
        if keep.sum() >= 3:
            vt, it = vt[keep], it[keep]
        slopes = []
        for i in range(len(vt)):
            for j in range(i + 1, len(vt)):
                if abs(vt[j] - vt[i]) > 1.0:
                    slopes.append((it[j] - it[i]) / (vt[j] - vt[i]))
        slopes = [x for x in slopes if 0.995 <= x <= 1.005]
        a = float(np.median(slopes)) if slopes else 1.0
        b = float(np.median(it - a * vt))
        resid = [1000 * (m - (a * v + b)) for v, m in zip(vt, it)]
        loo = []
        for k in range(len(vt)):
            vv = np.delete(vt, k); ii = np.delete(it, k)
            s2 = [(ii[q] - ii[p]) / (vv[q] - vv[p]) for p in range(len(vv)) for q in range(p + 1, len(vv))
                  if abs(vv[q] - vv[p]) > 1.0 and 0.995 <= (ii[q] - ii[p]) / (vv[q] - vv[p]) <= 1.005]
            ak = float(np.median(s2)) if s2 else 1.0
            bk = float(np.median(ii - ak * vv))
            loo.append(abs(1000 * (it[k] - (ak * vt[k] + bk))))
        fit.update({'a': round(a, 5), 'b_s': round(b, 4), 'anchors': int(len(vt)),
                    'residual_median_ms': round(float(np.median(np.abs(resid))), 1),
                    'residual_p90_ms': round(float(np.percentile(np.abs(resid), 90)), 1),
                    'loo_median_ms': round(float(np.median(loo)), 1)})
    spread = float(max(m['video_s'] for m in anchors) - min(m['video_s'] for m in anchors)) if len(anchors) >= 2 else 0.0
    fit['anchor_spread_s'] = round(spread, 2)
    level = 'low'
    resid_med = fit.get('residual_median_ms', 999)
    resid_p90 = fit.get('residual_p90_ms', 999)
    dur_ratio = min(dv, di) / max(dv, di)
    fit['dur_ratio'] = round(dur_ratio, 3)
    fit['full_mode'] = full_mode
    unique_primary = primary['unique'] and consensus >= 2
    if primary['corr'] >= 0.50 and unique_primary and fit['anchors'] >= 3 and spread >= 4.0 and dur_ratio >= 0.72 and resid_med <= 100 and resid_p90 <= 200:
        level = 'high'
    elif primary['corr'] >= 0.38 and (primary['unique'] or consensus >= 2) and fit['anchors'] >= 3 and dur_ratio >= 0.55 and resid_med <= 150:
        level = 'medium'
    b_use = fit['b_s']
    usable = [round(max(0.0, -b_use), 3), round(max(0.0, min(video['duration'], imu['duration'] - b_use)), 3)]
    if usable[1] <= usable[0]:
        usable = [0.0, 0.0]
    return {'level': level, 'fit': fit, 'usable_video_s': usable, 'primary': primary, 'pairs': results}


def video_events_from_pose(video, pose, opts):
    """Automatic pose-only cycle estimates; never uses IMU predictions.

    Zigzag turning points on the wrist's dominant 3D motion axis. Each full
    swing (turn to next turn) is a candidate effort; partial end swings below
    half the median amplitude are marked partial rather than counted.
    """
    side = video['side']
    w = pose['w']
    wi = 15 if side == 'L' else 16
    p = w[:, wi, :].copy()
    dur = video['duration']
    t = pose['t'] - pose['t'][0]
    base = np.column_stack([smooth(p[:, c], 4.0, 1 / 30.0) for c in range(3)])
    p = p - base
    ps = np.column_stack([smooth(p[:, c], 0.22, 1 / 30.0) for c in range(3)])
    Xc = ps - ps.mean(axis=0)
    _, _, vt = np.linalg.svd(Xc, full_matrices=False)
    proj = resample(t, Xc @ vt[0], DT, dur)
    proj = smooth(proj, 0.18)
    lo, hi = np.percentile(proj, 2), np.percentile(proj, 98)
    rng = max(hi - lo, 1e-6)
    noise = float(np.median(np.abs(np.diff(proj))) * 1.4826 * math.sqrt(2))
    min_exc = max(opts.get('minExcursionFrac', 0.22) * rng, 5 * noise, opts.get('minExcursionM', 0.03))
    # Zigzag turning points with hysteresis: direction flips only after a
    # reversal larger than min_exc.
    turns = []
    direction = 0
    ext_idx = 0
    for i in range(1, len(proj)):
        if direction == 0:
            if proj[i] - proj[ext_idx] >= min_exc:
                direction, ext_idx = 1, i
                turns.append(('min', ext_idx))
            elif proj[ext_idx] - proj[i] >= min_exc:
                direction, ext_idx = -1, i
                turns.append(('max', ext_idx))
        elif direction == 1:
            if proj[i] > proj[ext_idx]:
                ext_idx = i
            elif proj[ext_idx] - proj[i] >= min_exc:
                turns.append(('max', ext_idx))
                direction, ext_idx = -1, i
        else:
            if proj[i] < proj[ext_idx]:
                ext_idx = i
            elif proj[i] - proj[ext_idx] >= min_exc:
                turns.append(('min', ext_idx))
                direction, ext_idx = 1, i
    if direction != 0:
        turns.append(('max' if direction == 1 else 'min', ext_idx))
    # Deduplicate consecutive same-kind turns and compute amplitudes.
    clean = []
    for kind, idx in turns:
        if clean and clean[-1][0] == kind:
            continue
        clean.append((kind, idx))
    events = []
    for k in range(len(clean) - 1):
        (k0, i0), (k1, i1) = clean[k], clean[k + 1]
        amp = abs(proj[i1] - proj[i0]) / rng
        events.append({'kind': 'swing', 'from_s': round(i0 * DT, 3), 'turn_s': round(i1 * DT, 3),
                       'amplitude': round(float(amp), 3)})
    # A full repetition = two consecutive swings (out and back); keep tail out.
    full = []
    for k in range(0, len(events) - 1, 2):
        a, b = events[k], events[k + 1]
        full.append({'kind': 'rep', 'start_s': a['from_s'], 'turn_s': a['turn_s'], 'end_s': b['turn_s'],
                     'amplitude': round(0.5 * (a['amplitude'] + b['amplitude']), 3),
                     'complete': bool(b['amplitude'] >= 0.5 * a['amplitude'])})
    if len(events) % 2 == 1 and len(events) >= 1:
        full.append({'kind': 'partial', 'start_s': events[-1]['from_s'], 'turn_s': events[-1]['turn_s'],
                     'end_s': events[-1]['turn_s'], 'amplitude': events[-1]['amplitude'], 'complete': False})
    # Filter out tiny swings relative to the median.
    amps = [e['amplitude'] for e in full if e['kind'] == 'rep']
    med_amp = float(np.median(amps)) if amps else 0.0
    full = [e for e in full if e['amplitude'] >= max(0.35 * med_amp, 0.12)]
    reps = [e for e in full if e['kind'] == 'rep']
    result = {'side': side, 'auto_count': len(reps), 'partial_count': len(full) - len(reps),
              'events': full, 'median_amplitude': round(med_amp, 3),
              'range_m': round(float(rng), 3), 'method': 'auto_pose', 'needs_human_review': True,
              'notes': 'automatic pose zigzag estimate; no human visual confirmation'}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pose-dir', required=True, type=Path)
    parser.add_argument('--probe', required=True, type=Path)
    parser.add_argument('--packs', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--pack-index', type=int, default=2)
    parser.add_argument('--config', type=Path, help='optional candidate pairings JSON')
    parser.add_argument('--all-sets', action='store_true', help='score every set in the pack for pairing discovery')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    probe = json.loads(args.probe.read_text(encoding='utf-8'))
    probe_sorted = sorted(probe, key=lambda x: x['duration_s'])
    packs = json.loads(args.packs.read_text(encoding='utf-8'))
    pack = packs[args.pack_index]
    pose_files = {os.path.splitext(n)[0]: n for n in os.listdir(args.pose_dir)}
    config = json.loads(args.config.read_text(encoding='utf-8')) if args.config else {}

    # IMU signals for every set in the target pack (cached in memory).
    imu_cache = {}
    for s in pack['sets']:
        key = f"{s['exercise']}|{s['setNo']}"
        imu_cache[key] = imu_signals(s['lines'])

    videos = []
    for i, p in enumerate(probe_sorted, 1):
        vid = f'V{i:02d}'
        stem = os.path.splitext(p['name'])[0]
        pose_path = args.pose_dir / pose_files[stem]
        pose = pose_frames(pose_path)
        vf = video_features(pose)
        events = video_events_from_pose(vf, pose, config.get('videoEvents', {}))
        candidate = ([{'exercise': x['exercise'], 'setNo': x['setNo']} for x in pack['sets']] if args.all_sets
                     else config.get('candidates', {}).get(vid, []))
        sync_results = []
        for cand in candidate:
            key = f"{cand['exercise']}|{cand['setNo']}"
            if key not in imu_cache:
                continue
            res = analyse_sync(vf, imu_cache[key])
            sync_results.append({'exercise': cand['exercise'], 'setNo': cand['setNo'], **res})
        videos.append({'id': vid, 'name': p['name'], 'path': p['path'], 'sha256': p['sha256'],
                       'bytes': p['bytes'], 'duration_s': p['duration_s'], 'fps': p['fps'],
                       'rotation': p['rotation'], 'width': pose['meta'].get('width'),
                       'height': pose['meta'].get('height'),
                       'pose_detected': sum(1 for f in json.loads(pose_path.read_text(encoding='utf-8'))['frames'] if f['lm']) if False else pose['meta'].get('detected'),
                       'frames': len(pose['t']), 'video_features': {k: v for k, v in vf.items() if k in ('side', 'side_score', 'duration', 'meta')},
                       'events': events, 'sync': sync_results})
    out = {'pack_index': args.pack_index, 'pack_sha256': pack['sha256'], 'videos': videos}
    (args.out / 'sync.json').write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
    primaries = config.get('primary', {})
    pairing_rows = []
    event_rows = []
    for v in videos:
        key = primaries.get(v['id'])
        chosen = None
        if key:
            for s in v['sync']:
                if s['exercise'] == key.get('exercise') and s['setNo'] == key.get('setNo'):
                    chosen = s
        best = chosen
        if best is None and v['sync']:
            best = max(v['sync'], key=lambda s: (s.get('pairs') or [{}])[0].get('corr', -2))
        if best and best.get('pairs'):
            p = best['primary']; f = best['fit']
            pairing_rows.append({
                'video_id': v['id'], 'video_name': v['name'], 'video_path': v['path'], 'video_sha256': v['sha256'],
                'video_duration_s': v['duration_s'], 'video_fps': v['fps'], 'video_rotation': v['rotation'],
                'video_width': v['width'], 'video_height': v['height'], 'video_frames': v['frames'],
                'pack_index': args.pack_index, 'exercise': best['exercise'], 'set_no': best['setNo'],
                'imu_sha256': args.pack_sha if hasattr(args, 'pack_sha') else out['pack_sha256'],
                'confidence': best['level'], 'fit_a': f.get('a'), 'fit_b_s': f.get('b_s'),
                'anchors': f.get('anchors'), 'residual_median_ms': f.get('residual_median_ms'),
                'residual_p90_ms': f.get('residual_p90_ms'), 'anchor_spread_s': f.get('anchor_spread_s'),
                'consensus_pairs': f.get('consensus'), 'primary_corr': p['corr'],
                'primary_feature': p['video_feature'] + '/' + p['imu_feature'],
                'usable_video_s': best.get('usable_video_s'), 'duration_ratio': f.get('dur_ratio'),
                'auto_video_count': v['events']['auto_count'], 'auto_partial_count': v['events']['partial_count'],
                'needs_human_review': 'yes (automatic pose estimate only)',
                'notes': 'mirror/occlusion/identity not human-verified',
            })
        else:
            pairing_rows.append({
                'video_id': v['id'], 'video_name': v['name'], 'video_path': v['path'], 'video_sha256': v['sha256'],
                'video_duration_s': v['duration_s'], 'video_fps': v['fps'], 'video_rotation': v['rotation'],
                'video_width': v['width'], 'video_height': v['height'], 'video_frames': v['frames'],
                'pack_index': args.pack_index, 'exercise': key.get('exercise') if key else '', 'set_no': key.get('setNo') if key else '',
                'imu_sha256': out['pack_sha256'], 'confidence': 'unusable', 'needs_human_review': 'yes',
                'notes': 'no candidate alignment passed the coverage gate',
            })
        for e in v['events']['events']:
            event_rows.append({
                'video_id': v['id'], 'video_sha256': v['sha256'], 'side': v['events']['side'],
                'kind': e['kind'], 'start_s': e['start_s'], 'turn_s': e['turn_s'], 'end_s': e['end_s'],
                'amplitude': e['amplitude'], 'complete': e['complete'], 'method': v['events']['method'],
                'needs_human_review': 'yes'})
    def write_csv(path, rows):
        if not rows:
            return
        cols = []
        for r in rows:
            for k in r:
                if k not in cols:
                    cols.append(k)
        with open(path, 'w', encoding='utf-8-sig', newline='') as fh:
            w = csv.DictWriter(fh, fieldnames=cols)
            w.writeheader()
            for r in rows:
                w.writerow({k: (json.dumps(v, ensure_ascii=False) if isinstance(v, (list, dict)) else v) for k, v in r.items()})
    write_csv(args.out / 'pairings.csv', pairing_rows)
    write_csv(args.out / 'video_events.csv', event_rows)
    # Anonymous stdout summary only.
    rows = []
    for v in videos:
        best = None
        for s in v['sync']:
            c = s.get('pairs', [{}])[0].get('corr', -2) if s.get('pairs') else -2
            if best is None or c > best[0]:
                best = (c, s)
        top = ''
        if best:
            s = best[1]
            top = f"{s['exercise']}#{s['setNo']} corr={best[0]:.2f} level={s['level']} b={s.get('fit',{}).get('b_s')} a={s.get('fit',{}).get('a')}"
        print(f"{v['id']} dur={v['duration_s']:.2f} side={v['video_features']['meta']['side']} acf={v['video_features']['meta']['acf']:.2f}@{v['video_features']['meta']['period']:.2f}s auto_n={v['events']['auto_count']} | {top}")


if __name__ == '__main__':
    main()
