# 来源、授权与开发记录

## 设计依据

| 资料 | 来源与使用范围 | 授权状态 |
|---|---|---|
| Wrist I 原理图、PCB、布局和接线 | MotionLab 项目 `hardware/wrist15`，基线 c423195。嘉立创 EDA 专业版 4.1.128 | 项目设计，仓库公开许可待团队确定 |
| 器件符号、封装与器件编号 | 嘉立创 EDA 器件库，逐项编号见 [parts.csv](02-circuit/parts.csv) | 工程内含库资源，需按平台和权利人条款核对再分发范围 |
| 元件接口与参考电路 | [Nordic nRF52 布局指南](https://devzone.nordicsemi.com/guides/hardware-design-test-and-measuring/b/nrf5x/posts/general-pcb-design-guidelines-for-nrf52-series)、[nPM1100 参考设计](https://docs.nordicsemi.com/r/bundle/ps_npm1100/page/chapters/hw_layout/ref_circuitry/doc/frontpage.html)、[ST LSM6DSOX 数据手册](https://www.st.com/resource/en/datasheet/lsm6dsox.pdf) | 仅引出处，未附原厂手册全文 |
| 采集原型 | 亚博 IMU 模块及其 I²C 示例，ESP32-S3、ESP-IDF。接线和寄存器依据项目 README、固件配置与 sensor.c | 外购模块，驱动参考[亚博资料](https://www.yahboom.net/study/IMU_Sensor/16751)。代码许可随源仓库核对 |
| 编织手环 STL 和渲染图 | 团队提供的 2026-12-20 整体放大 1.5 倍打印包，含分件、合体模型、三张参考图和加工说明。早期 4 mm 版见 Gitee 提交 d14bb41 | 原包未附独立许可文本，设计者署名和再分发许可待确认 |
| USB-C 盒 | MotionLab 自带 FreeCAD 工程与生成脚本，740e605 | 归属和公开许可由团队确认 |

Wrist I 三维示意依据嘉立创 PCB1 导出的几何数据和 BOM，以 Three.js 渲染。芯片名称用于标识器件，封装细节与高度作了简化。图中未安装电池和磁铁。

项目使用了 OpenAI Codex 和 EDA Agent Connector，参与电路与布局调整、布线、检查记录整理、接线图与提交资料生成。设计检查与网格尺寸复核不能替代实物验证。未在本资料中分发训练数据、模型权重、设备密钥或个人采集记录。

## 可追溯的开发节点

| MotionLab 提交 | 改动 |
|---|---|
| 740e605 | USB-C 卡扣盒细化 |
| 47e0e65 | ESP32-S3 原型固件 v1.2.4 |
| 50d5f0b | 使用独立 nRF52832 与晶振、射频网络 |
| 74741dd | 集成 nPM1100 |
| 0c89398 | 精简到三颗芯片，完成背面电池触点 |
| c423195 | 顶层蛇形天线及 π 型匹配网络 |

表中版本号可在 MotionLab 代码仓库逐项追溯。既有工作和比赛期间新增工作的时间归属以提交历史及活动时间为准。资料引用不改变原权利归属。
