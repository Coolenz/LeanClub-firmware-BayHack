"""External video validation of wrist trajectory candidates (research tool).

Projects IMU relative 3D trajectories (T0 frozen B, T1/T2 candidates) into
the video image plane with one fixed weak-perspective map per group fitted on
pre-reserved calibration strokes (first two valid strokes). Remaining strokes
are scored without per-stroke rotation or scaling.

Usage:
  python -B tools/wrist_video_trajectory.py --sync vision/sync.json \
      --pose-dir pose --probe videos-probe.json --trajectories trajectories.json \
      --out trajectory-validation.json [--csv out.csv] [--levels high,medium]
"""
import argparse
import csv
import json
import math
import os
from pathlib import Path

import numpy as np


def load_pose(path):
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    frames = data['frames']
    t = np.array([f['t'] for f in frames], float)
    n = len(frames)
    lm = np.full((n, 33, 5), np.nan)
    for k, f in enumerate(frames):
        if f.get('lm'):
            row = np.array(f['lm'])[:, :5]
            lm[k] = row
    return {'t': t, 'lm': lm, 'w': data.get('width'), 'h': data.get('height')}


def fit_affine(P, Q):
    """Least squares 2D affine: Q ~ P @ A.T + c, P is N x 3, Q is N x 2."""
    X = np.column_stack([P, np.ones(len(P))])
    coef, *_ = np.linalg.lstsq(X, Q, rcond=None)  # 4 x 2
    return coef  # rows: M^T (3x2) then offset (2,)


def apply_affine(coef, P):
    return np.column_stack([P, np.ones(len(P))]) @ coef


