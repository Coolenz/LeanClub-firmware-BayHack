#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

// Call from one task only. Initialize after NVS and enabling BLE entropy.
// If NVS fails, the wired update path still works.
esp_err_t update_init(void);
bool update_busy(void);
void update_tick(void);
void update_ble_lost(void);
void update_usb_lost(void);

// In-place ASCII command parser. Route the response only to the requester,
// without logging it (KEY is a secret). Return true to reboot after flushing.
bool update_command(bool ble, char *line, char *response, size_t capacity);
