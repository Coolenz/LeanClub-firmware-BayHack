# 单次动作与相对位移

## 桌面入口

在 studio 下启动 start-wrist.cmd，进入「动作分析」看实测回放。每组默认按本组后段像素误差选择视图，分动作解算的中位数不高于 T0、P90 不超过 T0 的 105% 时优先显示分动作解算，其余默认 T0。两套位移都保留。切换视图不改计数或分段。此显示规则使用本组数据，不能把所选视图的误差当作样本外成绩。

「3D 体验」打开 http://127.0.0.1:8766/bay-hack/simulation/fusion_showcase/ 。三维人偶、参考评分和动作场景使用模拟资源，独立于实测分析。传感器实验台可单独处理 M2 文本或合成输入，角速度过阈数不能当作完整动作数。真实设备从采集页连接。实时计数和固件保持原有实现。

3D 服务使用与 MotionLab 同级的 bay-hack 目录中的 simulation/studio、simulation/viewer 和 model_studio。启动脚本检测演示资源后启动本地只读服务。也可运行 `node tools/showcase.js <bay-hack目录>` 指定资源，不需要开放工作目录。采集服务独立使用 8767 端口。未安装三维资源时仍可单独运行 `node tools/wrist.js`。

## 离线接口

调用 `dispatch.solve(exercise, t, acc, gyr, R, lin)` 返回三轴位置估计、事件样本下标和边界下标。t 为递增秒数，acc 为机体系 g，gyr 为度每秒，R 为机体至世界的旋转矩阵，lin 为世界系去重力加速度，单位 m/s²，Z 向上。输入应为连续、近似均匀采样。间隔超过 100 ms 分开解算。原始 GX 不用于估计，设备姿态本身仍可能受故障影响。

用相邻边界 [a,b) 中包含计次事件的区间显示动作，显示位置为 p[i]−p[a]，单位米。不跨段连线，不把回程拉回原点。峰距、起终点偏差均为相对估计。高通正则化有助于控制积分漂移，也会削弱真实的缓慢位移。短记录、截断动作或静止不足会导致漏计和误计。

- 哑铃侧平举用重力方向分次，检查姿态尖跳和竖直行程。二头弯举结合屈伸、回程和节奏判断起始残段。
- 俯身划船先找握姿周期，再检查实际位移。哑铃推肩结合竖直峰值和顶部姿态，减少把放下器械算入动作的情况。
- 引体向上按大臂绑环评估，保留 Y 字侧平举的独立入口。器械卧推为坐姿推胸，不能直接推广到自由重量卧推。推胸按姿态创新与回程偏移选择倾角补偿方式，主成分只用于确定计次时刻，不替换 XYZ 路径。

## 重建配对回放

本机保管视频、原始记录、校正表及清单。已有映射的记录可用 `python -B tools/motion_candidates/rebuild.py <manifest.json> <输出目录>` 重新生成 lab.js 和 scores.csv，原视频映射 videos.json 不变。首次安装带相对 MP4 路径的实验包使用 `python -B tools/motion_candidates/install.py <实验输出目录>`。只使用可信本机文件，不把实测数据提交到仓库。

清单含 clips 数组及可选 corrections CSV 路径，文件路径相对清单。每项包含下列信息。

- meta 继承本地回放记录的 id、exercise、group、name、src、anchor、sync、dev、label、O2、warning 等描述字段。
- imu 指向包含 t、acc、gyr、R、lin、baseline 的 NPZ，baseline 是 T0 位移。screen 指向 30 fps 逐帧 NPZ，含 sync（对应 IMU 秒）、sh（肩点或相机位移）、xy（相对锚点）、cf（置信度）。
- stable_from 指定相机稳定的首帧。score 设为 false 可排除配对待核的组。projection 设为 false 会同时关闭投影。
- corrections 表需要 video、frame、accepted、x、y、ref_x、ref_y。frame 从 0 开始，坐标为原画面像素。被拒绝的帧留空。清单设置 contours 为 true 且提供 mask 相对路径时，需要 OpenCV 将以锚点为中心的二值蒙版转换为可选轮廓。该轮廓仅描述局部跟踪特征。每帧最后一列标记 1 为复核保留，−1 为缺失，0 为未改动。

按每次首个可用点对齐，用前两次满足覆盖要求的动作分别拟合等比例正交投影，后续共同可用帧比较像素误差。视觉观测不进入传感器解算。视频锚点与佩戴点的距离、遮挡、时差和相机视角均影响对照，不能由像素误差推断绝对三维精度。用于诊断和调参的记录不能作为独立盲测。

在 studio 下运行 `python -B tools/motion_candidates/test_motion.py`、`python -B tests/test_motion_candidates.py` 和 `python -B tests/test_rebuild.py` 做合成检查。启动服务并准备本机记录后，运行 `python -B tests/showcase_viewer.py` 和 `python -B tests/motion_replay_viewer.py` 做桌面浏览器回归。
