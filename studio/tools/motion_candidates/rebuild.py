"""Rebuild the local browser replay from a manifest of paired IMU and video observations."""
import csv
import json
from pathlib import Path
import sys
import numpy as np

if __package__:
    from . import dispatch
else:
    import dispatch


def fit(x, y):
    """Scaled orthographic map. Translation has already been removed per repetition."""
    def polar(w):
        left, _, right = np.linalg.svd(w, full_matrices=False)
        return left @ right

    cross, gram = x.T @ y, x.T @ x
    norm = np.linalg.norm(gram, 2)
    if norm < 1e-10 or np.linalg.norm(cross) < 1e-10:
        return None
    basis = polar(cross)
    for _ in range(150):
        scale = (cross*basis).sum() / max(1e-10, (basis*(gram@basis)).sum())
        if scale <= 0:
            return None
        basis = polar(basis + (cross/scale - gram@basis)/norm)
    return scale*basis


def corrected(screen, edits):
    ref = screen['sh'].astype(float)
    xy = screen['xy'].astype(float)
    xy[~(screen['cf'] >= .45)] = np.nan
    reviewed = np.zeros(len(xy), int)
    for row in edits:
        i = int(row['frame'])
        if not 0 <= i < len(xy) or reviewed[i]:
            raise ValueError('Invalid or duplicate correction frame')
        if row['accepted'] == '1':
            ref[i] = float(row['ref_x']), float(row['ref_y'])
            xy[i] = np.array([float(row['x']), float(row['y'])]) - ref[i]
            if not np.isfinite(xy[i]).all():
                raise ValueError('Invalid accepted observation')
            reviewed[i] = 1
        else:
            xy[i] = np.nan
            reviewed[i] = -1
    # Reject isolated teleports without bridging occlusions or inventing missing points.
    points = ref + xy
    jumps = np.linalg.norm(np.diff(points, axis=0), axis=1)
    bad = np.flatnonzero(jumps > 32)
    xy[bad] = np.nan
    xy[bad+1] = np.nan
    xy[~np.isfinite(ref).all(1)] = np.nan
    reviewed[(reviewed == 1) & ~np.isfinite(xy).all(1)] = -1
    return ref, xy, reviewed


def build(item, imu, screen, edits):
    meta = item['meta'].copy()
    exercise = meta['exercise']
    t, acc, gyr, R, lin = (imu[key] for key in ('t', 'acc', 'gyr', 'R', 'lin'))
    p, events, bounds = dispatch.solve(exercise, t, acc, gyr, R, lin)
    # The video, label and reference trajectory are not available to the solver.
    old = imu['baseline']
    ref, xy, reviewed = corrected(screen, edits)
    sync = screen['sync']
    n = len(sync)
    sample = np.searchsorted((t[1:] + t[:-1])/2, sync)
    valid = (sync >= t[0]) & (sync <= t[-1]) & (np.abs(t[sample]-sync) <= .05)
    acceleration = lin[sample].copy()
    acceleration[~valid] = np.nan
    current = np.full((n, 3), np.nan)
    original = current.copy()
    vision = np.full((n, 2), np.nan)
    origin = vision.copy()
    reps = np.zeros(n, int)
    good, residual, speed, durations = [], [], [], []
    for a, b in zip(bounds[:-1], bounds[1:]):
        if not np.any((events >= a) & (events < b)) or b-a < 4:
            continue
        k = len(residual)+1
        # b can also be the reset of the next stroke. Never measure across that boundary.
        end = min(b, len(t))-1
        residual.append(round(float(100*np.linalg.norm(p[end]-p[a])), 1))
        durations.append(round(float(t[end]-t[a]), 2))
        speed.extend(np.linalg.norm(np.diff(p[a:b], axis=0), axis=1)/np.diff(t[a:b]))
        mask = valid & (sample >= a) & (sample < b)
        reps[mask] = k
        current[mask] = p[sample[mask]]-p[a]
        original[mask] = old[sample[mask]]-old[a]
        ids = np.flatnonzero(mask & np.isfinite(xy).all(1))
        if len(ids) < 2:
            continue
        first = ids[0]
        vision[ids] = xy[ids]-xy[first]
        if (first < item.get('stable_from', 0) or sync[first]-t[a] > .26 or
                t[end]-t[a] > 6 or item.get('projection') is False):
            continue
        origin[mask] = xy[first]
        if len(ids) >= 18 and len(ids) > .62*(t[end]-t[a])*30 and sync[ids[-1]] > t[end]-.32:
            good.append(k)

    cal = good[:2] if len(good) >= 2 else []
    observed = np.isfinite(vision[:, 0])
    train = np.isin(reps, cal) & observed
    test = np.isin(reps, good[2:]) & observed
    if item.get('score') is False:
        test[:] = False
    projections = []
    for x in (original, current):
        aligned = x.copy()
        for k in np.unique(reps[np.isfinite(origin[:, 0])]):
            mask = reps == k
            aligned[mask] -= x[np.flatnonzero(mask & observed)[0]]
        matrix = fit(aligned[train], vision[train]) if cal else None
        z = aligned @ matrix if matrix is not None else np.full_like(vision, np.nan)
        z[~np.isfinite(origin[:, 0])] = np.nan
        test &= np.isfinite(z).all(1)
        projections.append(z)
    for key, z in zip(('T0', 'new'), projections):
        err = np.linalg.norm(z[test]-vision[test], axis=1)
        meta[key+'_px'], meta[key+'_p90'] = (list(np.percentile(err, [50, 90]).round(1))
                                                  if len(err) else (None, None))
    # A recording-level display choice only. Both independent estimates remain available.
    prefer = bool(test.any() and meta['new_px'] <= meta['T0_px'] and
                  meta['new_p90'] <= 1.05*meta['T0_p90'])
    solver, method = dispatch.MOVES[exercise]
    values = np.column_stack((reps, ref, xy, origin, current, original, vision,
                              projections[1], projections[0], acceleration, sync, reviewed))
    rows = [[None if not np.isfinite(v) else round(float(v), 4) for v in row] for row in values]
    return dict(meta, detected=len(events), frames=int(test.sum()), solver=solver, method=method,
                good=good, cal=cal, prefer=prefer, durations=durations, returns=residual,
                reviewed=int(np.count_nonzero(reviewed)), accepted=int((reviewed == 1).sum()),
                speed99=round(float(np.percentile(speed, 99)), 2) if speed else None,
                framesData=rows)


