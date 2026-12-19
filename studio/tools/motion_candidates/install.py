"""Install one evaluated replay bundle for the local MotionLab frontend."""
import json
import shutil
import sys
from pathlib import Path
from urllib.parse import unquote
from dispatch import MOVES

studio = Path(__file__).resolve().parents[2]


def install(folder):
    target = studio / "recordings" / "motion_lab"
    target.mkdir(exist_ok=True, parents=True)
    data = json.loads((folder / "lab.js").read_text(encoding="utf-8-sig").removeprefix("const DATA="))
    videos = {}
    for key, item in data.items():
        if not key.isalnum() or item["id"] != key:
            raise ValueError("Invalid replay ID")
        item["solver"], item["method"] = MOVES[item["exercise"]]
        video = (folder / unquote(item["src"])).resolve(strict=True)
        if video.suffix.lower() != ".mp4":
            raise ValueError("Expected MP4")
        videos[key] = str(video)
        item["src"] = video.as_uri()
    (target / "videos.json").write_text(json.dumps(videos), encoding="utf8")
    (target / "lab.js").write_text("const DATA=" + json.dumps(data, allow_nan=False,
                                      separators=(",", ":")), encoding="utf8")
    shutil.copyfile(folder / "scores.csv", target / "scores.csv")


if __name__ == "__main__":
    install(Path(sys.argv[1]).resolve())
