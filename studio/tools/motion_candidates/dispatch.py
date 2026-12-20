"""Shared offline selector. The live tracker remains independent."""
from importlib import import_module

import numpy as np

MOVES = {
    "哑铃侧平举": ("lateral", "姿态跳点修复 · 竖直行程复核"),
    "二头弯举": ("curl", "重力方向主轴 · 屈伸分次"),
    "卧推": ("machine_press", "坐姿器械推胸 · 动态倾角补偿"),
    "引体向上": ("pullup", "大臂绑环 · 竖直峰复核"),
    "俯身划船": ("row", "握姿分次 · 拉动行程复核"),
    "哑铃推肩": ("shoulder", "推举峰值 · 顶部姿态复核"),
    "Y字侧平举": ("yraise", "探索模型 · 佩戴位置待核"),
}

MAX_GAP_S = .1


def select(exercise):
    key, _ = MOVES[exercise]
    return import_module(key) if not __package__ else import_module("." + key, __package__)


def solve(exercise, t, acc, gyr, R, lin):
    """Return metres, accepted event indices, and playback bounds.

    A valid window is a pair of consecutive bounds with an event strictly
    inside. Subtract its first position before displaying that repetition.
    A released implement, rejected movement or gap may leave empty windows.
    """
    module = select(exercise)
    args = tuple(np.asarray(x, float) for x in (t, acc, gyr, R, lin))
    t, acc, gyr, R, lin = args
    n = t.size
    if (t.shape != (n,) or R.shape != (n, 3, 3)
            or any(a.shape != (n, 3) for a in (acc, gyr, lin))):
        raise ValueError("Expected t[N], acc/gyr/lin[N,3] and R[N,3,3]")
    dt = np.diff(t)
    # GX is known to be unreliable, including records where it is missing.
    if (np.any(dt <= 0)
            or not all(np.isfinite(x).all() for x in (t, acc, gyr[:, 1:], R, lin))):
        raise ValueError("Expected finite IMU inputs and increasing sample times")

    # No interpolation or filter state crosses a data interruption.
    p = np.zeros_like(lin)
    events, bounds = [], []
    cuts = np.r_[0, np.flatnonzero(dt > MAX_GAP_S + 1e-9) + 1, n]
    for a, b in zip(cuts, cuts[1:]):
        if b-a < 8:
            continue
        # Remove arbitrary time origins before grid alignment. Nanosecond
        # rounding is finer than the capture clock and avoids offset-dependent
        # boundary shifts from floating-point subtraction.
        clock = np.round(t[a:b]-t[a], 9)
        if np.any(np.diff(clock) <= 0):
            raise ValueError("IMU time resolution must be at least one nanosecond")
        window = (clock, *(x[a:b] for x in args[1:]))
        if hasattr(module, "replay"):
            pos, peaks, edges = module.replay(*window)
        else:
            # Legacy exploratory Y raise has starts only.
            pos, peaks = module.solve(*window)
            edges = module.starts(*window)
            if len(edges) and edges[-1] < b-a-1:
                edges = np.r_[edges, b-a-1]
        p[a:b] = pos
        if not len(peaks) or len(edges) < 2:
            continue
        inside = (peaks > edges[0]) & (peaks < edges[-1]) & ~np.isin(peaks, edges)
        if np.any(inside):
            events.extend(a + peaks[inside])
            bounds.extend(a + edges)
    return p, np.asarray(events, int), np.asarray(bounds, int)
