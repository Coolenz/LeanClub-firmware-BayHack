#include "sensor.h"

#include <math.h>
#include <stdio.h>
#include <string.h>
#include "driver/i2c_master.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "sdkconfig.h"

// Register map and scales from ESP32/IIC/components/imu_module/imu_i2c_driver.c.
enum {
    IMU_ADDR = 0x23, REG_VERSION = 0x01, REG_ACCEL = 0x04, REG_GYRO = 0x0a,
    REG_MAG = 0x10, REG_QUAT = 0x16, REG_EULER = 0x26, REG_ALGORITHM = 0x61,
    ALGORITHM_SIX_AXIS = 0x06, TIMEOUT_MS = 20, SCL_WAIT_US = 5000,
    MIN_FAILURES = 8, IO_GRACE_US = 300000, NO_SAMPLE_US = 2000000,
    FAST_RETRY_US = 40000, PRESENCE_RETRY_US = 200000, RETRY_US = 1000000,
    SETTLE_US = 1000000, MAX_WRITE_GUARD_US = 5000000, HALF_CLOCK_US = 10,
};

static i2c_master_bus_handle_t bus;
static i2c_master_dev_handle_t imu;
static enum { ERROR_STATE, MISSING, READY } state = ERROR_STATE;
static enum { MODE_WAIT, MODE_SETTLING, MODE_SENT, MODE_FAILED } mode = MODE_WAIT;
static bool attempted;
static bool rebuild_pending;
static unsigned auto_rebuilds;
static unsigned io_drops, bad_attitudes, bad_accel;
typedef struct {
    unsigned count;
    int64_t first_us;
} failure_streak_t;
static failure_streak_t io_streak, sample_streak, probe_streak, preflight_streak;
static int64_t retry_us;
static int64_t next_write_us;
static int write_guard_us = SETTLE_US;
static const char *stage = "init";
static esp_err_t last_error;
static uint8_t last_reg;
// Retain the unquantized register bytes for DIAG without adding bus traffic.
static uint8_t sample_cache[REG_EULER + 12];

const char *sensor_status(void)
{
    return state == READY ? "ready" : state == MISSING ? "missing" : "error";
}

const char *sensor_mode(void)
{
    return mode == MODE_SENT ? "sent" : mode == MODE_FAILED ? "failed" : "wait";
}

bool sensor_attempted(void)
{
    return attempted;
}

void sensor_clear_streaks(void)
{
    io_streak.count = sample_streak.count = 0;
    probe_streak.count = preflight_streak.count = 0;
}

// Count actual failed operations, never elapsed slots. Starting the timer at
// the first failure keeps the threshold independent of the sampling rate.
static bool sustained(failure_streak_t *streak, int64_t now, int64_t grace_us)
{
    if (!streak->count) streak->first_us = now;
    if (streak->count < MIN_FAILURES) ++streak->count;
    return streak->count >= MIN_FAILURES && now - streak->first_us >= grace_us;
}

static void retry_bus(esp_err_t err, int64_t delay_us)
{
    last_error = err;
    state = ERROR_STATE;
    mode = MODE_WAIT;
    rebuild_pending = true;
    retry_us = esp_timer_get_time() + delay_us;
}

static esp_err_t attach_bus(void)
{
    if (CONFIG_MOTION_SDA == CONFIG_MOTION_SCL) return ESP_ERR_INVALID_ARG;
    const i2c_master_bus_config_t cfg = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = CONFIG_MOTION_SDA,
        .scl_io_num = CONFIG_MOTION_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    stage = "attach";
    esp_err_t err = i2c_new_master_bus(&cfg, &bus);
    if (err != ESP_OK) return err;
    const i2c_device_config_t dev = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = IMU_ADDR,
        .scl_speed_hz = 100000,
        .scl_wait_us = SCL_WAIT_US,
    };
    err = i2c_master_bus_add_device(bus, &dev, &imu);
    if (err != ESP_OK) return err; // Keep the bus handle for teardown on retry.
    state = MISSING;
    mode = MODE_WAIT;
    rebuild_pending = false;
    sensor_clear_streaks();
    retry_us = 0;
    return ESP_OK;
}

esp_err_t sensor_init(void)
{
    if (bus) return imu ? ESP_OK : last_error;
    esp_err_t err = attach_bus();
    if (err != ESP_OK) retry_bus(err, RETRY_US);
    return err;
}

// Use one shared stretch budget for the whole clear attempt. Never drive
// either wire high, and never advance a clock while SCL is held low.
static bool clock_released(int *budget)
{
    while (!gpio_get_level(CONFIG_MOTION_SCL)) {
        if (*budget < HALF_CLOCK_US) return false;
        esp_rom_delay_us(HALF_CLOCK_US);
        *budget -= HALF_CLOCK_US;
    }
    return true;
}

