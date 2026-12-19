#include "lean_imu.h"
#include <math.h>

bool lean_imu_init(LeanImu *imu, const float q[4], float hz) {
    if (!imu || !q || !(hz > 0 && hz <= 2000)) return false;
    float n = 0;
    for (int i = 0; i < 4; i++) n += q[i]*q[i];
    if (!(n > 0.8f && n < 1.2f)) return false;
    FusionQuaternion seed;
    for (int i = 0; i < 4; i++) seed.array[i] = q[i]/sqrtf(n);
    imu->hz = hz;
    FusionAhrs *ahrs = &imu->ahrs;
    FusionAhrsInitialise(ahrs);
    FusionAhrsSettings settings = fusionAhrsDefaultSettings;
    settings.sampleRate = hz;
    settings.accelerationRejection = 10;
    settings.rejectionTimeout = 5;
    settings.gain = 0.25f;
    FusionAhrsSetSettings(ahrs, &settings);
    FusionAhrsSetQuaternion(ahrs, seed);
    // Pinned to Fusion 1.3.4. Skip high-gain startup only with a valid device seed.
    ahrs->startup = false;
    ahrs->startupGain = settings.gain;
    return true;
}

bool lean_imu_step(LeanImu *imu, const float gyro[3], const float accel[3],
                   float dt, LeanResult *result) {
    if (!imu || !result || !gyro || !accel || !(imu->hz > 0) ||
        !(dt >= 0 && dt <= 0.1f)) return false;
    FusionVector g, a;
    for (int i = 0; i < 3; i++) {
        if (!isfinite(gyro[i]) || !isfinite(accel[i])) return false;
        g.array[i] = gyro[i];
        a.array[i] = accel[i];
    }
    FusionAhrsSetSamplePeriod(&imu->ahrs, dt);
    // No magnetometer; avoid resetting yaw to zero at startup.
    FusionAhrsUpdate(&imu->ahrs, g, a, FUSION_VECTOR_ZERO);
    FusionVector linear = FusionAhrsGetEarthAcceleration(&imu->ahrs);
    FusionQuaternion q = FusionAhrsGetQuaternion(&imu->ahrs);
    for (int i = 0; i < 4; i++) result->q[i] = q.array[i];
    for (int i = 0; i < 3; i++) result->linear_g[i] = linear.array[i];
    return true;
}
