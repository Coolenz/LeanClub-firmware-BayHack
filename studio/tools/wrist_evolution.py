"""Reproducible wrist IMU evaluation harness.

Loads the three recording ZIPs in memory (never modifies them), freezes the
provisional label table, cross-validation splits and evaluation plan in the
run directory, then runs tools/wrist_evolution.js to compute baselines,
candidates, stress tests, ablations, the local HTML report and metrics.

Usage:
  python -B tools/wrist_evolution.py --out recordings/vision-evolution/<run> \
      --zips <pack1.zip> <pack2.zip> <pack3.zip> \
      --vision-dir recordings/vision-evolution/<run>/vision \
      --subjects recordings/vision-evolution/<run>/config_subjects.json
"""
import argparse
import csv
import hashlib
import io
import json
import os
import subprocess
import sys
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import wrist_eval  # noqa: E402

META_FIELDS = ['status', 'reported_frames', 'frames', 'missing', 'gaps', 'irregular', 'rejected',
               'note', 'transport', 'firmware', 'duration_s', 'target_reps', 'actual_reps', 'wrist',
               'review_note', 'started']


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def load_pack(path, index, confirmations=()):
    pack = wrist_eval.load_zip(path, confirmations)
    payload = Path(path).read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as zf:
        meta_rows = {}
        for m in csv.DictReader(io.TextIOWrapper(zf.open('sets.csv'), encoding='utf-8-sig')):
            meta_rows[(m['exercise'], int(m['set_no']))] = m
    sets = []
    for s in pack['sets']:
        m = meta_rows[(s['exercise'], s['setNo'])]
        meta = {k: m.get(k, '') for k in META_FIELDS}
        meta['id'] = m.get('id', '')
        sets.append({
            'exercise': s['exercise'], 'setNo': s['setNo'], 'actual': s['actual'],
            'source': s['source'], 'lines': s['lines'], 'missing': s['missing'], 'meta': meta,
        })
    return {'index': index, 'name': Path(path).name, 'sha256': pack['sha256'], 'sets': sets}


