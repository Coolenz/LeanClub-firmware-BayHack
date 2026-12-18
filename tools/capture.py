"""Record a bounded real USB session. Requires pyserial, Node 24 and MotionLab."""
import argparse
from contextlib import suppress
from datetime import datetime
from pathlib import Path
import base64
import binascii
import json
import math
import os
import struct
import subprocess
import time
import serial
from serial.tools.list_ports import comports
from device import choose_port, ROOT

def capture(port, seconds, wait, folder):
    stamp = datetime.now().astimezone()
    path = folder / stamp.strftime('%Y%m%d-%H%M%S-%f')
    end_wait = time.monotonic() + wait
    info, first, last, out = None, None, None, None
    n = bad = 0
    device_ms = 0
    last_status = ''
    s = serial.Serial(None,115200,timeout=.25,write_timeout=2)
    s.dtr = s.rts = False
    s.port = port
    with s:
        try:
            s.reset_input_buffer()
            # Stop an old stream before the handshake. Ignore all pre-INFO bytes.
            s.write(b'\nSTOP\nINFO\n')
            while True:
                now = time.monotonic()
                if first is None and now > end_wait:
                    raise RuntimeError('未收到有效 IMU 数据，状态 '+(last_status or '无握手'))
                if first is not None and (now-first > seconds+3 or now-last > 3):
                    print('数据中断或超时，保存已有实测帧。')
                    break
                row = s.readline(200).strip()
                if row.startswith(b'INFO MotionLab '):
                    info = row.decode('ascii').split()
                    print(' '.join(info))
                    if len(info)<7 or info[4:6] != ['5','4']:
                        raise RuntimeError('设备引脚不匹配，要求 SDA 5、SCL 4')
                    last_status = info[3]
                    continue
                if not info:
                    continue
                if row.startswith(b'S '):
                    current = row[2:].decode('ascii', 'replace')
                    if current != last_status:
                        print('IMU',current)
                    last_status = current
                    continue
                if not row.startswith(b'M '):
                    continue
                try:
                    raw = base64.b64decode(row[2:],validate=True)
                    ts,seq,*values = struct.unpack('<IH16h',raw)
                    if abs(math.hypot(*values[9:13])/16384 - 1)>.005:
                        raise ValueError('invalid quaternion')
                except (binascii.Error,struct.error,ValueError):
                    bad += 1
                    continue
                last = time.monotonic()
                if first is None:
                    first = last
                    path.mkdir(exist_ok=False,parents=True)
                    out = (path/'frames.txt').open('xb')
                    meta = {'port':port,'started':datetime.now().astimezone().isoformat(),
                            'durationRequested_s':seconds,'firmware':info[2],'sda':5,'scl':4,
                            'slot':info[6],'transport':'USB'}
                    (path/'session.json').write_text(json.dumps(meta,indent=2),encoding='utf8')
                    print('开始记录',path, '初始原始值', values)
                else:
                    dt = (ts - prev) & 0xffffffff
                    if dt > 120000:
                        print('设备计时发生重置，本段结束。')
                        break
                    if not dt:
                        bad += 1
                        continue
                    device_ms += dt
                prev = ts
                out.write(row+b'\n')
                n += 1
                if n%50==1:
                    out.flush()
                if n%500==0:
                    print(f'{device_ms/1000:.2f} s   {n} samples   seq {seq}')
                if device_ms >= seconds*1000 or n>=90000:
                    break
        except (KeyboardInterrupt,serial.SerialException) as e:
            if not n:
                raise
            print('采集中断',str(e))
        finally:
            if info:
                with suppress(serial.SerialException):
                    s.write(b'STOP\n')
                    s.flush()
            if out:
                out.flush()
                os.fsync(out.fileno())
                out.close()
    if n:
        meta.update(received=n,invalid=bad,finished=datetime.now().astimezone().isoformat())
        (path/'session.json').write_text(json.dumps(meta,indent=2),encoding='utf8')
        subprocess.run(['node',str(ROOT/'tools/export_capture.js'),str(path)],check=True)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--port')
    p.add_argument('--seconds',type=int,default=60,choices=range(1,1801),metavar='1..1800')
    p.add_argument('--wait',type=int,default=12)
    p.add_argument('--folder',type=Path,default=ROOT/'recordings')
    args=p.parse_args()
    capture(choose_port(comports(),args.port),args.seconds,args.wait,args.folder)
