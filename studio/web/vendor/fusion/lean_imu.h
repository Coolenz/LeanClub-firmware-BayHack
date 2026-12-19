#pragma once
#ifdef __cplusplus
extern "C" {
#endif
#include "FusionAhrs.h"

// One instance per IMU. Inputs: normalised WXYZ, gyro deg/s, accelerometer g.
// Use elapsed device seconds (zero on first frame). Reseed for gaps >100ms.
typedef struct {
    FusionAhrs ahrs;
    float hz;
} LeanImu;

typedef struct {
    float q[4];              // WXYZ, sensor to local Z-up coordinates
    float linear_g[3];       // gravity removed, in local coordinates
} LeanResult;

bool lean_imu_init(LeanImu *imu, const float q[4], float hz);
bool lean_imu_step(LeanImu *imu, const float gyro[3], const float accel[3],
                   float dt, LeanResult *result);
#ifdef __cplusplus
}
#endif
