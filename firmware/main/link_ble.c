#include "link_ble.h"

#include <stdatomic.h>
#include "esp_log.h"
#include "sdkconfig.h"
#include "nimble/nimble_port.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

static const char name[] = "LeanClub Lab";
// NimBLE stores 70f9000N-7b93-4e9c-a237-61ff9833ab10 least significant byte first.
#define ML_UUID(n) BLE_UUID128_INIT(0x10,0xab,0x33,0x98,0xff,0x61,0x37,0xa2, \
                                   0x9c,0x4e,0x93,0x7b,(n),0x00,0xf9,0x70)
static const ble_uuid128_t service_uuid = ML_UUID(1);
static const ble_uuid128_t rx_uuid = ML_UUID(2);
static const ble_uuid128_t tx_uuid = ML_UUID(3);
static uint16_t tx_handle;
// GAP transitions and the retry callback run on the same NimBLE event queue.
// Connection ownership is independent of CCCD notification subscriptions.
static bool started, synced, retry_pending;
static uint16_t peer = BLE_HS_CONN_HANDLE_NONE;
static struct ble_npl_callout adv_retry;
static unsigned backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;

// Low 16 bits are the subscribed connection handle. Change the generation on
// every subscription so a reused connection handle can't resume a partial send.
static _Atomic uint32_t session = BLE_HS_CONN_HANDLE_NONE;

bool link_ble_ready(void)
{
    return (uint16_t)atomic_load(&session) != BLE_HS_CONN_HANDLE_NONE;
}

static void end_session(void)
{
    if (link_ble_ready()) {
        atomic_fetch_or(&session, BLE_HS_CONN_HANDLE_NONE);
        app_ble_disconnected();
    }
}

static int access_chr(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt *ctx, void *arg)
{
    if (ctx->op != BLE_GATT_ACCESS_OP_WRITE_CHR || ctx->chr->uuid != &rx_uuid.u ||
        conn != (uint16_t)atomic_load(&session)) {
        return BLE_ATT_ERR_WRITE_NOT_PERMITTED;
    }
    // ATT writes can span mbufs. Deliver one complete write or reject it.
    uint8_t bytes[BLE_ATT_ATTR_MAX_LEN];
    uint16_t len;
    if (ble_hs_mbuf_to_flat(ctx->om, bytes, sizeof(bytes), &len) != 0 || !len) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    return app_ble_feed(bytes, len) ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static const struct ble_gatt_chr_def characteristics[] = {
    { .uuid = &rx_uuid.u, .access_cb = access_chr,
      .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP },
    { .uuid = &tx_uuid.u, .access_cb = access_chr,
      .flags = BLE_GATT_CHR_F_NOTIFY, .val_handle = &tx_handle },
    { 0 }
};
static const struct ble_gatt_svc_def services[] = {
    { .type = BLE_GATT_SVC_TYPE_PRIMARY, .uuid = &service_uuid.u,
      .characteristics = characteristics },
    { 0 }
};

static int gap_event(struct ble_gap_event *event, void *arg);

static void advertise(void)
{
    if (!synced || peer != BLE_HS_CONN_HANDLE_NONE || retry_pending ||
        ble_gap_adv_active()) return;
    uint8_t address_type = 0;
    // Flags + 128-bit service + full name exceed the 31-byte legacy ADV limit.
    const struct ble_hs_adv_fields adv = {
        .flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP,
        .uuids128 = &service_uuid, .num_uuids128 = 1, .uuids128_is_complete = 1,
    };
    const struct ble_hs_adv_fields rsp = {
        .name = (const uint8_t *)name, .name_len = sizeof(name) - 1, .name_is_complete = 1,
    };
    const struct ble_gap_adv_params params = {
        .conn_mode = BLE_GAP_CONN_MODE_UND, .disc_mode = BLE_GAP_DISC_MODE_GEN,
    };
    int rc = ble_hs_util_ensure_addr(0);
    if (!rc) rc = ble_hs_id_infer_auto(0, &address_type);
    if (!rc) rc = ble_gap_adv_set_fields(&adv);
    if (!rc) rc = ble_gap_adv_rsp_set_fields(&rsp);
    if (!rc) rc = ble_gap_adv_start(address_type, NULL, BLE_HS_FOREVER, &params, gap_event, NULL);
    if (!rc || ble_gap_adv_active()) {
        backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;
        return;
    }
    ESP_LOGW(name, "Advertising failed (%d), retry in %u ms", rc, backoff_ms);
    retry_pending = ble_npl_callout_reset(&adv_retry, pdMS_TO_TICKS(backoff_ms)) == 0;
    backoff_ms *= 2;
    if (backoff_ms > CONFIG_MOTION_BLE_ADV_MAX_MS) backoff_ms = CONFIG_MOTION_BLE_ADV_MAX_MS;
}

static void retry_advertising(struct ble_npl_event *event)
{
    retry_pending = false;
    advertise();
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status != 0) advertise();
        else if (peer == BLE_HS_CONN_HANDLE_NONE) peer = event->connect.conn_handle;
        break;
    case BLE_GAP_EVENT_DISCONNECT:
        if (event->disconnect.conn.conn_handle != peer) break;
        peer = BLE_HS_CONN_HANDLE_NONE;
        end_session();
        advertise();
        break;
    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        break;
    case BLE_GAP_EVENT_SUBSCRIBE:
        if (peer == BLE_HS_CONN_HANDLE_NONE || event->subscribe.conn_handle != peer ||
            event->subscribe.attr_handle != tx_handle) break;
        if (!event->subscribe.cur_notify) {
            end_session();
        } else if (!link_ble_ready()) {
            uint32_t next = (atomic_load(&session) & 0xffff0000U) + 0x10000U;
            atomic_store(&session, next | event->subscribe.conn_handle);
        }
        break;
    default:
        break;
    }
    return 0;
}

