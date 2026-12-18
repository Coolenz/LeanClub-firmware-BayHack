#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "esp_err.h"

// Call from one task. ESP_OK means the bus is configured, even without an IMU.
esp_err_t sensor_init(void);

// Writes one complete little-endian sample on success, leaving out intact on failure.
//  0..17: accel / gyro / mag XYZ, int16 raw, full scale 16 g / 2000 deg/s / 800 uT
// 18..25: quaternion WXYZ, int16 in units of 1/16384
// 26..31: roll / pitch / yaw, int16 in hundredths of a degree
bool sensor_poll(uint8_t out[32]);
const char *sensor_status(void); // "missing", "ready" or "error"
// Read-only snapshot of probe, version and measurement registers, for USB diagnostics.
void sensor_diagnostics(char *out, size_t capacity);
// Release both lines and count pulled-up samples, then reattach the bus.
esp_err_t sensor_recover(int *sda_high, int *scl_high);
