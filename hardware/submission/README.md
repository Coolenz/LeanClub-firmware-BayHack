# LeanClub Lab ｜ 从腕部运动到逐次训练复盘

一组力量训练做了几次？最后几次的动作幅度有没有变小？LeanClub Lab 记录手腕的加速度和旋转，训练时显示计数，结束后按次回放，让训练者对照每次动作的节奏和相对幅度。

**[阅读五页硬件说明](hardware-review.pdf)　·　[打开交互图文版](index.html)**

![Wrist I 正反面三维示意。依据嘉立创工程布局绘制，器件外形已简化。](03-pcb/board.png)

## 两个阶段，各自回答一个问题

| 评审问题 | 项目进展 | 可核查的材料 |
|---|---|---|
| 腕部信号能否采集、传输并回放？ | ESP32-S3 与亚博 IMU 原型已完成采集和传输测试，软件支持实时计次与逐次回放 | [原型验证记录与演示路径](06-demo.md) · [接线图](02-circuit/wiring.svg) |
| 如何把采集硬件缩小到手环中？ | Wrist I 在 15 × 30 mm 四层板上集成蓝牙主控、六轴 IMU 和电源管理。设计检查已完成，待打样验证 | [硬件设计](01-design.md) · [布局标注](03-pcb/guide.svg) · [结构与装配](04-mechanical/README.md) |

## 佩戴结构与打印模型

![编织手环外观三视图](04-mechanical/wristband-three-views.jpg)

[查看装配图和 8 个分件 STL](04-mechanical/README.md) · 1.5 倍展示样件，黑白各一套。模型已放大，按 100% 打印。合体模型仅供核验。

![编织手环装配参考](04-mechanical/wristband-1.5x/仅装配核验_勿打印/预览参考图/02_合体装配参考.png)

## 工程文件

- 电路与接口　[原理图](02-circuit/P1.svg) · [逐脚连接图](02-circuit/connections.svg) · [引脚表](02-circuit/wiring.md)
- 元器件　[汇总 BOM](02-circuit/BOM.csv) · [逐位号坐标和网络](02-circuit/parts.csv)
- PCB　[嘉立创源工程](03-pcb/Wrist-I.epro2) · [正反面布局](03-pcb/layout.svg) · [四层走线](03-pcb/copper.svg)
- 开发记录　[来源、授权状态与版本](05-sources.md)

源工程包含 P1 和 PCB1，导出环境为嘉立创 EDA 专业版 4.1.128。三维图依据工程中的坐标、焊盘和走线绘制，封装与板厚为示意。现有测试数据来自 ESP32-S3 原型，Wrist I 尚未完成固件移植与整机测试。
