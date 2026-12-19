# MotionLab Wrist C · 原理图与布局评审稿

在嘉立创专业版 4.1.128 导出 Wrist-C.epro2。P1.svg 为原理图，layout.svg 按回读包围框与焊盘生成，底视图左右镜像，电池为建议预留。parts.csv 采用顶视左下原点、毫米和封装锚点，1 顶面、2 底面，网络列按引脚号排列，- 表示 NC。此版未布线，禁止直接投板或充电测试。

## 结构和供电

- 四层，15 × 30 mm，R1.5 mm。板厚待定。右上角 x ≥ 9.75、y ≥ 22.8 mm 已设多层禁铺铜和禁内电层区域。布线时须保留天线净空，单独设计馈线和回流。
- 底层已锁定 13 × 18 mm 器件禁放区（x 1–14、y 4–22 mm），与天线禁铺区纵向相隔 0.8 mm。候选电池外形投影为 x 1.5–13.5、y 4.5–21.5 mm，四边各留 0.5 mm，拟装带保护的 4.2 V 满充单节软包，含保护板及封边需适配 12 × 17 mm。尚无实物选型，厚度、膨胀、引线绕边空间和续航均未验证。电池线接顶面 TP3 正、TP4 负。
- 底部 TP1、TP2 顶视坐标 (5,2.2)、(10,2.2) mm，分别为稳压 5 V 输入及地。全部 TP 仅借 5015 单焊盘封装，禁止贴装，出生产 BOM 和钢网前排除，触点需确认表面处理。已删除 TP5 至 TP8。芯片 SWDCLK、SWDIO 未引出，须贴片前预烧录含 BLE 升级功能的固件，并验证升级及失败恢复流程。
- [MCP73831](https://cdn.sparkfun.com/assets/5/b/0/3/1/MCP73831_Datasheet.pdf) 配 62 kΩ，标称约 16 mA。无独立负载分配、温度检测和输入反接保护，需核实电芯充电规格、系统负载对终止的影响、触点 ESD 和底座防反。未验证前勿接真实电池充电。[TPS7A02](https://www.ti.com/lit/ds/symlink/tps7a02.pdf) 常开输出 2.8 V，需复核电容直流偏压和欠压关断。

## IMU 布局

U2 中心位于 (8.75, 12.85) mm。C7、C8 均为 100 nF，分别靠近 VDDIO（5 脚）和 VDD（8 脚）。R2 为 10 kΩ 片选上拉。未布线，需保证去耦回路短且避免机械应力传递。底面除两个充电触点外无贴装器件。器件禁放区不限制走线及过孔，装配前仍需检查绝缘、表面平整度及电池引线避让。

## 固件接口

U1 为直接贴装的 NRF52832-QFAA-R（QFN48，6 × 6 mm），暂按内部 LDO、低频 RC 工作，外部 DCC/DEC4 不接，禁用 DC/DC。SPI 的 CS、SCK、MOSI、MISO 分别接 P0.20、16、15、14，P0.12 接 [LSM6DSOX](https://www.st.com/resource/en/datasheet/lsm6dsox.pdf) INT1，可用 FIFO 和运动唤醒。P0.25、11 接 [MP34DT06J](https://www.st.com/resource/en/datasheet/mp34dt06j.pdf) 时钟和数据，待机停钟，顶面需留声孔。需移植 BLE、升级和六轴姿态融合，无法直接复用原九轴模块寄存器或 ESP32 镜像。

## 时钟和射频

按 [Nordic QFAA 内部 LDO 参考设计](https://docs.nordicsemi.com/r/bundle/ps_nrf52832/page/ref_circuitry.html) 连接。Y1 为 32 MHz、CL 8 pF，C16/C17 各 12 pF，需结合寄生电容校验频偏。RF 端 C14 对地 0.8 pF，L1 串联 3.9 nH。按 [Johanson 参考板](https://www.johansontechnology.com/docs/3822/2450AT14A0100001T-rev2.0.pdf) 暂定 L2 对地 1.5 nH、C15 串联 8.2 pF。布线前核对实际叠层、50 Ω 线宽、天线末端铜形及净空。整机含电池和外壳实测调谐后方能确定匹配值。

## 验证范围

保存重载后原理图原生检查 0 错误、35 条 ONENETNAME 警告待复核。逐脚核对 95 个已连引脚，PCB 32 个封装、133 个焊盘。两轮回读同面器件和位号矩形无交叠。原生 PCB DRC 失败，20 网共 99 条 ConnectError。尚需完成布线、阻焊钢网、制造检查和硬件测试。导出包通过 ZIP 完整性检查，未试导入。
