"""Collect ESP-IDF installation images and SHA-256 checksums."""
from pathlib import Path
import json, shutil, hashlib

root = Path(__file__).resolve().parents[1]
build = root / 'build'
release = root / 'release'
manifest = build / 'flasher_args.json'

def bundle():
    files = list(json.loads(manifest.read_text())['flash_files'].values())
    files.append('flasher_args.json')
    for filename in files:
        dst = release / filename
        dst.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(build / filename, dst)
    if (release/'motionlab-bridge.bin').is_file():
        files.append('motionlab-bridge.bin')
    with (release/'SHA256SUMS.txt').open('w',encoding='ascii') as f:
        for filename in files:
            f.write(hashlib.sha256((release/filename).read_bytes()).hexdigest() + '  ' + filename + '\n')

if __name__ == '__main__':
    bundle()
