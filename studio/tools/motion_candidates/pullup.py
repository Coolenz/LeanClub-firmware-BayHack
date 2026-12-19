"""Offline upper-arm pull-up analysis."""
if __package__:
    from .inertial_reps import analyze
else:
    from inertial_reps import analyze


def replay(t, acc, gyr, R, lin):
    return analyze(t, gyr, R, lin, vertical=True)


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
