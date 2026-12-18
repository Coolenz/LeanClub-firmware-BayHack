"""Create an offline single-page viewer and an installable build bundle."""
from pathlib import Path
import base64
import json
import shutil
import hashlib
import zipfile

root = Path(__file__).resolve().parents[1]
web = root / 'web'
build = root / 'firmware' / 'build'
release = root / 'release'
manifest = build / 'flasher_args.json'

def viewer():
    page = (web / 'index.html').read_text(encoding='utf8')
    page = page.replace('<link rel="stylesheet" href="style.css">',
                        '<style>\n' + (web/'style.css').read_text(encoding='utf8') + '\n</style>')
    page = page.replace('"mark.svg"', '"data:image/svg+xml;base64,' +
                        base64.b64encode((web/'mark.svg').read_bytes()).decode() + '"')
    for src in ('motion.js','wire.js','visual.js','app.js'):
        script = (web / src).read_text(encoding='utf8')
        page = page.replace(f'<script src="{src}"></script>', '<script>\n' + script + '\n</script>\n')
    (root/'MotionLab.html').write_text(page,encoding='utf8')

def bundle():
    files = list(json.loads(manifest.read_text())['flash_files'].values())
    files.append('flasher_args.json')
    for filename in files:
        dst = release / filename
        dst.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(build / filename, dst)
    with (release/'SHA256SUMS.txt').open('w',encoding='ascii') as f:
        for filename in files:
            f.write(hashlib.sha256((release/filename).read_bytes()).hexdigest() + '  ' + filename + '\n')

def archive():
    files = [root/name for name in ['MotionLab.html','README.md','首次安装.cmd','有线升级.cmd',
                                    'firmware/CMakeLists.txt','firmware/sdkconfig.defaults','firmware/partitions.csv']]
    for folder in ['tools','tests','firmware/main','web']:
        files.extend(p for p in (root/folder).iterdir() if p.is_file() and
                     p.suffix in {'.txt','.c','.h','.projbuild','.py','.html','.svg','.js','.css'})
    files += [p for p in release.rglob('*') if p.is_file()]
    with zipfile.ZipFile(root/'MotionLab-S3.zip','w',compression=zipfile.ZIP_DEFLATED) as z:
        for file in files:
            z.write(file,'MotionLab/'+file.relative_to(root).as_posix())

if __name__=='__main__':
    viewer()
    if manifest.is_file():
        bundle()
    if (root/'README.md').exists() and (release/'flasher_args.json').exists():
        archive()
