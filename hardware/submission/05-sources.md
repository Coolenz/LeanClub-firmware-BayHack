# 来源、授权与开发记录

## 设计依据

| 资料 | 来源与使用范围 | 授权状态 |
|---|---|---|
| Wrist I 原理图、PCB、布局和接线 | MotionLab 项目 `hardware/wrist15`，基线 c423195。嘉立创 EDA 专业版 4.1.128 | 项目设计，仓库公开许可待团队确定 |
| 器件符号、封装与器件编号 | 嘉立创 EDA 器件库，逐项编号见 [parts.csv](02-circuit/parts.csv) | 工程内含库资源，需按平台和权利人条款核对再分发范围 |
| 元件接口与参考电路 | [Nordic nRF52 布局指南](https://devzone.nordicsemi.com/guides/hardware-design-test-and-measuring/b/nrf5x/posts/general-pcb-design-guidelines-for-nrf52-series)、[nPM1100 参考设计](https://docs.nordicsemi.com/r/bundle/ps_npm1100/page/chapters/hw_layout/ref_circuitry/doc/frontpage.html)、[ST LSM6DSOX 数据手册](https://www.st.com/resource/en/datasheet/lsm6dsox.pdf) | 仅引出处，未附原厂手册全文 |
| 采集原型 | 亚博 IMU 模块及其 I²C 示例，ESP32-S3、ESP-IDF。接线和寄存器依据项目 README、固件配置与 sensor.c | 外购模块，驱动参考[亚博资料](https://www.yahboom.net/study/IMU_Sensor/16751)。代码许可随源仓库核对 |
| 编织手环 STL 和渲染图 | 团队 Gitee 仓库 Belle1Yip/bay-hack，d14bb41 的 4 mm 打印包 | 原包含加工说明，未见独立的公开许可文本。需由团队确认设计者署名、改编和再分发权 |
| USB-C 盒 | MotionLab 自带 FreeCAD 工程与生成脚本，740e605 | 归属和公开许可由团队确认 |

AI 辅助使用了 OpenAI Codex 和 EDA Agent Connector，参与电路与布局调整、布线、检查记录整理、接线图与提交资料生成。设计检查与网格尺寸复核不能替代实物验证。未在本资料中分发训练数据、模型权重、设备密钥或个人采集记录。

## 可追溯的开发节点

| MotionLab 提交 | 改动 |
|---|---|
| 740e605 | USB-C 卡扣盒细化 |
| 47e0e65 | ESP32-S3 原型固件 v1.2.4 |
| 50d5f0b | 使用独立 nRF52832 与晶振、射频网络 |
| 74741dd | 集成 nPM1100 |
| 0c89398 | 精简到三颗芯片，完成背面电池触点 |
| c423195 | 顶层蛇形天线及 π 型匹配网络 |

保留源仓库提交历史。现场新增工作与既有工作的分界需结合赛事正式时间和团队记录确认。提交人应在仓库根目录补充适用的 LICENSE、第三方清单及授权范围。此说明只列来源，不授予新的许可。
