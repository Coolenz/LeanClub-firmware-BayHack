"""Offline seated machine press analysis."""
if __package__:
    from .inertial_reps import analyze
else:
    from inertial_reps import analyze


def replay(t, acc, gyr, R, lin):
    return analyze(t, gyr, R, lin, vertical=False)


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
