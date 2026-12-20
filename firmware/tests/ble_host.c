// Only the clock, stack and OS are simulated. Drive the real GAP callback.
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>

typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL, BLE_HS_ENOTCONN, BLE_HS_EALREADY, BLE_HS_EBUSY, BLE_HS_ENOMEM,
       BLE_HS_EAGAIN, BLE_ERR_REM_USER_CONN_TERM, BLE_GAP_EVENT_CONNECT, BLE_GAP_EVENT_DISCONNECT,
       BLE_GAP_EVENT_SUBSCRIBE, BLE_GAP_EVENT_TERM_FAILURE, BLE_GAP_EVENT_ADV_COMPLETE,
       BLE_HS_CONN_HANDLE_NONE = 0xffff, CONFIG_MOTION_BLE_ADV_RETRY_MS = 200,
       CONFIG_MOTION_BLE_ADV_MAX_MS = 5000, CONFIG_MOTION_BLE_TX_BUDGET_MS = 4 };
struct ble_gap_event {
    int type;
    struct { uint16_t conn_handle; int status; } connect, term_failure;
    struct { struct { uint16_t conn_handle; } conn; } disconnect;
    struct { uint16_t conn_handle, attr_handle; bool cur_notify; } subscribe;
};
static int64_t now;
static int ads, terminations, losses, find_rc, term_rc, adv_rc, init_rc, service_rc, posts;
static bool advertising;
static uint16_t live_peer;
static struct { void (*sync_cb)(void); void (*reset_cb)(int); } ble_hs_cfg;
struct ble_npl_event { void (*run)(struct ble_npl_event *); bool queued; };
static int64_t esp_timer_get_time(void) { return now; }
#define ble_npl_event_init(e,fn,a) ((e)->run = (fn))
#define ble_npl_eventq_put(q,e) (assert((e)->run), posts++, (e)->queued = true)
#define ble_gap_adv_active() advertising
#define ble_gap_adv_start(a,b,c,d,e,f) (assert(!advertising && (d)->conn_mode), ads++, advertising = !adv_rc, adv_rc)
#define ble_gap_conn_find(h,d) (assert((h) == live_peer), find_rc)
#define ble_gap_terminate(h,r) (assert((h) == live_peer && (r) == BLE_ERR_REM_USER_CONN_TERM), terminations++, term_rc)
void app_ble_disconnected(void) { losses++; }

// GATT and payload plumbing are outside this test.
typedef struct { int u; } ble_uuid128_t;
struct ble_gatt_access_ctxt { int op; struct ble_gatt_chr_def *chr; };
struct ble_gatt_chr_def { const int *uuid; int (*access_cb)(uint16_t,uint16_t,struct ble_gatt_access_ctxt *,void *); int flags; uint16_t *val_handle; };
struct ble_gatt_svc_def { int type; const int *uuid; const struct ble_gatt_chr_def *characteristics; };
struct ble_hs_adv_fields { int flags; const ble_uuid128_t *uuids128; int num_uuids128, uuids128_is_complete; const uint8_t *name; int name_len, name_is_complete; };
struct ble_gap_adv_params { int conn_mode, disc_mode; };
enum { BLE_GATT_ACCESS_OP_WRITE_CHR, BLE_ATT_ERR_WRITE_NOT_PERMITTED, BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN,
       BLE_ATT_ERR_INSUFFICIENT_RES, BLE_GATT_CHR_F_WRITE, BLE_GATT_CHR_F_WRITE_NO_RSP, BLE_GATT_CHR_F_NOTIFY,
       BLE_GATT_SVC_TYPE_PRIMARY, BLE_HS_ADV_F_DISC_GEN, BLE_HS_ADV_F_BREDR_UNSUP, BLE_GAP_CONN_MODE_UND,
       BLE_GAP_DISC_MODE_GEN, BLE_ATT_ATTR_MAX_LEN = 512 };
#define BLE_UUID128_INIT(...) {0}
#define ESP_LOGW(...) ((void)0)
#define ESP_LOGE(...) ((void)0)
#define nimble_port_init() init_rc
#define nimble_port_deinit() ((void)0)
#define nimble_port_run() ((void)0)
#define nimble_port_freertos_init(fn) ((void)(fn))
#define nimble_port_freertos_deinit() ((void)0)
#define ble_svc_gap_init() ((void)0)
#define ble_svc_gatt_init() ((void)0)
#define ble_svc_gap_device_name_set(n) ((void)(n), 0)
#define ble_gatts_count_cfg(s) ((void)(s), 0)
#define ble_gatts_add_svcs(s) service_rc
#define ble_hs_util_ensure_addr(x) 0
#define ble_hs_id_infer_auto(x,a) ((void)(a), 0)
#define ble_gap_adv_set_fields(f) ((void)(f), 0)
#define ble_gap_adv_rsp_set_fields(f) ((void)(f), 0)
#define ble_hs_mbuf_to_flat(m,b,s,l) (*(l) = 0, 0)
#define ble_att_mtu(c) 23
#define ble_hs_mbuf_from_flat(d,n) NULL
#define ble_gatts_notify_custom(c,h,o) 0
#define vTaskDelay(t) ((void)0)
bool app_ble_feed(const uint8_t *bytes, size_t len) { return false; }
#include "link_ble.c"

