#include "acquisition.h"

#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include "driver/gpio.h"
#include "esp_timer.h"
#include "freertos/semphr.h"
#include "sensor.h"

// Bus operations can sleep. Never perform them or wait for a transport under
// the short ring lock. Only the sampler, DIAG, RECOVER and OTA use bus_lock.
static SemaphoreHandle_t bus_lock;
static motion_clock_t sampling;
static bool paused, reschedule;
static TaskHandle_t sampler, ble_tx;
static esp_timer_handle_t alarm_timer;
static portMUX_TYPE ring_lock = portMUX_INITIALIZER_UNLOCKED;
static motion_ring_t ring;
static motion_stats_t snapshot;
static const char *status, *mode;
static atomic_uint failed_tx[2];

static void publish(const motion_sample_t *sample)
{
    bool notify;
    portENTER_CRITICAL(&ring_lock);
    snapshot = sampling.stats;
    status = sensor_status();
    mode = sensor_mode();
    if (sample) motion_enqueue(&ring, sample);
    notify = sample && ring.version[1];
    portEXIT_CRITICAL(&ring_lock);
    if (notify) xTaskNotifyGive(ble_tx);
}

static void wake_sampler(void *arg)
{
    xTaskNotifyGive(sampler);
}

static void sample_task(void *arg)
{
    sampler = xTaskGetCurrentTaskHandle();
    int64_t deadline = esp_timer_get_time();
    for (;;) {
        // Schedule the next absolute slot. I2C latency never shifts the time
        // base, and elapsed slots are counted instead of replayed in a burst.
        int64_t delay = deadline - esp_timer_get_time();
        if (delay > 0) {
            ESP_ERROR_CHECK(esp_timer_start_once(alarm_timer, delay));
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        }
        xSemaphoreTake(bus_lock, portMAX_DELAY);
        int64_t now = esp_timer_get_time();
        if (paused) {
            deadline = now + 20000;
        } else {
            if (reschedule) {
                deadline = now;
                reschedule = false;
            }
            unsigned period = 1000000U / motion_rate(sampling.stats.health);
            uint32_t skipped = now > deadline ? (now - deadline) / period : 0;
            deadline += (int64_t)skipped * period;
            motion_sample_t sample = {.us = now};
            bool valid = sensor_poll(sample.axes);
            uint32_t cost = esp_timer_get_time() - now;
            motion_observe(&sampling, &sample, valid, sensor_attempted(), skipped, cost);
            deadline += 1000000U / motion_rate(sampling.stats.health);
            publish(valid ? &sample : NULL);
        }
        xSemaphoreGive(bus_lock);
    }
}

esp_err_t acquisition_start(TaskHandle_t ble_sender)
{
    ble_tx = ble_sender;
    bus_lock = xSemaphoreCreateMutex();
    if (!bus_lock) return ESP_ERR_NO_MEM;
    esp_err_t err = sensor_init();
    publish(NULL);
    // A transient driver failure is recoverable in sensor_poll. Start the
    // sampler and both transports even if the IMU is unavailable at boot.
    if (err == ESP_ERR_INVALID_ARG) return err;
    const esp_timer_create_args_t alarm = {
        .callback = wake_sampler, .name = "imu_slot", .dispatch_method = ESP_TIMER_TASK
    };
    err = esp_timer_create(&alarm, &alarm_timer);
    if (err != ESP_OK) return err;
    return xTaskCreatePinnedToCore(sample_task, "imu_sample", 4096, NULL, 8, NULL, 1) == pdPASS
        ? ESP_OK : ESP_ERR_NO_MEM;
}

void acquisition_pause(bool value)
{
    // Only the command task changes this flag. Wait for in-flight I2C before
    // acknowledging BEGIN and drop pre-update backlog on both transports.
    if (value == paused) return;
    xSemaphoreTake(bus_lock, portMAX_DELAY);
    paused = value;
    if (paused) {
        sensor_clear_streaks();
        portENTER_CRITICAL(&ring_lock);
        ring.next[0] = ring.next[1] = ring.head;
        portEXIT_CRITICAL(&ring_lock);
        if (sampling.stats.health != RATE_FALLBACK) motion_restart_window(&sampling);
        publish(NULL);
    }
    reschedule = true;
    xSemaphoreGive(bus_lock);
}

void acquisition_subscribe(bool ble, uint8_t version)
{
    portENTER_CRITICAL(&ring_lock);
    motion_subscribe(&ring, ble, version);
    portEXIT_CRITICAL(&ring_lock);
}

uint8_t acquisition_next(bool ble, motion_sample_t *sample)
{
    portENTER_CRITICAL(&ring_lock);
    uint8_t version = motion_dequeue(&ring, ble, sample);
    portEXIT_CRITICAL(&ring_lock);
    return version;
}

void acquisition_send_failed(bool ble)
{
    atomic_fetch_add(&failed_tx[ble], 1);
}

const char *acquisition_status(void)
{
    portENTER_CRITICAL(&ring_lock);
    const char *value = status;
    portEXIT_CRITICAL(&ring_lock);
    return value;
}

void acquisition_stats(char *out, size_t capacity)
{
    portENTER_CRITICAL(&ring_lock);
    motion_stats_t s = snapshot;
    uint32_t dropped = ring.overflow[0] + ring.overflow[1];
    const char *fusion = mode;
    portEXIT_CRITICAL(&ring_lock);
    snprintf(out, capacity, "T hz=%u mode=%s health=%s ok=%" PRIu32 " fail=%" PRIu32
             " skip=%" PRIu32 " overflow=%" PRIu32 " usb=%u ble=%u repeat=%" PRIu32
             " idle=%" PRIu32 " cost_us=%" PRIu32 " peak_us=%" PRIu32,
             (unsigned)motion_rate(s.health), fusion, motion_health(s.health),
             s.ok, s.fail, s.skip, dropped, atomic_load(&failed_tx[0]),
             atomic_load(&failed_tx[1]), s.repeat, s.idle, s.last_cost_us, s.peak_cost_us);
}

void acquisition_diagnostics(char *out, size_t capacity)
{
    xSemaphoreTake(bus_lock, portMAX_DELAY);
    int n = snprintf(out, capacity, "DIAG sda=%d scl=%d ",
                     gpio_get_level(CONFIG_MOTION_SDA), gpio_get_level(CONFIG_MOTION_SCL));
    if (n > 0 && (size_t)n < capacity) sensor_diagnostics(out + n, capacity - n);
    xSemaphoreGive(bus_lock);
}

void acquisition_recover(char *out, size_t capacity)
{
    int sda = -1, scl = -1;
    xSemaphoreTake(bus_lock, portMAX_DELAY);
    esp_err_t err = sensor_recover(&sda, &scl);
    if (err == ESP_OK) {
        motion_restart_window(&sampling);
        reschedule = true;
    }
    publish(NULL);
    xSemaphoreGive(bus_lock);
    snprintf(out, capacity, "RECOVER err=%d sda_high=%d/16 scl_high=%d/16", (int)err, sda, scl);
}
