#include <stdint.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/stream_buffer.h"
#include "driver/usb_serial_jtag.h"
#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include "nvs_flash.h"
#include "link_ble.h"
#include "update.h"
#include "sensor.h"

typedef struct {
    char text[1100];
    size_t n;
    bool overflow;
    bool streaming;
} input_t;
static input_t inputs[2];
static StreamBufferHandle_t rx;
static atomic_bool lost;
static bool ble_ok;
static bool usb_present;

bool app_ble_feed(const uint8_t *bytes, size_t len)
{
    if (atomic_load(&lost) || xStreamBufferSpacesAvailable(rx) < len) return false;
    return xStreamBufferSend(rx, bytes, len, 0) == len;
}

void app_ble_disconnected(void)
{
    atomic_store(&lost, true);
}

// Each response is queued as a complete line. Never wait for a disconnected
// USB host when serving the wireless session.
static void send_line(bool ble, const char *s, bool important)
{
    char buf[200];
    int len = snprintf(buf, sizeof(buf), "%s\n", s);
    if (len <= 0 || (size_t)len >= sizeof(buf)) return;
    if (ble) link_ble_send(buf, len);
    else usb_serial_jtag_write_bytes(buf, len, important ? pdMS_TO_TICKS(180) : 0);
}

static void command(bool ble, char *line)
{
    char response[192] = {0};
    bool restart = false;
    if (!strcmp(line, "INFO")) {
        snprintf(response, sizeof(response), "INFO MotionLab %s %s %d %d %s %d %u",
                 esp_app_get_description()->version, sensor_status(), CONFIG_MOTION_SDA,
                 CONFIG_MOTION_SCL, esp_ota_get_running_partition()->label, ble_ok,
                 ble ? link_ble_payload() : 0U);
        inputs[ble].streaming = true;
    } else if (!ble && !strcmp(line, "RECOVER") && !update_busy()) {
        int sda_high = -1, scl_high = -1;
        esp_err_t err = sensor_recover(&sda_high, &scl_high);
        snprintf(response, sizeof(response), "RECOVER err=%d sda_high=%d/16 scl_high=%d/16",
                 (int)err, sda_high, scl_high);
    } else if (!ble && !strcmp(line, "DIAG") && !update_busy()) {
        int n = snprintf(response, sizeof(response), "DIAG sda=%d scl=%d ",
                         gpio_get_level(CONFIG_MOTION_SDA), gpio_get_level(CONFIG_MOTION_SCL));
        sensor_diagnostics(response + n, sizeof(response) - n);
    } else if (!strcmp(line, "STOP")) {
        inputs[ble].streaming = false;
        strcpy(response, "OK");
    } else {
        restart = update_command(ble, line, response, sizeof(response));
    }
    if (*response) send_line(ble, response, true);
    if (restart) {
        if (!ble) usb_serial_jtag_wait_tx_done(pdMS_TO_TICKS(600));
        vTaskDelay(pdMS_TO_TICKS(600));
        esp_restart();
    }
}

static void receive(bool ble, const uint8_t *data, size_t len)
{
    input_t *in = &inputs[ble];
    for (size_t i = 0; i < len; i++) {
        uint8_t c = data[i];
        if (c == '\r') continue;
        if (c == '\n') {
            in->text[in->n] = 0;
            if (in->overflow) send_line(ble, "ERR line", true);
            else if (in->n) command(ble, in->text);
            memset(in->text, 0, in->n);
            in->n = 0;
            in->overflow = false;
        } else if (c < 32 || c > 126 || in->n >= sizeof(in->text) - 1) {
            in->overflow = true;
        } else if (!in->overflow) {
            in->text[in->n++] = c;
        }
    }
}

static void broadcast(const char *line)
{
    if (inputs[0].streaming && usb_present) send_line(false, line, false);
    if (inputs[1].streaming && link_ble_ready()) send_line(true, line, false);
}

static void sample(uint32_t ms)
{
    static uint16_t seq;
    uint8_t data[38];
    if (!sensor_poll(data + 6)) return;
    memcpy(data, &ms, 4);
    memcpy(data + 4, &seq, 2);
    seq++;
    char line[64] = "M ";
    size_t n;
    if (!mbedtls_base64_encode((unsigned char *)line + 2, sizeof(line) - 2, &n, data, sizeof(data))) {
        line[n + 2] = 0;
        broadcast(line);
    }
}

void app_main(void)
{
    usb_serial_jtag_driver_config_t cfg = {.rx_buffer_size = 4096, .tx_buffer_size = 2048};
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&cfg));
    rx = xStreamBufferCreate(4096, 1);
    ESP_ERROR_CHECK(rx ? ESP_OK : ESP_ERR_NO_MEM);
    // A failed NVS init must not erase a provisioned key or prevent USB recovery.
    bool nvs_ok = nvs_flash_init() == ESP_OK;
    ble_ok = nvs_ok && link_ble_start() == ESP_OK;
    bool key_ok = update_init() == ESP_OK;
    bool bus_ok = sensor_init() == ESP_OK;
    esp_ota_img_states_t state;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
        state == ESP_OTA_IMG_PENDING_VERIFY) {
        // Missing IMU is a supported development state. Test the bus driver,
        // storage and link initialization, not the presence of the sensor.
        if (!bus_ok || !key_ok || !ble_ok) {
            esp_ota_mark_app_invalid_rollback_and_reboot();
        } else {
            ESP_ERROR_CHECK(esp_ota_mark_app_valid_cancel_rollback());
        }
    }
    int64_t next_sample = 0, next_status = 0;
    int64_t last_usb_us = -1000000;
    uint8_t chunk[1152];
    for (;;) {
        // A short gap in USB start-of-frame ticks during flash writes is not
        // a physical disconnect. Keep the OTA session alive across that gap.
        int64_t tick_us = esp_timer_get_time();
        if (usb_serial_jtag_is_connected()) last_usb_us = tick_us;
        bool connected = tick_us - last_usb_us < 400000;
        if (usb_present && !connected) {
            update_usb_lost();
            inputs[0] = (input_t){0};
        }
        usb_present = connected;
        int n = usb_serial_jtag_read_bytes(chunk, sizeof(chunk), pdMS_TO_TICKS(1));
        if (n > 0) receive(false, chunk, n);
        if (atomic_load(&lost)) {
            update_ble_lost();
            inputs[1] = (input_t){0};
            xStreamBufferReset(rx);
            atomic_store(&lost, false);
        }
        size_t len = xStreamBufferReceive(rx, chunk, sizeof(chunk), 0);
        if (len && !atomic_load(&lost)) receive(true, chunk, len);
        update_tick();
        int64_t now = esp_timer_get_time();
        if (!update_busy() && now >= next_sample) {
            if (!next_sample || now - next_sample > 20000) next_sample = now;
            next_sample += 20000;
            sample((uint32_t)(now / 1000));
            if (now >= next_status) {
                char line[32];
                snprintf(line, sizeof(line), "S %s", sensor_status());
                broadcast(line);
                next_status = now + 1000000;
            }
        }
    }
}
