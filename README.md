# LeanClub Lab

## V2.2 · 手腕实时计次与离线复核

用 [start-wrist.cmd](studio/start-wrist.cmd) 打开[手腕采集页](studio/WRIST.md)。录制时逐帧显示发力次数和加一时刻，保存后自动给出独立的离线计数。选择「查看计次与轨迹」可以播放两条累计计数曲线，查看单次发力、估计折返和出数时间。离线轨迹沿用 V2.1。固件与独立的 LeanClub Lab 工作台保持原有版本。

## V2.1 · 手腕离线计次与轨迹复核

在[手腕采集页](studio/WRIST.md)的已保存记录中选择「查看计次与轨迹」。也可以[批量复算采集包](studio/WRIST.md#批量复算)。V2.1 按重复发力计次，另列达到回程条件的次数，支持逐次查看侧视轨迹和弱峰。原有 Lab 实时计次、V5、V6 及固件保持原样。

## [V2.0](https://github.com/Coolenz/LeanClub-firmware-BayHack/tree/V2.0) · 效果获认可的基准版本

2026-12-19，用户反馈「现在这个效果很不错」。保留这版作为后续采集和轨迹解算的对照。项目标签为 `V2.0`，代码沿用 [`6acf70b`](https://github.com/Coolenz/LeanClub-firmware-BayHack/commit/6acf70b7fe38cb963acb0a81be2e5863b1ee09e4)，固件源码版本为 `1.2.1`。

- [LeanClub Lab](studio/LeanClub%20Lab.html) 保留实时计次、V5 自适应解算与 V6 弯举侧视。复测时用同一份记录 JSON 和相同的解算选项对比。
- 采集端丢弃坏帧。连续三次 I²C 读取失败时，ESP32 自动重建总线并重新初始化 IMU，录制保持在同一组。详见[技术笔记](studio/IMU技术笔记.md)。

## 项目组成

- [firmware/](firmware/) 包含 ESP32-S3 主工程、安装与升级工具、固件测试。
- [studio/](studio/) 包含上位机、采集与回放工具、网页测试。实测数据保存在本地 studio/recordings/。

ESP32-S3 九轴运动采集固件与 LeanClub Lab 离线回放工具。用 I²C 接入亚博九轴 IMU，通过原生 USB 或 BLE 传输数据和更新应用。

无需安装网页依赖。用 Windows 桌面版 Chrome 或 Edge 打开[轻量工作台](studio/LeanClub-Lite.html)。

## 先看演示

- 页面初始显示 16 秒模拟动作。播放、暂停、回到开头、循环、拖动时间轴、改变倍速，右侧数据与回放同步。拖动画布旋转视角，用滚轮或加减按钮缩放。
- 未连接开发板时，点击「开始记录」会录制一段模拟动作，最多 16 秒。接入已安装 MotionLab 的开发板后，页面只接收实测数据。IMU 缺失时显示等待提示。
- 点击记录名称可切换记录。停止时自动保存到当前浏览器的 IndexedDB。单次最多 90,000 帧，50 Hz 约 30 分钟，100 Hz 约 15 分钟。实时预览保留最近 30 秒，最多 3,000 帧。建议及时导出 JSON，避免清理浏览器数据后丢失。JSON 支持导入回放，CSV 的前 20 列保留原顺序，V2 实测另附 `t_us,seq,hz`。
- 文件权限或浏览器设置限制本地页面时，在本目录运行 `python -m http.server 8765 --bind 127.0.0.1 --directory web`，访问 [本地页面](http://127.0.0.1:8765/)。不同来源的浏览器存储相互隔离。

## 接线与采集

原生 USB Serial/JTAG 串口的 VID/PID 为 `303A:1001`。工具自动枚举端口。固件面向 ESP32-S3，要求至少 4 MiB Flash。请确认实际开发板引出了下表中的引脚且没有被板载外设占用。

| 九轴模块 | ESP32-S3 默认引脚 |
|---|---|
| SCL | GPIO16 |
| SDA | GPIO17 |
| GND | GND |

从 1.1.1 起默认使用 GPIO16 和 GPIO17。断电后再换线，电源和地线保持原接法。用 `INFO` 检查正在运行的固件，状态后的两个数字依次是 SDA、SCL，新配置为 `17 16`。已有构建目录请同步修改 `sdkconfig` 中的 `CONFIG_MOTION_SDA=17` 和 `CONFIG_MOTION_SCL=16`，或通过 `idf.py menuconfig` 修改。

电源请按手中模块的丝印和规格选取。[亚博 ESP32 教程](https://www.yahboom.net/study/IMU_Sensor/16751) 的接线表写 3V3，[同系列介绍](https://www.yahboom.net/study/IMU_Sensor/16737) 的引脚表写 5V。接入前确认 SDA 和 SCL 上拉到 3.3 V。若模块信号线上拉到 5 V，请加双向 I²C 电平转换，避免损坏 [ESP GPIO](https://docs.espressif.com/projects/esp-faq/en/latest/hardware-related/hardware-design.html)。保留 [GPIO19 和 GPIO20](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/peripherals/gpio.html) 给原生 USB。

传感器驱动参考亚博原厂 `ESP32/IIC/components/imu_module`。I²C 地址 `0x23`，总线使用 100 kHz。加速度、角速度、磁场、四元数和欧拉角的寄存器依次为 `04 / 0A / 10 / 16 / 26`。九轴版跳过气压计。

从 1.1.0 起，探测应答且版本、姿态预检通过后，固件按厂商 `set_algo_type(6)` 向 `0x61` 写入单字节 `0x06`，等待 1 秒后再次探测。六轴融合使用加速度和角速度，航向角会随时间漂移。磁力计三轴依然采集、显示和导出。驱动未提供模式读回接口，`mode=sent` 仅表明写入获应答、等待结束且再次探测成功。未就绪显示 `wait`，配置过程失败显示 `failed`。配置写入间隔至少 5 秒，不修改校准值。

1. 首次安装完成后关闭其他串口监视器，在网页点「USB 连接」并选择原生串口，或点「蓝牙连接」选择 LeanClub Lab（旧固件为 MotionLab-S3）。系统的蓝牙虚拟 COM 口不用于 BLE。
2. 收到首帧即可开始记录，无需静置。坏帧直接丢弃，IMU 短暂报错或无数据时保留录制和轨迹，下一帧有效数据继续写入。USB 或蓝牙实际断开会保存已收到的数据。
3. 纯旋转动作建议看「朝向轨迹」。该视图将局部 X 轴按 WXYZ 四元数旋转，显示在单位球面上的方向，箭头反映模块姿态。绕 X 轴自转主要看横滚角。
4. 「位移轨迹」采用机体到世界坐标的四元数约定，首帧估计重力并在静止时后台微调，经过阈值、速度衰减、静止速度归零和二次积分，得到短时相对位移。传感器噪声、安装方向、磁场和融合算法都会影响结果。它会漂移，不能用于准确定位或测距。演示用预设的三维位置，实测精度需要接线后验证。

## 采样率和完整性

从 1.2.1 起，采集时由 ESP32 自动处理 IMU 故障。USB 和蓝牙保持订阅，网页保留当前录制。数据恢复后继续写入同一组，缺失的时隙保留序号缺口，不补零或复用旧帧。

- 四元数或欧拉角校验失败只丢弃当帧。连续一两次 I²C 读取失败也只丢帧，下个时隙继续读。
- 连续三次 I²C 读取失败，ESP32 在下一个采样时隙重置控制器，释放 SDA、SCL，重建 I²C 总线并重新挂载 IMU。模块仍无应答时每秒探测一次，总线恢复失败时也会自动重试。
- 模块应答并通过版本、姿态校验后，重新设置六轴模式，等待 1 秒再采样。两次配置写入至少相隔 5 秒。整个过程无需重启 ESP32 或手动发送 `RECOVER`。目前接线无法单独给 IMU 断电重启。

USB 命令 `DIAG` 中的 `auto` 是本次开机以来自动重建总线的尝试次数。网页在手动停止、达到帧数上限或实际传输连接断开时保存记录。

采样任务按设备时钟定时，记录发起一组 I²C 读取时的微秒时间。一次读取涉及多个寄存器，时间戳不能保证每个轴在同一微秒更新。USB 和独立的 BLE 发送任务分别从同一个 128 帧环形缓冲区读取，慢端只覆盖自己的最旧未读帧。100 Hz 时可储存约 1.28 秒。OTA 期间暂停采集并清空待发送帧。

| 页面阶段 | 目标频率 | 进入下一阶段的条件 |
|---|---|---|
| 基准采集 `base` | 50 Hz | 连续 100 帧有效，每次读取不超过 9 ms，无跳过时隙，帧间隔在 15–25 ms 内 |
| 验证中 `trial` | 100 Hz | 每 300 个时隙最多容许 3 个无效读数，每次读取不超过 9 ms，无跳过时隙，帧间隔在 7.5–12.5 ms 内。整段时长偏差不超过 2%，相邻加速度和角速度六个原始值全部相同的比例不超过 5% |
| 验证通过 `pass` | 100 Hz | 每 300 个时隙继续检查，试采或复查失败均回退 |
| 已回退 `fallback` | 50 Hz | 停止记录后用 USB 发送 `RECOVER` 或重启，重新从基准开始 |

上述阈值是固件的保守判断。静止时量化也可能产生相同读数。网页「九轴数据」旁的频率根据收到的帧数与设备时间估算，展开采集统计可查看目标频率、阶段和错误。两者都不能单独证明 IMU 内部每秒更新了 100 次，也不保证蓝牙链路无损。

序号随采样时隙递增，包括读取失败、等待重试和错过的时隙。网页与命令行检查 CRC、序号回绕、缺序、重复、乱序和时间间隙。缺序与时间缺口可能重叠，不能直接相加。缺序或时间缺口处保留位置，不跨缺口积分。间隔超过 100 ms 才清空速度。网页区分本次连接或录制的接收统计和设备开机累计值。

## 命令行采集

关闭网页的 USB 连接，在 studio/ 中用装有 pyserial 的 Python 和 Node.js 24 运行 `python tools/capture.py --seconds 60`。选取多个设备之一时附加 `--port`。采集从首帧有效数据开始计时。原始帧、CSV、JSON、统计和独立回放页保存在 `recordings/`。导出失败后可用 `node tools/export_capture.js recordings/采集目录名` 重新生成。

在 `summary.json` 查看各频率段的实收速率 `rateSegments`、重复读数比例和时间间隔分布。`deviceSinceBoot` 是最近一次开机累计快照，`deviceWindow` 是首尾两次设备统计之间的增量，其时间范围可能短于整段记录。

原生 USB 命令 `DIAG` 返回 SDA、SCL 电平、最近一次采集阶段和错误码。采集中返回最近一次采集的寄存器缓存（`cached=1`），避免额外占用总线。模块异常或缺失时执行地址探测。空闲时两条线应为高。`probe=263` 表示总线超时，请先断电检查引脚、供电、共地和上拉。`probe=261` 表示没有收到该地址的应答。命令行等待首帧超时且设备报告异常或缺失时会自动尝试诊断。

从 1.0.3 开始，停止记录后可以通过 USB 发送 `RECOVER`。固件会重置 I²C 控制器，将 SDA 与 SCL 暂时设为上拉输入，每条线测量 16 次，随后恢复 I²C 并继续探测。返回的 `err=0` 只代表控制器重新初始化成功。若某条线的高电平计数为 `0/16`，请先断电拔掉模块，再单独给开发板上电复查。空载恢复高电平时重点检查模块端的线序和供电，空载仍为低电平时检查板上接线及其他外设占用。命令不会修改传感器校准数据。

## 首次安装

用数据线连接开发板的 [原生 USB Serial/JTAG 口](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-guides/usb-serial-jtag-console.html)。先在网页断开 USB 连接并关闭其他串口程序。运行 **firmware/首次安装.cmd** 后将直接开始安装。这个步骤会替换原固件、写入分区表并重置 NVS 和蓝牙升级密钥。脚本通过 esptool 自动进入下载模式，写完自动复位。正常情况下无需按 RST。若原固件关闭了原生 USB 或硬件未引出此口，自动下载可能不可用。

安装器核对芯片型号、保护状态和 Flash 容量后直接写入，默认不备份。如果需要保留原固件，执行 `首次安装.cmd --backup`，整片 Flash 将保存到 `%LOCALAPPDATA%\MotionLab\backups`。备份可能包含旧配置和密钥，请保密。多块板同时连接时可用 `--port` 指定端口。脚本优先使用 ESP-IDF 5.5 环境，其他环境需在 Python 3.11 中安装 esptool 4.x 和 pyserial。

## 以后升级

每次 OTA 前按 [发布流程](AGENTS.md) 推送并核对 GitHub 上的 main 和版本标签。v1.1.3 及更早的 motionlab 设备先安装 v1.1.4 过渡镜像 firmware/release/motionlab-bridge.bin，重连核对版本后再安装 v1.2.1 的 leanclub_lab.bin。过渡镜像可由 Git 标签 v1.1.4 的 motionlab.bin 构建后改名获得。已迁移设备直接使用 leanclub_lab.bin。

- **有线优先**。在网页 USB 连接后打开「固件升级」，选择 `firmware/release/leanclub_lab.bin`，点击「开始升级」。也可以先断开网页串口，再双击 **firmware/有线升级.cmd** 或将新的应用 bin 拖放到这个脚本上。
- **蓝牙升级**。第一次先 USB 连接，在「固件升级」中「用 USB 读取密钥」。需要跨会话使用时可复制后妥善保存。关掉对话框，断开 USB，保持板子供电，切换为蓝牙。再次打开升级页面，使用同一页保留的密钥或粘贴已保存的 64 位十六进制密钥，选择应用 bin。普通蓝牙数据采集无需密钥。密钥不写入网页存储。
- 升级时保持供电和连接。固件只接受 ESP32-S3 的同项目应用镜像，过渡版额外允许迁移至 leanclub_lab。成功后板子自动重启，重新连接并在升级窗口核对版本与当前分区。如中途取消、断线或失败，保留当前启动分区。USB 串口仅关闭而物理连接仍在时，旧会话最多 30 秒后清理。
- [乐鑫 ESP-IDF 的 OTA 接口](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32s3/api-reference/system/ota.html) 负责写入非运行分区、镜像校验和启动分区切换。两个应用分区各 1984 KiB，启用回滚。新镜像首次启动检查 USB、NVS 密钥、蓝牙初始化和 I²C 总线初始化，允许 IMU 缺席。升级只替换应用，分区表和引导程序变更需要重新安装。
- USB 为受信任的本地接口。BLE 用一次性挑战和 HMAC-SHA256 校验升级授权，两条链路都校验镜像 SHA-256。遥测没有配对加密。此开发配置未启用 Secure Boot 或 Flash 加密，不能取代生产固件签名。

## 蓝牙重复请求与恢复

从 1.1.3 开始，广播按协议栈同步状态、当前连接和实际广播状态启动。连接中不会再次启动广播。真实断开后恢复广播，失败时指数退避。通过 `idf.py menuconfig` 中的 LeanClub Lab BLE 调整首次退避、最大退避和通知拥塞等待预算，默认分别为 200 ms、5 s、4 ms。通知拥塞只影响当前消息，采样任务继续工作。

- 首次 `INFO` 默认订阅旧版。重复查询保持已协商的协议。重复 `STREAM 2` 不重置读指针，重复 `STOP` 保持停止。网页同一连接对象的重复打开请求共享一个连接过程。
- 网页按设备上报的 ATT 有效载荷拆分写入，按 `BLOCK` 上限切分固件。仅 BLE 应答带有 `IDEM1` 时允许确认超时后重发指定整行命令。默认完整发送后等 3 秒，最多重发 2 次，可通过 DeviceLink 构造选项 `ackMs`、`retries` 调整。普通采样帧不重传。
- 同一有效期内重复 `CHALLENGE` 返回同一未使用的挑战，认证尝试后失效。当前连接重复提交同一已认证的 `BEGIN` 会返回现有偏移。升级逐块等待确认，仅可重发最近一块完全相同的 `DATA`，设备只回 ACK，不重复写入、计算哈希或延长会话。同一旧偏移内容冲突或偏移超前会被拒绝。
- `END` 成功后会重启，网页不自动重发，重新连接后通过版本和分区确认结果。蓝牙断开、取消或升级超时会清除升级状态，跨连接需要重新认证并从头升级。

## USB 与 BLE 协议

两条链路共用换行分隔的 ASCII 命令，各自独立协商。发送 `INFO` 后默认收到兼容旧版的 `M ` 行。若应答包含 `V2`，发送 `STREAM 2` 并等待 `OK 2` 后接收 `M2 ` 行。两者的数据部分均为标准 Base64，整数使用小端序。发送 `STOP` 停止本链路订阅。

| 数据帧 | 解码后长度 | 字段顺序 |
|---|---|---|
| `M` | 38 字节 | uint32 毫秒、uint16 序号、32 字节读数 |
| `M2` | 48 字节 | uint64 开机微秒、uint32 序号、uint16 目标 Hz、32 字节读数、uint16 CRC |

读数为 16 个有符号 int16，依次为九轴原始值、Q14 四元数 WXYZ 和百分之一度的欧拉角。CRC-16/CCITT-FALSE 覆盖前 46 字节，多项式 `0x1021`，初值 `0xFFFF`，无反射，末尾不异或。CSV 中 `t_ms` 是相对录制起点的毫秒时间，`t_us` 保留设备开机时间。

V2 每秒发送 `S` 状态及 `T` 统计。也可发送 `STATS` 查询。除当前 `hz`、`mode`、`health` 外，`ok/fail/idle/skip` 分别统计成功读数、失败尝试、等待初始化或重试的时隙、调度错过的时隙。`overflow` 汇总两端覆盖，`usb/ble` 统计各自向驱动提交采样帧失败的次数，`repeat` 统计相邻六轴原始值完全相同的次数。`cost_us/peak_us` 记录最近和最长一次采集尝试耗时，包含探测超时。

## 工程与复测

- `firmware/main/sensor.c` 负责 I²C。用 `idf.py menuconfig` 的 LeanClub Lab sensor 菜单修改 SDA、SCL。默认配置见 `sdkconfig.defaults`。
- `firmware/main/main.c` 处理 USB、命令和 BLE 发送。`acquisition.c` 连接采样任务、定时器和独立读指针。`telemetry.c` 实现采样率判断、缓存、编码及 CRC。BLE 外设见 `link_ble.c`，升级逻辑见 `update.c`。
- 在 ESP-IDF v5.5.4 终端进入 `firmware` 后执行 `idf.py build`。项目已指定目标 esp32s3。升级前在 CMakeLists.txt 修改 PROJECT_VER，便于检查版本。在 firmware/ 执行 python tools/package.py 更新 release/。安装工具优先读取 build/，其次读取 release/。
- 在 firmware/ 运行 python -B tools/test_device.py。装有 GCC 时再运行 tests/ 下的 test_sensor.py、test_telemetry.py 和 test_update.py。
- 在 studio/ 执行 python tools/package.py 生成 LeanClub-Lite.html。运行 node --test tests/protocol.test.js 和 python -B tests/test_capture.py 测试协议和采集导出。安装 Chrome 及 Playwright 后可运行 python tests/viewer.py 测试交互。
- 已在 ESP32-S3 上通过原生 USB 从 1.0.1 依次升级至 1.0.2、1.0.3、1.1.0、1.1.1，自动重启后读回各版本。已实测 USB 与 BLE 同时订阅 V2 状态，开始 OTA 后暂停、取消后恢复。完整 BLE OTA 和异常回滚的覆盖来自离线测试。
- 1.1.1 接线实测中，GPIO16 和 GPIO17 释放后各有 16/16 次高电平，IMU 地址应答正常。一次 20 秒 USB 采集收到 954 帧，100 Hz 试采后回退到 50 Hz，出现一次时间缺口。该段磁场三轴均为零，不能据此确认九轴读数正常。另一次 USB、BLE 并发测试中，590 个共有序号的帧内容完全一致，期间两次出现四元数校验失败（`stage=quat`），随后恢复。实测结果仅描述本次硬件与接线。