static esp_err_t clear_data_line(int *budget)
{
    for (int i = 0; i < 9 && !gpio_get_level(CONFIG_MOTION_SDA); ++i) {
        gpio_set_level(CONFIG_MOTION_SCL, 0);
        esp_rom_delay_us(HALF_CLOCK_US);
        gpio_set_level(CONFIG_MOTION_SCL, 1);
        if (!clock_released(budget)) return ESP_ERR_TIMEOUT;
        esp_rom_delay_us(HALF_CLOCK_US);
    }
    if (!gpio_get_level(CONFIG_MOTION_SDA)) return ESP_ERR_TIMEOUT;
    // STOP: set up SDA low with SCL low, then release SCL before SDA.
    gpio_set_level(CONFIG_MOTION_SCL, 0);
    gpio_set_level(CONFIG_MOTION_SDA, 0);
    esp_rom_delay_us(HALF_CLOCK_US);
    gpio_set_level(CONFIG_MOTION_SCL, 1);
    if (!clock_released(budget)) return ESP_ERR_TIMEOUT;
    esp_rom_delay_us(HALF_CLOCK_US);
    gpio_set_level(CONFIG_MOTION_SDA, 1);
    esp_rom_delay_us(HALF_CLOCK_US);
    return ESP_OK;
}

static esp_err_t ensure_idle(gpio_config_t pins)
{
    int budget = SCL_WAIT_US;
    esp_rom_delay_us(HALF_CLOCK_US);
    if (!clock_released(&budget)) return ESP_ERR_TIMEOUT;
    if (!gpio_get_level(CONFIG_MOTION_SDA)) {
        // Preload the released level before enabling open-drain outputs.
        gpio_set_level(CONFIG_MOTION_SDA, 1);
        gpio_set_level(CONFIG_MOTION_SCL, 1);
        pins.mode = GPIO_MODE_INPUT_OUTPUT_OD;
        esp_err_t err = gpio_config(&pins);
        if (err == ESP_OK) err = clear_data_line(&budget);
        // Also release both wires on an interrupted STOP or a timeout.
        gpio_set_direction(CONFIG_MOTION_SCL, GPIO_MODE_INPUT);
        gpio_set_direction(CONFIG_MOTION_SDA, GPIO_MODE_INPUT);
        if (err != ESP_OK) return err;
    }
    esp_rom_delay_us(HALF_CLOCK_US);
    return gpio_get_level(CONFIG_MOTION_SDA) && gpio_get_level(CONFIG_MOTION_SCL)
           ? ESP_OK : ESP_ERR_TIMEOUT;
}

static esp_err_t rebuild_bus(int *sda_high, int *scl_high)
{
    // No concurrent I2C users. A held-low wire may prevent a controller reset,
    // so still detach it and check the passive line state afterwards.
    if (bus) {
        stage = "detach";
        if (gpio_get_level(CONFIG_MOTION_SCL) && gpio_get_level(CONFIG_MOTION_SDA))
            (void)i2c_master_bus_reset(bus);
        if (imu) {
            esp_err_t e = i2c_master_bus_rm_device(imu);
            if (e != ESP_OK) return e;
            imu = NULL;
        }
        esp_err_t e = i2c_del_master_bus(bus);
        if (e != ESP_OK) return e;
        bus = NULL;
    }
    const gpio_config_t released = {
        .pin_bit_mask = (1ULL << CONFIG_MOTION_SDA) | (1ULL << CONFIG_MOTION_SCL),
        .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE, .intr_type = GPIO_INTR_DISABLE,
    };
    stage = "release";
    esp_err_t pins = gpio_config(&released);
    if (pins != ESP_OK) return pins;
    // Only the explicit USB diagnostic needs 16 line-level measurements.
    if (sda_high && scl_high) {
        *sda_high = *scl_high = 0;
        for (int i=0; i<16; ++i) {
            vTaskDelay(pdMS_TO_TICKS(2));
            *sda_high += gpio_get_level(CONFIG_MOTION_SDA);
            *scl_high += gpio_get_level(CONFIG_MOTION_SCL);
        }
    }
    esp_err_t idle = ensure_idle(released);
    if (idle != ESP_OK) {
        stage = gpio_get_level(CONFIG_MOTION_SCL) ? "sda_low" : "scl_low";
        return idle;
    }
    return attach_bus();
}

