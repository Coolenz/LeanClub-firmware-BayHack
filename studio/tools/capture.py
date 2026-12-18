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
import sys
import time
import serial
from serial.tools.list_ports import comports
ROOT = Path(__file__).resolve().parents[1]


def choose_port(ports, explicit):
    if explicit:
        matches = [p.device for p in ports if p.device.casefold() == explicit.casefold()]
    else:
        matches = [p.device for p in ports if (p.vid, p.pid) == (0x303A, 0x1001)]
    if len(matches) != 1:
        raise ValueError("请检查 USB 连接或用 --port 指定唯一串口。")
    return matches[0]


def decode(row, v2):
    """Decode a single frame. Keep timestamps as integer µs until export."""
    payload = row.split(b' ', 1)[1]
    if len(payload) != (64 if v2 else 52):
        raise ValueError('invalid packet length')
    raw = base64.b64decode(payload, validate=True)
    if v2:
        ts, seq, hz, *values, crc = struct.unpack('<QIH16hH', raw)
        if binascii.crc_hqx(raw[:-2], 0xffff) != crc:
            return None
        if hz not in (50, 100) or ts > (1 << 53) - 1:
            raise ValueError('invalid rate or timestamp')
    else:
        ts, seq, *values = struct.unpack('<IH16h', raw)
        ts *= 1000
        hz = 50
    if abs(math.hypot(*values[9:13])/16384 - 1) > .005:
        raise ValueError('invalid quaternion')
    return ts, seq, hz, values


def parse_telemetry(row):
    values = {}
    for field in row.decode('ascii', 'replace').split()[1:]:
        key, _, value = field.partition('=')
        if key in ('mode', 'health'):
            values[key] = value
        elif key in ('hz', 'ok', 'fail', 'skip', 'overflow', 'usb', 'ble', 'repeat',
                     'idle', 'cost_us', 'peak_us') and value.isdecimal():
            values[key] = int(value)
    return values


def bus_pins(info):
    """INFO reports SDA first, then SCL, independently of the stream version."""
    if len(info) < 7 or not all(value.isdecimal() for value in info[4:6]):
        raise RuntimeError('设备 INFO 中的 SDA、SCL 引脚缺失或格式异常')
    sda, scl = map(int, info[4:6])
    # The ESP32-S3 GPIO mask excludes GPIO22 through GPIO25.
    if sda == scl or any(pin > 48 or 22 <= pin <= 25 for pin in (sda, scl)):
        raise RuntimeError(f'设备 I²C 引脚无效，SDA GPIO{sda}、SCL GPIO{scl}')
    return sda, scl


def bus_diagnosis(port, sda, scl):
    """Read the wiring snapshot without resetting the bus or changing the IMU."""
    port.write(b'DIAG\n')
    until = time.monotonic() + 1
    while time.monotonic() < until:
        row = port.readline(256).decode('ascii', 'replace').strip()
        if row.startswith('ERR '):
            break
        if row.startswith('DIAG '):
            low = [name for key, name in [('scl=0', f'SCL (GPIO{scl})'), ('sda=0', f'SDA (GPIO{sda})')]
                   if key in row.split()]
            if low:
                return row + '\n' + '、'.join(low) + ' 为低电平，请断电检查接线、供电和共地。'
            return row
    return ''


