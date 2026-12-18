"""Offline tests. Run with the ESP-IDF Python: python -B tools/test_device.py"""

import base64
from contextlib import redirect_stdout
import hashlib
import io
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import device
import esptool


def sample_image():
    body = bytearray(1540)
    body[0], body[12], body[23] = 0xE9, 9, 1
    body[32:36] = b"\x32\x54\xcd\xab"
    body[80:89] = b"motionlab"
    return bytes(body) + hashlib.sha256(body).digest()


class FakeUSB:
    def __init__(self):
        self.lines = []
        self.data = bytearray()
        self.commands = []

    def reset_input_buffer(self):
        self.lines.clear()

    def write(self, payload):
        self.commands.append(payload)
        command, *args = payload.split()
        self.lines.extend([b"M data\n", b"STATUS ready\n"])
        if command == b"INFO":
            self.lines.extend([b"INFO Mo", b"tionLab 1.0.1 missing 5 4 ota_0\n"])
        if command == b"BEGIN":
            self.size, self.digest = args
            self.lines.append(b"ACK 0\n")
        if command == b"DATA":
            assert int(args[0]) == len(self.data)
            raw = base64.b64decode(args[1], validate=True)
            assert 1 <= len(raw) <= 768
            self.data.extend(raw)
            self.lines.append(f"ACK {len(self.data)}\n".encode())
        if command == b"END":
            assert int(self.size) == len(self.data)
            assert hashlib.sha256(self.data).hexdigest().encode() == self.digest
            self.lines.append(b"DONE\n")
        return len(payload)

    def readline(self, limit):
        return self.lines.pop(0)


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(io.StringIO()))

    def test_selection(self):
        ports = [SimpleNamespace(device="COM6", vid=0x303A, pid=0x1001),
                 SimpleNamespace(device="COM9", vid=0x303A, pid=0x4001)]
        self.assertEqual(device.choose_port(ports, None), "COM6")
        self.assertEqual(device.choose_port(ports, "com9"), "COM9")
        for choices in [[], ports[1:], ports * 2]:
            with self.assertRaises(ValueError):
                device.choose_port(choices, None)

    def test_ota(self):
        link = FakeUSB()
        device.upload(link, sample_image())
        self.assertEqual(link.commands[0], b"\nINFO\n")
        self.assertEqual(link.commands[-1], b"END\n")
        self.assertEqual(link.data, sample_image())

    def test_bad_ack_and_device_error(self):
        for bad in (b"ACK 1\n", b"ERR flash\n"):
            link = FakeUSB()
            link.readline = Mock(side_effect=[b"INFO MotionLab 1.0.1\n", b"ACK 0\n", bad])
            with self.assertRaises(ValueError):
                device.upload(link, sample_image())
            self.assertEqual(link.commands[-1], b"\nABORT\n")
            self.assertNotIn(b"END\n", link.commands)

    def test_bad_digest(self):
        link = FakeUSB()
        with self.assertRaises(ValueError):
            device.upload(link, sample_image() + b"x")
        self.assertFalse(link.commands)

    def test_timeout(self):
        with patch.object(device.time, "monotonic", side_effect=[0, 0, 0, 10]):
            with self.assertRaises(TimeoutError):
                device.exchange(FakeUSB(), "INFO", "INFO")


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(io.StringIO()))
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(device, "BACKUPS", root))
        self.enterContext(patch.object(device, "find_bundle", return_value=(
            {}, {device.APP_OFFSET: (Path("motionlab.bin"), sample_image())})))
        self.esp = self.enterContext(patch.object(esptool, "detect_chip")).return_value
        self.esp.CHIP_NAME = "ESP32-S3"
        self.esp.IS_STUB = True
        self.esp.secure_download_mode = False
        self.esp.get_secure_boot_enabled.return_value = False
        self.esp.get_flash_encryption_enabled.return_value = False
        self.esp.read_mac.return_value = bytes(range(6))
        self.esp.read_flash.return_value = b"0" * (4 * 1024 * 1024)
        self.size = self.enterContext(patch.object(esptool, "detect_flash_size", return_value="4MB"))
        self.flash = self.enterContext(patch.object(esptool, "write_flash"))

    def test_default_install_skips_backup(self):
        device.install("COM-FAKE")
        self.esp.read_flash.assert_not_called()
        self.assertFalse(list(device.BACKUPS.iterdir()))
        self.flash.assert_called_once()
        args = self.flash.call_args.args[1]
        self.assertEqual(dict(args.addr_filename)[0x9000].read(), b"\xff" * 0x4000)
        self.assertFalse(args.erase_all or args.force)
        self.esp.hard_reset.assert_called_once()
        self.esp._port.close.assert_called_once()

    def test_install_with_backup(self):
        def check_backup(esp, args):
            data = next(device.BACKUPS.glob("*.bin")).read_bytes()
            self.assertEqual(data, esp.read_flash.return_value)
            self.assertEqual(dict(args.addr_filename)[0x9000].read(), b"\xff" * 0x4000)
            self.assertFalse(args.erase_all or args.force)
        self.flash.side_effect = check_backup
        device.install("COM-FAKE", make_backup=True)
        self.flash.assert_called_once()
        self.esp.hard_reset.assert_called_once()
        self.esp._port.close.assert_called_once()

    def test_preflight(self):
        for chip, size in [("ESP32-C3", "4MB"), ("ESP32-S3", None), ("ESP32-S3", "2MB")]:
            self.size.return_value = size
            self.esp.CHIP_NAME = chip
            with self.assertRaises(ValueError):
                device.install("COM-FAKE")
        self.esp.read_flash.assert_not_called()
        self.flash.assert_not_called()

    def test_bad_backup(self):
        self.esp.read_flash.return_value = b"short"
        with self.assertRaises(OSError):
            device.install("COM-FAKE", make_backup=True)
        self.flash.assert_not_called()


if __name__ == "__main__":
    unittest.main()
