# LeanClub Lab 轨迹重建与验证

[打开交互报告](recordings/research/LeanClub-Validation.html)　[工作台](LeanClub%20Lab.html)　[一组真实手腕卧推](recordings/research/BigThree100/watch-example.json)

报告可以切换 24 组真实手腕卧推和 124 组模拟盲测。去掉 V3 的勾选可以放大 V4 和模拟真值。时间图为速度起伏及轨迹变化的辅助观察，画面只抽样绘制，误差计算用全部有效采样。工作台导入示例文件后可旋转三维轨迹，切换算法后需要点击「重新解算」。

## 结果怎么读

下表单位为 cm。形状误差是同时间戳三维残差减去该段平均残差后的 RMSE，不缩放、不拉伸时间、不逐次旋转。每组模拟记录或每个光学窗口等权取中位数。起点对齐只减第一帧残差，对漂移和边缘误差更敏感。P90 对应样本误差分布的第 90 百分位。

| 评估集 | 样本 | V3 形状 | V4 形状 | V4 形状 P90 | V4 起点对齐 | V4 竖直形状 |
|---|---:|---:|---:|---:|---:|---:|
| 模拟留出集 | 124 组 | 30.55 | 5.85 | 11.98 | 16.61 | 4.76 |
| BROAD 32–36，开发用 | 103 段 | 22.64 | 9.76 | 14.70 | 15.98 | 1.11 |
| BROAD 新增连续平移、组合运动，冻结参数后 | 440 段 | 26.50 | 13.95 | 34.93 | 23.85 | 1.48 |

V3 实时估计仅使用过去和当前数据。V4 可读整段，包含未来信息。两套流程在修复、零偏和积分上都有区别，收益不能完全归于双向滤波。V4 在独立光学记录上的竖直行程绝对误差中位数为 1.69 cm，但三维起点对齐仍为 23.85 cm。该组最快的平移记录之一 16 号的形状误差中位数达 30.81 cm。不要用竖直结果代替完整三维精度。模拟盲测 Y 行程绝对误差中位数 2.16 cm，P90 为 8.87 cm，尚不能判定 1–2 cm 侧向动作差异。Z 行程误差中位数为 5.07 cm，P90 为 19.42 cm。合成 Y 是预设局部坐标系的一轴，未对 PCA 方向估计单独验收。

## 数据来源

