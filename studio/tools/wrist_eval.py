"""Verify a wrist ZIP in memory, then replay the original M2 frames in Node."""
import argparse
import base64
import binascii
import csv
import hashlib
import io
import json
import math
from pathlib import Path
import struct
import subprocess
import zipfile

FIELDS = 't_us seq hz ax ay az gx gy gz mx my mz'.split()


def rows(archive, filename):
    with archive.open(filename) as raw, io.TextIOWrapper(raw, encoding='utf-8-sig', newline='') as stream:
        yield from csv.DictReader(stream, strict=True)


def decode(line):
    if not line.startswith('M2 ') or len(line) != 67:
        raise ValueError('M2 格式错误')
    raw = base64.b64decode(line[3:], validate=True)
    if len(raw) != 48 or binascii.crc_hqx(raw[:-2], 0xffff) != int.from_bytes(raw[-2:], 'little'):
        raise ValueError('M2 CRC 错误')
    us, seq, hz, *values = struct.unpack('<QIH16h', raw[:-2])
    if hz not in (50, 100) or us >= 2**53 or abs(math.hypot(*values[9:13]) / 16384 - 1) > .005:
        raise ValueError('时间戳、采样率或四元数无效')
    return (us, seq, hz, *values[:9])


def verify_group(archive, meta, samples):
    label = f"{meta['exercise']} 第 {meta['set_no']} 组"
    lines = archive.read(f"raw/{meta['folder']}/frames.txt").decode('ascii').splitlines()
    if not lines or len(lines) != int(meta['frames']) or len(lines) != len(samples):
        raise ValueError(f'{label} 帧数不一致或为空')
    previous = None
    missing = 0
    for index, line in enumerate(lines, 1):
        try:
            frame = decode(line)
            if samples.get(index) != frame:
                raise ValueError('samples.csv 与 M2 数据不一致')
            if previous is not None:
                delta = (frame[1] - previous[1]) % 2**32
                if frame[0] <= previous[0] or not 0 < delta < 2**31:
                    raise ValueError('时间戳或序号重复、乱序')
                missing += delta - 1
            previous = frame
        except ValueError as error:
            raise ValueError(f'{label} 第 {index} 帧 {error}') from error
    if missing != int(meta['missing']):
        raise ValueError(f'{label} 缺帧数不一致')
    return lines, missing


def load_zip(path, confirmations=()):
    payload = Path(path).read_bytes()
    groups, samples = {}, {}
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError('ZIP 内存在同名文件')
        metadata = {}
        for m in rows(archive, 'sets.csv'):
            if not m['id'] or m['id'] in metadata:
                raise ValueError('组 ID 为空或重复')
            metadata[m['id']] = m
            samples[m['id']] = {}
        if not metadata:
            raise ValueError('没有可回放的组')
        for row in rows(archive, 'samples.csv'):
            key, index = row['set_id'], int(row['frame_no'])
            if key not in metadata or index in samples[key]:
                raise ValueError('样本组 ID 无效或帧号重复')
            if any(row[k] != metadata[key][k] for k in ('exercise', 'set_no', 'wrist')):
                raise ValueError('样本组信息不一致')
            samples[key][index] = tuple(int(row[k]) for k in FIELDS)
        for key, m in metadata.items():
            exercise, number = m['exercise'], int(m['set_no'])
            actual = int(m['actual_reps']) if m['actual_reps'].strip() else None
            if number < 1 or (exercise, number) in groups or (actual is not None and actual < 0):
                raise ValueError('组号无效、重复或实测次数无效')
            lines, missing = verify_group(archive, m, samples[key])
            groups[exercise, number] = dict(exercise=exercise, setNo=number, actual=actual,
                                            source='csv' if actual is not None else 'unknown',
                                            lines=lines, missing=missing)
    # The target and placeholder reps rows never serve as ground truth.
    for spec in confirmations:
        label, count = spec.rsplit('=', 1)
        exercise, number = label.rsplit(':', 1)
        group = groups.get((exercise, int(number)))
        if group is None or int(count) < 0 or group['actual'] is not None:
            raise ValueError(f'补充次数只能用于尚未确认的组 {spec}')
        group.update(actual=int(count), source='confirmed')
    return dict(sets=list(groups.values()), sha256=hashlib.sha256(payload).hexdigest())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('zip', type=Path)
    parser.add_argument('--confirm', action='append', default=[], metavar='动作:组号=次数')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args(argv)
    out = (args.out or args.zip.with_name(args.zip.stem + '-review')).resolve()
    try:
        data = load_zip(args.zip, args.confirm)
        out.mkdir(parents=True, exist_ok=True)
        subprocess.run(['node', str(Path(__file__).resolve().with_suffix('.js')), str(out)],
                       input=json.dumps(data, ensure_ascii=False).encode('utf-8'), check=True)
    except (OSError, ValueError, TypeError, KeyError, csv.Error, zipfile.BadZipFile,
            subprocess.CalledProcessError) as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