static void advance(int ms)
{
    now += ms * 1000LL;
    link_ble_tick();
    if (!watchdog.queued) return;
    watchdog.queued = false;
    watchdog.run(&watchdog);
}

static void connect_peer(uint16_t handle)
{
    assert(advertising);
    advertising = false;
    live_peer = handle;
    gap_event(&(struct ble_gap_event){.type=BLE_GAP_EVENT_CONNECT, .connect={handle,0}}, NULL);
}

static void notify(uint16_t handle, bool enabled)
{
    gap_event(&(struct ble_gap_event){.type=BLE_GAP_EVENT_SUBSCRIBE,
                                    .subscribe={handle,tx_handle,enabled}}, NULL);
}

static void disconnect_peer(uint16_t handle)
{
    gap_event(&(struct ble_gap_event){.type=BLE_GAP_EVENT_DISCONNECT,
                                    .disconnect.conn.conn_handle=handle}, NULL);
}

int main(void)
{
    advance(0); // NVS may have failed before the caller even started BLE.
    init_rc = ESP_FAIL;
    assert(link_ble_start() == ESP_FAIL);
    advance(500);
    init_rc = 0;
    service_rc = ESP_FAIL;
    assert(link_ble_start() == ESP_FAIL);
    advance(500);
    assert(!posts);
    service_rc = 0;
    assert(link_ble_start() == ESP_OK);
    advance(1000);
    assert(!ads && posts == 1);
    adv_rc = BLE_HS_EBUSY;
    ble_hs_cfg.sync_cb();
    for (int i = 0; i < 199; i++) advance(1);
    assert(ads == 1 && posts == 1);
    advance(1); assert(ads == 2 && posts == 2);
    adv_rc = 0;
    advance(200); advance(199); assert(ads == 2);
    advance(1); assert(ads == 3 && advertising);
    advertising = false; // No ADV_COMPLETE callback.
    advance(200); assert(ads == 4 && advertising);

    connect_peer(7);
    advance(14800); advance(199); assert(!terminations);
    notify(8, true); // Another handle must not disarm the deadline.
    advance(1); assert(terminations == 1 && !advertising);
    advance(30000); assert(terminations == 1 && !advertising);
    disconnect_peer(7);
    assert(advertising && !losses);

    connect_peer(7);
    notify(7, true);
    notify(8, false);
    disconnect_peer(8);
    advance(3600000); // No IMU frames or client writes for an hour.
    assert(link_ble_ready() && !losses && terminations == 1);
    notify(7, false);
    advance(14999);
    notify(7, true);
    advance(60000);
    assert(link_ble_ready() && losses == 1 && terminations == 1);
    notify(7, false);
    now += 15000000;
    link_ble_tick(); // A queued check must not terminate a new connection reusing 7.
    assert(watchdog.queued && terminations == 1);
    disconnect_peer(7);
    connect_peer(7);
    advance(1); assert(terminations == 1 && losses == 2);
    find_rc = BLE_HS_EBUSY;
    advance(15000); assert(terminations == 1 && !advertising);
    find_rc = 0;
    term_rc = BLE_HS_EBUSY;
    advance(200); assert(terminations == 2);
    advance(1800); advance(199); assert(terminations == 2);
    advance(1); advance(2000); advance(14800);
    assert(terminations == 4 && !advertising);
    advance(200);
    assert(terminations == 5 && !advertising);
    find_rc = BLE_HS_ENOTCONN;
    advance(200); assert(advertising);

    find_rc = term_rc = 0;
    connect_peer(9);
    notify(9, true);
    ble_hs_cfg.reset_cb(1);
    advance(30000);
    assert(!link_ble_ready() && losses == 3 && !advertising && terminations == 5);
    ble_hs_cfg.sync_cb();
    assert(advertising);
    connect_peer(10);
    notify(10, true);
    advance(60000);
    notify(10, false);
    advance(14800); advance(199); assert(terminations == 5 && losses == 4);
    notify(10, false); // A duplicate CCCD event cannot restart the grace period.
    advance(1); assert(terminations == 6 && !advertising);
    gap_event(&(struct ble_gap_event){.type=BLE_GAP_EVENT_TERM_FAILURE,
                                     .term_failure={10,BLE_HS_EBUSY}}, NULL);
    advance(1800); advance(199); assert(terminations == 6);
    advance(1); assert(terminations == 7);
    disconnect_peer(10);
    assert(advertising && losses == 4);
    puts("BLE watchdog, subscription grace and advertising recovery passed");
    return 0;
}
