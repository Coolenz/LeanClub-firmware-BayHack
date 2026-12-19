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
            deadline = time.monotonic() + 4
            ready = False
            while True:
                row = s.readline(256).strip()
                if not ready and row.startswith(b'INFO MotionLab '):
                    if b'V2' not in row.split()[9:]:
                        raise ValueError('V2 firmware required')
                    s.write(b'STREAM 2\n')
                    ready = True
                    print(row.decode('ascii', 'replace'), flush=True)
                elif ready and row.startswith((b'M2 ', b'T ', b'S ')):
                    print(row.decode('ascii', 'replace'), flush=True)
                # Only the initial handshake has a deadline. The ESP32 may
                # spend arbitrarily long restoring its IMU while USB stays up.
                if not ready and time.monotonic() > deadline:
                    raise TimeoutError('USB timeout')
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
