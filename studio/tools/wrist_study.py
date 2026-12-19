"""Validate wrist ZIPs separately and compare motion estimators in one report."""
import argparse
import json
from pathlib import Path
import subprocess

from wrist_eval import load_zip


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", nargs="+", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--confirm", action="append", default=[], metavar="包序号:动作:组号=实测次数")
    args = parser.parse_args()
    fixes = [[] for _ in args.inputs]
    for spec in args.confirm:
        index, sep, confirm = spec.partition(":")
        if not sep or not index.isdigit() or not 1 <= int(index) <= len(fixes):
            parser.error("请用从 1 开始的包序号指定补充次数")
        fixes[int(index)-1].append(confirm)
    packs = [load_zip(path, confirmations) for path, confirmations in zip(args.inputs, fixes)]
    if len({p["sha256"] for p in packs}) != len(packs):
        parser.error("同一数据包不能重复计入")
    for path, pack in zip(args.inputs, packs):
        pack["name"] = path.name
    subprocess.run(["node", str(Path(__file__).with_suffix(".js")), str(args.out.resolve())],
                   input=json.dumps(packs, ensure_ascii=False).encode("utf-8"), check=True)


if __name__ == "__main__":
    main()
