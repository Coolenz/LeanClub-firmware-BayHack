"""Build the offline Fusion payload using ziglang 0.14.1 or zig on PATH."""
from pathlib import Path
import base64,subprocess,tempfile,sys,shutil
root=Path(__file__).resolve().parents[1]
zig=[shutil.which('zig'),'cc'] if shutil.which('zig') else [sys.executable,'-m','ziglang','cc']
with tempfile.TemporaryDirectory() as d:
    dest=Path(d)/'fusion.wasm'
    subprocess.run([*zig,'-target','wasm32-wasi','-O3','-DFUSION_USE_NORMAL_SQRT',
                    '-Iweb/vendor/fusion','-mexec-model=reactor','-Wl,--export=seed',
                    '-Wl,--export=step','web/fusion_bridge.c','web/vendor/fusion/lean_imu.c',
                    'web/vendor/fusion/FusionAhrs.c','-o',str(dest)],cwd=root,check=True)
    payload=base64.b64encode(dest.read_bytes()).decode()
    (root/'web/vendor/fusion-wasm.js').write_text('const fusionBinary="'+payload+
        '";if(typeof module!==\'undefined\')module.exports=fusionBinary;',encoding='ascii')
