#include "update.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "esp_image_format.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include "mbedtls/constant_time.h"
#include "mbedtls/md.h"
#include "mbedtls/sha256.h"
#include "nvs.h"

#define TIMEOUT_US (30LL * 1000000)

// Buffer the first app descriptor even when the host sends tiny chunks.
// Don't invalidate the previous OTA slot for a bootloader or another project.
typedef struct {
    esp_image_header_t image;
    esp_image_segment_header_t first;
    esp_app_desc_t app;
} app_prefix_t;
_Static_assert(sizeof(app_prefix_t) == 288, "Unexpected ESP app layout");

static struct {
    const esp_partition_t *target;
    bool ble;
    bool opened;
    esp_ota_handle_t handle;
    size_t total;
    size_t offset;
    int64_t deadline;
    app_prefix_t prefix;
    uint8_t expected[32], proof[32];
    size_t last_offset;
    char last_block[4 * ((UPDATE_BLOCK_BYTES + 2) / 3) + 1];
    mbedtls_sha256_context sha;
} transfer;

static uint8_t chunk[UPDATE_BLOCK_BYTES];
static uint8_t device_key[32];
static bool key_ready;
static char nonce[33];
static int64_t nonce_deadline;

esp_err_t update_init(void)
{
    nvs_handle_t store;
    esp_err_t err = nvs_open("motion_ota", NVS_READWRITE, &store);
    if (err != ESP_OK) return err;

    size_t length = sizeof(device_key);
    err = nvs_get_blob(store, "ble_key", device_key, &length);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        esp_fill_random(device_key, sizeof(device_key));
        err = nvs_set_blob(store, "ble_key", device_key, sizeof(device_key));
        if (err == ESP_OK) err = nvs_commit(store);
    } else if (err == ESP_OK && length != sizeof(device_key)) {
        err = ESP_ERR_INVALID_SIZE;
    }
    nvs_close(store);
    key_ready = err == ESP_OK;
    return err;
}

bool update_busy(void)
{
    return transfer.target != NULL;
}

static void reset_transfer(void)
{
    if (!update_busy()) return;
    if (transfer.opened) esp_ota_abort(transfer.handle);
    mbedtls_sha256_free(&transfer.sha);
    memset(&transfer, 0, sizeof(transfer));
}

void update_tick(void)
{
    if (update_busy() && esp_timer_get_time() >= transfer.deadline) reset_transfer();
}

void update_ble_lost(void)
{
    nonce_deadline = 0;
    if (transfer.ble) reset_transfer();
}

void update_usb_lost(void)
{
    if (!transfer.ble) reset_transfer();
}

static const char digits[] = "0123456789abcdef";

static void encode_hex(const uint8_t *bytes, size_t length, char *out)
{
    for (size_t i = 0; i < length; ++i) {
        *out++ = digits[bytes[i] >> 4];
        *out++ = digits[bytes[i] & 15];
    }
    *out = 0;
}

static bool parse_hash(const char *s, uint8_t out[32])
{
    if (!s || strlen(s) != 64) return false;
    for (int i = 0; i < 32; ++i) {
        const char *a = strchr(digits, s[2*i]);
        const char *b = strchr(digits, s[2*i+1]);
        if (!a || !b) return false;
        out[i] = ((a - digits) << 4) | (b - digits);
    }
    return true;
}

static bool parse_decimal(const char *s, size_t *value)
{
    if (!s || !*s || (s[0] == '0' && s[1])) return false;
    size_t n = 0;
    for (; *s; ++s) {
        if (*s < '0' || *s > '9') return false;
        const unsigned digit = *s - '0';
        if (n > (SIZE_MAX - digit) / 10) return false;
        n = n * 10 + digit;
    }
    *value = n;
    return true;
}

// The MAC authenticates the eventual file digest and length. The key itself
// is returned only over the local wired link. Consume the nonce on any attempt.
static bool authenticated(const char *size, const char *sha, const char *mac)
{
    bool fresh = esp_timer_get_time() < nonce_deadline;
    nonce_deadline = 0;
    uint8_t received[32], expected[32];
    if (!key_ready || !fresh || !parse_hash(mac, received)) return false;
    char message[112];
    int n = snprintf(message, sizeof(message), "%s:%s:%s", nonce, size, sha);
    const mbedtls_md_info_t *md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    return n > 0 && (size_t)n < sizeof(message) && md &&
           mbedtls_md_hmac(md, device_key, sizeof(device_key),
                           (const unsigned char *)message, n, expected) == 0 &&
           mbedtls_ct_memcmp(received, expected, sizeof(expected)) == 0;
}

