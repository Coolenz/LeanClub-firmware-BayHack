"""LeanClub Lab USB installer (esptool 4.x) and application OTA client (pyserial)."""

import argparse
import base64
from contextlib import suppress
from datetime import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import struct
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
SOURCES = [ROOT / "build", ROOT / "release"]
BACKUPS = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "MotionLab" / "backups"
APP_OFFSET = 0x10000
SLOT_SIZE = 0x1F0000


def native(port):
    return (port.vid, port.pid) == (0x303A, 0x1001)


def choose_port(ports, explicit):
    if explicit:
        for port in ports:
            if port.device.casefold() == explicit.casefold():
                return port.device
        raise ValueError(f"找不到 {explicit}，请先用 list 查看串口。")
    matches = [p.device for p in ports if native(p)]
    if len(matches) != 1:
        raise ValueError(f"发现 {len(matches)} 个原生 USB Serial/JTAG 端口，请检查接线或用 --port 指定。")
    return matches[0]


def validate_image(data, app):
    if (len(data) < 320 or data[0] != 0xE9 or data[12:14] != b"\x09\x00" or
            data[23] != 1 or hashlib.sha256(data[:-32]).digest() != data[-32:]):
        raise ValueError("ESP32-S3 镜像格式或内置 SHA-256 校验失败。")
    if app and (len(data) > SLOT_SIZE or data[32:36] != b"\x32\x54\xcd\xab" or
                data[80:112].split(b"\x00")[0] not in (b"motionlab", b"leanclub_lab")):
        raise ValueError("请选择分区大小以内的 LeanClub Lab 应用镜像 leanclub_lab.bin 或旧版过渡镜像。")


def load_bundle(folder):
    """Accept only the four MotionLab segments and the three IDF flash settings."""
    manifest = folder / "flasher_args.json"
    if manifest.is_file():
        doc = json.loads(manifest.read_text(encoding="utf-8-sig"))
        if doc.get("extra_esptool_args", {}).get("chip", "esp32s3") != "esp32s3":
            raise ValueError("烧录清单芯片不匹配。")
        tokens = list(doc["write_flash_args"])
        for offset, name in doc["flash_files"].items():
            tokens.extend((offset, name))
    else:
        text = (folder / "flash_args").read_text(encoding="utf-8-sig")
        tokens = shlex.split(text.replace("\\", "/"))
    if len(tokens) % 2:
        raise ValueError("烧录清单格式错误。")
    settings, segments = {}, {}
    for key, value in zip(tokens[::2], tokens[1::2]):
        if key in ("--flash_mode", "--flash_freq", "--flash_size"):
            settings[key[2:]] = value
            continue
        path = (folder / value).resolve()
        offset = int(key, 0)
        if not path.is_relative_to(folder.resolve()) or path.suffix != ".bin" or offset in segments:
            raise ValueError("烧录清单包含无效文件或重复地址。")
        segments[offset] = (path, path.read_bytes())
    if settings != {"flash_mode": "dio", "flash_freq": "40m", "flash_size": "4MB"}:
        raise ValueError("当前安装包要求 DIO、40 MHz 和 4 MB 分区布局。")
    if sorted(segments) != [0, 0x8000, 0xD000, APP_OFFSET]:
        raise ValueError("烧录清单不符合 LeanClub Lab 的双 OTA 分区布局。")
    boot, table, ota, app = [segments[addr][1] for addr in sorted(segments)]
    validate_image(boot, False)
    validate_image(app, True)
    if len(boot) > 0x8000 or ota != b"\xff" * 8192:
        raise ValueError("引导程序大小或 OTA 初始化数据异常。")
    marker = table.find(b"\xeb\xeb" + b"\xff" * 14)
    if (len(table) not in (3072, 4096) or marker < 32 or marker % 32 != 0 or
            hashlib.md5(table[:marker]).digest() != table[marker + 16:marker + 32]):
        raise ValueError("分区表损坏。")
    slots = {struct.unpack_from("<HBBII", table, i) for i in range(0, marker, 32)}
    if not {(0x50AA, 1, 2, 0x9000, 0x4000), (0x50AA, 1, 0, 0xD000, 8192),
            (0x50AA, 0, 16, APP_OFFSET, SLOT_SIZE),
            (0x50AA, 0, 17, 0x200000, SLOT_SIZE)} <= slots:
        raise ValueError("OTA 分区地址或大小不匹配。")
    return settings, segments


def find_bundle():
    for folder in SOURCES:
        if (folder / "flasher_args.json").is_file() or (folder / "flash_args").is_file():
            try:
                return load_bundle(folder)
            except FileNotFoundError:
                print(f"{folder} 尚未构建完整，继续查找发布包。")
    raise FileNotFoundError("未找到完整安装包，请检查 firmware/build 或 firmware/release。")


