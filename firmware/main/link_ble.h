#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

// Call once after NVS and the application's receive queue are initialized.
esp_err_t link_ble_start(void);
// Call from the BLE sender before taking the TX mutex. Queueing can block.
void link_ble_tick(void);
unsigned link_ble_payload(void);
bool link_ble_ready(void);  // The peer has enabled TX notifications.

// Serialize all callers with the BLE TX mutex. True means queued to NimBLE,
// not acknowledged by the client. A failed call may have sent a partial line.
bool link_ble_send(const char *data, size_t len);

// Implemented by the application. Both run in the host task and must not block.
// Copy all bytes before returning true, or accept none and return false.
bool app_ble_feed(const uint8_t *bytes, size_t len);
void app_ble_disconnected(void);
