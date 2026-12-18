from pathlib import Path
path = Path(__file__).resolve().with_name('Build.FCMacro')
exec(compile(path.read_text(encoding='utf-8'), str(path), 'exec'))
fixed=lid
for a in arms:
    fixed=fixed.cut(a)
for dz in [0,.5,1,1.5,2,3,4,5,6]:
    t=fixed.copy()
    t.translate(V(0,0,dz))
    assert t.common(base).Volume<1e-6
    for s,a in zip([-1,1],arms):
        t=a.copy()
        t.translate(V(0,0,dz))
        if dz==1: assert t.common(base).Volume>0.1
        t.translate(V(0,-s,dz*0))
        assert t.common(base).Volume<1e-6
print('Release path passed for 1 mm inward offset')
step = Part.read(str(path.with_name('USB_C_Box.step')))
assert step.isValid() and len(step.Solids) == 2
saved = App.openDocument(str(path.with_name('USB_C_Box.FCStd')))
for obj in (saved.Base, saved.Cover):
    assert obj.Shape.isValid() and len(obj.Shape.Solids) == 1
assert saved.Base.Shape.common(saved.Cover.Shape).Volume < 1e-6
print('Valid FCStd and STEP', step.optimalBoundingBox(False))
