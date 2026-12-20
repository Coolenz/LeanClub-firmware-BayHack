# 单次动作与相对位移

## 桌面入口

在 studio 下启动 start-wrist.cmd，进入「动作分析」看实测回放。每组默认按本组后段像素误差选择视图，分动作解算的中位数不高于 T0、P90 不超过 T0 的 105% 时优先显示分动作解算，其余默认 T0。两套位移都保留。切换视图不改计数或分段。此显示规则使用本组数据，不能把所选视图的误差当作样本外成绩。

## 手环训练

启动采集服务后点击「手环训练」，或打开 http://127.0.0.1:8767/train/ 。原来的 8766 书签会跳转到训练页。桌面端用 Node 24 启动，后处理需要 Python 3 和 NumPy，可通过 LAB_PYTHON 指定解释器。

- Windows 可点「连接 USB」使用本机串口服务，要求单个匹配设备、MotionLab V2 握手和有效原始帧。也可以用 Chrome / Edge 手动选择串口或连接蓝牙。同一时刻只用一个页面采集。
- 选择动作和实际佩戴位置。引体向上选左或右大臂，其他动作选左或右腕。手动「开始采集」，先静止约 2 秒，做完一组再静止约 2 秒，点「结束并保存」。只连接时预览姿态和波形，不写入训练组。
- 采集期间从有效 M2 帧更新 WristLive 次数和检出时刻。数据分批写入 studio/recordings/wrist/ 的分组目录，包括 frames.txt、raw.csv、meta.json 以及本地数据库索引。结束后重新读取 frames.txt 分动作复核，失败时可重新分析。断连组不作完整组复核。
- 在已保存的组中打开记录可按原始帧重算实时结果。波形标出实时检出时刻和当前动作区间。可逐次或整组连播、拖动时间轴、旋转、放大或切换到独立轨迹。连播仅播放已识别的各次动作。实时和整组结果可能不同，均独立于人工标注。
- 单次位移按统一朝向和平移对齐人偶，不缩放，不强制回到起点。白点为 IMU 估计位置，橙点为人偶佩戴位置。两点间距只反映模型拟合偏差，无法据此判断真实空间误差。臂长、肩部参考点、关节及未佩戴侧姿势均为估计。单个传感器无法完整重建躯干和另一侧的动作。
- 三维人偶复用与 MotionLab 同级的 bay-hack 目录下 model_studio 与 simulation/viewer/vendor 中的本地模型和渲染库。缺少这些资源或 WebGL 时，页面用内置投影骨架展示同一条三维轨迹。训练页不提供模拟数据入口。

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
