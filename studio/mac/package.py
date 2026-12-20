"""Build the offline Mac handoff. Run from a checkout with a fresh output path.

python -B studio/mac/package.py --cache PATH --dest PATH [--assets BAY_HACK_ROOT]
Place the six upstream files from dependencies.json in cache/node and cache/python.
Only the desktop runtime and the explicitly listed rendering assets are included.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import zipfile

HERE = Path(__file__).resolve().parent
STUDIO = HERE.parent
NAME = 'Trace-BayHack-Mac'
APP = """
tools/start_mac.js tools/wrist.js tools/wrist_db.js tools/wrist_change.js
tools/wrist_offline.js tools/wrist_eval.js tools/wrist_trajectory.js
tools/trajectory_period.js tools/showcase.js tools/motion_lab.js
tools/local_usb.js tools/set_analysis.js
web/mark.svg web/motion.js web/wrist_moves.js web/wrist_live.js web/wire.js
web/solver.js web/reconstruct.js web/adaptive.js web/repetitions.js web/wrist_cycles.js
web/vendor/fusion-wasm.js web/vendor/fusion/LICENSE.md
web/capture.html web/capture.js web/motion_lab.html
web/wrist_review.html web/wrist_review.js web/wrist_review.css
web/showcase/attitude.js web/showcase/avatar.js web/showcase/fit.js
web/showcase/app.js web/showcase/plot.js web/showcase/recorder.js
web/showcase/index.html web/showcase/styles.css web/showcase/favicon.svg
""".split()
MOVES = """curl dispatch inertial_reps install lateral machine_press press pullup
row set_analysis shoulder yraise""".split()
ASSETS = """
simulation/viewer/vendor/three.core.js simulation/viewer/vendor/three.module.js
simulation/viewer/vendor/THREE-LICENSE.txt simulation/blender/source_models/MAKEHUMAN_ATTRIBUTION.md
model_studio/viewer/rig.js model_studio/viewer/vendor/loaders/GLTFLoader.js
model_studio/viewer/vendor/utils/BufferGeometryUtils.js
model_studio/viewer/vendor/utils/SkeletonUtils.js model_studio/viewer/vendor/LICENSE
model_studio/metadata/morph_drivers.json model_studio/metadata/muscle_masks_male.json
model_studio/export/athletic_male.glb model_studio/LICENSES.md
""".split()


def sha(file):
    with file.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def runtime(dest, cache, cpu, config):
    files = {}
    for key, info in config.items():
        file = cache / ('node' if key == 'node' else 'python') / info['filename']
        if sha(file) != info['sha256']:
            raise ValueError(f'Wrong checksum for {file.name}')
        files[key] = file
    target = dest / 'runtimes' / (cpu + '.tar.gz')
    target.parent.mkdir(exist_ok=True)
    # Keep native executables, shared libraries, symlinks and POSIX modes in tar
    # on Windows as well. Do not run foreign binaries on the build machine.
    with tarfile.open(target, 'w:gz', compresslevel=5) as out:
        with tarfile.open(files['node']) as src:
            prefix = files['node'].name.removesuffix('.tar.gz')
            for name in ['bin/node', 'LICENSE']:
                member = src.getmember(prefix + '/' + name)
                with src.extractfile(member) as stream:
                    member.name = name if name != 'LICENSE' else 'NODE-LICENSE.txt'
                    out.addfile(member, stream)
        with tarfile.open(files['python']) as src:
            for member in src:
                path = PurePosixPath(member.name)
                if not path.is_relative_to('python') or '..' in path.parts:
                    raise ValueError(member.name)
                if member.isfile():
                    with src.extractfile(member) as stream:
                        out.addfile(member, stream)
                elif member.isdir() or (member.issym() and '/' not in member.linkname):
                    out.addfile(member)
                else:
                    raise ValueError(member.name)
        with zipfile.ZipFile(files['numpy']) as src:
            for entry in src.infolist():
                if entry.is_dir():
                    continue
                path = PurePosixPath(entry.filename)
                if path.parts[0] not in {'numpy', 'numpy-2.2.6.dist-info'} or '..' in path.parts:
                    raise ValueError(entry.filename)
                info = tarfile.TarInfo('python/lib/python3.12/site-packages/' + entry.filename)
                info.mode = 0o755 if path.suffix in {'.dylib', '.so'} else 0o644
                info.size = entry.file_size
                with src.open(entry) as stream:
                    out.addfile(info, stream)
    target.with_suffix('').with_suffix('.sha256').write_bytes(
        f'{sha(target)}  {target.name}\n'.encode('ascii'))


def copy(source, target):
    target.parent.mkdir(exist_ok=True, parents=True)
    shutil.copyfile(source, target)


def package(dest, cache, assets):
    root = dest / NAME
    if root.exists() or root.with_suffix('.zip').exists():
        raise FileExistsError('Use a new destination. Existing folders can contain personal data.')
    root.mkdir(parents=True)
    for name in APP + ['tools/motion_candidates/' + m + '.py' for m in MOVES]:
        copy(STUDIO / name, root / 'studio' / name)
    for name in ASSETS:
        copy(assets / name, root / 'assets' / name)
    for name in ('先读我.txt', 'dependencies.json'):
        copy(HERE / name, root / name)
    # A Windows checkout may have converted the shebang to CRLF.
    launcher = root / 'Start-Trace.command'
    launcher.write_bytes((HERE / launcher.name).read_bytes().replace(b'\r\n', b'\n'))
    launcher.chmod(0o755)
    placeholder = root / 'studio/recordings/motion_lab/lab.js'
    placeholder.parent.mkdir(parents=True)
    placeholder.write_bytes(b'const DATA={};\n')
    for cpu, config in json.loads((HERE / 'dependencies.json').read_text('utf-8')).items():
        runtime(root, cache, cpu, config)
    manifest = ''.join(f'{sha(f)}  {f.relative_to(root).as_posix()}\n'
                       for f in sorted(root.rglob('*')) if f.is_file())
    (root / 'SHA256SUMS.txt').write_bytes(manifest.encode())
    archive = root.with_suffix('.zip')
    with zipfile.ZipFile(archive, 'x') as z:
        for f in sorted(root.rglob('*')):
            if not f.is_file():
                continue
            info = zipfile.ZipInfo(f.relative_to(dest).as_posix())
            info.create_system = 3
            info.external_attr = (0o100755 if f.suffix == '.command' else 0o100644) << 16
            info.compress_type = zipfile.ZIP_STORED if f.suffix == '.gz' else zipfile.ZIP_DEFLATED
            with f.open('rb') as fd, z.open(info, 'w') as output:
                shutil.copyfileobj(fd, output)
    digest = sha(archive)
    archive.with_suffix('.zip.sha256').write_bytes(f'{digest}  {archive.name}\n'.encode())
    print(archive, digest)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, required=True)
    parser.add_argument('--dest', type=Path, required=True)
    base = STUDIO.parents[1]
    parser.add_argument('--assets', type=Path, default=base if (base / 'model_studio').is_dir() else base / 'bay-hack')
    options = parser.parse_args()
    package(options.dest, options.cache, options.assets)
