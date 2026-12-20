#include <stdint.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "driver/usb_serial_jtag.h"
#include "esp_app_desc.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include "nvs_flash.h"
#include "link_ble.h"
#include "update.h"
#include "acquisition.h"

typedef struct {
    char text[1100];
    size_t n;
    bool overflow;
    uint8_t streaming;
    int64_t next_status;
} input_t;
static input_t inputs[2];
static StreamBufferHandle_t rx;
static SemaphoreHandle_t ble_lock;
static atomic_bool quiet;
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
static bool send_line(bool ble, const char *s, bool important)
{
    // A failed fragmented notification may have already sent a prefix.
    // Restore the delimiter before the next frame or command response.
    static bool resync[2];
    char buf[256];
    int len = snprintf(buf, sizeof(buf), "%s%s\n", resync[ble] ? "\n" : "", s);
    if (len <= 0 || (size_t)len >= sizeof(buf)) return false;
    bool ok = ble ? link_ble_send(buf, len)
                  : usb_serial_jtag_write_bytes(buf, len, important ? pdMS_TO_TICKS(180) : 0) == len;
    resync[ble] = !ok;
    return ok;
}

static void subscribe(bool ble, uint8_t version)
{
    if (inputs[ble].streaming == version) return;
    inputs[ble].streaming = version;
    inputs[ble].next_status = 0;
    acquisition_subscribe(ble, version);
}

static void sync_update(void)
{
    bool busy = update_busy();
    if (busy == atomic_load(&quiet)) return;
    if (busy) atomic_store(&quiet, true);
    acquisition_pause(busy);
    if (!busy) atomic_store(&quiet, false);
}

static void command(bool ble, char *line)
{
    char response[240] = {0};
    bool restart = false;
    if (!strcmp(line, "INFO")) {
        snprintf(response, sizeof(response), "INFO MotionLab %s %s %d %d %s %d %u V2%s BLOCK=%u PROJECT=%s LEAN_OTA",
                 esp_app_get_description()->version, acquisition_status(), CONFIG_MOTION_SDA,
                 CONFIG_MOTION_SCL, esp_ota_get_running_partition()->label, ble_ok,
                 ble ? link_ble_payload() : 0U, ble ? " IDEM1" : "", (unsigned)UPDATE_BLOCK_BYTES,
                 esp_app_get_description()->project_name);
        if (!inputs[ble].streaming) subscribe(ble, MOTION_V1);
    } else if (!strcmp(line, "STREAM 2") && !update_busy()) {
        subscribe(ble, MOTION_V2);
        strcpy(response, "OK 2");
    } else if (!strcmp(line, "STATS") && !update_busy()) {
        acquisition_stats(response, sizeof(response));
    } else if (!ble && !strcmp(line, "RECOVER") && !update_busy()) {
        acquisition_recover(response, sizeof(response));
    } else if (!ble && !strcmp(line, "DIAG") && !update_busy()) {
        acquisition_diagnostics(response, sizeof(response));
    } else if (!strcmp(line, "STOP")) {
        subscribe(ble, 0);
        strcpy(response, "OK");
    } else {
        restart = update_command(ble, line, response, sizeof(response));
        if (!restart) sync_update();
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

static bool transmit(bool ble)
{
    input_t *in = &inputs[ble];
    if (!in->streaming || atomic_load(&quiet)) return false;
    if (ble ? atomic_load(&lost) || !link_ble_ready() : !usb_present) return false;
    int64_t now = esp_timer_get_time();
    char line[240];
    if (now >= in->next_status) {
        snprintf(line, sizeof(line), "S %s", acquisition_status());
        send_line(ble, line, false);
        if (in->streaming == MOTION_V2) {
            acquisition_stats(line, sizeof(line));
            send_line(ble, line, false);
        }
        in->next_status = now + 1000000;
    }

    motion_sample_t sample;
    uint8_t version = acquisition_next(ble, &sample);
    if (!version) return false;
    uint8_t data[48];
    size_t len = motion_pack(&sample, version, data);
    strcpy(line, version == MOTION_V2 ? "M2 " : "M ");
    size_t prefix = strlen(line);
    size_t n;
    if (mbedtls_base64_encode((unsigned char *)line + prefix, sizeof(line) - prefix, &n, data, len)
        || !send_line(ble, line, false)) acquisition_send_failed(ble);
    return true;
}

static void ble_sender(void *arg)
{
    for (;;) {
        link_ble_tick();
        // A command reply and a fragmented notification must never interleave.
        xSemaphoreTake(ble_lock, portMAX_DELAY);
        bool sent = transmit(true);
        xSemaphoreGive(ble_lock);
        if (!sent) ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(50));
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
    ble_lock = xSemaphoreCreateMutex();
    ESP_ERROR_CHECK(ble_lock ? ESP_OK : ESP_ERR_NO_MEM);
    TaskHandle_t sender;
    ESP_ERROR_CHECK(xTaskCreate(ble_sender, "ble_tx", 4096, NULL, 3, &sender) == pdPASS
                    ? ESP_OK : ESP_ERR_NO_MEM);
    esp_err_t bus_err = acquisition_start(sender);
    esp_ota_img_states_t state;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
        state == ESP_OTA_IMG_PENDING_VERIFY) {
        // Missing IMU is a supported development state. Test the bus driver,
        // storage and link initialization, not the presence of the sensor.
        if (bus_err != ESP_OK || !key_ok || !ble_ok) {
            esp_ota_mark_app_invalid_rollback_and_reboot();
        } else {
            ESP_ERROR_CHECK(esp_ota_mark_app_valid_cancel_rollback());
        }
    }
    ESP_ERROR_CHECK(bus_err);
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
            subscribe(false, 0);
            inputs[0] = (input_t){0};
        }
        usb_present = connected;
        int n = usb_serial_jtag_read_bytes(chunk, sizeof(chunk), pdMS_TO_TICKS(1));
        if (n > 0) receive(false, chunk, n);
        if (atomic_load(&lost)) {
            xSemaphoreTake(ble_lock, portMAX_DELAY);
            update_ble_lost();
            subscribe(true, 0);
            inputs[1] = (input_t){0};
            xStreamBufferReset(rx);
            atomic_store(&lost, false);
            xSemaphoreGive(ble_lock);
        }
        size_t len = xStreamBufferReceive(rx, chunk, sizeof(chunk), 0);
        if (len && !atomic_load(&lost)) {
            xSemaphoreTake(ble_lock, portMAX_DELAY);
            if (!atomic_load(&lost)) receive(true, chunk, len);
            xSemaphoreGive(ble_lock);
        }
        update_tick();
        sync_update();
        transmit(false);
    }
}
