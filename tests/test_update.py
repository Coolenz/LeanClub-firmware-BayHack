"""python tests/test_update.py after the ESP-IDF build. Requires gcc and Python 3."""

import base64
import hashlib
import hmac
from pathlib import Path
import re
import struct
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
MAIN = HERE.parent / "firmware/main"
IMAGE = next(p for p in (MAIN.parent / "build/motionlab.bin",
                         HERE.parent / "release/motionlab.bin") if p.is_file()).read_bytes()
DIGEST = hashlib.sha256(IMAGE).hexdigest()
BEGIN = f"BEGIN {len(IMAGE)} {DIGEST}"


class Device:
    """Only hardware and external libraries are mocked. update.c owns all decisions."""

    def __init__(self, process):
        self.p = process
        self.fail = None
        self.open = self.busy = False
        self.begins = self.boots = 0
        self.slot = bytearray()

    def service(self, op, data):
        if op == "start":
            self.sha = hashlib.sha256()
        elif op == "hash":
            self.sha.update(data)
        elif op == "digest":
            return self.sha.digest()
        elif op == "mac":
            return hmac.digest(data[:32], data[32:], "sha256")
        elif op == "decode":
            try:
                return base64.b64decode(data, validate=True)
            except ValueError:
                return None
        elif op == "begin":
            assert not self.open
            if self.fail == "pending":  # IDF rejects a still-unconfirmed running app
                return None
            self.open = True
            self.slot.clear()
            self.begins += 1
        elif op == "write":
            assert self.open
            if self.fail == op:
                return None
            self.slot.extend(data)
        elif op in ("abort", "end"):
            assert self.open
            self.open = False  # esp_ota_end consumes its handle, including on error
            if op == "end" and (self.slot != IMAGE or self.fail == op):
                return None
        elif op == "metadata":
            return struct.pack("<I", len(IMAGE) - int(self.fail == op))
        elif op == "boot":
            assert not self.open and self.slot == IMAGE and self.fail in (None, "boot")
            if self.fail == op:
                return None
            self.boots += 1
        else:
            raise AssertionError(op)
        return b""

    def send(self, command, expected=None, ble=False):
        prefix = "" if command.startswith(("lost_", "tick ")) else ("B " if ble else "U ")
        self.p.stdin.write((prefix + command + "\n").encode())
        reader = self.p.stdout
        while True:
            self.p.stdin.flush()
            line = reader.readline().decode().strip()
            assert line, f"test executable terminated during {command[:20]}"
            if not line.startswith("@"):
                busy, restart, reply = line.split(" ", 2)
                self.busy = busy == "1"
                assert (restart == "1") == (reply == "DONE")
                assert expected is None or reply == expected, (command[:20], reply, expected)
                return reply
            op, n = line[1:].split()
            result = self.service(op, reader.read(int(n)))
            size = -1 if result is None else len(result)
            self.p.stdin.write(struct.pack("<i", size) + (result or b""))

    def packet(self, offset, data, err=None, ble=False):
        text = base64.b64encode(data).decode()
        self.send(f"DATA {offset} {text}", err or f"ACK {offset + len(data)}", ble)


