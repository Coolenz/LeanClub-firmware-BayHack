"""Synthetic replay contracts. No captured files and no video decoder required."""
import unittest
from pathlib import Path
import sys
import numpy as np
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from motion_candidates import rebuild


class Replay(unittest.TestCase):
    def test_projection_and_exclusions(self):
        # Ten frames of post-calibration data must not influence the camera fit.
        t = np.arange(241)/30
        z = np.zeros((len(t), 3))
        p = np.column_stack((np.cos(np.pi*t), np.sin(np.pi*t), t*0))
        sensor = dict(t=t, acc=z, gyr=z, R=np.tile(np.eye(3), (len(t), 1, 1)), lin=z, baseline=p)
        screen = dict(sync=t, xy=40*p[:, :2], sh=z[:, :2], cf=np.ones(len(t)))
        screen['xy'][145:155, 0] += 6
        edits = [dict(frame='160', accepted='0')]
        item = dict(meta=dict(exercise='卧推'))
        with patch.object(rebuild.dispatch, 'solve', return_value=(p, np.arange(30, 240, 60), np.arange(0, 241, 60))):
            data = rebuild.build(item, sensor, screen, edits)
            self.assertEqual(data['cal'], [1, 2])
            self.assertEqual(data['frames'], 119)
            self.assertEqual(data['reviewed'], 1)
            self.assertEqual(data['accepted'], 0)
            self.assertEqual(data['new_px'], 0)
            self.assertEqual(data['framesData'][160][3], None)
            self.assertEqual(data['framesData'][160][23], -1)
            self.assertAlmostEqual(data['framesData'][145][13]-data['framesData'][145][15], 6)
            other = rebuild.build(dict(item, score=False), sensor, screen, [])
            self.assertEqual(other['frames'], 0)
            self.assertIsNone(other['new_px'])
            self.assertEqual([r[7:10] for r in data['framesData']], [r[7:10] for r in other['framesData']])

    def test_missing_reference(self):
        screen = dict(sh=np.zeros((2, 2)), xy=np.zeros((2, 2)), cf=np.ones(2))
        row = dict(frame='1', accepted='1', ref_x='10', ref_y='0', x='12', y='4')
        _, xy, reviewed = rebuild.corrected(screen, [row])
        self.assertEqual(xy[1].tolist(), [2., 4.])
        self.assertEqual(reviewed.tolist(), [0, 1])
        with self.assertRaises(ValueError):
            rebuild.corrected(screen, [row, row])


if __name__ == '__main__':
    unittest.main()
