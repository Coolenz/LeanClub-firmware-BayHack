#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "esp_err.h"

// Serialize all calls with sensor_poll. ESP_OK means the bus is configured,
// even without an IMU. Transient attach failures are retried by sensor_poll.
esp_err_t sensor_init(void);

// Writes one complete little-endian sample on success, leaving out intact on failure.
//  0..17: accel / gyro / mag XYZ, int16 raw, full scale 16 g / 2000 deg/s / 800 uT
// 18..25: quaternion WXYZ, int16 in units of 1/16384
// 26..31: roll / pitch / yaw, int16 in hundredths of a degree
bool sensor_poll(uint8_t out[32]);
// True for a delivered sample or a failed I/O / validation attempt during the
// last poll. Startup, settling and retry delays do not count as lost samples.
bool sensor_attempted(void);
// Forget failure streaks before a deliberate pause. Keep diagnostics and
// fusion write/settle deadlines intact. Caller holds the sampler bus lock.
void sensor_clear_streaks(void);
const char *sensor_status(void); // "missing", "ready" or "error"
// "wait", "sent" or "failed". "sent" is not a readback of the fusion mode.
const char *sensor_mode(void);
// Use the most recent register bytes when ready. Otherwise diagnose the bus directly.
void sensor_diagnostics(char *out, size_t capacity);
// Release and check both lines before reattaching. Non-null counters request
// additional passive measurements before trying to clear a stuck data line.
esp_err_t sensor_recover(int *sda_high, int *scl_high);