def provisional_keys(pack2):
    keys = []
    for s in pack2['sets']:
        m = s['meta']
        if s['actual'] is None:
            continue
        if m.get('status') != 'saved':
            continue
        if (m.get('review_note') or '').strip() != '':
            continue
        if s['exercise'] == 'Y字侧平举' and s['setNo'] == 5:
            continue  # upper-arm pull-up recorded as wrist set
        keys.append((s['exercise'], s['setNo']))
    return keys


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--out', required=True, type=Path)
    ap.add_argument('--zips', nargs=3, required=True, type=Path)
    ap.add_argument('--vision-dir', type=Path)
    ap.add_argument('--subjects', type=Path)
    ap.add_argument('--skip-node', action='store_true')
    args = ap.parse_args()
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    confirms = [['高位下拉:4=8'], [], []]
    packs = []
    for i, (zp, conf) in enumerate(zip(args.zips, confirms)):
        pack = load_pack(zp, i, conf)
        packs.append(pack)
        print(f"pack {i} sets={len(pack['sets'])} frames={sum(len(s['lines']) for s in pack['sets'])} "
              f"sha256={pack['sha256']}")
    # Cache for other local tools.
    (out / 'cache').mkdir(exist_ok=True)
    (out / 'cache' / 'packs.json').write_text(json.dumps(packs, ensure_ascii=False), encoding='utf-8')

    pack2 = packs[2]
    keys = provisional_keys(pack2)
    label_set = set(keys)
    actual_sum = sum(s['actual'] for s in pack2['sets'] if (s['exercise'], s['setNo']) in label_set)
    print(f'provisional groups={len(keys)} actual_sum={actual_sum}')

    pairings = []
    video_events = []
    if args.vision_dir:
        pp = args.vision_dir / 'pairings.csv'
        if pp.exists():
            with open(pp, encoding='utf-8-sig', newline='') as fh:
                pairings = list(csv.DictReader(fh))
        ep = args.vision_dir / 'video_events.csv'
        if ep.exists():
            with open(ep, encoding='utf-8-sig', newline='') as fh:
                video_events = list(csv.DictReader(fh))
    subjects = {}
    if args.subjects and args.subjects.exists():
        subjects = json.loads(args.subjects.read_text(encoding='utf-8'))
    primary_by_set = {}
    for p in pairings:
        if p.get('exercise') and p.get('set_no'):
            try:
                primary_by_set[(p['exercise'], int(p['set_no']))] = p
            except ValueError:
                pass
    events_by_video = {}
    for e in video_events:
        events_by_video.setdefault(e['video_id'], []).append(e)

    # labels.csv: provisional anchor table with video evidence kept separate.
    label_rows = []
    for s in sorted(pack2['sets'], key=lambda x: (x['exercise'], x['setNo'])):
        k = (s['exercise'], s['setNo'])
        if k not in label_set:
            continue
        p = primary_by_set.get(k)
        vid = p['video_id'] if p else ''
        ev = events_by_video.get(vid, []) if vid else []
        reps = [e for e in ev if e.get('kind') == 'rep']
        partials = [e for e in ev if e.get('kind') == 'partial']
        label_rows.append({
            'pack': 2, 'exercise': s['exercise'], 'set_no': s['setNo'],
            'actual_reps': s['actual'], 'provisional': 'yes', 'source': 'manual_actual_reps',
            'video_id': vid, 'subject_code': subjects.get(vid, '') if vid else '',
            'sync_level': p.get('confidence', '') if p else '',
            'video_auto_count': len(reps) if vid else '', 'video_partial_count': len(partials) if vid else '',
            'revised_label': '', 'adjudication': 'pending_human_visual_review' if vid else 'no_video',
            'notes': 'automatic pose estimate only; not human visual truth' if vid else '',
        })
    labels_path = out / 'labels.csv'
    with open(labels_path, 'w', encoding='utf-8-sig', newline='') as fh:
        w = csv.DictWriter(fh, fieldnames=list(label_rows[0].keys()))
        w.writeheader()
        for r in label_rows:
            w.writerow(r)

    # splits.json
    folds_person = []
    by_subject = {}
    for r in label_rows:
        if r['subject_code']:
            by_subject.setdefault(r['subject_code'], []).append([r['exercise'], r['set_no']])
    for subj in sorted(by_subject):
        held = sorted(by_subject[subj])
        folds_person.append({'id': f'person:{subj}', 'type': 'leave_one_person', 'held_out': held})
    folds_set = [{'id': f'set:{r["exercise"]}#{r["set_no"]}', 'type': 'leave_one_set',
                  'held_out': [[r['exercise'], r['set_no']]]} for r in label_rows]
    exercises = sorted({r['exercise'] for r in label_rows})
    folds_exercise = [{'id': f'exercise:{e}', 'type': 'leave_one_exercise',
                       'held_out': [[r['exercise'], r['set_no']] for r in label_rows if r['exercise'] == e]}
                      for e in exercises]
    splits = {
        'frozen_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'provisional_denominator': {'groups': len(label_rows), 'reps': actual_sum},
        'identity_note': 'subject codes only for video-paired sets; other sets are identity-unknown and use leave-one-set-out; no names are inferred.',
        'folds': {'leave_one_person': folds_person, 'leave_one_set': folds_set, 'leave_one_exercise': folds_exercise},
    }
    (out / 'splits.json').write_text(json.dumps(splits, ensure_ascii=False, indent=1), encoding='utf-8')

    def digest(p):
        return sha256_file(p) if p.exists() else None

    plan = {
        'frozen_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'pack_sha256': {p['name']: p['sha256'] for p in packs},
        'artefact_sha256': {
            'labels.csv': digest(labels_path),
            'splits.json': digest(out / 'splits.json'),
            'pairings.csv': digest(args.vision_dir / 'pairings.csv') if args.vision_dir else None,
            'video_events.csv': digest(args.vision_dir / 'video_events.csv') if args.vision_dir else None,
        },
        'denominator': {'table': 'provisional 35 groups / 277 reps (status=saved, actual_reps present, review_note empty, excluding Y-press set 5 arm pull-up)',
                        'excluded_or_pending': ['高位下拉 set 9 (1.04 s, review note)', 'Y字侧平举 set 5 (arm pull-up)'],
                        'revised_table': 'labels.csv keeps revised_label blank until human visual confirmation'},
        'metrics': {
            'count': ['signed error', 'absolute error', 'MAE', 'exact rate', 'within 1 rate', 'over-count', 'under-count'],
            'event': {'primary_tolerance_ms': 150, 'sensitivity_ms': [250, 500], 'match': 'time-ordered one-to-one; video turn vs IMU estimated turn; peak vs detected reported separately'},
            'timing': ['detected_ms - evidence_peak_ms median/p90', 'detected vs video turn'],
            'trajectory_internal': ['scatter %', 'closure %', 'thinning RMS cm (pack 0+1 historical)'],
            'trajectory_external': {'metric': 'NRMSE = 2D RMSE / video stroke chord', 'calibration': 'first 2 valid strokes per group, affine map fixed per group', 'levels': ['high'], 'targets': {'median_improvement': 0.15, 'p90_worsening': 0.05}},
            'stress': ['drop_1_of_25', 'drop_random_1pct', 'drop_random_5pct', 'gap_100ms', 'gap_200ms', 'gap_500ms',
                       'time_x0.85', 'time_x1.15', 'trim_start_400ms', 'trim_end_400ms', 'trim_end_800ms',
                       'duplicate_frames', 'out_of_order', 'quat_sign_flip', 'attitude_spike'],
        },
        'acceptance_targets': {
            'realtime': {'mae_reduction': 0.25, 'exact_gain_pp': 15, 'within1_rate': 0.85, 'latency_p90_ms': 750, 'historical_pack0': '16/16 groups, 129 reps'},
            'offline': {'mae_reduction': 0.40, 'exact_gain_pp': 15, 'within1_rate': 0.85, 'zero_cases_must_not_be_zero': ['俯身划船 set 6', '俯身划船 set 7', '卧推 set 5', '卧推 set 7', '哑铃推肩 set 5']},
            'trajectory': {'nrmse_median_reduction': 0.15, 'nrmse_p90_worsening_max': 0.05, 'min_groups': 6, 'min_people': 2, 'min_exercises': 3, 'min_strokes': 30, 'historical_scatter_closure_worsening_pp': 1.0, 'thinning_cm_max': 0.65},
        },
        'candidate_order': ['R0', 'R1', 'R2', 'O0', 'O1', 'O2', 'T0', 'T1', 'T2'],
        'selection_rule': 'Default switches only when the frozen target is met on the provisional table and historical pack 0 stays 16/16; otherwise old default stays and candidate is exposed as a local experimental switch.',
        'cv_note': 'Candidates use fixed parameters chosen before this harness; out-of-fold scores equal full-data scores. Fold breakdown is reported per person/set/exercise.',
    }
    (out / 'evaluation-plan.json').write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding='utf-8')

    if args.skip_node:
        return
    payload = {
        'outDir': str(out), 'packs': packs,
        'labels': [[r['exercise'], r['set_no'], r['actual_reps']] for r in label_rows],
        'pairings': pairings, 'videoEvents': video_events, 'subjects': subjects,
        'splits': splits, 'plan': plan,
        'poseDir': str(out / 'pose') if (out / 'pose').is_dir() else None,
    }
    node = Path(__file__).resolve().with_suffix('.js')
    subprocess.run(['node', str(node)], input=json.dumps(payload, ensure_ascii=False).encode('utf-8'), check=True)


if __name__ == '__main__':
    main()
