#!/bin/bash
# Finder launches this file with an arbitrary working directory.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd -P)"
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset PYTHONPATH PYTHONHOME NODE_OPTIONS NODE_PATH
export PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1
err() { printf '\n启动失败，%s\n' "$1" >&2; exit 1; }
printf '%s\n' 'Trace刻迹——薄肌俱乐部BayHack分部'
[ "$(uname -s)" = Darwin ] || err '这个启动文件仅供 macOS 使用。'
ver="$(sw_vers -productVersion)"
major="${ver%%.*}"
minor="${ver#*.}"
minor="${minor%%.*}"
if [ "$major" -lt 13 ] || { [ "$major" -eq 13 ] && [ "$minor" -lt 5 ]; }; then
  err '内置 Node.js 需要 macOS 13.5 或更新系统。'
fi
arch="$(uname -m)"
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
case "$arch" in
  arm64) cpu=arm64 ;;
  x86_64) cpu=x64 ;;
  *) err '未识别的 Mac 处理器。' ;;
esac
cd "$ROOT/runtimes"
[ -f "$cpu.sha256" ] && [ -f "$cpu.tar.gz" ] || err '未找到完整的离线运行环境，请重新解压。'
printf '正在校验 %s 离线环境…\n' "$cpu"
/usr/bin/shasum -a 256 -c "$cpu.sha256" || err '运行环境校验不通过，请核对收到的压缩包。'
key="$(cut -c 1-16 "$cpu.sha256")"
runtime="$ROOT/runtimes/$cpu-$key"
if [ ! -f "$runtime/.ready" ]; then
  printf '%s\n' '第一次打开，正在解包。请保留终端窗口。'
  temp="$(mktemp -d "$ROOT/runtimes/install.XXXXXXXX")" || err '文件夹不可写，请移到个人目录。'
  /usr/bin/tar -xzf "$cpu.tar.gz" -C "$temp" || err '运行环境解包失败。'
  [ -x "$temp/bin/node" ] && [ -x "$temp/python/bin/python3.12" ] || err '当前磁盘无法运行程序，请复制到 Mac 本机再解压。'
  touch "$temp/.ready"
  mv "$temp" "$runtime"
fi
cd "$ROOT/studio"
export LAB_PYTHON="$runtime/python/bin/python3.12"
exec "$runtime/bin/node" tools/start_mac.js "$@"
