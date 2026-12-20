"""USB owner for lab_server.js. stdout contains only allowlisted IMU data."""
import argparse
import time

import serial
from serial.tools.list_ports import comports
from capture import choose_port


def run(port):
    s = serial.Serial(None, 115200, timeout=.3, write_timeout=1)
    s.dtr = s.rts = False
    s.port = choose_port(comports(), port)
    with s:
        try:
            s.reset_input_buffer()
            s.write(b'\nSTOP\nINFO\n')
            start = time.monotonic()
            pending, hello, attempts = b'\nINFO\n', None, 1
            ready = False
            while True:
                row = s.readline(256).strip()
                now = time.monotonic()
                if hello is None and row.startswith(b'INFO MotionLab '):
                    if b'V2' not in row.split()[9:]:
                        raise ValueError('V2 firmware required')
                    hello = row
                    pending, start, attempts = b'STREAM 2\n', now, 1
                    s.write(pending)
                    continue
                # INFO alone enables the legacy stream. A lost STREAM request
                # must not leave this reader waiting for M2 forever.
                if not ready and hello and (row == b'OK 2' or row.startswith((b'M2 ', b'T '))):
                    ready = True
                    print(hello.decode('ascii', 'replace'), flush=True)
                if ready and row.startswith((b'M2 ', b'T ', b'S ')):
                    print(row.decode('ascii', 'replace'), flush=True)
                # Once negotiated, IMU silence never closes a healthy port.
                if not ready:
                    if now - start >= 4:
                        raise TimeoutError('USB handshake timeout')
                    if attempts < 3 and now - start >= attempts:
                        s.write(pending)
                        attempts += 1
        finally:
            if s.is_open:
                s.write(b'STOP\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port')
    args = parser.parse_args()
    while True:
        try:
            run(args.port)
        except (serial.SerialException, ValueError, TimeoutError) as exc:
            print('OFFLINE', type(exc).__name__, flush=True)
            time.sleep(2)
