from pathlib import Path
path = Path(__file__).resolve().with_name('Build.FCMacro')
exec(compile(path.read_text(encoding='utf-8'), str(path), 'exec'))
step = Part.read(str(path.with_name('USB_C_Box.step')))
assert step.isValid() and len(step.Solids) == 2
saved = App.openDocument(str(path.with_name('USB_C_Box.FCStd')))
for obj in (saved.Base, saved.Cover):
    assert obj.Shape.isValid() and len(obj.Shape.Solids) == 1
assert saved.Base.Shape.common(saved.Cover.Shape).Volume < 1e-6
print('Valid FCStd and STEP', step.optimalBoundingBox(False))
