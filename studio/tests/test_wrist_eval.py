"""Offline archive checks with synthetic M2 frames. No recording or Node runtime required."""
import base64
import binascii
import hashlib
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import wrist_eval as ev


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'demo.zip'

    def fixture(self, actual='', corrupt=False, wrong_axis=False, seq=1, missing=1):
        samples, frames = [], []
        for i, number in enumerate((2**32 - 1, seq), 1):
            ts = 20000 * i
            data = struct.pack('<QIH16h', ts, number, 50, *([0]*9 + [16384] + [0]*6))
            crc = binascii.crc_hqx(data, 0xffff) ^ int(corrupt)
            frames.append('M2 ' + base64.b64encode(data + struct.pack('<H', crc)).decode())
            samples.append(f'卧推,1,左腕,a,{i},{ts},{number},50,{int(wrong_axis)}' + ',0'*8)
        with ZipFile(self.path, 'w') as z:
            z.writestr('sets.csv', '\ufeffid,exercise,set_no,wrist,actual_reps,target_reps,folder,frames,missing\n'
                       f'a,卧推,1,左腕,{actual},8,d,2,{missing}\n')
            z.writestr('samples.csv', 'exercise,set_no,wrist,set_id,frame_no,' + ','.join(ev.FIELDS)
                       + '\n' + '\n'.join(reversed(samples)))
            z.writestr('reps.csv', 'set_id,rep_no\na,1\n')
            z.writestr('raw/d/frames.txt', '\n'.join(frames))
        return frames

    def test_confirm_and_cli(self):
        frames = self.fixture()
        original = self.path.read_bytes()
        group, = ev.load_zip(self.path)['sets']
        self.assertEqual((group['source'], group['actual']), ('unknown', None))
        with patch.object(ev.subprocess, 'run') as run:
            ev.main([str(self.path), '--confirm', '卧推:1=9'])
        args, kwargs = run.call_args
        self.assertEqual(args[0], ['node', str(Path(ev.__file__).resolve().with_suffix('.js')),
                                   str(self.path.resolve().with_name('demo-review'))])
        self.assertEqual(json.loads(kwargs['input']), dict(sha256=hashlib.sha256(original).hexdigest(),
                         sets=[dict(exercise='卧推', setNo=1, actual=9, source='confirmed',
                                    lines=frames, missing=1)]))
        self.assertEqual(self.path.read_bytes(), original)

    def test_csv_label_and_rejections(self):
        self.fixture(actual=0)
        group, = ev.load_zip(self.path)['sets']
        self.assertEqual((group['source'], group['actual']), ('csv', 0))
        for spec in ('卧推:2=9', '卧推:1=8'):
            with self.assertRaises(ValueError):
                ev.load_zip(self.path, [spec])
        for params in (dict(corrupt=True), dict(wrong_axis=True), dict(seq=2**32-1), dict(missing=0)):
            self.fixture(**params)
            with self.subTest(params=params), self.assertRaises(ValueError):
                ev.load_zip(self.path)


if __name__ == '__main__':
    unittest.main()