static const char *begin_update(bool ble, char **args)
{
    size_t size;
    const esp_partition_t *target = esp_ota_get_next_update_partition(NULL);
    if (!target || target == esp_ota_get_running_partition()) return "partition";
    if (!parse_decimal(args[1], &size) || size < sizeof(app_prefix_t) ||
        size > target->size) return "size";
    if (!parse_hash(args[2], transfer.expected)) return "sha256";
    if (ble && !authenticated(args[1], args[2], args[3])) return "auth";
    nonce_deadline = 0;
    if (ble) parse_hash(args[3], transfer.proof);
    transfer.target = target;
    transfer.total = size;
    transfer.ble = ble;
    mbedtls_sha256_init(&transfer.sha);
    if (mbedtls_sha256_starts(&transfer.sha, 0) != 0) return "hash";
    return NULL;
}

static const char *open_image(void)
{
    const app_prefix_t *p = &transfer.prefix;
    if (p->image.magic != ESP_IMAGE_HEADER_MAGIC ||
        p->image.chip_id != ESP_CHIP_ID_ESP32S3 ||
        p->first.data_len < sizeof(esp_app_desc_t) ||
        p->app.magic_word != ESP_APP_DESC_MAGIC_WORD) return "image";
    // The bridge accepts the original ID and its single named successor.
    const char *running = esp_app_get_description()->project_name;
    if (strncmp(p->app.project_name, running, sizeof(p->app.project_name)) != 0 &&
        !(strcmp(running, "motionlab") == 0 &&
          strncmp(p->app.project_name, "leanclub_lab", sizeof(p->app.project_name)) == 0))
        return "project";
    // Sector-by-sector erase avoids a long stall on the BLE connection.
    if (esp_ota_begin(transfer.target, OTA_WITH_SEQUENTIAL_WRITES,
                      &transfer.handle) != ESP_OK) return "begin";
    transfer.opened = true;
    if (esp_ota_write(transfer.handle, p, sizeof(*p)) != ESP_OK) return "write";
    return NULL;
}

static const char *write_chunk(const char *offset_text, const char *encoded)
{
    size_t offset, length = 0;
    if (!parse_decimal(offset_text, &offset) || offset != transfer.offset) return "offset";
    size_t chars = strlen(encoded);
    if (chars >= sizeof(transfer.last_block) || chars % 4 || strpbrk(encoded, "\r\n\t") ||
        mbedtls_base64_decode(chunk, sizeof(chunk), &length,
                              (const unsigned char *)encoded, chars) != 0 ||
        !length) return "base64";
    if (length > transfer.total - offset) return "size";
    if (mbedtls_sha256_update(&transfer.sha, chunk, length) != 0) return "hash";

    size_t used = 0;
    if (!transfer.opened) {
        size_t need = sizeof(transfer.prefix) - offset;
        used = length < need ? length : need;
        memcpy((uint8_t *)&transfer.prefix + offset, chunk, used);
        if (used == need) {
            const char *err = open_image();
            if (err) return err;
        }
    }
    if (length > used &&
        esp_ota_write(transfer.handle, chunk + used, length - used) != ESP_OK) return "write";
    if (transfer.ble) {
        transfer.last_offset = offset;
        memcpy(transfer.last_block, encoded, chars + 1);
    }
    transfer.offset += length;
    return NULL;
}

static const char *finish_update(void)
{
    if (transfer.offset != transfer.total || !transfer.opened) return "incomplete";
    uint8_t digest[32];
    if (mbedtls_sha256_finish(&transfer.sha, digest) != 0 ||
        mbedtls_ct_memcmp(transfer.expected, digest, sizeof(digest))) return "sha256";

    // esp_ota_end consumes the handle even if validation fails.
    transfer.opened = false;
    if (esp_ota_end(transfer.handle) != ESP_OK) return "verify";
    esp_partition_pos_t part = { .offset = transfer.target->address, .size = transfer.total };
    esp_image_metadata_t metadata = {0};
    if (esp_image_get_metadata(&part, &metadata) != ESP_OK ||
        metadata.image_len != transfer.total) return "length";
    if (esp_ota_set_boot_partition(transfer.target) != ESP_OK) return "boot";
    return NULL;
}

