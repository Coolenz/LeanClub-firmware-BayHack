#pragma once
#include "lean_imu.h"

// Adapter for MotionLab sensor_poll() 32-byte payload (not the V2 wire envelope).
// One zero-initialised stream per physical sensor. No heap, OS, driver or BLE API.
typedef struct {
    LeanImu imu;
    int64_t last_us;
    bool ready;
} LeanStream;

static inline int16_t lean_i16(const uint8_t *p) {
    return (int16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static inline bool lean_sample(LeanStream *stream, const uint8_t sample[32],
                               int64_t us, unsigned hz, LeanResult *out) {
    if (!stream || !sample || !out || us < 0 || (hz != 50 && hz != 100)) return false;
    if (stream->ready && us <= stream->last_us) return false;
    float a[3], g[3], q[4];
    for (unsigned i=0; i<3; ++i) {
        a[i] = lean_i16(sample + 2*i) * (16.0f/32767.0f);
        g[i] = lean_i16(sample + 6 + 2*i) * (2000.0f/32767.0f);
    }
    for (unsigned i=0; i<4; ++i) q[i] = lean_i16(sample + 18 + 2*i)/16384.0f;
    bool seed = !stream->ready || us - stream->last_us > 100000;
    if (seed || stream->imu.hz != hz) {
        const float *initial = seed ? q : stream->imu.ahrs.quaternion.array;
        if (!lean_imu_init(&stream->imu, initial, (float)hz)) return false;
    }
    float dt = seed ? 0.0f : (us - stream->last_us)*1e-6f;
    if (!lean_imu_step(&stream->imu, g, a, dt, out)) return false;
    stream->ready = true;
    stream->last_us = us;
    return true;
}
