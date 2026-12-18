"""Offline USB handshake, packet validation and Node export. No board required."""
import base64
import binascii
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import capture

INFO = b'INFO MotionLab test ready 17 16 ota_0 1 0'
LEGACY_INFO = b'INFO MotionLab test ready 5 4 ota_0 1 0'
SENSOR = [0, 0, 2048, 0, 0, 0, 400, 0, 0, 16384, 0, 0, 0, 0, 0, 0]


def frame(us, seq, hz=50, corrupt=False, x=0):
    raw = struct.pack('<QIH16h', us, seq, hz, x, *SENSOR[1:])
    crc = binascii.crc_hqx(raw, 0xffff) ^ int(corrupt)
    return b'M2 ' + base64.b64encode(raw + struct.pack('<H', crc))


def legacy(ms, seq):
    return b'M ' + base64.b64encode(struct.pack('<IH16h', ms, seq, *SENSOR))


class CaptureTest(unittest.TestCase):
    def record(self, rows):
        runner = subprocess.run
        with tempfile.TemporaryDirectory() as tmp, patch.object(capture.serial, 'Serial') as serial, \
                redirect_stdout(io.StringIO()), patch.object(capture.subprocess, 'run',
                side_effect=lambda *a, **kw: runner(*a, stdout=subprocess.PIPE, **kw)):
            port = serial.return_value
            port.readline.side_effect = rows
            capture.capture('TEST', 1, 3, Path(tmp))
            self.commands = [c.args[0] for c in port.write.call_args_list]
            folder, = Path(tmp).iterdir()
            self.session = json.loads((folder / 'session.json').read_text(encoding='utf8'))
            self.clip = json.loads((folder / 'capture.json').read_text(encoding='utf8'))
            self.summary = json.loads((folder / 'summary.json').read_text(encoding='utf8'))
            self.csv = (folder / 'capture.csv').read_text(encoding='utf-8-sig').splitlines()
            self.assertTrue((folder / 'replay.html').is_file())

    def test_v2(self):
        t = 5_000_000_123
        self.record([
            INFO + b' V2', legacy(100, 0), frame(1000, 0), b'OK 2',
            b'T hz=50 mode=sent health=base ok=500 fail=9 skip=0 overflow=0 usb=1 ble=1 repeat=3',
            frame(t, 0xfffffffe), frame(t+20001, 0xffffffff),
            frame(t+20001, 0xffffffff), frame(t, 0xfffffffe),
            frame(t+40001, 0, corrupt=True), b'M2 broken', frame(t+60001, 1, x=1),
            *[frame(t+70001+i*10000, 2+i, 100, x=2+i) for i in range(93)],
            b'T hz=100 mode=sent health=pass ok=596 fail=9 skip=1 overflow=0 usb=1 ble=1 repeat=4',
            frame(t+1000001, 95, 100, x=95)
        ])
        self.assertEqual(self.commands, [b'\nSTOP\nINFO\n', b'STREAM 2\n', b'STOP\n'])
        self.assertEqual((self.session['sda'], self.session['scl']), (17, 16))
        self.assertEqual(self.clip['quality']['link'], dict(frames=97, duplicates=1, crc=1,
                         outOfOrder=1, malformed=1, missing=1, gaps=1))
        self.assertEqual(self.clip['frames'][1]['t'], 20.001)
        self.assertEqual(self.clip['frames'][0]['us'], t)
        self.assertTrue(self.csv[0].endswith(',t_us,seq,hz'))
        self.assertTrue(self.csv[-1].endswith(f',{t+1000001},95,100'))
        report = self.summary
        self.assertEqual(report['seqWraps'], 1)
        self.assertEqual(report['repeatedAG'], 1)
        self.assertAlmostEqual(report['hz'], 96/1.000001)
        self.assertEqual([s['target_hz'] for s in report['rateSegments']], [50, 100])
        self.assertEqual(report['rateSegments'][1]['actual_hz'], 100)
        self.assertEqual(report['deviceSinceBoot']['fail'], 9)
        self.assertEqual(report['deviceWindow']['delta']['fail'], 0)
        self.assertEqual(report['deviceWindow']['delta']['skip'], 1)

    def test_legacy_wraps(self):
        self.record([LEGACY_INFO, legacy(0xfffffff0, 65535), *[legacy(4+i*20, i) for i in range(50)]])
        self.assertEqual((self.session['sda'], self.session['scl']), (5, 4))
        self.assertNotIn(b'STREAM 2\n', self.commands)
        self.assertEqual(self.summary['hz'], 50)
        self.assertEqual(self.summary['missing'], 0)
        self.assertEqual(self.summary['clockWraps'], 1)
        self.assertEqual(self.summary['seqWraps'], 1)
        self.assertNotIn('t_us', self.csv[0])

    def test_restart(self):
        self.record([INFO + b' V2', b'OK 2', frame(50_000_000, 2500), frame(300_000, 0)])
        self.assertEqual(self.summary['endReason'], 'possibleRestart')
        self.assertEqual(self.summary['frames'], 1)

    def test_failed_handshake(self):
        with self.assertRaisesRegex(RuntimeError, 'STREAM 2'):
            self.record([INFO + b' V2', b'ERR STREAM'])

    def test_pin_validation(self):
        for pins in (b'17 17', b'17 22', b'49 16', b'17 -1', b'a 16', b''):
            with self.subTest(pins=pins), self.assertRaisesRegex(RuntimeError, '引脚'):
                self.record([INFO.replace(b'17 16', pins)])

    def test_diagnosis(self):
        with patch.object(capture, 'time') as clock:
            clock.monotonic.side_effect = [0, 0, 0, 4, 4, 4]
            with self.assertRaisesRegex(RuntimeError, r'SCL \(GPIO16\)'):
                self.record([INFO.replace(b'ready', b'error') + b' V2', b'OK 2',
                             b'DIAG sda=1 scl=0 stage=probe err=263 probe=263'])

    def test_legacy_diagnosis(self):
        with patch.object(capture.serial, 'Serial') as serial:
            port = serial.return_value
            port.readline.side_effect = [b'S error', b'DIAG sda=1 scl=0 stage=probe err=263 probe=263']
            message = capture.bus_diagnosis(port, *capture.bus_pins(LEGACY_INFO.decode().split()))
            self.assertIn('SCL (GPIO4)', message)
            self.assertNotIn('GPIO5', message)
            port.write.assert_called_once_with(b'DIAG\n')


if __name__ == '__main__':
    unittest.main()
