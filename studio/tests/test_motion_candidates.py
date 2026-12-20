"""Offline IMU checks on analytic motion. No personal recordings are required."""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from motion_candidates import dispatch


MOVES = ("哑铃侧平举", "引体向上", "卧推", "俯身划船", "哑铃推肩", "二头弯举")


def signal(cycles=5, hz=50, mode="movement"):
    """A 2 s motion with known world displacement and body Y rotation."""
    t = np.arange(2 * cycles * hz + 1, dtype=float) / hz
    phase = t * np.pi
    n = len(t)
    rng = np.random.default_rng(728)
    angle = .65 * (1 - np.cos(phase))
    lin = np.zeros((n, 3))
    if mode == "movement":
        lin[:] = np.cos(phase)[:, None] * [.3, .55, 1.7]
        lin[:, 0] += .7 * np.cos(2 * phase)  # measured off-axis curvature
    elif mode == "noise":
        angle = rng.normal(0, .002, n)
        lin[:] = rng.normal(0, .03, (n, 3))
    elif mode == "vibration":
        angle[:] = 0
        lin[:, 2] = 3 * np.sin(2 * np.pi * 8 * t)
    elif mode == "static":
        angle[:] = 0
    elif mode != "twist":
        raise ValueError(mode)
    R = np.zeros((n, 3, 3))
    R[:, 0, 0] = R[:, 2, 2] = np.cos(angle)
    R[:, 1, 1] = 1
    R[:, 0, 2] = np.sin(angle)
    R[:, 2, 0] = -np.sin(angle)
    gyro = np.zeros((n, 3))
    gyro[:, 1] = np.rad2deg(np.gradient(angle, t))
    acc = np.einsum("nji,nj->ni", R, lin / 9.80665 + [0, 0, 1])
    return t, acc, gyro, R, lin


class OfflineCandidates(unittest.TestCase):
    def test_noise_vibration_and_rotation_are_not_reps(self):
        for mode in ("static", "noise", "vibration", "twist"):
            args = signal(mode=mode)
            for move in MOVES:
                with self.subTest(move=move, mode=mode):
                    p, events, _ = dispatch.solve(move, *args)
                    self.assertEqual(len(events), 0)
                    self.assertTrue(np.isfinite(p).all())
                    self.assertLess(np.linalg.norm(p-p[0], axis=1).max(), .05)

    def test_counts_boundaries_curvature_and_scale(self):
        for count, hz in ((5, 50), (7, 100)):
            args = signal(count, hz)
            t = args[0]
            for move in MOVES:
                with self.subTest(move=move, count=count):
                    p, events, bounds = dispatch.solve(move, *args)
                    self.assertEqual(p.shape, (len(t), 3))
                    self.assertTrue(np.isfinite(p).all())
                    self.assertEqual(len(events), count)
                    self.assertTrue(np.all(np.diff(bounds) > 0))
                    self.assertGreaterEqual(bounds[0], 0)
                    self.assertLess(bounds[-1], len(t))
                    for e in events:
                        self.assertTrue(np.any((bounds[:-1] < e) & (e < bounds[1:])))
                    # Correct time scale and metres. Fundamental gain depends on the
                    # regularizer; ideal vertical excursion is 3.4/pi^2 metres.
                    self.assertLess(np.max(np.abs(t[events] - (2 * np.arange(count) + 1))), .25)
                    self.assertTrue(.22 < np.ptp(p[:, 2]) < .48)
                    self.assertTrue(np.all(np.ptp(p, axis=0) > .02))
                    singular = np.linalg.svd(p - p.mean(0), compute_uv=False)
                    self.assertGreater(singular[1] / singular[0], .04)

    def test_gaps_are_independent(self):
        args = signal()
        t, *imu = args
        joined = [np.r_[t, t+t[-1]+.8], *[np.concatenate([x, x]) for x in imu]]
        for move in MOVES:
            with self.subTest(move=move):
                x, e, b = dispatch.solve(move, *args)
                p, events, bounds = dispatch.solve(move, *joined)
                np.testing.assert_array_equal(events, np.r_[e, len(t)+e])
                np.testing.assert_array_equal(bounds, np.r_[b, len(t)+b])
                np.testing.assert_allclose(p, np.vstack([x, x]), atol=1e-7)

    def test_bad_input(self):
        t, *imu = signal()
        for move in MOVES:
            with self.subTest(move=move):
                with self.assertRaises(ValueError):
                    dispatch.solve(move, t[::-1], *imu)
                with self.assertRaises(ValueError):
                    dispatch.solve(move, t[:-1], *imu)
                p, e, bounds = dispatch.solve(move, t[:0], *(x[:0] for x in imu))
                self.assertEqual(p.shape, (0, 3))
                self.assertEqual((len(e), len(bounds)), (0, 0))

    def test_damaged_gyro_x_is_ignored(self):
        t, acc, gyr, R, lin = signal()
        changed = gyr.copy()
        changed[:, 0] = np.random.default_rng(33).uniform(-180, 180, len(t))
        for move in MOVES:
            with self.subTest(move=move):
                original = dispatch.solve(move, t, acc, gyr, R, lin)
                damaged = dispatch.solve(move, t, acc, changed, R, lin)
                for a, b in zip(original, damaged):
                    np.testing.assert_array_equal(a, b)


if __name__ == "__main__":
    unittest.main()
