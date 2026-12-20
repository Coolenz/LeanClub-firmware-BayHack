#include "link_ble.h"

#include <stdatomic.h>
#include "esp_log.h"
#include "sdkconfig.h"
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
// Only NimBLE's default event queue changes the peer and its deadlines.
// A delayed tick rechecks the current connection, even if a handle was reused.
static bool started, synced;
static uint16_t peer = BLE_HS_CONN_HANDLE_NONE;
static struct ble_npl_event watchdog;
static int64_t retry_adv_us, subscribe_by_us;
static unsigned terminate_attempts;
static unsigned backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;
enum { SUBSCRIBE_GRACE_US = 15000000, TERMINATE_RETRY_US = 2000000, FAST_ATTEMPTS = 3 };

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
    if (!synced || peer != BLE_HS_CONN_HANDLE_NONE || ble_gap_adv_active() ||
        esp_timer_get_time() < retry_adv_us) return;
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
        retry_adv_us = 0;
        backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;
        return;
    }
    ESP_LOGW(name, "Advertising failed (%d), retry in %u ms", rc, backoff_ms);
    retry_adv_us = esp_timer_get_time() + backoff_ms * 1000LL;
    backoff_ms *= 2;
    if (backoff_ms > CONFIG_MOTION_BLE_ADV_MAX_MS) backoff_ms = CONFIG_MOTION_BLE_ADV_MAX_MS;
}

static void forget_peer(void)
{
    peer = BLE_HS_CONN_HANDLE_NONE;
    subscribe_by_us = 0;
    terminate_attempts = 0;
    end_session();
}

static void wait_for_subscription(void)
{
    subscribe_by_us = esp_timer_get_time() + SUBSCRIBE_GRACE_US;
    terminate_attempts = 0;
}

static void retry_termination(void)
{
    // Back off after repeated stack errors. A stale peer must not occupy the
    // only connection indefinitely just because the controller was busy.
    subscribe_by_us = esp_timer_get_time() +
                      (terminate_attempts >= FAST_ATTEMPTS ? SUBSCRIBE_GRACE_US : TERMINATE_RETRY_US);
}

static void check_link(struct ble_npl_event *event)
{
    if (!synced) return;
    if (peer == BLE_HS_CONN_HANDLE_NONE) {
        advertise();
        return;
    }
    int rc = ble_gap_conn_find(peer, NULL);
    if (rc == BLE_HS_ENOTCONN) {
        forget_peer();
        advertise();
        return;
    }
    // A stalled IMU, idle stream or slow OTA is never a reason to disconnect.
    // Only release the single connection slot if TX is still unsubscribed.
    if (rc || link_ble_ready() || !subscribe_by_us || esp_timer_get_time() < subscribe_by_us) return;
    terminate_attempts++;
    rc = ble_gap_terminate(peer, BLE_ERR_REM_USER_CONN_TERM);
    ESP_LOGW(name, "No TX subscription, termination request %u (%d)", terminate_attempts, rc);
    // The controller still owns the slot until DISCONNECT or ENOTCONN.
    if (!rc || rc == BLE_HS_EALREADY) subscribe_by_us = 0;
    else retry_termination();
}

void link_ble_tick(void)
{
    // Only ble_sender calls this. A full NimBLE queue must never block the
    // shared ESP timer task that wakes the IMU sampler, or hold the TX mutex.
    static int64_t next_tick_us;
    if (!started) return;
    int64_t now = esp_timer_get_time();
    if (now < next_tick_us) return;
    const unsigned tick_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS < 200 ? CONFIG_MOTION_BLE_ADV_RETRY_MS : 200;
    next_tick_us = now + tick_ms * 1000LL;
    ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &watchdog);
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status != 0) advertise();
        else if (peer == BLE_HS_CONN_HANDLE_NONE) {
            peer = event->connect.conn_handle;
            wait_for_subscription();
        }
        break;
    case BLE_GAP_EVENT_DISCONNECT:
        if (event->disconnect.conn.conn_handle != peer) break;
        forget_peer();
        advertise();
        break;
    case BLE_GAP_EVENT_TERM_FAILURE:
        if (event->term_failure.conn_handle == peer && terminate_attempts && !link_ble_ready())
            retry_termination();
        break;
    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        break;
    case BLE_GAP_EVENT_SUBSCRIBE:
        if (peer == BLE_HS_CONN_HANDLE_NONE || event->subscribe.conn_handle != peer ||
            event->subscribe.attr_handle != tx_handle) break;
        if (!event->subscribe.cur_notify && link_ble_ready()) {
            end_session();
            wait_for_subscription();
        } else if (event->subscribe.cur_notify && !link_ble_ready()) {
            subscribe_by_us = 0;
            terminate_attempts = 0;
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
    forget_peer();
    retry_adv_us = 0;
    backoff_ms = CONFIG_MOTION_BLE_ADV_RETRY_MS;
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
    ble_npl_event_init(&watchdog, check_link, NULL);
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
