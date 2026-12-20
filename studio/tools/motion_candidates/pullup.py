"""Upper-arm pull-ups. Mark the full recovery minimum for the next rep.

The measured Y/Z angular rates are compared with the attitude increments.
Double integration at a .45 cutoff ratio retains ~96% of fundamental motion.
Only the vertical excursion is used for counting; the output keeps XYZ.
"""
if __package__:
    from .inertial_reps import analyze
else:
    from inertial_reps import analyze


def replay(t, acc, gyr, R, lin):
    return analyze(t, gyr, R, lin, vertical=True, full_recovery=True, corner=.45)


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