def capture(port, seconds, wait, folder):
    stamp = datetime.now().astimezone()
    path = folder / stamp.strftime('%Y%m%d-%H%M%S-%f')
    end_wait = time.monotonic() + wait
    info, first, out = None, None, None
    n = device_us = 0
    rejected = dict(crc=0, malformed=0, duplicates=0, outOfOrder=0)
    telemetry = []
    v2 = waiting_ack = False
    reason = 'duration'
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
                    if waiting_ack:
                        raise RuntimeError('未收到 STREAM 2 确认，无法采集微秒数据')
                    message = f'未收到有效 IMU 数据，状态 {last_status or "无握手"}，拒收 {rejected}'
                    if info and last_status in ('missing', 'error'):
                        message += '\n' + bus_diagnosis(s, sda, scl)
                    raise RuntimeError(message.rstrip())
                if first is not None and (now-first > seconds+3):
                    reason = 'timeout'
                    print('数据中断或超时，保存已有实测帧。')
                    break
                row = s.readline(256).strip()
                if row.startswith(b'INFO MotionLab '):
                    if n:
                        reason = 'newHandshake'
                        break
                    info = row.decode('ascii').split()
                    print(' '.join(info))
                    sda, scl = bus_pins(info)
                    last_status = info[3]
                    v2 = waiting_ack = 'V2' in info[9:]
                    if v2:
                        s.write(b'STREAM 2\n')
                    continue
                if not info:
                    continue
                if waiting_ack:
                    if row == b'OK 2':
                        waiting_ack = False
                    elif row.startswith(b'ERR '):
                        raise RuntimeError('设备拒绝 STREAM 2 协商')
                    continue
                if v2 and row.startswith(b'T '):
                    # Cumulative device counters, sampled independently of the USB stream.
                    stats = parse_telemetry(row)
                    if stats:
                        snapshot = dict(afterFrames=n, elapsed_us=device_us, device=stats)
                        if n == 0:
                            telemetry[:] = [snapshot]
                        else:
                            telemetry.append(snapshot)
                    continue
                if row.startswith(b'S '):
                    current = row[2:].decode('ascii', 'replace')
                    if current != last_status:
                        print('IMU',current)
                    last_status = current
                    continue
                if not row.startswith(b'M2 ' if v2 else b'M '):
                    continue
                try:
                    sample = decode(row, v2)
                except (binascii.Error,struct.error,ValueError):
                    rejected['malformed'] += 1
                    continue
                if sample is None:
                    rejected['crc'] += 1
                    continue
                ts, seq, hz, values = sample
                if first is None:
                    first = time.monotonic()
                    path.mkdir(exist_ok=False,parents=True)
                    out = (path/'frames.txt').open('xb')
                    meta = {'port':port,'started':datetime.now().astimezone().isoformat(),
                            'durationRequested_s':seconds,'firmware':info[2],'sda':sda,'scl':scl,
                            'slot':info[6],'transport':'USB','protocol':2 if v2 else 1}
                    (path/'session.json').write_text(json.dumps(meta,indent=2),encoding='utf8')
                    print('开始记录',path, '初始原始值', values)
                else:
                    modulus = 1 << (32 if v2 else 16)
                    step = (seq - prev_seq) % modulus
                    dt = ts - prev
                    if not v2:
                        dt %= (1 << 32) * 1000
                    # Never integrate across a reboot. The legacy timestamp and
                    # both sequence widths can wrap during a normal capture.
                    backwards = dt < 0 or (not v2 and dt >= (1 << 31)*1000)
                    if backwards and ts < 3_000_000 and prev - ts > 500_000 and seq < 300:
                        reason = 'possibleRestart'
                        break
                    if step == 0:
                        rejected['duplicates'] += 1
                        continue
                    if step >= modulus//2 or backwards or dt == 0:
                        rejected['outOfOrder'] += 1
                        continue
                    device_us += dt
                prev, prev_seq = ts, seq
                out.write(row+b'\n')
                n += 1
                if n%50==1:
                    out.flush()
                if n%500==0:
                    print(f'{device_us/1e6:.3f} s   {n} samples   seq {seq}   {hz} Hz')
                if device_us >= seconds*1_000_000:
                    break
                if n>=90000:
                    reason = 'frameLimit'
                    break
        except (KeyboardInterrupt,serial.SerialException) as e:
            if not n:
                raise
            reason = 'interrupted'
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
        meta.update(received=n,invalid=sum(rejected.values()),rejected=rejected,
                    telemetry=telemetry,endReason=reason,finished=datetime.now().astimezone().isoformat())
        print('记录结束', reason, '拒收统计', rejected)
        (path/'session.json').write_text(json.dumps(meta,indent=2),encoding='utf8')
        subprocess.run(['node',str(ROOT/'tools/export_capture.js'),str(path)],check=True)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--port')
    p.add_argument('--seconds',type=int,default=60,choices=range(1,1801),metavar='1..1800')
    p.add_argument('--wait',type=int,default=12)
    p.add_argument('--folder',type=Path,default=ROOT/'recordings')
    args=p.parse_args()
    try:
        capture(choose_port(comports(),args.port),args.seconds,args.wait,args.folder)
    except (RuntimeError, ValueError, serial.SerialException) as exc:
        sys.exit(str(exc))
