"""Offline analysis of one saved set. Read normalized device samples via stdin."""
import json
import sys

import numpy as np

if __package__:
    from . import dispatch
else:
    import dispatch


def body_to_world(q):
    """The module supplies normalized [w, x, y, z] quaternions."""
    w, x, y, z = q.T
    return np.array([
        [1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)],
        [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)],
        [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]
    ]).transpose(2, 0, 1)


def analyze(exercise, rows, warnings):
    key = "卧推" if exercise == "器械推胸" else exercise
    data = np.asarray(rows, dtype=float).reshape(-1, 14)
    t, acc, gyro = data[:, 0], data[:, 1:4], data[:, 4:7]
    rot, lin = body_to_world(data[:, 7:11]), data[:, 11:]
    p, events, bounds = dispatch.solve(key, t, acc, gyro, rot, lin)
    breaks = np.count_nonzero(np.diff(t) > dispatch.MAX_GAP_S + 1e-9)
    if breaks:
        warnings.append(f"有 {breaks} 处间隔超过 100 毫秒，已分开解算。")
    if key == "卧推":
        warnings.append("按坐姿器械推胸解算，暂不适用于自由重量卧推。")
    elif key == "引体向上":
        warnings.append("按大臂绑环解算，腕部记录不适用。")
    reps = []
    for a, b in zip(bounds, bounds[1:]):
        peaks = events[(events > a) & (events < b)]
        if len(peaks) != 1:
            continue
        # Preserve the measured endpoint. Aligned position starts from zero
        # independently for each rep, while the clock stays relative to frame 0.
        stroke = p[a:b+1] - p[a]
        distance = np.linalg.norm(stroke, axis=1)
        reach, offset = float(distance.max()), float(distance[-1])
        xyz = np.column_stack((t[a:b+1], stroke))
        reps.append(dict(start=float(t[a]), peak=float(t[peaks[0]]), end=float(t[b]),
                         xyz=xyz.round(6).tolist(), reach=round(reach, 6), offset=round(offset, 6)))
    if not reps:
        warnings.append("没有识别到可靠的往返，请核对动作、佩戴位置和记录时长。")
    elif any(rep["offset"] > max(.05, .3*rep["reach"]) for rep in reps):
        warnings.append("部分动作回程与起点相差较大，可能存在漂移或未完全回位。")
    return dict(exercise=exercise, method=dispatch.MOVES[key][1],
                count=len(reps), reps=reps, warnings=warnings)


if __name__ == "__main__":
    print(json.dumps(analyze(**json.load(sys.stdin)), allow_nan=False,
                     ensure_ascii=False, separators=(",", ":")))
