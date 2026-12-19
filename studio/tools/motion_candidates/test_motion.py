"""Offline checks. Run with Python and NumPy from this directory."""
import unittest
import numpy as np
import curl, lateral, press, row, shoulder, yraise
import dispatch


class MotionTests(unittest.TestCase):
    def test_selector(self):
        expected = {"二头弯举": curl, "哑铃侧平举": lateral, "卧推": press,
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
            for algo in (curl, lateral, press, row, shoulder, yraise):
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