- [BigThree100 官方数据浏览器](https://digital-media-lab.uni-bremen.de/BigThree100/) 与[项目说明](https://digital-media-lab.uni-bremen.de/BigThree100/about/)，Bastian Dänekas 等，不来梅大学。访问时官方目录有 389 条含 CSV 路径的卧推记录。按目录顺序从有记录的参与者中每四人取一人，取前 24 人，每人一组。共 159,070 帧，约 26.47 分钟。只下载公开 IMU CSV，未获取人物视频。原文件、来源及 SHA-256 在 recordings/research/BigThree100。按[设备重力和用户加速度相加的约定](https://developer.apple.com/documentation/coremotion/cmdevicemotion/useracceleration)转换为负和作为比力，按 rad/s 换算成度/秒，使用秒时间戳和 WXYZ。检查了旋转后重力及角速度量级。符号及单位映射仍需与外部位移参考进一步核实。经过手表处理的信号与亚博原始输出有差别。报告只检验连续解算、采样数和有限数值，不用两种输出彼此充当位置真值。未核实再分发许可，真实手表文件和本地回放报告不随模拟包分发。
- [BROAD 原论文](https://www.mdpi.com/2306-5729/6/7/72) 和[原始数据](https://github.com/dlaidig/broad/tree/main/data_hdf5)，Daniel Laidig、Marco Caruso、Andrea Cereatti、Thomas Seel，CC BY 4.0。开发记录取本机 32–36 号。参数冻结后使用所有未加干扰且无中途休息的平移和组合动作 10–12、15–16、19–23，下载校验后存于 recordings/research/Optical。它们与开发集同属 BROAD，不同于真实健身场景。预处理延用 IMU-Reference 的 50 Hz 重采样，六轴 VQF 作为无模块四元数时的代理。仅在评分环节用初始光学航向对齐一次，按标注运动区间取不重叠 4 秒块，跳过不完整窗口。未利用位置筛选闭合动作，不强制闭合。衍生评分为本地计算。
- [UCI WLE](https://doi.org/10.24432/C5WK63)，Eduardo Velloso 与 Wallace Ugulino，2013。[论文](https://www.collaborative-ai.org/publications/velloso13_ah.pdf)包含哑铃本体测点。目录标 39,242 条，官方 ZIP 实际为 4,024 行示例，含五种动作标签。文件在 recordings/research/WLE/uci273.zip。缺少可直接沿用的完整连续时间和单位证明，不参与位移拟合。
- 未获得同时包含杠铃固定 IMU 和同点同步三维位置的公开卧推数据。实机验收还需在相同测点同步采集光学参考，特别是缓慢平移和小幅侧向偏移。

## 模拟数据与拟合

MotionSet 的 744 组共 1,439,290 帧，含卧推、弯举、肩推、直上直下、水平往返、单程移动和静止。动作标称 2、3、4、6、8 秒，单程只执行往返中的一个方向。每个随机轨迹生成两个安装版本，倾角包含 0、45、90、127、180 度及随机航向。配对记录的噪声也不同，不能仅用配对差值衡量安装角度影响。按基础轨迹分区，496 组训练、124 组验证、124 组留出测试，留出测试含 241,692 帧。

轨迹由分段五次曲线和弧线构造，包含速度不对称、停顿、幅度变化和截断片段。通过位置二阶差分、姿态四元数求导、重力叠加与安装旋转得到传感器输入。加速度白噪声标准差为 0.7、1.8、4 mg，零偏标准差为 2、5、9 mg。角速度噪声分别为 0.06、0.16、0.32 °/s。另有比例误差、量化、姿态噪声、航向缓变、时间抖动、8,198 次漏采、1,592 次异常脉冲、12,826 次重复传感器值。均为设计的压力条件，未标定成特定批次传感器的实测概率模型。

- index.json 保存分组、种子、名义周期、安装角度、噪声和帧数。raw 中每份 gzip 解压后为 MotionLab-1 JSON，兼容字段 p 填零，导入后点重新解算。truth 单独保存逐帧数组 [微秒, X米, Y米, Z米, 故障码]，0 正常，1 脉冲，2 重复。漏帧从 seq 跳号判别。训练及复算均不输入位置、故障码、类别或周期。
- 使用训练集对 10 种水平频率、10 种竖直频率和两种速度边界策略组合评估。逐条代价为形状 RMSE 加 Y 和 Z 各自绝对行程误差的四分之一，总分为 65% 中位数和 35% P90 之和。各轴独立求解，组合时复用单轴结果。模拟最优为 0.18 / 0.085 Hz，7 秒内允许端点约束。综合 BROAD 开发集与慢速水平运动保留，采用 0.12 / 0.085 Hz。验证集用于检查噪声门限，留出集不参与选参。
- V4 修复孤立尖峰，再通过 Fusion 四元数恢复未被 V3 零速逻辑清零的线性加速度。按时间戳插值到约 100 Hz，超过 100 ms 分块。两端各约 0.55 秒稳定且整段不超过 7 秒时，对速度残差做线性校正，保留终点位移。其余采用前后向带限积分，包含边界衰减处理。整段低于噪声门限标为 belowNoise，短于 1 秒标为 insufficient，两者都不对该段作位移推断。恒速与静止可能不可区分。长时间缓慢移动、记录首尾、丢帧后的相对偏移均需谨慎解释。

## 复现命令

在 studio 目录执行。Node.js 24，Python 3.12。光学评测的 Python 依赖见 ../../IMU-Reference/requirements.txt。前两条只拉取公开数据，复现其余部分使用本地文件。重跑时将更新同名生成文件。

```powershell
python -B tools/bench_data.py
python -B tools/optical_data.py
node tools/watch_replay.js
node tools/simulate_imu.js
node tools/fit_trajectory.js train
node tools/select_filter.js
node tools/fit_trajectory.js validation
node tools/fit_trajectory.js test
python -B tools/optical_eval.py
python -B tools/optical_eval.py --test
node tools/trajectory_report.js
node --test tests/reconstruct.test.js tests/lean.test.js
python -B tools/lean_build.py
node tools/lean_solve.js recordings/research/BigThree100/watch-example.json output.json --offline
```