esp_err_t sensor_recover(int *sda_high, int *scl_high)
{
    last_error = rebuild_bus(sda_high, scl_high);
    if (last_error != ESP_OK) {
        bool held = !bus && last_error == ESP_ERR_TIMEOUT &&
                    (!gpio_get_level(CONFIG_MOTION_SCL) || !gpio_get_level(CONFIG_MOTION_SDA));
        retry_bus(last_error, held ? PRESENCE_RETRY_US : RETRY_US);
    }
    return last_error;
}

static bool read_reg(uint8_t reg, void *dst, size_t len)
{
    stage = "read";
    last_reg = reg;
    last_error = i2c_master_transmit_receive(imu, &reg, 1, dst, len, TIMEOUT_MS);
    if (last_error == ESP_OK && reg + len <= sizeof(sample_cache))
        memcpy(sample_cache + reg, dst, len);
    return last_error == ESP_OK;
}

void sensor_diagnostics(char *out, size_t capacity)
{
    int used = snprintf(out, capacity, "stage=%s reg=%02x err=%d auto=%u io=%u bad=%u acc=%u",
                        stage, (unsigned)last_reg, (int)last_error, auto_rebuilds,
                        io_drops, bad_attitudes, bad_accel);
    if (!imu || rebuild_pending || used < 0 || (size_t)used >= capacity || mode == MODE_SETTLING) return;
    if (state == READY) {
        used += snprintf(out+used, capacity-used, " cached=1");
    } else {
        esp_err_t probe = i2c_master_probe(bus, IMU_ADDR, TIMEOUT_MS);
        used += snprintf(out+used, capacity-used, " probe=%d", (int)probe);
        if (probe != ESP_OK) return;
    }
    const uint8_t regs[] = {REG_VERSION, REG_ACCEL, REG_GYRO, REG_MAG, REG_QUAT, REG_EULER};
    const uint8_t sizes[] = {3, 6, 6, 6, 16, 12};
    uint8_t data[16];
    for (size_t i=0; i<sizeof(regs) && (size_t)used+10+2*sizes[i]<capacity; ++i) {
        esp_err_t e = ESP_OK;
        if (state == READY) memcpy(data, sample_cache + regs[i], sizes[i]);
        else e = i2c_master_transmit_receive(imu, &regs[i], 1, data, sizes[i], TIMEOUT_MS);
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

// A successful transfer can still contain a zero-filled prefix or suffix.
// Check only these rare blocks. Keep the original sample and DIAG cache
// together; never patch one axis with a value from a later measurement.
static bool valid_accel(const uint8_t raw[6])
{
    bool empty_head = !(raw[0] | raw[1] | raw[2]);
    bool empty_tail = !(raw[3] | raw[4] | raw[5]);
    if (!empty_head && !empty_tail) return true;
    stage = "accel";
    last_reg = REG_ACCEL;
    if (empty_head && empty_tail) return false;

    int16_t first[3], check[3];
    memcpy(first, raw, sizeof(first));
    const uint8_t reg = REG_ACCEL;
    last_error = i2c_master_transmit_receive(imu, &reg, 1, (uint8_t *)check, sizeof(check), TIMEOUT_MS);
    if (last_error != ESP_OK || !(check[0] | check[1] | check[2])) return false;
    // Allow small changes between back-to-back reads, up to ~1/16 g per axis.
    for (int i = 0; i < 3; ++i) {
        int delta = (int)check[i] - first[i];
        if (delta < -128 || delta > 128) return false;
    }
    return true;
}

static bool read_sample(uint8_t sample[32])
{
    // The module and ESP32-S3 both use little-endian IEEE-754 floats.
    float q[4], rpy[3];
    // Ascending reads of adjacent blocks often return a zero first byte
    // on this module (GX, quaternion and roll). Read higher addresses first,
    // keeping both the byte order within each block and the packet layout.
    if (!read_reg(REG_EULER, rpy, sizeof(rpy)) || !read_reg(REG_QUAT, q, sizeof(q)) ||
        !read_reg(REG_MAG, sample + 12, 6) || !read_reg(REG_GYRO, sample + 6, 6) ||
        !read_reg(REG_ACCEL, sample, 6)) {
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
    if (!valid_accel(sample)) return false;
    memcpy(sample + 18, attitude, sizeof(attitude));
    return true;
}

static bool configure_fusion(void)
{
    // ACK alone is insufficient: another device may share the same address.
    // The supplied protocol provides no unique chip ID. Require a plausible
    // version and valid attitude register layout before the only write.
    uint8_t version[3], preflight[32];
    if (!read_reg(REG_VERSION, version, sizeof(version))) return false;
    stage = "version";
    if (version[0] == 0xff || !(version[0] | version[1] | version[2])) return false;
    if (!read_sample(preflight)) return false;

    // Match YbImuI2cLib.set_algo_type(6): one register, one data byte.
    // No supported readback exists in the vendor driver.
    const uint8_t command[] = {REG_ALGORITHM, ALGORITHM_SIX_AXIS};
    stage = "fusion";
    last_reg = REG_ALGORITHM;
    last_error = i2c_master_transmit(imu, command, sizeof(command), TIMEOUT_MS);
    int64_t now = esp_timer_get_time();
    // A write with a lost ACK can still have reached the IMU. Always
    // respect its one-second settle time. Back off until a sample succeeds.
    next_write_us = now + write_guard_us;
    write_guard_us *= 2;
    if (write_guard_us > MAX_WRITE_GUARD_US) write_guard_us = MAX_WRITE_GUARD_US;
    if (last_error != ESP_OK) return false;
    stage = "settle";
    state = MISSING;
    mode = MODE_SETTLING;
    retry_us = now + SETTLE_US;
    return true;
}

bool sensor_poll(uint8_t out[32])
{
    attempted = false;
    if (!out || esp_timer_get_time() < retry_us) return false;
    // Run only in the serialized sampler. Never reset the board, subscriptions
    // or sample clock. A failed reattach can leave either handle absent.
    if (rebuild_pending) {
        ++auto_rebuilds;
        if (sensor_recover(NULL, NULL) != ESP_OK) {
            attempted = true;
            return false;
        }
    }
    if (!imu) return false;
    if (state != READY && mode != MODE_SENT) {
        // The IDF probe treats a disconnected module as a normal NACK.
        stage = "probe";
        last_reg = 0;
        esp_err_t err = last_error = i2c_master_probe(bus, IMU_ADDR, TIMEOUT_MS);
        if (err != ESP_OK) {
            attempted = true;
            int64_t now = esp_timer_get_time();
            // Keep a previously acknowledged fusion write across a shaky
            // post-settle probe. Do not send it again on a single NACK.
            if (!sustained(&probe_streak, now, IO_GRACE_US)) {
                retry_us = now + FAST_RETRY_US;
                return false;
            }
            // An absent module can stay unplugged for hours. A plain NACK on
            // a fresh bus only needs another probe, not repeated allocations.
            bool idle = gpio_get_level(CONFIG_MOTION_SDA) && gpio_get_level(CONFIG_MOTION_SCL);
            if (idle && err == ESP_ERR_NOT_FOUND && mode != MODE_SETTLING) {
                state = MISSING;
                mode = MODE_WAIT;
                retry_us = now + PRESENCE_RETRY_US;
            } else {
                retry_bus(err, idle ? RETRY_US : 0);
            }
            return false;
        }
        probe_streak.count = 0;
        if (mode == MODE_WAIT || mode == MODE_FAILED) {
            if (esp_timer_get_time() < next_write_us) {
                stage = "cooldown";
                retry_us = next_write_us;
                return false;
            }
            if (!configure_fusion()) {
                attempted = true;
                state = ERROR_STATE;
                mode = MODE_FAILED;
                int64_t now = esp_timer_get_time();
                // An ACK followed by blank registers can otherwise keep
                // preflight stuck forever, without ever resetting the bus.
                bool persistent = sustained(&preflight_streak, now,
                                            last_error == ESP_OK ? NO_SAMPLE_US : IO_GRACE_US);
                // A failed configuration write already incurs at least a
                // second of silence. Do not wait eight such intervals.
                rebuild_pending = persistent ||
                                  (last_reg == REG_ALGORITHM && preflight_streak.count >= 2);
                retry_us = now + (persistent ? RETRY_US : FAST_RETRY_US);
                // A failed write might have reached the module.
                if (retry_us < next_write_us) retry_us = next_write_us;
            } else {
                preflight_streak.count = 0;
            }
            return false;
        }
        mode = MODE_SENT;
    }
    attempted = true;
    uint8_t sample[32];
    if (!read_sample(sample)) {
        int64_t now = esp_timer_get_time();
        // A module can keep acknowledging reads but never return a usable
        // sample. Give this case a separate, longer recovery threshold.
        bool stalled = sustained(&sample_streak, now, NO_SAMPLE_US);
        if (last_error == ESP_OK) {
            if (last_reg == REG_ACCEL) ++bad_accel;
            else ++bad_attitudes;
            io_streak.count = 0;
        } else {
            ++io_drops;
            if (sustained(&io_streak, now, IO_GRACE_US)) stalled = true;
        }
        if (stalled) retry_bus(last_error, 0);
        return false;
    }
    memcpy(out, sample, sizeof(sample));
    io_streak.count = sample_streak.count = 0;
    write_guard_us = SETTLE_US;
    next_write_us = 0;
    stage = "ready";
    state = READY;
    return true;
}
