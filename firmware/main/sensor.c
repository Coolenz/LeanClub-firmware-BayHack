#include "sensor.h"

#include <math.h>
#include <stdio.h>
#include <string.h>
#include "driver/i2c_master.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_timer.h"
#include "sdkconfig.h"

// Register map and scales from ESP32/IIC/components/imu_module/imu_i2c_driver.c.
enum {
    IMU_ADDR = 0x23, REG_ACCEL = 0x04, REG_GYRO = 0x0a, REG_MAG = 0x10,
    REG_QUAT = 0x16, REG_EULER = 0x26, TIMEOUT_MS = 20,
};

static i2c_master_bus_handle_t bus;
static i2c_master_dev_handle_t imu;
static enum { ERROR_STATE, MISSING, READY } state = ERROR_STATE;
static int64_t retry_us;
static const char *stage = "init";
static esp_err_t last_error;
static uint8_t last_reg;

const char *sensor_status(void)
{
    return state == READY ? "ready" : state == MISSING ? "missing" : "error";
}

esp_err_t sensor_init(void)
{
    if (imu) return ESP_OK;
    if (CONFIG_MOTION_SDA == CONFIG_MOTION_SCL) return ESP_ERR_INVALID_ARG;
    const i2c_master_bus_config_t cfg = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = CONFIG_MOTION_SDA,
        .scl_io_num = CONFIG_MOTION_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    esp_err_t err = i2c_new_master_bus(&cfg, &bus);
    if (err != ESP_OK) return err;
    const i2c_device_config_t dev = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = IMU_ADDR,
        .scl_speed_hz = 100000,
    };
    err = i2c_master_bus_add_device(bus, &dev, &imu);
    if (err != ESP_OK) {
        i2c_del_master_bus(bus);
        bus = NULL;
        return err;
    }
    state = MISSING;
    retry_us = 0;
    return ESP_OK;
}

esp_err_t sensor_recover(int *sda_high, int *scl_high)
{
    // No concurrent I2C users. A held-low wire may prevent a controller reset,
    // so still detach it and check the passive line state afterwards.
    if (bus) {
        (void)i2c_master_bus_reset(bus);
        if (imu) {
            esp_err_t e = i2c_master_bus_rm_device(imu);
            if (e != ESP_OK) return e;
            imu = NULL;
        }
        state = ERROR_STATE;
        stage = "detach";
        esp_err_t e = i2c_del_master_bus(bus);
        if (e != ESP_OK) return e;
        bus = NULL;
    }
    const gpio_config_t released = {
        .pin_bit_mask = (1ULL << CONFIG_MOTION_SDA) | (1ULL << CONFIG_MOTION_SCL),
        .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE, .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t pins = gpio_config(&released);
    if (pins == ESP_OK) {
        *sda_high = *scl_high = 0;
        for (int i=0; i<16; ++i) {
            vTaskDelay(pdMS_TO_TICKS(2));
            *sda_high += gpio_get_level(CONFIG_MOTION_SDA);
            *scl_high += gpio_get_level(CONFIG_MOTION_SCL);
        }
    }
    stage = "init";
    last_error = sensor_init();
    return last_error == ESP_OK ? pins : last_error;
}

static bool read_reg(uint8_t reg, void *dst, size_t len)
{
    stage = "read";
    last_reg = reg;
    last_error = i2c_master_transmit_receive(imu, &reg, 1, dst, len, TIMEOUT_MS);
    return last_error == ESP_OK;
}

void sensor_diagnostics(char *out, size_t capacity)
{
    int used = snprintf(out, capacity, "stage=%s reg=%02x err=%d", stage,
                        (unsigned)last_reg, (int)last_error);
    if (!imu || used < 0 || (size_t)used >= capacity) return;
    esp_err_t probe = i2c_master_probe(bus, IMU_ADDR, TIMEOUT_MS);
    used += snprintf(out+used, capacity-used, " probe=%d", (int)probe);
    if (probe != ESP_OK) return;
    const uint8_t regs[] = {1, REG_ACCEL, REG_GYRO, REG_MAG, REG_QUAT, REG_EULER};
    const uint8_t sizes[] = {3, 6, 6, 6, 16, 12};
    uint8_t data[16];
    for (size_t i=0; i<sizeof(regs) && (size_t)used+10+2*sizes[i]<capacity; ++i) {
        esp_err_t e = i2c_master_transmit_receive(imu, &regs[i], 1, data, sizes[i], TIMEOUT_MS);
        used += snprintf(out+used, capacity-used, " %02x:", (unsigned)regs[i]);
        if (e != ESP_OK) {
            used += snprintf(out+used, capacity-used, "!%d", (int)e);
            continue;
        }
        for (int j=0; j<sizes[i]; ++j) {
            used += snprintf(out+used, capacity-used, "%02x", (unsigned)data[j]);
        }
    }
}

static bool read_sample(uint8_t sample[32])
{
    // The module and ESP32-S3 both use little-endian IEEE-754 floats.
    float q[4], rpy[3];
    if (!read_reg(REG_ACCEL, sample, 6) || !read_reg(REG_GYRO, sample + 6, 6) ||
        !read_reg(REG_MAG, sample + 12, 6) || !read_reg(REG_QUAT, q, sizeof(q)) ||
        !read_reg(REG_EULER, rpy, sizeof(rpy))) {
        return false;
    }

    // Reject zero, uninitialized or corrupted attitudes before quantization.
    stage = "quat";
    last_reg = REG_QUAT;
    float norm2 = 0;
    for (int i = 0; i < 4; ++i) norm2 += q[i] * q[i];
    if (!isfinite(norm2) || norm2 < 0.8f || norm2 > 1.2f) return false;
    int16_t attitude[7];
    const float scale = 16384.0f / sqrtf(norm2);
    for (int i = 0; i < 4; ++i) attitude[i] = (int16_t)lroundf(q[i] * scale);
    stage = "euler";
    last_reg = REG_EULER;
    for (int i = 0; i < 3; ++i) {
        if (!isfinite(rpy[i]) || fabsf(rpy[i]) > 6.3f) return false;
        float deg = rpy[i] * 57.2957795f;
        if (deg > 180) deg -= 360;
        if (deg < -180) deg += 360;
        attitude[4 + i] = (int16_t)lroundf(deg * 100);
    }
    memcpy(sample + 18, attitude, sizeof(attitude));
    return true;
}

bool sensor_poll(uint8_t out[32])
{
    if (!imu || !out) return false;
    if (state != READY) {
        if (esp_timer_get_time() < retry_us) return false;
        // The IDF probe treats a disconnected module as a normal NACK.
        stage = "probe";
        last_reg = 0;
        esp_err_t err = last_error = i2c_master_probe(bus, IMU_ADDR, TIMEOUT_MS);
        if (err != ESP_OK) {
            state = err == ESP_ERR_NOT_FOUND ? MISSING : ERROR_STATE;
            retry_us = esp_timer_get_time() + 1000000;
            return false;
        }
    }
    uint8_t sample[32];
    if (!read_sample(sample)) {
        state = ERROR_STATE;
        retry_us = esp_timer_get_time() + 1000000;
        return false;
    }
    memcpy(out, sample, sizeof(sample));
    stage = "ready";
    state = READY;
    return true;
}
