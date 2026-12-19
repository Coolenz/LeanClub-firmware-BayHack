# MotionLab Wrist A · 原理图与布局评审稿

在嘉立创专业版 4.1.128 导出 Wrist-A.epro2。P1.svg 为原理图，layout.svg 按回读包围框与焊盘生成，底视图左右镜像，电池为建议预留。parts.csv 采用顶视左下原点、毫米和封装锚点，1 顶面、2 底面，网络列按引脚号排列，- 表示 NC。此版未布线，禁止直接投板或充电测试。

## 结构和供电

- 四层，15 × 30 mm，R1.5 mm。板厚待定。顶端 y ≥ 26.9 mm 设置多层禁布线、填充、铺铜和内电层区域，仍需按 [Raytac 手册](https://device.report/m/15252341f0af9458077c31c19f232d21b9af75589ae7ea908d28808f6db8b620) 复核地平面边界、外壳、腕部负载和天线效率。
- 底面预留 x 1.5–13.5、y 6.5–23.5 mm，拟装带保护的 4.2 V 满充单节软包，含保护板及封边需适配 12 × 17 mm。尚无实物选型，厚度、膨胀、引线绕边空间和续航均未验证。电池线接顶面 TP3 正、TP4 负。
- 底部 TP1、TP2 顶视坐标 (5,2.2)、(10,2.2) mm，分别为稳压 5 V 输入及地。全部 TP 仅借 5015 单焊盘封装，禁止贴装，出生产 BOM 和钢网前排除，触点需确认表面处理。TP5 至 TP8 分别接 SWCLK、SWDIO、目标电压参考和地。
- [MCP73831](https://cdn.sparkfun.com/assets/5/b/0/3/1/MCP73831_Datasheet.pdf) 配 62 kΩ，标称约 16 mA。无独立负载分配、温度检测和输入反接保护，需核实电芯充电规格、系统负载对终止的影响、触点 ESD 和底座防反。未验证前勿接真实电池充电。[TPS7A02](https://www.ti.com/lit/ds/symlink/tps7a02.pdf) 常开输出 2.8 V，需复核电容直流偏压和欠压关断。

## 固件接口

MDBT42V-512KV2 内含 nRF52832，暂按内部 LDO、低频 RC 工作，外部 DCC/DEC4 不接，禁用 DC/DC。SPI 的 CS、SCK、MOSI、MISO 分别接 P0.20、16、15、14，P0.12 接 [LSM6DSOX](https://www.st.com/resource/en/datasheet/lsm6dsox.pdf) INT1，可用 FIFO 和运动唤醒。P0.25、11 接 [MP34DT06J](https://www.st.com/resource/en/datasheet/mp34dt06j.pdf) 时钟和数据，待机停钟，顶面需留声孔。需移植 BLE、升级和六轴姿态融合，无法直接复用原九轴模块寄存器或 ESP32 镜像。

## 验证范围

保存重载后 SCH 原生检查 0 错误、53 条 ONENETNAME 警告，待复核。69 个已连引脚及 19 个 NC 逐脚检查，PCB 24 个封装共 91 个焊盘，含麦克风 4 个同号地焊盘。两轮回读同面器件和位号矩形无交叠。原生 PCB DRC 失败，14 网共 72 条 ConnectError。尚需布线、回流和去耦检查、阻焊钢网、制造规则、整机射频和电源验证。导出包通过 ZIP 完整性检查，未试导入。
