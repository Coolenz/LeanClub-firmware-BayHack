# LeanClub-firmware(BayHack)

ESP32-S3 九轴运动采集固件与 MotionLab 离线回放工具。用 I²C 接入亚博九轴 IMU，通过原生 USB 或 BLE 传输数据和更新应用。

无需安装网页依赖。用 Windows 桌面版 Chrome 或 Edge 打开同目录的 **MotionLab.html**。压缩包需先解压，首次安装和升级工具依赖旁边的文件。

## 先看演示

- 页面初始显示 16 秒模拟动作。播放、暂停、回到开头、循环、拖动时间轴、改变倍速，右侧数据与回放同步。拖动画布旋转视角，用滚轮或加减按钮缩放。
- 未连接开发板时，点击「开始记录」会录制一段模拟动作，最多 16 秒。接入已安装 MotionLab 的开发板后，页面只接收实测数据。IMU 缺失时显示等待提示。
- 点击记录名称可切换记录。停止时自动保存到当前浏览器的 IndexedDB。单次最多 90,000 帧，按 50 Hz 约为 30 分钟。实时预览保留最近 1,500 帧。建议及时导出 JSON，避免清理浏览器数据后丢失。JSON 支持导入回放，CSV 的 20 列适合数据分析。
- 文件权限或浏览器设置限制本地页面时，在本目录运行 `python -m http.server 8765 --bind 127.0.0.1 --directory web`，访问 [本地页面](http://127.0.0.1:8765/)。不同来源的浏览器存储相互隔离。

## 接线与采集

原生 USB Serial/JTAG 串口的 VID/PID 为 `303A:1001`。工具自动枚举端口。固件面向 ESP32-S3，要求至少 4 MiB Flash。请确认实际开发板引出了下表中的引脚且没有被板载外设占用。

| 九轴模块 | ESP32-S3 默认引脚 |
|---|---|
| SCL | GPIO4 |
| SDA | GPIO5 |
| GND | GND |

断电接线。电源请按手中模块的丝印和规格选取。[亚博 ESP32 教程](https://www.yahboom.net/study/IMU_Sensor/16751) 的接线表写 3V3，[同系列介绍](https://www.yahboom.net/study/IMU_Sensor/16737) 的引脚表写 5V。接入前确认 SDA 和 SCL 上拉到 3.3 V。若模块信号线上拉到 5 V，请加双向 I²C 电平转换，避免损坏 [ESP GPIO](https://docs.espressif.com/projects/esp-faq/en/latest/hardware-related/hardware-design.html)。保留 [GPIO19 和 GPIO20](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/peripherals/gpio.html) 给原生 USB。

传感器驱动参考亚博原厂 `ESP32/IIC/components/imu_module`。I²C 地址 `0x23`，从 1.0.2 开始总线使用 100 kHz，每 20 ms 尝试采集一帧。未检测到模块或读取失败时每秒重试。只读加速度、角速度、磁场、四元数和欧拉角，寄存器依次为 `04 / 0A / 10 / 16 / 26`。九轴版跳过气压计。程序保留模块已有的融合模式和校准值。

1. 首次安装完成后关闭其他串口监视器，在网页点「USB 连接」并选择原生串口，或点「蓝牙连接」选择 MotionLab-S3。系统的蓝牙虚拟 COM 口不用于 BLE。
2. 刚接入时静置约 1 秒，采集 40 个平稳样本以估计重力和静态偏差。实时数据稳定后再开始记录。记录时掉线会保存已收到的数据。
3. 纯旋转动作建议看「朝向轨迹」。该视图将局部 X 轴按 WXYZ 四元数旋转，显示在单位球面上的方向，箭头反映模块姿态。绕 X 轴自转主要看横滚角。
4. 「位移轨迹」采用机体到世界坐标的四元数约定，扣除初始静止时的平均加速度，经过阈值、速度衰减、静止速度归零和二次积分，得到短时相对位移。传感器噪声、安装方向、磁场和融合算法都会影响结果。它会漂移，不能用于准确定位或测距。演示用预设的三维位置，实测精度需要接线后验证。

## 命令行采集

关闭网页的 USB 连接，在项目根目录用装有 pyserial 的 Python 和 Node.js 24 运行 `python tools/capture.py --seconds 60`。选取多个设备之一时附加 `--port`。采集从首帧有效数据开始计时。原始帧、CSV、JSON、统计和独立回放页保存在 `recordings/`。导出失败后可用 `node tools/export_capture.js recordings/采集目录名` 重新生成。

通过原生 USB 发送以换行结尾的 `DIAG` 可查看 SDA、SCL 电平、最近一次采集阶段与错误码、地址应答和寄存器原始字节。空闲时两条线应为高。若 `probe=263` 表示总线超时，请先断电检查引脚、供电、共地和上拉。若 `probe=261` 表示没有收到该地址的应答。

从 1.0.3 开始，停止记录后可以通过 USB 发送 `RECOVER`。固件会重置 I²C 控制器，将 SDA 与 SCL 暂时设为上拉输入，每条线测量 16 次，随后恢复 I²C 并继续探测。返回的 `err=0` 只代表控制器重新初始化成功。若某条线的高电平计数为 `0/16`，请先断电拔掉模块，再单独给开发板上电复查。空载恢复高电平时重点检查模块端的线序和供电，空载仍为低电平时检查板上接线及其他外设占用。命令不会修改传感器校准数据。

## 首次安装

用数据线连接开发板的 [原生 USB Serial/JTAG 口](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-guides/usb-serial-jtag-console.html)。先在网页断开 USB 连接并关闭其他串口程序。运行 **首次安装.cmd** 后将直接开始安装。这个步骤会替换原固件、写入分区表并重置 NVS 和蓝牙升级密钥。脚本通过 esptool 自动进入下载模式，写完自动复位。正常情况下无需按 RST。若原固件关闭了原生 USB 或硬件未引出此口，自动下载可能不可用。

安装器核对芯片型号、保护状态和 Flash 容量后直接写入，默认不备份。如果需要保留原固件，执行 `首次安装.cmd --backup`，整片 Flash 将保存到 `%LOCALAPPDATA%\MotionLab\backups`。备份可能包含旧配置和密钥，请保密。多块板同时连接时可用 `--port` 指定端口。脚本优先使用 ESP-IDF 5.5 环境，其他环境需在 Python 3.11 中安装 esptool 4.x 和 pyserial。

## 以后升级

- **有线优先**。在网页 USB 连接后打开「固件升级」，选择 `release/motionlab.bin`，点击「开始升级」。也可以先断开网页串口，再双击 **有线升级.cmd** 或将新的应用 bin 拖放到这个脚本上。
- **蓝牙升级**。第一次先 USB 连接，在「固件升级」中「用 USB 读取密钥」。需要跨会话使用时可复制后妥善保存。关掉对话框，断开 USB，保持板子供电，切换为蓝牙。再次打开升级页面，使用同一页保留的密钥或粘贴已保存的 64 位十六进制密钥，选择应用 bin。普通蓝牙数据采集无需密钥。密钥不写入网页存储。
- 升级时保持供电和连接。固件只接受 ESP32-S3 的 motionlab 应用镜像。成功后板子自动重启，重新连接并在升级窗口核对版本与当前分区。如中途取消、断线或失败，保留当前启动分区。USB 串口仅关闭而物理连接仍在时，旧会话最多 30 秒后清理。
- [乐鑫 ESP-IDF 的 OTA 接口](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32s3/api-reference/system/ota.html) 负责写入非运行分区、镜像校验和启动分区切换。两个应用分区各 1984 KiB，启用回滚。新镜像首次启动检查 USB、NVS 密钥、蓝牙初始化和 I²C 总线初始化，允许 IMU 缺席。升级只替换应用，分区表和引导程序变更需要重新安装。
- USB 为受信任的本地接口。BLE 用一次性挑战和 HMAC-SHA256 校验升级授权，两条链路都校验镜像 SHA-256。遥测没有配对加密。此开发配置未启用 Secure Boot 或 Flash 加密，不能取代生产固件签名。

## 工程与复测

- `firmware/main/sensor.c` 负责 I²C。用 `idf.py menuconfig` 的 MotionLab sensor 菜单修改 SDA、SCL。默认配置见 `sdkconfig.defaults`。
- `firmware/main/main.c` 负责原生 USB、命令分帧与采样。BLE 外设见 `link_ble.c`，升级逻辑见 `update.c`。两条链路共用换行分隔的 ASCII 命令。发送 `INFO` 后接收状态和以 `M ` 开头的 Base64 采样行。每帧 38 字节，按小端序存储毫秒时间戳、16 位序号、九个原始 int16、Q14 四元数和百分之一度的欧拉角。角速度显示为 °/s。
- 在 ESP-IDF v5.5.4 终端进入 `firmware` 后执行 `idf.py build`。项目已指定目标 esp32s3。升级前在 CMakeLists.txt 修改 PROJECT_VER，便于检查版本。返回项目根目录执行 `python tools/package.py`，更新单文件网页、release 和压缩包。安装工具优先读取 `firmware/build`，其次读取 `release`。
- `web/` 是原始网页。执行 `node --test tests/protocol.test.js` 测试协议和轨迹算法。ESP-IDF Python 执行 `python -B tools/test_device.py` 测试安装器。装有 GCC 的环境中运行 `python tests/test_sensor.py` 和 `python tests/test_update.py` 测试实际 C 代码，后者可使用发布包内的固件。装有 Chrome 和 Playwright 的 Python 环境运行 `python tests/viewer.py` 测试交互。
- 已在 ESP32-S3 上验证通过原生 USB 从 1.0.1 的 ota_0 升级到 1.0.2 的 ota_1，再升级到 1.0.3 的 ota_0。两次自动重启后均可读回新版本。BLE OTA 和异常回滚的测试覆盖来自离线模拟。
