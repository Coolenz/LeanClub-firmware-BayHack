# LeanClub Lab 本机数据接口

在 studio 目录运行 `start-lab.cmd`，自动选择唯一的原生 ESP32 USB 串口。多块板时使用 `start-lab.cmd --port COMx`，将 COMx 换成实际端口。需要 Node.js 24、装有 pyserial 的 Python 和 V2 协议固件。环境变量 LAB_PYTHON 指定 Python 可执行文件，LAB_PORT 指定监听端口。Ctrl+C 停止服务并释放串口。串口被占用时服务等待，每两秒重试。

[Lab 工作台](http://127.0.0.1:8765/) 和 AI 读取同一个服务，浏览器可以不开。服务只绑定 IPv4 回环地址，拒绝跨站网页访问。没有登录鉴权，同一台机器上的本地进程都可以读取。仅允许 GET，无 OTA、写串口或控制电脑的接口。USB 升级、BLE 直连仍用原来的离线 HTML，先退出该服务释放串口。

- [状态](http://127.0.0.1:8765/api/status) 用 `connected` 表示 USB 已完成握手，用 `sensor` 表示 IMU 状态。只有收到有效数据且距末帧不足 1.5 秒、期间没有异常状态时，`online` 才为 true。`ageMs` 是最后一个有效帧的接收年龄。握手快照 `info.state` 只记录初始状态。
- [最近 500 帧](http://127.0.0.1:8765/api/frames?limit=500) 返回原始帧解码值和实时解算结果。limit 为 1 到 5000。内存环形缓冲保留 30000 帧，50 Hz 约 10 分钟，100 Hz 约 5 分钟。服务不自动写盘。
- 连续采集时每次用上一响应的 next 和 session 请求 /api/frames?after=上一页next&session=会话号&limit=500。每个客户端独立读取，不会抢走其他客户端的数据。

## IMU 恢复时的行为

- USB 握手完成后，IMU 报错、丢包、CRC 错误和长时间无采样都不会触发串口重开。I²C 和 IMU 由 ESP32 自行恢复。工作台保留当前录制，等待下一个有效帧，不插入占位样本。
- `connected=true` 且 `online=false` 时仍可按游标读完尚未取回的有效帧，不能把历史帧当成实时数据。短暂的 HTTP 故障保留游标重试。超过缓存时 `overrun=true`，该客户端返回的第一帧标记 `quality.gap` 和 `quality.cut`，录制继续，显示时不跨越缺口连线。
- 服务明确报告 USB 断开（`connected=false`）或会话重置（`reset=true`）时，工作台才结束原连接的录制并保存已有数据。重新接入后使用新会话，避免把两次开机的时间轴混在一起。

每帧 id 是接口游标，seq 是设备序号，us 是设备微秒时钟，t 是会话相对毫秒，receivedMs 是主机接收时间。a 单位 g，g 单位 °/s，m 单位 µT。q 为设备四元数，r 为欧拉角，qFusion 为融合姿态。linearAcc 为世界坐标去重力滤波加速度（m/s²），velocity 为速度（m/s），p 为相对位置（m）。liteV 和 liteP 为轻量版同步估算。quality.still 表示静止判定，realigned 表示静止后重新校正倾斜，gap 表示采样间断。六轴模式磁场可能为零，位置没有绝对定位参考。
