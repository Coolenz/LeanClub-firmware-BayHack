"""Shared offline motion selector. Real-time counting stays independent."""
from importlib import import_module

MOVES = {
    "哑铃侧平举": ("lateral", "姿态分次 · 分段速度校正"),
    "二头弯举": ("curl", "重力方向主轴 · 屈伸分次"),
    "卧推": ("press", "推举相位 · 双端零速校正"),
    "俯身划船": ("row", "主运动方向 · 高通积分"),
    "哑铃推肩": ("shoulder", "竖直峰分次 · 高通积分"),
    "Y字侧平举": ("yraise", "探索模型 · 佩戴位置待核"),
}


def select(exercise):
    key, _ = MOVES[exercise]
    return import_module(key, package=None) if not __package__ else import_module("." + key, __package__)


def solve(exercise, *args):
    module = select(exercise)
    position, events = module.solve(*args)
    return position, events, module.starts(*args)