def backup(esp, size):
    BACKUPS.mkdir(parents=True, exist_ok=True)
    mac = bytes(esp.read_mac()).hex()
    name = f"{mac}-{datetime.now():%Y%m%d-%H%M%S-%f}.bin"
    path = BACKUPS / name

    def progress(count, total):
        if count % (256 * 1024) == 0 or count == total:
            print(f"\r备份原固件 {count * 100 // total:3d}%", end="", flush=True)

    data = esp.read_flash(0, size, progress_fn=progress)  # Stub verifies its transfer digest.
    if len(data) != size:
        raise OSError("读取的备份长度与 Flash 容量不符。")
    with path.open("xb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    digest = hashlib.sha256(data).hexdigest()
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise OSError("本地备份校验失败，已取消写入。")
    path.with_suffix(".sha256").write_text(f"{digest}  {name}\n", encoding="ascii")
    print(f"\n原固件已备份并校验，保存在 {path}")


def native_mac(port):
    """Only a known ESP USB Serial/JTAG port whose serial is a MAC qualifies."""
    from serial.tools.list_ports import comports

    for item in comports():
        if item.device.casefold() == port.casefold() and native(item) and item.serial_number:
            with suppress(ValueError):
                mac = bytes.fromhex(item.serial_number.replace(":", "").replace("-", ""))
                if len(mac) == 6:
                    return mac
    return None


def wait_info(port, mac, timeout):
    import serial

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(0.3)
        if native_mac(port) != mac:
            continue
        try:
            with serial.Serial(port=None, baudrate=115200, timeout=0.15, write_timeout=1) as link:
                link.dtr = link.rts = False
                link.port = port
                link.open()
                link.reset_input_buffer()
                info = exchange(link, "\nINFO", "INFO", timeout=1)
                link.write(b"STOP\n")
                return info
        except (OSError, ValueError):
            # USB may still be re-enumerating or printing boot messages.
            continue
    return None


def verify_native_start(port, mac):
    import esptool

    info = wait_info(port, mac, 4)
    if info:
        return info
    if native_mac(port) != mac:
        raise OSError("固件已写入，但原 USB 设备未重新连接，无法确认启动。")
    # Some S3 boards stay in DOWNLOAD after a USB hard reset. Probe without
    # resetting the CPU. Never flash twice or touch a different board.
    rom = esptool.detect_chip(port=port, connect_mode="no_reset", connect_attempts=2)
    try:
        if (rom.CHIP_NAME != "ESP32-S3" or rom.IS_STUB or rom.secure_download_mode
                or bytes(rom.read_mac()) != mac):
            raise OSError("未识别到原 ESP32-S3 的下载 ROM，已停止自动复位。")
        rom.write_reg(rom.RTC_CNTL_OPTION1_REG, 0, rom.RTC_CNTL_FORCE_DOWNLOAD_BOOT_MASK)
        # The watchdog can drop USB before the final register ACK. Only an
        # application INFO response after enumeration confirms success.
        with suppress(OSError, esptool.FatalError):
            rom.watchdog_reset()
    finally:
        rom._port.close()
    info = wait_info(port, mac, 10)
    if not info:
        raise OSError("固件已写入，自动复位后未收到 MotionLab INFO。")
    return info


def install(port, *, make_backup=False):
    import esptool

    if not esptool.__version__.startswith("4."):
        raise ValueError("首次安装需使用 ESP-IDF 5.5 的 esptool 4.x 环境。")
    settings, segments = find_bundle()
    mac = native_mac(port)
    print(f"首次安装将替换 {port} 上的固件。镜像位于 {segments[APP_OFFSET][0]}")
    print("安装会清空 NVS 设置并重置蓝牙升级密钥。常规升级请使用 usb-ota。")
    print("写入前会备份并校验整片 Flash。" if make_backup else "本次直接安装，不备份原固件。")
    # Keep one serial session from auto-detection through backup, write and reset.
    esp = esptool.detect_chip(port=port, connect_mode="default_reset")
    try:
        if esp.CHIP_NAME != "ESP32-S3":
            raise ValueError(f"检测到 {esp.CHIP_NAME}，仅支持 ESP32-S3。")
        if (esp.secure_download_mode or esp.get_secure_boot_enabled() or
                esp.get_flash_encryption_enabled()):
            raise ValueError("设备已启用安全下载、安全启动或 Flash 加密，已停止安装。")
        if mac and bytes(esp.read_mac()) != mac:
            mac = None
        if not esp.IS_STUB:
            esp = esp.run_stub()
        detected = esptool.detect_flash_size(esp)
        if not detected or esptool.flash_size_bytes(detected) < 4 * 1024 * 1024:
            raise ValueError("无法确认板上 Flash 至少有 4 MB。")
        print(f"已确认 ESP32-S3，Flash 容量 {detected}。安装完成前请保持连接。")
        size = esptool.flash_size_bytes(detected)
        esp.flash_set_parameters(size)
        if make_backup:
            backup(esp, size)
        # Erase only the NVS region confirmed in the table, using the same
        # preflight checks and flash digest verification as all other segments.
        segments[0x9000] = (Path("nvs_initial.bin"), b"\xff" * 0x4000)
        pairs = []
        for offset, (path, data) in sorted(segments.items()):
            stream = io.BytesIO(data)
            stream.name = str(path)
            pairs.append((offset, stream))
        args = argparse.Namespace(
            **settings, chip="esp32s3", addr_filename=pairs, no_stub=False,
            no_compress=False, compress=True, erase_all=False, force=False,
            encrypt=False, encrypt_files=None, ignore_flash_encryption_efuse_setting=False,
        )
        esptool.write_flash(esp, args)  # Includes read-back digest check per segment.
    except BaseException:
        with suppress(Exception):
            esp.hard_reset()
        raise
    else:
        esp.hard_reset()
    finally:
        esp._port.close()
    if mac:
        print(verify_native_start(port, mac))
    print("首次安装完成，已自动复位。后续请使用网页或 usb-ota 升级。")


def exchange(link, command, expected, timeout=8):
    payload = (command + "\n").encode("ascii")
    if link.write(payload) != len(payload):
        raise OSError("串口写入不完整。")
    deadline = time.monotonic() + timeout
    pending = b""
    while time.monotonic() < deadline:
        pending += link.readline(512)
        if len(pending) > 2048:
            raise ValueError("设备返回的行过长。")
        if not pending.endswith(b"\n"):
            continue
        line = pending.strip().decode("ascii", errors="replace")
        pending = b""
        if line.startswith("ERR"):
            raise ValueError(f"设备返回 {line}")
        if expected == "INFO":
            if line.split()[:2] == ["INFO", "MotionLab"]:
                return line
        elif line == expected:
            return line
        elif line.startswith(("ACK ", "DONE")):
            raise ValueError(f"预期 {expected}，收到 {line}。")
    raise TimeoutError(f"等待 {expected} 超时，请检查是否已安装 LeanClub Lab 并关闭其他串口工具。")


def upload(link, data):
    validate_image(data, True)
    digest = hashlib.sha256(data).hexdigest()
    link.reset_input_buffer()
    info = exchange(link, "\nINFO", "INFO")
    print(info)
    project = data[80:112].split(bytes(1))[0]
    caps = info.split()[9:]
    if project == b"leanclub_lab" and "LEAN_OTA" not in caps:
        raise ValueError("旧版设备请先升级 motionlab-bridge.bin (v1.1.4)，重连后再升级 leanclub_lab.bin。")
    if project == b"motionlab" and "PROJECT=leanclub_lab" in caps:
        raise ValueError("此设备已迁移，请使用 leanclub_lab.bin。")
    try:
        exchange(link, f"BEGIN {len(data)} {digest}", "ACK 0", timeout=25)
        percent = -1
        for offset in range(0, len(data), 768):
            chunk = data[offset:offset + 768]
            end = offset + len(chunk)
            payload = base64.b64encode(chunk).decode("ascii")
            exchange(link, f"DATA {offset} {payload}", f"ACK {end}")
            if end * 100 // len(data) != percent:
                percent = end * 100 // len(data)
                print(f"\rUSB OTA {percent:3d}%", end="", flush=True)
        exchange(link, "END", "DONE", timeout=20)
    except BaseException:
        with suppress(Exception):
            link.write(b"\nABORT\n")
        raise
    print("\n设备已确认更新，正在自动重启。")


def main():
    import serial
    from serial.tools.list_ports import comports

    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="列出串口")
    setup = commands.add_parser("install", help="首次安装，默认不备份原固件")
    setup.add_argument("--backup", action="store_true", help="写入前备份并校验整片 Flash")
    ota = commands.add_parser("usb-ota", help="通过运行中的 LeanClub Lab 有线升级")
    for sub in (setup, ota):
        sub.add_argument("--port", "-p", help="例如 COM15，默认自动检测")
    ota.add_argument("bin", type=Path, nargs="?", help="应用镜像，默认使用本机构建或发布包")
    args = parser.parse_args()
    ports = sorted(comports(), key=lambda p: p.device)
    if args.command == "list":
        for p in ports:
            print("*" if native(p) else " ", p.device, p.description)
        print("* 标记原生 USB Serial/JTAG 候选端口。")
        return
    port = choose_port(ports, args.port)
    if args.command == "install":
        install(port, make_backup=args.backup)
    else:
        data = args.bin.read_bytes() if args.bin else find_bundle()[1][APP_OFFSET][1]
        with serial.Serial(port=None, baudrate=115200, timeout=0.2, write_timeout=5) as link:
            link.dtr = link.rts = False
            link.port = port
            link.open()
            upload(link, data)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("\n已取消。")
    except Exception as exc:
        sys.exit(f"\n操作失败：{exc}")
