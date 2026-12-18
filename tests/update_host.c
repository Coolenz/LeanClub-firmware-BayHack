// Host-only IDF/mbedTLS shims. Run via test_update.py, never on the board.
#define __USE_MINGW_ANSI_STDIO 1
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
// This test process parses one command at a time.
#define strtok_r(s, sep, ctx) ((void)(ctx), strtok(s, sep))
#endif

// Python handles byte operations using hashlib, hmac and a bytearray partition.
static int rpc(const char *op, const void *data, size_t n, void *out, size_t cap)
{
    printf("@%s %u\n", op, (unsigned)n);
    if (n) assert(fwrite(data, 1, n, stdout) == n);
    fflush(stdout);
    int32_t length;
    assert(fread(&length, 4, 1, stdin) == 1);
    if (length > 0) {
        assert((size_t)length <= cap);
        assert(fread(out, 1, length, stdin) == (size_t)length);
    }
    return length;
}
#define call(op) rpc(op, NULL, 0, NULL, 0)

typedef int esp_err_t, esp_ota_handle_t, nvs_handle_t;
enum { ESP_OK, ESP_ERR_NVS_NOT_FOUND, ESP_ERR_INVALID_SIZE, NVS_READWRITE,
       ESP_IMAGE_HEADER_MAGIC = 0xe9, ESP_CHIP_ID_ESP32S3 = 9 };
#define OTA_WITH_SEQUENTIAL_WRITES 0xfffffffeU
#define ESP_APP_DESC_MAGIC_WORD 0xabcd5432U
typedef struct { uint8_t magic, pad[11]; uint16_t chip_id; uint8_t tail[10]; } esp_image_header_t;
typedef struct { uint32_t addr, data_len; } esp_image_segment_header_t;
typedef struct { uint32_t magic_word; char pad[44], project_name[32], tail[176]; } esp_app_desc_t;
typedef struct { uint32_t address, size; } esp_partition_t;
typedef struct { uint32_t offset, size; } esp_partition_pos_t;
typedef struct { uint32_t image_len; } esp_image_metadata_t;
static esp_app_desc_t current_app = { .project_name = "motionlab" };
static esp_partition_t active = {0x10000, 0x1f0000}, standby = {0x200000, 0x1f0000};
static int64_t now;
static int64_t esp_timer_get_time(void) { return now; }
static void esp_fill_random(void *dest, size_t n) { static int seed; memset(dest, ++seed, n); }
#define nvs_open(ns, mode, ptr) (*(ptr) = 1, 0)
#define nvs_get_blob(...) ESP_ERR_NVS_NOT_FOUND
#define nvs_set_blob(...) 0
#define nvs_commit(h) 0
#define nvs_close(h) ((void)(h))
#define esp_app_get_description() (&current_app)
#define esp_ota_get_running_partition() (&active)
#define esp_ota_get_next_update_partition(arg) (&standby)
static int esp_ota_begin(const esp_partition_t *part, size_t mode, esp_ota_handle_t *h)
{
    assert(part == &standby && mode == OTA_WITH_SEQUENTIAL_WRITES);
    *h = 3;
    return call("begin");
}
#define esp_ota_write(h, data, n) (assert((h) == 3), rpc("write", data, n, NULL, 0))
#define esp_ota_abort(h) (assert((h) == 3), call("abort"))
#define esp_ota_end(h) (assert((h) == 3), call("end"))
#define esp_ota_set_boot_partition(p) (assert((p) == &standby), call("boot"))
static int esp_image_get_metadata(const esp_partition_pos_t *p, esp_image_metadata_t *m)
{
    assert(p->offset == standby.address);
    return rpc("metadata", NULL, 0, &m->image_len, 4) == 4 ? 0 : -1;
}

typedef int mbedtls_sha256_context, mbedtls_md_info_t;
#define mbedtls_sha256_init(ctx) ((void)0)
#define mbedtls_sha256_free(ctx) ((void)0)
#define mbedtls_sha256_starts(ctx, type) call("start")
#define mbedtls_sha256_update(ctx, data, n) rpc("hash", data, n, NULL, 0)
#define mbedtls_sha256_finish(ctx, out) (rpc("digest", NULL, 0, out, 32) != 32)
#define mbedtls_ct_memcmp memcmp
#define mbedtls_md_info_from_type(t) (&(const int){1})
static int mbedtls_md_hmac(const int *md, const uint8_t *key, size_t k,
                           const uint8_t *data, size_t n, uint8_t *out)
{
    uint8_t buf[160];
    assert(md && k == 32 && k + n <= sizeof(buf));
    memcpy(buf, key, k);
    memcpy(buf + k, data, n);
    return rpc("mac", buf, k + n, out, 32) != 32;
}
static int mbedtls_base64_decode(uint8_t *buf, size_t cap, size_t *len,
                                const uint8_t *data, size_t n)
{
    int size = rpc("decode", data, n, buf, cap);
    if (size < 0) return -1;
    *len = size;
    return 0;
}

#include "update.c"

int main(void)
{
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    assert(update_init() == ESP_OK);
    char input[1200];
    while (fgets(input, sizeof(input), stdin)) {
        char reply[192] = "-";
        bool restart = false;
        input[strcspn(input, "\r\n")] = 0;
        if (!strcmp(input, "lost_usb")) update_usb_lost();
        else if (!strcmp(input, "lost_ble")) update_ble_lost();
        else if (!strncmp(input, "tick ", 5)) {
            now += atol(input + 5);
            update_tick();
        } else {
            restart = update_command(input[0] == 'B', input + 2, reply, sizeof(reply));
        }
        printf("%d %d %s\n", update_busy(), restart, reply);
        fflush(stdout);
    }
}