def rebuild(manifest, target):
    config = json.loads(manifest.read_text(encoding='utf-8-sig'))
    edits = {}
    if config.get('corrections'):
        with (manifest.parent / config['corrections']).open(encoding='utf-8-sig') as f:
            for row in csv.DictReader(f):
                edits.setdefault(row['video'], []).append(row)
    data = {}
    for item in config['clips']:
        key = item['meta']['id']
        if not key.isalnum() or key in data:
            raise ValueError('Invalid replay key')
        rows = edits.pop(key, [])
        with np.load(manifest.parent / item['imu']) as imu, np.load(manifest.parent / item['screen']) as screen:
            data[key] = build(item, imu, screen, rows)
        if config.get('contours'):
            # Local crops are centred on the observation. No captured pixels enter lab.js.
            import cv2
            outlines = {}
            for row in rows:
                i = int(row['frame'])
                if not row.get('mask') or data[key]['framesData'][i][23] != 1:
                    continue
                file = (manifest.parent / config['corrections']).parent / row['mask']
                mask = cv2.imdecode(np.fromfile(file, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
                if mask is None:
                    raise ValueError('Missing mask')
                loops, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                if loops:
                    outline = cv2.approxPolyDP(max(loops, key=cv2.contourArea), .9, True)
                    if len(outline) >= 3:
                        outlines[i] = (outline[:, 0]-np.array(mask.shape[::-1])//2).tolist()
            data[key]['outlines'] = outlines
    if edits:
        raise ValueError('Corrections refer to an unknown clip')
    target.mkdir(exist_ok=True, parents=True)
    keys = 'id exercise group dev sync detected label O2 T0_px T0_p90 new_px new_p90 frames speed99 reviewed accepted prefer warning'.split()
    with (target/'scores.tmp').open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=keys, extrasaction='ignore')
        writer.writeheader()
        writer.writerows(data.values())
    (target/'lab.tmp').write_text('const DATA='+json.dumps(data, allow_nan=False, separators=(',', ':')), encoding='utf8')
    (target/'scores.tmp').replace(target/'scores.csv')
    (target/'lab.tmp').replace(target/'lab.js')


if __name__ == '__main__':
    rebuild(Path(sys.argv[1]), Path(sys.argv[2]))
