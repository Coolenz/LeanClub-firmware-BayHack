"""Unit tests for local video sync, pose event and trajectory validation tools.

All fixtures are synthetic arrays; no recordings, images or personal data.
Run: python -B tests/test_wrist_vision.py
"""
import math
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import wrist_video_sync as Sync  # noqa: E402
import wrist_video_trajectory as Traj  # noqa: E402


class CrossCorrelationTest(unittest.TestCase):
    def test_recovered_shift_and_normalised_range(self):
        rng = np.random.default_rng(7)
        base = np.sin(np.linspace(0, 40, 500)) + 0.2 * rng.normal(size=500)
        shift = 37  # imu starts 37 samples after video -> t_imu = t_video + shift*DT
        video = np.concatenate([base[:500], np.zeros(shift)])
        imu = np.concatenate([np.zeros(shift), base[:500]])
        shifts, corr = Sync.xcorr_lags(video, imu, min_overlap_frac=0.5, lag_limit_s=2.0)
        k = int(np.nanargmax(corr))
        self.assertEqual(int(shifts[k]), shift)
        self.assertGreaterEqual(float(np.nanmax(corr)), -1.0)
        self.assertLessEqual(float(np.nanmax(corr)), 1.0000001)
        self.assertGreater(float(corr[k]), 0.9)

    def test_constraint_rejects_impossible_overlap(self):
        a = np.random.default_rng(0).normal(size=500)
        b = np.random.default_rng(1).normal(size=20)
        self.assertIsNone(Sync.xcorr_lags(a, b, min_overlap_frac=0.8))


class PoseEventTest(unittest.TestCase):
    def test_zigzag_events_on_synthetic_sine(self):
        duration = 12.0
        fps = 30
        n = int(duration * fps)
        t = np.arange(n) / fps
        w = np.zeros((n, 33, 3))
        amp = 0.20
        period = 2.0
        wrist = amp * np.sin(2 * math.pi * t / period)
        w[:, 15, 2] = wrist          # left wrist vertical motion (z up in synthetic)
        w[:, 15, 0] = 0.05 * wrist
        w[:, 16, 2] = wrist          # right wrist moves symmetrically
        pose = {'t': t, 'w': w, 'v': np.ones((n, 33)), 'lm': None, 'meta': {}}
        side = Sync.video_side_signal(pose, 'L')
        self.assertGreater(abs(side['corr']), 0.7)
        video = {'side': 'L', 'duration': duration,
                 'meta': {'side': 'L', 'span': side['span'], 'acf': side['corr'], 'period': side['period'], 'vis': 1.0}}
        res = Sync.video_events_from_pose(video, pose, {})
        self.assertEqual(res['method'], 'auto_pose')
        self.assertTrue(res['needs_human_review'])
        # 6 cycles over 12 s (allow end effects and filtering)
        self.assertIn(res['auto_count'], (5, 6, 7))
        self.assertTrue(all(e['kind'] in ('rep', 'partial') for e in res['events']))


class SyncFitTest(unittest.TestCase):
    def test_multifeature_sync_recovers_offset(self):
        dt = Sync.DT
        rng = np.random.default_rng(3)
        n = 500
        env = np.abs(np.sin(np.linspace(0, 25, n))) + 0.1 * rng.random(n)
        video = {'duration': (n - 1) * dt, 'side': 'L', 'meta': {'side': 'L', 'span': 0.3, 'acf': 0.8, 'period': 2.0, 'vis': 1.0}}
        for k in ('speed', 'acc', 'forearm_omega', 'upperarm_omega', 'shoulder_omega'):
            video[k] = np.concatenate([env, np.zeros(15)])
        shift = 10  # imu lags video by 10 samples = 0.2 s
        gyro = np.concatenate([np.zeros(shift), env[:n]])
        imu = {'duration': (n - 1) * dt, 'gyro': gyro, 'amag': gyro * 0.5, 'lin': gyro * 0.8}
        res = Sync.analyse_sync(video, imu)
        self.assertTrue(res['pairs'])
        self.assertIn(res['level'], ('high', 'medium', 'low'))
        self.assertNotEqual(res['level'], 'unusable')
        self.assertAlmostEqual(res['fit']['b_s'], shift * dt, delta=0.1)


class AffineTest(unittest.TestCase):
    def test_affine_projection_roundtrip(self):
        rng = np.random.default_rng(11)
        P = rng.normal(size=(50, 3))
        M = np.array([[1.2, -0.4, 0.3], [0.2, 0.9, -0.5]])
        off = np.array([10.0, -5.0])
        Q = P @ M.T + off
        coef = Traj.fit_affine(P, Q)
        Qh = Traj.apply_affine(coef, P)
        self.assertLess(float(np.max(np.abs(Qh - Q))), 1e-6)


if __name__ == '__main__':
    unittest.main(verbosity=2)
