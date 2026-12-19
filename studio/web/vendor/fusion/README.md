# LeanClub Lab · ESP-IDF 六轴融合组件

使用 [xioTechnologies/Fusion 1.3.4](https://github.com/xioTechnologies/Fusion/tree/1c688c3e924e22b3173c4475b334a9f2cf48f551) 的 C 实现。原版 Fusion 文件保留 MIT 许可。项目适配层为 lean_imu.c、lean_imu.h、lean_sample.h 和 CMakeLists.txt。

把此目录复制为目标工程的 `components/fusion`，在调用方的 `idf_component_register` 中添加 `PRIV_REQUIRES fusion`。头文件接口没有动态分配。每颗传感器分配独立、初值为零的 LeanStream。

## 现有亚博板卡

```c
#include "lean_sample.h"
#include "esp_timer.h"
#include "sensor.h"

static LeanStream imu;

// 在原采样任务中复用已读出的 sample，避免再次读取 IIC。
void process_valid_sample(const uint8_t sample[32], int64_t sample_us, unsigned hz) {
    LeanResult result;
    if (!lean_sample(&imu, sample, sample_us, hz, &result)) return;
    // result.q[0..3] 为 wxyz。result.linear_g 为局部水平坐标系的去重力加速度。
    // 传给队列时复制结果值。不要保存此局部变量的地址。
}
```

将 sensor_poll 已经成功填充的 32 字节传入，sample_us 用该帧采集时的 esp_timer_get_time()，hz 用实际 50 或 100。避免传入外层 M2、Base64 文本或包含时间戳的 48 字节帧。设备重启或更换传感器后清零 LeanStream。

## 其他 IMU

使用 `lean_imu_init(&imu, q, hz)` 和 `lean_imu_step(&imu, gyro, accel, dt, &out)`，此处 imu 类型为零初始化的 LeanImu。q 是传感器到 Z 向上局部坐标系的单位四元数 WXYZ。角速度单位为度/秒，加速度含重力，单位为 g。若传感器只提供 rad/s，先乘 180/π。dt 来自连续时间差，单位为秒，首帧为 0。中断超过 100 ms 时用有效四元数重置。

模块四元数只用于初始化。随后按原始六轴观测更新，不使用磁力计。线性加速度乘 9.80665 得到 m/s²。组件只输出融合姿态和去重力加速度，滤波、位移积分、方向锁定在上位机 solver.js。当前板卡的原始通信格式保持不变。

独立示例使用合成静止数据，预期输出三轴近零。示例仅用于编译与移植验证，不能用作现有 OTA 应用镜像。
