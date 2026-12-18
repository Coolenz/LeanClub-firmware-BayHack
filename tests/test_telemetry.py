"""Compile the production packet, ring and sampling clock code for a host test."""
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
MAIN = HERE.parent / "firmware/main"

with TemporaryDirectory() as folder:
    binary = Path(folder) / "telemetry_test.exe"
    subprocess.run(["gcc", "-std=c11", "-Wall", "-Wextra", "-Werror",
                    "-I", MAIN, MAIN / "telemetry.c", HERE / "telemetry_host.c",
                    "-o", binary], check=True)
    subprocess.run([binary], check=True)
