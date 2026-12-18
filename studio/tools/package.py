"""Build the standalone lightweight replay and capture page."""
from pathlib import Path
import base64

root = Path(__file__).resolve().parents[1]
web = root / 'web'

def viewer():
    page = (web / 'index.html').read_text(encoding='utf8')
    page = page.replace('<link rel="stylesheet" href="style.css">',
                        '<style>\n' + (web/'style.css').read_text(encoding='utf8') + '\n</style>')
    page = page.replace('"mark.svg"', '"data:image/svg+xml;base64,' +
                        base64.b64encode((web/'mark.svg').read_bytes()).decode() + '"')
    for src in ('motion.js','wire.js','visual.js','app.js'):
        script = (web / src).read_text(encoding='utf8')
        page = page.replace(f'<script src="{src}"></script>', '<script>\n' + script + '\n</script>\n')
    (root/'LeanClub-Lite.html').write_text(page,encoding='utf8')

if __name__ == '__main__':
    viewer()
