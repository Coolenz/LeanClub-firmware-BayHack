"""Offline checks. Run with Python and NumPy from this directory."""
import unittest
import numpy as np
import curl, lateral, press, row, shoulder, yraise, machine_press, pullup
import dispatch
from inertial_reps import displacement


class MotionTests(unittest.TestCase):
    def test_noisy_rest(self):
        rng = np.random.default_rng(42)
        t = np.arange(0, 20, .02)
        angle = rng.normal(0, .003, len(t))
        R = np.tile(np.eye(3), (len(t), 1, 1))
        R[:, 0, 0] = R[:, 2, 2] = np.cos(angle)
        R[:, 0, 2] = np.sin(angle)
        R[:, 2, 0] = -np.sin(angle)
        lin = rng.normal(0, .14, (len(t), 3)) + [.05, -.03, .1]
        acc = np.einsum("nji,nj->ni", R, lin/9.80665 + [0, 0, 1])
        gyr = rng.normal(0, 1., lin.shape)
        gyr[:, 0] = np.nan
        for name in ("引体向上", "卧推"):
            p, e, _ = dispatch.solve(name, t, acc, gyr, R, lin)
            self.assertEqual(len(e), 0)
            np.testing.assert_allclose(p, 0)

    def test_metric_response(self):
        t = np.arange(0, 20, .02)
        period = 2.
        omega = 2*np.pi/period
        amplitude = np.array([.15, -.06, .09])
        position = np.cos(omega*t[:, None])*amplitude
        gyro = np.zeros_like(position)
        gyro[:, 0] = np.nan
        R = np.tile(np.eye(3), (len(t), 1, 1))
        estimate = displacement(t, gyro, R, -omega**2*position, period)
        np.testing.assert_allclose(estimate[150:-150], position[150:-150]/(1+.6**4), atol=.001)

    def test_pure_rotation(self):
        t = np.arange(0, 12, .02)
        angle = .45*np.cos(np.pi*t)
        R = np.tile(np.eye(3), (len(t), 1, 1))
        R[:, 0, 0] = R[:, 2, 2] = np.cos(angle)
        R[:, 0, 2] = np.sin(angle)
        R[:, 2, 0] = -np.sin(angle)
        g = np.zeros((len(t), 3))
        g[:, 1] = np.rad2deg(np.gradient(angle, t))
        for name in ("引体向上", "卧推"):
            p, e, bounds = dispatch.solve(name, t, R[:, 2], g, R, np.zeros_like(g))
            self.assertFalse(len(e))
            np.testing.assert_allclose(p, 0)
            with self.assertRaises(ValueError):
                dispatch.solve(name, t[::-1], R[:, 2], g, R, np.zeros_like(g))

    def test_tilt_sign(self):
        # Stationary sensor with an oscillating attitude estimation error.
        t = np.arange(0, 20, .02)
        angle = .04*np.cos(np.pi*t)
        R = np.tile(np.eye(3), (len(t), 1, 1))
        R[:, 0, 0] = R[:, 2, 2] = np.cos(angle)
        R[:, 0, 2] = np.sin(angle)
        R[:, 2, 0] = -np.sin(angle)
        lin = (R[:, :, 2]-[0, 0, 1])*9.80665
        p = displacement(t, np.zeros_like(lin), R, lin, 2.)
        self.assertLess(np.max(np.abs(p[150:-150, 0])), .015)

    def test_selector(self):
        expected = {"二头弯举": curl, "哑铃侧平举": lateral, "卧推": machine_press,
                    "引体向上": pullup,
                    "俯身划船": row, "哑铃推肩": shoulder, "Y字侧平举": yraise}
        for name, module in expected.items():
            self.assertIs(dispatch.select(name), module)
        with self.assertRaises(KeyError):
            dispatch.select("未知")

    def test_replay(self):
        t = np.arange(1000) / 50
        zero = np.zeros((len(t), 3))
        R = np.tile(np.eye(3), (len(t), 1, 1))
        for moving in (False, True):
            theta = np.sin(np.pi * t) * int(moving)
            R[:, 0, 0] = R[:, 2, 2] = np.cos(theta)
            R[:, 0, 2] = np.sin(theta)
            R[:, 2, 0] = -np.sin(theta)
            lin = zero.copy()
            lin[:, 2] = -theta
            acc = np.einsum('nji,nj->ni', R, lin / 9.80665 + [0, 0, 1])
            for algo in (curl, lateral, press, row, shoulder, yraise, machine_press, pullup):
                with self.subTest(algo=algo.__name__, moving=moving):
                    args = t, acc, zero, R, lin
                    p, events = algo.solve(*args)
                    self.assertEqual(p.shape, lin.shape)
                    self.assertTrue(np.isfinite(p).all())
                    starts = algo.starts(*args)
                    for a in (events, starts):
                        self.assertTrue(np.all(np.diff(a) > 0))
                        self.assertTrue(all(0 <= i < len(t) for i in a))
                    if not moving:
                        np.testing.assert_allclose(p, 0)
                        self.assertEqual(len(events), 0)
                    if moving and algo is curl:
                        self.assertGreaterEqual(len(events), 9)
                    q, other = algo.solve(t, acc, zero + [90, 0, 0], R, lin)
                    np.testing.assert_allclose(q, p)
                    np.testing.assert_array_equal(other, events)


if __name__ == '__main__':
    unittest.main()
