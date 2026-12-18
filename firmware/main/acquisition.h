#pragma once

#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "telemetry.h"

// One producer and two independent consumers (0 = USB, 1 = BLE).
esp_err_t acquisition_start(TaskHandle_t ble_sender);
void acquisition_pause(bool paused);
void acquisition_subscribe(bool ble, uint8_t version);
uint8_t acquisition_next(bool ble, motion_sample_t *sample);
void acquisition_send_failed(bool ble);
const char *acquisition_status(void);
void acquisition_stats(char *out, size_t capacity);
void acquisition_diagnostics(char *out, size_t capacity);
void acquisition_recover(char *out, size_t capacity);
