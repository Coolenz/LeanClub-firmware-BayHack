"""Offline seated machine press, on the instrumented grip.

Infer the onboard acceleration-feedback gain from body Y/Z. Correct the
world specific force for dynamic tilt, retaining a full three-axis path.
All integration is offline, with zero-phase regularization. No assumption
about the final position of a stroke. Rebase each stroke for display.
"""
import numpy as np

if __package__:
    from .inertial_reps import displacement, integrate, phases
else:
    from inertial_reps import displacement, integrate, phases

G = 9.80665


def _rotvec(D):
    v = np.stack((D[:, 2, 1] - D[:, 1, 2], D[:, 0, 2] - D[:, 2, 0],
                  D[:, 1, 0] - D[:, 0, 1]), axis=1) * .5
    sine = np.linalg.norm(v, axis=1)
    cosine = (np.trace(D, axis1=1, axis2=2)-1) * .5
    angle = np.arctan2(sine, cosine)
    return v * (angle / np.maximum(sine, 1e-12))[:, None]


def _rotation(v):
    angle = np.linalg.norm(v, axis=1)
    x, y, z = (v/np.maximum(angle[:, None], 1e-12)).T
    K = np.zeros((len(v), 3, 3))
    K[:, 0, 1], K[:, 0, 2], K[:, 1, 2] = -z, y, -x
    K -= K.transpose(0, 2, 1)
    return (np.eye(3) + np.sin(angle)[:, None, None] * K +
            (1 - np.cos(angle))[:, None, None] * (K @ K))


def _correct(t, acc, gyr, R, lin):
    """Identify dR/dt ≈ gyro + kp*(acc × local up), units rad/s.

    Keep the measured world acceleration unmodified if the feedback law
    cannot be identified, e.g. with an independent ground-truth attitude.
    """
    dt = np.diff(t)
    step = _rotvec(R[:-1].transpose(0, 2, 1) @ R[1:])
    error = np.cross(acc[1:], R[:-1, 2])
    yz = np.deg2rad(gyr[1:, 1:])
    stable = ((np.linalg.norm(step, axis=1) < np.deg2rad(6)) &
              (np.abs(dt-np.median(dt)) < .25*np.median(dt)))
    y = (step[stable, 1:] / dt[stable, None]).ravel()
    X = np.column_stack((yz[stable].ravel(), error[stable, 1:].ravel()))
    for _ in range(3):
        if len(y) < 100:
            return lin
        (scale, kp), _, rank, _ = np.linalg.lstsq(X, y, rcond=None)
        if rank < 2:
            return lin
        residual = y - X @ [scale, kp]
        spread = np.median(np.abs(residual-np.median(residual)))
        keep = np.abs(residual) < 6*spread + 1e-8
        X, y = X[keep], y[keep]
    if not (.7 <= scale <= 1.3 and 2 <= kp <= 8):
        return lin

    # The X gyro is unreliable. Infer this increment from the attitude
    # update after undoing accelerometer feedback. Use Y/Z gyro directly.
    inc = step - kp*error*dt[:, None]
    inc[:, 1:] = yz*dt[:, None]
    corrected = np.empty_like(R, dtype=float)
    corrected[0] = R[0]
    for i, transform in enumerate(_rotation(inc)):
        corrected[i+1] = corrected[i] @ transform
    delta = corrected @ R.transpose(0, 2, 1)
    tilt = _rotvec(delta)
    if np.max(np.linalg.norm(tilt, axis=1)) > np.pi/2:
        return lin
    # A constant gyro bias becomes a slow ramp of attitude error. Remove
    # only the constant and slope of this error, never of the stroke path.
    basis = np.column_stack((t-t.mean(), np.ones_like(t)))
    drift = basis @ np.linalg.lstsq(basis, tilt, rcond=None)[0]
    D = _rotation(-drift) @ delta
    gravity = np.array([0., 0., G])
    return np.einsum('nij,nj->ni', D, lin+gravity) - gravity


def replay(t, acc, gyr, R, lin):
    t, acc, gyr, R, lin = [np.asarray(a, float) for a in (t, acc, gyr, R, lin)]
    empty = np.empty(0, dtype=int)
    if not all(np.isfinite(a).all() for a in (t, acc, gyr[:, 1:], R, lin)) or not np.all(np.diff(t) > 0):
        raise ValueError("Expected finite IMU inputs and increasing sample times")
    events, bounds = phases(t, R)
    if len(events) < 2 or np.max(np.linalg.norm(lin, axis=1)) < .08:
        return np.zeros_like(lin), empty, empty
    period = np.median(np.diff(t[events]))
    # Inverting the unobserved X increment is less reliable than the
    # measured Y/Z correction. Prefer the latter when X contributes
    # less than 10% of tilt innovation power and it shows little drift.
    # A large offset is a diagnostic for a guided grip. We do not move
    # either endpoint or add any penalty for a nonzero return.
    a, b = bounds[0], bounds[-1]
    innovation = np.cross(acc[a+1:b+1], R[a:b, 2])
    energy = np.sum(innovation**2)
    p = displacement(t, gyr, R, lin, period)
    offsets = []
    for lo, hi in zip(bounds, bounds[1:]):
        distance = np.linalg.norm(p[lo:hi+1]-p[lo], axis=1)
        if distance.max() >= .04:
            offsets.append(distance[-1]/distance.max())
    if ((energy > 0 and np.sum(innovation[:, 0]**2) > .10*energy)
            or (len(offsets) >= 3 and np.median(offsets) > .25)):
        corrected = _correct(t, acc, gyr, R, lin)
        if corrected is not lin:
            p = integrate(t, corrected, period, .6)
    selected = []
    for a, b, event in zip(bounds, bounds[1:], events):
        if b-a < 4:
            continue
        stroke = p[a:b+1] - p[a]
        if np.linalg.norm(np.ptp(stroke[:, :2], axis=0)) < .04:
            continue
        # PCA is used only for event timing. Never project the output
        # displacement onto this direction.
        axis = np.linalg.svd(stroke - stroke.mean(0), full_matrices=False)[2][0]
        signed = stroke @ axis
        if signed[event-a] < 0:
            signed *= -1
        j = np.argmax(signed)
        if 0 < j < b-a and signed[j] > .03:
            selected.append(a+j)
    return p, np.asarray(selected, int), bounds


def solve(*args):
    return replay(*args)[:2]


def starts(*args):
    return replay(*args)[2]