def exercise(d):
    d.send("KEY", "ERR key", True)
    key = bytes.fromhex(d.send("KEY").split()[1])

    def signed():
        nonce = d.send("CHALLENGE", ble=True).split()[1]
        msg = f"{nonce}:{len(IMAGE)}:{DIGEST}".encode()
        return BEGIN + " " + hmac.digest(key, msg, "sha256").hex()

    attempt = signed()
    d.send(BEGIN + " " + "0" * 64, "ERR auth", True)
    d.send(attempt, "ERR auth", True)
    old = signed()
    d.send("tick 30000000")
    d.send(old, "ERR auth", True)
    d.send("BEGIN 99999999999 " + DIGEST, "ERR size")
    d.send("BEGIN 2031617 " + DIGEST, "ERR size")  # one byte beyond the OTA slot
    for offset, err in [(0, "image"), (12, "image"), (32, "image"), (80, "project")]:
        bad = bytearray(IMAGE[:288])
        bad[offset] ^= 1
        d.send(BEGIN, "ACK 0")
        d.packet(0, bad, "ERR " + err)
        assert not d.busy and not d.begins

    # Only the exact successor ID may cross the legacy project boundary.
    for name, allowed in [(b"leanclub_lab_fake", False), (b"leanclub_lab", True)]:
        prefix = bytearray(IMAGE[:288])
        prefix[80:112] = name.ljust(32, bytes(1))
        d.send(BEGIN, "ACK 0")
        d.packet(0, prefix, None if allowed else "ERR project")
        assert d.open == allowed
        d.send("ABORT", "OK")

    for failure, err in [("pending", "begin"), ("write", "write")]:
        d.fail = failure
        d.send(BEGIN, "ACK 0")
        d.packet(0, IMAGE[:512], "ERR " + err)
        assert not d.busy and not d.open
    d.fail = None
    for cmd, err in [("DATA 1 AAAA", "offset"), ("DATA 0 !!!!", "base64"), ("END", "incomplete")]:
        d.send(BEGIN, "ACK 0")
        d.send(cmd, "ERR " + err)
        assert not d.busy
    for cmd, reply in [("DATA 0 AAAA", "ERR offset"), ("ABORT", "OK")]:
        d.send(BEGIN, "ACK 0")
        d.packet(0, IMAGE[:768])
        d.send(cmd, reply)
        assert not d.open and not d.busy

    challenge = d.send("CHALLENGE", ble=True)
    assert challenge == d.send("CHALLENGE", ble=True)
    retry = signed()
    d.send(retry, "ACK 0", True)
    d.send(retry, "ACK 0", True)
    d.packet(0, IMAGE[:512], ble=True)
    d.send(retry, "ACK 512", True)
    d.send(BEGIN + " " + "0"*64, "ERR busy", True)
    d.packet(0, IMAGE[:512], ble=True)
    d.packet(0, b"x"*512, "ERR offset", True)
    d.packet(513, IMAGE[512:768], "ERR offset", True)
    assert d.busy and d.open and d.slot == IMAGE[:512]
    d.packet(512, IMAGE[512:768], ble=True)
    assert d.slot == IMAGE[:768]
    d.send("lost_ble")
    d.send(retry, "ERR auth", True)
    assert not d.busy
    print("PASS   duplicate BEGIN/DATA, conflicting replay, stale proof, no double write")
    for ble in (True, False):
        d.send(signed() if ble else BEGIN, "ACK 0", ble)
        d.packet(0, IMAGE[:768], ble=ble)
        d.send("ABORT", "ERR busy", not ble)
        d.send("END", "ERR busy", not ble)
        d.send("lost_usb" if ble else "lost_ble")
        assert d.open and d.busy
        d.send("lost_ble" if ble else "lost_usb")
        assert not d.open and not d.busy
    d.send(BEGIN, "ACK 0")
    d.packet(0, IMAGE[:512])
    d.send("tick 29999999")
    assert d.open and d.busy
    d.send("tick 1")
    assert not d.open and not d.busy and d.boots == 0
    print("PASS   auth, replay, header, rollback prerequisite, offset, disconnect, ownership, timeout")

    for failure, expected in [("corrupt", "ERR sha256"), ("end", "ERR verify"),
                              ("metadata", "ERR length"), ("boot", "ERR boot"),
                              (None, "DONE"), ("ble", "DONE")]:
        ble = failure == "ble"
        d.fail = None if ble else failure
        request = signed() if ble else BEGIN
        d.send(request, "ACK 0", ble)
        d.packet(0, IMAGE[:1], ble=ble)
        if ble:
            d.packet(0, IMAGE[:1], ble=True)
        d.packet(1, IMAGE[1:287], ble=ble)
        assert not d.open  # descriptor straddles three writes
        for offset in range(287, len(IMAGE), 768):
            block = IMAGE[offset:offset + 768]
            if failure == "corrupt" and offset == 287:
                block = block[:-1] + bytes([block[-1] ^ 1])
            d.packet(offset, block, ble=ble)
        d.send("END", expected, ble)
        assert not d.busy and not d.open
        if ble:
            d.send(request, "ERR auth", True)
        assert d.boots == (2 if ble else int(expected == "DONE"))
        print(f"PASS   {failure or 'usb'}   {len(IMAGE)} bytes   {expected}")


def main():
    with tempfile.TemporaryDirectory() as tmp:
        # The C harness supplies just the IDF/mbedTLS types and functions used here.
        for unit in ["update.h", "update.c"]:
            for header in re.findall(r'#include "([^"]+)"', (MAIN / unit).read_text()):
                if not (MAIN / header).exists():
                    stub = Path(tmp, header)
                    stub.parent.mkdir(exist_ok=True)
                    stub.touch()
        program = Path(tmp, "fw_host.exe")
        # Use MinGW's C99 snprintf declaration for %zu instead of old MSVCRT builtins.
        subprocess.run(["gcc", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-fno-builtin-snprintf",
                        "-I", MAIN, "-I", tmp, HERE / "update_host.c", "-o", program], check=True)
        with subprocess.Popen([program], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
            try:
                exercise(Device(p))
            finally:
                p.stdin.close()
            assert p.wait() == 0


if __name__ == "__main__":
    main()