static void on_sync(void)
{
    synced = true;
    advertise();
}

static void on_reset(int reason)
{
    synced = false;
    peer = BLE_HS_CONN_HANDLE_NONE;
    ble_npl_callout_stop(&adv_retry);
    retry_pending = false;
    backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;
    end_session();
    ESP_LOGW(name, "BLE host reset (%d)", reason);
}

static void host_task(void *arg)
{
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t link_ble_start(void)
{
    if (started) return ESP_OK;
    esp_err_t err = nimble_port_init();
    if (err != ESP_OK) return err;
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    ble_svc_gap_init();
    ble_svc_gatt_init();
    int rc = ble_svc_gap_device_name_set(name);
    if (!rc) rc = ble_gatts_count_cfg(services);
    if (!rc) rc = ble_gatts_add_svcs(services);
    if (rc) {
        ESP_LOGE(name, "BLE service setup failed (%d)", rc);
        nimble_port_deinit();
        return ESP_FAIL;
    }
    if (ble_npl_callout_init(&adv_retry, nimble_port_get_dflt_eventq(),
                             retry_advertising, NULL) != 0) {
        nimble_port_deinit();
        return ESP_ERR_NO_MEM;
    }
    started = true;
    nimble_port_freertos_init(host_task);
    return ESP_OK;
}

unsigned link_ble_payload(void)
{
    uint16_t conn = (uint16_t)atomic_load(&session);
    if (conn == BLE_HS_CONN_HANDLE_NONE) return 20;
    uint16_t mtu = ble_att_mtu(conn);
    return mtu > 23 ? mtu - 3 : 20;
}

bool link_ble_send(const char *data, size_t len)
{
    uint32_t current = atomic_load(&session);
    uint16_t conn = (uint16_t)current;
    if (!data || !len || conn == BLE_HS_CONN_HANDLE_NONE) return false;
    uint16_t mtu = ble_att_mtu(conn);
    if (mtu < 23) return false;
    size_t payload = mtu - 3;
    if (payload > BLE_ATT_ATTR_MAX_LEN) payload = BLE_ATT_ATTR_MAX_LEN;
    // Bound the retry budget for the entire message, preserving USB service
    // even if a slow central keeps NimBLE's TX buffers full.
    int64_t deadline = esp_timer_get_time() + CONFIG_MOTION_BLE_TX_BUDGET_MS * 1000LL;
    while (len) {
        if (current != atomic_load(&session)) return false;
        uint16_t n = len < payload ? len : payload;
        struct os_mbuf *om = ble_hs_mbuf_from_flat(data, n);
        // ble_gatts_notify_custom consumes om even on failure.
        int rc = om ? ble_gatts_notify_custom(conn, tx_handle, om) : BLE_HS_ENOMEM;
        if (rc) {
            if ((rc != BLE_HS_ENOMEM && rc != BLE_HS_EBUSY && rc != BLE_HS_EAGAIN) ||
                esp_timer_get_time() >= deadline) return false;
            vTaskDelay(1);
            continue;
        }
        data += n;
        len -= n;
    }
    return true;
}
