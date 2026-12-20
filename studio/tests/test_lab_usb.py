"""Offline checks for the local USB reader. No serial device is accessed."""
import io
from pathlib import Path
import sys
import unittest
from contextlib import redirect_stdout
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import lab_usb


class ReaderTest(unittest.TestCase):
    def setUp(self):
        self.port = MagicMock(is_open=True)
        self.port.__enter__.return_value = self.port
        self.clock = 0
        self.output = io.StringIO()

    def run_reader(self, rows):
        iterator = iter(rows)

        def readline(size):
            delay, row = next(iterator)
            self.clock += delay
            if isinstance(row, Exception):
                raise row
            return row

        self.port.readline.side_effect = readline
        with (
            patch.object(lab_usb.serial, 'Serial', return_value=self.port),
            patch.object(lab_usb, 'comports', return_value=[]),
            patch.object(lab_usb, 'choose_port', return_value='fake'),
            patch.object(lab_usb.time, 'monotonic', side_effect=lambda: self.clock),
            redirect_stdout(self.output),
        ):
            lab_usb.run('fake')

    def test_sensor_silence_keeps_the_same_port_open(self):
        hello = b'INFO MotionLab 1.2.0 ready 17 16 ota_0 1 0 V2'
        rows = [(1, hello), (0, b'OK 2'), (1, b'S missing'), (20, b''),
                (6, b'S error'), (2, hello), (1, b'S ready'), (1, b'M2 resumed'),
                (1, lab_usb.serial.SerialException('USB disconnected'))]
        with self.assertRaises(lab_usb.serial.SerialException):
            self.run_reader(rows)
        self.assertEqual(self.output.getvalue().splitlines(),
                         [hello.decode(), 'S missing', 'S error', 'S ready', 'M2 resumed'])
        self.assertEqual([c.args[0] for c in self.port.write.call_args_list],
                         [b'\nSTOP\nINFO\n', b'STREAM 2\n', b'STOP\n'])

    def test_handshake_still_times_out_without_an_esp32(self):
        with self.assertRaises(TimeoutError):
            self.run_reader([(5, b'')])

    def test_lost_info_and_stream_request_retry_without_resetting_the_feed(self):
        hello = b'INFO MotionLab 1.2.5 missing 17 16 ota_0 1 0 V2'
        rows = [(1, b''), (.2, hello), (.1, hello), (1, b'S missing'),
                (.2, b'T hz=50'), (0, b'OK 2'), (20, b''), (1, b'M2 resumed'),
                (0, lab_usb.serial.SerialException('disconnected'))]
        with self.assertRaises(lab_usb.serial.SerialException):
            self.run_reader(rows)
        self.assertEqual(self.output.getvalue().splitlines(),
                         [hello.decode(), 'T hz=50', 'M2 resumed'])
        self.assertEqual([c.args[0] for c in self.port.write.call_args_list],
                         [b'\nSTOP\nINFO\n', b'\nINFO\n', b'STREAM 2\n', b'STREAM 2\n', b'STOP\n'])

    def test_legacy_frames_do_not_confirm_v2(self):
        with self.assertRaises(TimeoutError):
            self.run_reader([(0, b'INFO MotionLab 1.2.5 ready 17 16 ota_0 1 0 V2'),
                             (1, b'M old'), (1, b'S ready'), (2, b'M old')])
        self.assertEqual(self.output.getvalue(), '')
        self.assertEqual([c.args[0] for c in self.port.write.call_args_list].count(b'STREAM 2\n'), 3)


if __name__ == '__main__':
    unittest.main()