bool update_command(bool ble, char *line, char *response, size_t capacity)
{
    update_tick();
    char *args[5], *save = NULL;
    size_t count = 0;
    for (char *s = strtok_r(line, " ", &save); s && count < 5;
         s = strtok_r(NULL, " ", &save)) {
        args[count++] = s;
    }
    const char *cmd = count ? args[0] : "";
    const char *err = NULL;
    bool finish = false;
    if (update_busy() && transfer.ble != ble) {
        snprintf(response, capacity, "ERR busy");
        return false;
    }
    if (count == 1 && !strcmp(cmd, "ABORT")) {
        reset_transfer();
        nonce_deadline = 0;
        snprintf(response, capacity, "OK");
        return false;
    }
    if (!update_busy() && count == 1 && !strcmp(cmd, "KEY")) {
        if (ble || !key_ready || capacity < 69) {
            snprintf(response, capacity, "ERR key");
        } else {
            memcpy(response, "KEY ", 4);
            encode_hex(device_key, sizeof(device_key), response + 4);
        }
        return false;
    }
    if (!update_busy() && count == 1 && !strcmp(cmd, "CHALLENGE")) {
        if (!key_ready) {
            snprintf(response, capacity, "ERR key");
        } else {
            if (esp_timer_get_time() >= nonce_deadline) {
                uint8_t random[16];
                esp_fill_random(random, sizeof(random));
                encode_hex(random, sizeof(random), nonce);
                nonce_deadline = esp_timer_get_time() + TIMEOUT_US;
            }
            snprintf(response, capacity, "CHALLENGE %s", nonce);
        }
        return false;
    }
    // BLE uses stop-and-wait. Only the authenticated, active connection can
    // repeat its BEGIN or the last acknowledged DATA. Never renew a lease
    // on replay. A disconnect clears this entire cache with the transfer.
    if (ble && update_busy() && count == 4 && !strcmp(cmd, "BEGIN")) {
        size_t total;
        uint8_t hash[32], proof[32];
        bool same = parse_decimal(args[1], &total) && total == transfer.total &&
                    parse_hash(args[2], hash) && parse_hash(args[3], proof) &&
                    !mbedtls_ct_memcmp(hash, transfer.expected, sizeof(hash)) &&
                    !mbedtls_ct_memcmp(proof, transfer.proof, sizeof(proof));
        if (same) snprintf(response, capacity, "ACK %zu", transfer.offset);
        else snprintf(response, capacity, "ERR busy");
        return false;
    }
    if (ble && update_busy() && count == 3 && !strcmp(cmd, "DATA")) {
        size_t offset;
        if (!parse_decimal(args[1], &offset) || offset != transfer.offset) {
            if (transfer.offset && parse_decimal(args[1], &offset) &&
                offset == transfer.last_offset && !strcmp(args[2], transfer.last_block))
                snprintf(response, capacity, "ACK %zu", transfer.offset);
            else snprintf(response, capacity, "ERR offset");
            return false;
        }
    }
    if (!update_busy() && count == (ble ? 4 : 3) && !strcmp(cmd, "BEGIN")) {
        err = begin_update(ble, args);
    } else if (update_busy() && count == 3 && !strcmp(cmd, "DATA")) {
        err = write_chunk(args[1], args[2]);
    } else if (update_busy() && count == 1 && !strcmp(cmd, "END")) {
        err = finish_update();
        finish = true;
    } else {
        snprintf(response, capacity, "ERR %s", update_busy() ? "busy" : "command");
        return false;
    }
    if (err) {
        reset_transfer();
        snprintf(response, capacity, "ERR %s", err);
    } else if (finish) {
        reset_transfer();
        snprintf(response, capacity, "DONE");
        return true;
    } else {
        transfer.deadline = esp_timer_get_time() + TIMEOUT_US;
        snprintf(response, capacity, "ACK %zu", transfer.offset);
    }
    return false;
}
