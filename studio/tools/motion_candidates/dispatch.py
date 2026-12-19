"""Shared offline motion selector. Real-time counting stays independent."""
from importlib import import_module

MOVES = {
    "哑铃侧平举": ("lateral", "姿态分次 · 分段速度校正"),
    "二头弯举": ("curl", "重力方向主轴 · 屈伸分次"),
    "卧推": ("machine_press", "坐姿器械推胸 · 动态倾角补偿"),
    "引体向上": ("pullup", "大臂绑环 · 竖直峰复核"),
    "俯身划船": ("row", "主运动方向 · 高通积分"),
    "哑铃推肩": ("shoulder", "竖直峰分次 · 高通积分"),
    "Y字侧平举": ("yraise", "探索模型 · 佩戴位置待核"),
}


def select(exercise):
    key, _ = MOVES[exercise]
    return import_module(key, package=None) if not __package__ else import_module("." + key, __package__)


def solve(exercise, *args):
    module = select(exercise)
    if hasattr(module, "replay"):
        return module.replay(*args)
    position, events = module.solve(*args)
    return position, events, module.starts(*args)