def evaluate_group(video, pose, traj, levels, method_index, primary=None):
    syncs = [s for s in video['sync'] if s['level'] in levels and s.get('fit', {}).get('full_mode', False)
             and (primary is None or (s['exercise'], s['setNo']) == primary)]
    if not syncs:
        return None
    best = None
    for s in syncs:
        if s['exercise'] == traj['exercise'] and s['setNo'] == traj['setNo']:
            best = s
    if best is None:
        return None
    fit = best['fit']
    a, b = float(fit.get('a', 1.0)), float(fit['b_s'])
    usable = best.get('usable_video_s', [0.0, 0.0])
    side = video['video_features']['meta']['side']
    wi = 15 if side == 'L' else 16
    width, height = float(pose['w']), float(pose['h'])
    t = pose['t']
    x_px = pose['lm'][:, wi, 0] * width
    y_px = pose['lm'][:, wi, 1] * height
    vis = pose['lm'][:, wi, 3]
    points = traj['points']

    def video_at(tv):
        # linear interpolation, NaN-safe through nearest visible sample
        tv_arr = np.atleast_1d(np.asarray(tv, float))
        bad = ~np.isfinite(x_px) | ~np.isfinite(y_px)
        if bad.all():
            return np.full(len(tv_arr), np.nan), np.full(len(tv_arr), np.nan), np.zeros(len(tv_arr))
        x = np.interp(tv_arr, t[~bad], x_px[~bad])
        y = np.interp(tv_arr, t[~bad], y_px[~bad])
        v = np.interp(tv_arr, t, np.nan_to_num(vis, nan=0.0))
        return x, y, v

    strokes = []
    unscored = {'outside_sync': 0, 'short': 0, 'not_out': 0, 'no_points': 0, 'low_visibility': 0}
    for rep in traj['reps']:
        if not rep.get('out'):
            unscored['not_out'] += 1
            continue
        if rep['end'] <= rep['start'] or rep['turn'] <= rep['start']:
            unscored['short'] += 1
            continue
        t0, t1 = rep['startMs'] / 1000.0, rep['turnMs'] / 1000.0
        v0, v1 = (t0 - b) / a, (t1 - b) / a
        if v0 < usable[0] + 0.05 or v1 > usable[1] - 0.05 or v1 > t[-1]:
            unscored['outside_sync'] += 1
            continue
        idx = [i for i in range(rep['start'], rep['turn'] + 1)
               if t0 - 1e-6 <= points[i]['t'] / 1000.0 <= t1 + 1e-6]
        if len(idx) < 3:
            unscored['no_points'] += 1
            continue
        tv = np.array([(points[i]['t'] / 1000.0 - b) / a for i in idx])
        vx, vy, vv = video_at(tv)
        if not (np.all(np.isfinite(vx)) and np.all(np.isfinite(vy))) or np.nanmean(vv) < 0.4:
            unscored['low_visibility'] += 1
            continue
        video_pts = np.column_stack([vx, vy])
        chord = float(np.hypot(*(video_pts[-1] - video_pts[0])))
        if chord < 2.0:
            unscored['short'] += 1
            continue
        strokes.append({'rep': rep, 'idx': idx, 'video': video_pts, 'chord_px': chord,
                        'tv': tv, 't_imu': t0})
    if len(strokes) < 3:
        return {'video_id': video['id'], 'exercise': traj['exercise'], 'setNo': traj['setNo'],
                'level': best['level'], 'n_valid': len(strokes), 'n_scored': 0,
                'skipped': 'need at least 3 valid strokes', 'unscored': unscored}
    strokes.sort(key=lambda s: s['t_imu'])
    calib = strokes[:2]
    scored = strokes[2:]
    # Fit one affine map per algorithm on calibration strokes.
    result = {'video_id': video['id'], 'exercise': traj['exercise'], 'setNo': traj['setNo'],
              'level': best['level'], 'fit': fit, 'n_valid': len(strokes), 'n_calib': len(calib),
              'n_scored': len(scored), 'unscored': unscored, 'algorithms': {}}
    for mi in method_index:
        P = np.vstack([np.array([points[i]['p'][mi] for i in s['idx']]) for s in calib])
        Q = np.vstack([s['video'] for s in calib])
        coef = fit_affine(P, Q)
        nrmses, amps, chords_pred = [], [], []
        for s in scored:
            P3 = np.array([points[i]['p'][mi] for i in s['idx']])
            pred = apply_affine(coef, P3)
            err = pred - s['video']
            rmse = float(np.sqrt(np.mean((err ** 2).sum(axis=1))))
            chord_pred = float(np.hypot(*(pred[-1] - pred[0])))
            nrmses.append(rmse / s['chord_px'])
            amps.append(abs(chord_pred - s['chord_px']) / s['chord_px'])
            chords_pred.append(chord_pred)
        # Also stroke-by-stroke strings for shape check on the first calibration stroke
        result['algorithms'][str(mi)] = {
            'nrmse_median': round(float(np.median(nrmses)), 4) if nrmses else None,
            'nrmse_p90': round(float(np.percentile(nrmses, 90)), 4) if nrmses else None,
            'amp_err_median': round(float(np.median(amps)), 4) if amps else None,
            'nrmse': [round(float(v), 4) for v in nrmses],
        }
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--sync', required=True, type=Path)
    ap.add_argument('--pose-dir', required=True, type=Path)
    ap.add_argument('--probe', required=True, type=Path)
    ap.add_argument('--trajectories', required=True, type=Path)
    ap.add_argument('--out', required=True, type=Path)
    ap.add_argument('--csv', type=Path)
    ap.add_argument('--levels', default='high')
    ap.add_argument('--methods', default='0,1,2')
    ap.add_argument('--pairings', type=Path)
    args = ap.parse_args()
    levels = set(args.levels.split(','))
    method_index = [int(x) for x in args.methods.split(',')]
    sync = json.loads(args.sync.read_text(encoding='utf-8'))
    primary = None
    if args.pairings:
        primary = {}
        with open(args.pairings, encoding='utf-8-sig', newline='') as fh:
            for row in csv.DictReader(fh):
                if row.get('exercise'):
                    primary[row['video_id']] = (row['exercise'], int(row['set_no']))
    probe = sorted(json.loads(args.probe.read_text(encoding='utf-8')), key=lambda x: x['duration_s'])
    traj = json.loads(args.trajectories.read_text(encoding='utf-8'))
    pose_files = {os.path.splitext(n)[0]: n for n in os.listdir(args.pose_dir)}
    name_to_path = {v['id']: v['name'] for v in sync['videos']}
    traj_index = {}
    for s in traj['sets']:
        if 'points' in s:
            traj_index[(s['exercise'], s['setNo'])] = s
    rows = []
    for video in sync['videos']:
        vid = video['id']
        for s in video['sync']:
            if s.get('level') not in levels:
                continue
            if primary is not None and (vid not in primary or (s['exercise'], s['setNo']) != primary[vid]):
                continue
            tr = traj_index.get((s['exercise'], s['setNo']))
            if not tr:
                continue
            stem = os.path.splitext(name_to_path[vid])[0]
            pose = load_pose(args.pose_dir / pose_files[stem])
            res = evaluate_group(video, pose, tr, levels, method_index, primary[vid] if primary else None)
            if res:
                rows.append(res)
    # Summaries
    summary = {}
    for mi in method_index:
        vals = [r['algorithms'][str(mi)]['nrmse_median'] for r in rows if r.get('algorithms', {}).get(str(mi), {}).get('nrmse_median') is not None]
        amps = [r['algorithms'][str(mi)]['amp_err_median'] for r in rows if r.get('algorithms', {}).get(str(mi), {}).get('amp_err_median') is not None]
        strokes = sum(len(r['algorithms'][str(mi)]['nrmse']) for r in rows if r.get('algorithms', {}).get(str(mi)))
        summary[str(mi)] = {
            'groups': len(vals),
            'strokes': strokes,
            'nrmse_median_over_groups': round(float(np.median(vals)), 4) if vals else None,
            'nrmse_p90_over_groups': round(float(np.percentile(vals, 90)), 4) if vals else None,
            'amp_err_median_over_groups': round(float(np.median(amps)), 4) if amps else None,
        }
    out = {'levels': sorted(levels), 'methods': method_index, 'summary': summary, 'groups': rows}
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
    if args.csv:
        with open(args.csv, 'w', encoding='utf-8-sig', newline='') as fh:
            w = csv.writer(fh)
            w.writerow(['video_id', 'exercise', 'set_no', 'sync_level', 'n_valid', 'n_scored'] +
                       [f'T{m}_nrmse_med' for m in method_index] + [f'T{m}_nrmse_p90' for m in method_index] +
                       [f'T{m}_amp_err_med' for m in method_index])
            for r in rows:
                row = [r['video_id'], r['exercise'], r['setNo'], r['level'], r['n_valid'], r['n_scored']]
                for mi in method_index:
                    a = r.get('algorithms', {}).get(str(mi), {})
                    row.append(a.get('nrmse_median'))
                for mi in method_index:
                    a = r.get('algorithms', {}).get(str(mi), {})
                    row.append(a.get('nrmse_p90'))
                for mi in method_index:
                    a = r.get('algorithms', {}).get(str(mi), {})
                    row.append(a.get('amp_err_median'))
                w.writerow(row)
    print(json.dumps({'groups': [{k: r.get(k) for k in ('video_id', 'exercise', 'setNo', 'level', 'n_valid', 'n_scored')} for r in rows], 'summary': summary}, ensure_ascii=False))


if __name__ == '__main__':
    main()
