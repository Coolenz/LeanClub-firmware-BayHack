// Compile the production sensor driver with an in-memory I²C target.
#include <stdint.h>
#include <stdbool.h>
#include <math.h>
#include <assert.h>
#include <string.h>
#include <stdio.h>
#include "telemetry.h"

typedef int esp_err_t;
typedef void *i2c_master_bus_handle_t, *i2c_master_dev_handle_t;
typedef struct {
    int i2c_port,sda_io_num,scl_io_num,clk_source,glitch_ignore_cnt;
    struct { bool enable_internal_pullup; } flags;
} i2c_master_bus_config_t;
typedef struct { int dev_addr_length,device_address,scl_speed_hz,scl_wait_us; } i2c_device_config_t;
enum {ESP_OK=0, ESP_ERR_INVALID_ARG, ESP_ERR_NOT_FOUND, ESP_ERR_TIMEOUT, ESP_ERR_INVALID_STATE, I2C_NUM_0=0,
      CONFIG_MOTION_SDA=17, CONFIG_MOTION_SCL=16, I2C_CLK_SRC_DEFAULT=0, I2C_ADDR_BIT_LEN_7=7};
static int64_t now,last_write;
static int calls,probes,exists,fail_reg,writes,fail_write,bus_timeout;
static int resets, fail_new, fail_add, fail_remove, fail_delete, fail_gpio;
static bool attached, created;
static bool corrupt_adjacent;
static size_t next_address;
static int adjacent_reads;
static int accel_reads;
static const int16_t *confirm_axes;
static bool fail_confirm;
static uint8_t map[64];
static int64_t esp_timer_get_time(void) { return now; }
static int i2c_del_master_bus(void *bus) {
    assert(bus==map && created && !attached);
    if(fail_delete)return ESP_ERR_TIMEOUT;
    created=false;
    return ESP_OK;
}
static int i2c_master_bus_reset(void *bus) {
    assert(bus==map && created);
    resets++;
    return bus_timeout?ESP_ERR_TIMEOUT:ESP_OK;
}
static int i2c_master_bus_rm_device(void *imu) {
    assert(imu==map && created && attached);
    if(fail_remove)return ESP_ERR_TIMEOUT;
    attached=false;
    return ESP_OK;
}
typedef struct { uint64_t pin_bit_mask; int mode,pull_up_en,pull_down_en,intr_type; } gpio_config_t;
enum { GPIO_MODE_INPUT=1, GPIO_MODE_INPUT_OUTPUT_OD=2, GPIO_PULLUP_ENABLE=1,
       GPIO_PULLDOWN_DISABLE=0, GPIO_INTR_DISABLE=0 };
#define pdMS_TO_TICKS(t) (t)
#define vTaskDelay(t) (now+=(t)*1000)
static bool sda_released=true, scl_released=true, drive_scl, drive_sda;
static bool hold_scl;
static int held_clocks, pulses, stops, stretch_on_pulse, stretch_ticks;
static void esp_rom_delay_us(int us) { now+=us; }
static int gpio_get_level(int pin) {
    if(pin==CONFIG_MOTION_SDA) return sda_released && !held_clocks;
    assert(pin==CONFIG_MOTION_SCL);
    if(stretch_ticks>0){stretch_ticks--;return 0;}
    return scl_released && !hold_scl;
}
static int gpio_set_direction(int pin,int mode) {
    assert(!created && mode==GPIO_MODE_INPUT);
    if(pin==CONFIG_MOTION_SCL){scl_released=true;drive_scl=false;}
    else {assert(pin==CONFIG_MOTION_SDA);sda_released=true;drive_sda=false;}
    return ESP_OK;
}
static int gpio_set_level(int pin,int level) {
    assert(!created && !attached);
    if(pin==CONFIG_MOTION_SDA) {
        assert(drive_sda||level);
        if(!level)assert(!scl_released);
        if(!sda_released && level){
            assert(gpio_get_level(CONFIG_MOTION_SCL));
            stops++;
        }
        sda_released=level;
    } else {
        assert(pin==CONFIG_MOTION_SCL && (drive_scl||level));
        if(!scl_released && level && sda_released) {
            pulses++;
            if(held_clocks>0)held_clocks--;
            if(stretch_on_pulse==pulses)stretch_ticks=600;
        }
        scl_released=level;
    }
    return ESP_OK;
}
static int gpio_config(const gpio_config_t *pins) {
    assert(!created && !attached);
    if(fail_gpio)return ESP_ERR_TIMEOUT;
    assert(pins->pin_bit_mask==((1ULL<<17) | (1ULL<<16)));
    assert(pins->pull_up_en==1 && sda_released && scl_released);
    assert(pins->mode==GPIO_MODE_INPUT||pins->mode==GPIO_MODE_INPUT_OUTPUT_OD);
    drive_sda=drive_scl=(pins->mode==GPIO_MODE_INPUT_OUTPUT_OD);
    return ESP_OK;
}
static int i2c_new_master_bus(const i2c_master_bus_config_t *cfg, void **bus) {
    assert(cfg->sda_io_num==17 && cfg->scl_io_num==16);
    assert(!created);
    assert(!drive_scl && !drive_sda && !hold_scl && !held_clocks);
    if(fail_new)return ESP_ERR_TIMEOUT;
    created=true;
    *bus=map;
    return ESP_OK;
}
static int i2c_master_bus_add_device(void *bus, const i2c_device_config_t *dev,void **imu) {
    assert(bus==map && dev->device_address==0x23 && dev->scl_speed_hz==100000);
    assert(dev->scl_wait_us==5000);
    assert(created && !attached);
    if(fail_add)return ESP_ERR_TIMEOUT;
    attached=true;
    *imu=map;
    return ESP_OK;
}
static int i2c_master_probe(void *bus,int addr,int timeout) {
    probes++;
    assert(bus==map && created && attached && addr==0x23 && timeout==20);
    if(bus_timeout) return ESP_ERR_TIMEOUT;
    return exists?ESP_OK:ESP_ERR_NOT_FOUND;
}
static int i2c_master_transmit_receive(void *dev,const uint8_t *reg,size_t n,void *dst,size_t len,int timeout) {
    assert(dev==map && created && attached && n==1 && timeout==20 && *reg + len <= 0x32);
    calls++;
    if(bus_timeout) return ESP_ERR_TIMEOUT;
    if(!exists) return ESP_ERR_NOT_FOUND;
    if(*reg==fail_reg) return ESP_ERR_INVALID_STATE;
    if(confirm_axes && *reg==0x04 && ++accel_reads==2) {
        assert(len==6);
        if(fail_confirm)return ESP_ERR_TIMEOUT;
        memcpy(dst,confirm_axes,len);
        return ESP_OK;
    }
    memcpy(dst,map+*reg,len);
    if(corrupt_adjacent) {
        if(*reg==next_address) {
            ((uint8_t *)dst)[0]=0;
            adjacent_reads++;
        }
        next_address=*reg+len;
    }
    return ESP_OK;
}
static int i2c_master_transmit(void *dev,const uint8_t *bytes,size_t n,int timeout) {
    assert(dev==map && exists && timeout==20);
    assert(n==2 && bytes[0]==0x61 && bytes[1]==6);
    assert(!writes || now-last_write>=1000000);
    last_write=now;
    ++writes;
    return fail_write?ESP_ERR_NOT_FOUND:ESP_OK;
}
#include "sensor.c"

static uint8_t out[32];

// A failed read, setup transaction or idle slot must leave the caller's entire
// sample untouched, including when the last register read was the one to fail.
static void no_sample(bool attempted_read) {
    uint8_t previous[32];
    memcpy(previous,out,sizeof(out));
    assert(!sensor_poll(out) && sensor_attempted()==attempted_read);
    assert(!memcmp(previous,out,sizeof(out)));
}

static void ready(void) {
    assert(!strcmp(sensor_status(),"ready") && !strcmp(sensor_mode(),"sent"));
}

static unsigned diagnostic(const char *key) {
    char diag[218];
    int before=calls, probed=probes;
    sensor_diagnostics(diag,sizeof(diag));
    assert(calls==before && probes==probed);
    assert(strstr(diag,"stage=ready") && strstr(diag,"cached=1") && strstr(diag,"26:"));
    const char *entry=strstr(diag,key);
    unsigned value;
    assert(entry && sscanf(entry+strlen(key),"%u",&value)==1);
    return value;
}

// A single missed probe after switching modes should just defer the first
// sample. It must not force another configuration write.
static void check_settle(bool timeout) {
    char diag[218];
    int initial=resets, configured=writes, before=calls, probed=probes;
    assert(now==last_write && !strcmp(sensor_mode(),"wait"));
    now+=999999;
    sensor_diagnostics(diag,sizeof(diag));
    assert(strstr(diag,"stage=settle"));
    no_sample(false);
    assert(probes==probed && calls==before);
    now++;
    bus_timeout=timeout;
    exists=timeout;
    no_sample(true);
    bus_timeout=0;
    exists=1;
    now+=39999;
    no_sample(false);
    assert(probes==probed+1 && calls==before);
    now++;
    assert(sensor_poll(out) && sensor_attempted());
    ready();
    assert(resets==initial && writes==configured && calls==before+5);
}

static void check_startup(void) {
    fail_new=1;
    assert(sensor_init()==ESP_ERR_TIMEOUT);
    no_sample(false);
    fail_new=0;
    now+=1000000;
    no_sample(true); // Initial address probe, IMU absent.
    assert(probes==1 && !calls && !writes && !strcmp(sensor_status(),"missing"));
    exists=1;
    int16_t axes[9]={-45,99,2048,123,-831,2345,600,700,-2100};
    float q[4]={.5f,-.5f,.5f,-.5f}, rpy[3]={1.57079633f,0,4.71238898f};
    memcpy(map+4,axes,18); memcpy(map+22,q,16); memcpy(map+38,rpy,12);
    // A responding address alone must not trigger a configuration write.
    now+=39999;
    no_sample(false);
    now++;
    no_sample(true); // All-zero version.
    assert(!writes);
    now+=40000;
    memset(map+1,0xff,3);
    no_sample(true);
    assert(!writes);
    now+=40000;
    memcpy(map+1,"\x01\x00\x02",3);
    memset(map+22,0,16);
    no_sample(true);
    assert(!writes);
    now+=40000;
    memcpy(map+22,q,16);
    fail_reg=1;
    no_sample(true);
    assert(!writes && !resets);
    fail_reg=0;
    // Preflight rejects a blank sample, then confirms a real axis-aligned one.
    memset(map+REG_ACCEL,0,6);
    int before=calls;
    now+=40000;
    no_sample(true);
    assert(calls==before+6 && !writes && !resets);
    memcpy(map+REG_ACCEL+4,axes+2,2);
    before=calls;
    now+=40000;
    no_sample(false); // No preflight sample is published.
    assert(calls==before+7 && writes==1 && !resets);
    memcpy(map+REG_ACCEL,axes,6);
    check_settle(false);
    assert(!memcmp(axes,out,18));
    int16_t expected[]={8192,-8192,8192,-8192,9000,0,-9000};
    assert(!memcmp(expected,out+18,14));

    // Each write may have reached the sensor even if its ACK was lost.
    // Successful sampling clears the backoff for a new loss.
    int sda_high, scl_high;
    assert(sensor_recover(&sda_high,&scl_high)==0);
    assert(sda_high==16 && scl_high==16 && !strcmp(sensor_mode(),"wait"));
    fail_write=1;
    const int guard[]={1,2,4,5,5};
    for(int i=0;i<5;i++) {
        no_sample(true);
        assert(writes==2+i && !strcmp(sensor_mode(),"failed"));
        now=last_write+guard[i]*1000000-1;
        no_sample(false);
        assert(writes==2+i);
        now++;
    }
    fail_write=0;
    no_sample(false);
    assert(writes==7);
    check_settle(true);
    puts("PASS   identity, preflight, 40 ms retries, 1 s settle, failed write guard, manual recovery, attitude and raw axes");
}

static void check_cached_block(const char *diag, unsigned reg, unsigned len) {
    char expected[5+2*16];
    assert(len<=16);
    snprintf(expected,sizeof(expected)," %02x:",reg);
    for(unsigned i=0;i<len;i++)
        snprintf(expected+4+2*i,3,"%02x",(unsigned)map[reg+i]);
    assert(strstr(diag,expected));
}

static void check_read_order(void) {
    uint8_t saved[sizeof(map)];
    memcpy(saved,map,sizeof(map));
    corrupt_adjacent=true;
    // Keep the simulated address pointer across frame boundaries. Sweep every
    // possible GX low byte, including zero with and without a nonzero high byte.
    for(int i=0;i<=256;i++) {
        int before=calls;
        map[REG_GYRO]=(uint8_t)i;
        map[REG_GYRO+1]=(uint8_t)(i>>8);
        map[REG_QUAT]=(uint8_t)(i+1);
        map[REG_EULER]=(uint8_t)(i+2);
        now+=10000;
        assert(sensor_poll(out) && sensor_attempted());
        assert(calls==before+5 && !adjacent_reads);
        assert(!memcmp(out,map+REG_ACCEL,18));
        // The on-wire attitude is quantized. Check unrounded bytes via DIAG.
        char diag[218];
        sensor_diagnostics(diag,sizeof(diag));
        assert(calls==before+5 && strstr(diag,"cached=1"));
        check_cached_block(diag,REG_GYRO,6);
        check_cached_block(diag,REG_QUAT,16);
        check_cached_block(diag,REG_EULER,12);
    }
    corrupt_adjacent=false;
    memcpy(map,saved,sizeof(map));
    now+=10000;
    assert(sensor_poll(out));
    puts("PASS   five reads per frame, all GX low bytes and raw DIAG attitude across 257 frames");
}

static void check_accel(void) {
    const struct {
        int16_t first[3], confirm[3];
        int reads;
        enum {KEEP, DROP, IO_FAIL} result;
    } cases[]={
        {{1,-2,3},      {0},             1, KEEP},
        {{0,1,2},       {0},             1, KEEP},
        {{1,0,2},       {0},             1, KEEP},
        {{1,-1,0},      {0},             1, KEEP},
        {{0,0,0},       {0},             1, DROP},
        {{0,0,2048},    {0,0,2048},      2, KEEP},
        {{2048,0,0},    {2048,0,0},      2, KEEP},
        {{0,256,100},   {-128,384,-28},  2, KEEP},
        {{100,1,0},     {0},             2, DROP}, // Blank despite deltas <=128.
        {{0,256,100},   {129,256,100},   2, DROP},
        {{100,1,0},     {100,-128,0},    2, DROP},
        {{0,0,2048},    {0,0,1919},      2, DROP},
        {{2048,0,0},    {0},             2, IO_FAIL},
    };
    int initial=resets, configured=writes;
    unsigned io=diagnostic(" io="), acc=diagnostic(" acc="), bad=diagnostic(" bad=");
    uint8_t saved[6];
    memcpy(saved,map+REG_ACCEL,6);
    for(size_t i=0;i<sizeof(cases)/sizeof(*cases);i++) {
        int before=calls;
        memcpy(map+REG_ACCEL,cases[i].first,6);
        accel_reads=0;
        confirm_axes=cases[i].confirm;
        fail_confirm=cases[i].result==IO_FAIL;
        now+=10000;
        if(cases[i].result==KEEP) {
            assert(sensor_poll(out) && !memcmp(out,cases[i].first,6));
        } else {
            no_sample(true);
            if(fail_confirm)io++;
            else acc++;
        }
        ready();
        char diag[218];
        sensor_diagnostics(diag,sizeof(diag));
        assert(accel_reads==cases[i].reads && calls==before+4+accel_reads);
        check_cached_block(diag,REG_ACCEL,6);
        confirm_axes=NULL;
        fail_confirm=false;
        memcpy(map+REG_ACCEL,saved,6);
        now+=10000;
        assert(sensor_poll(out) && !memcmp(out,saved,6));
        assert(diagnostic(" acc=")==acc && diagnostic(" io=")==io && diagnostic(" bad=")==bad);
        assert(resets==initial && writes==configured);
    }
    puts("PASS   acceleration confirmation, first-read cache, 128-count boundary and isolated drops");
}

static void check_jitter(void) {
    int initial=resets, configured=writes;
    unsigned io=diagnostic(" io="), bad=diagnostic(" bad="), losses=0;
    // Cover partial reads through the final transaction in any block order.
    const uint8_t regs[]={REG_ACCEL, REG_GYRO, REG_MAG, REG_QUAT, REG_EULER};
    // The first error after a long pause starts its own grace period.
    now+=6000000;
    for(int period=10000;period<=20000;period+=10000) {
        // Good samples between bursts must reset BOTH failure windows.
        for(int burst=0;burst<8;burst++) {
            for(int elapsed=0;elapsed<300000;elapsed+=period,now+=period) {
                bus_timeout=(burst%2);
                fail_reg=regs[losses%sizeof(regs)];
                map[REG_ACCEL]++;
                map[REG_GYRO]++;
                no_sample(true);
                ready();
                losses++;
            }
            bus_timeout=fail_reg=0;
            assert(sensor_poll(out) && out[0]==map[4]);
            now+=period;
        }
    }
    // Isolated failure and one invalid quaternion, then valid data again.
    bus_timeout=1;
    no_sample(true);
    ready();
    bus_timeout=0;
    now+=10000;
    assert(sensor_poll(out));
    float q[4];
    memcpy(q,map+22,sizeof(q));
    memset(map+22,0,sizeof(q));
    now+=10000;
    no_sample(true);
    ready();
    memcpy(map+22,q,sizeof(q));
    now+=10000;
    assert(sensor_poll(out));
    assert(diagnostic(" io=")==io+losses+1 && diagnostic(" bad=")==bad+1);
    assert(resets==initial && writes==configured);
    puts("PASS   50/100 Hz burst losses below 300 ms, counters, no stale sample or reconfiguration");
}

static void check_pause(void) {
    int initial=resets, configured=writes;
    unsigned io=diagnostic(" io=");
    bus_timeout=1;
    for(int i=0;i<8;i++) {
        now+=20000;
        no_sample(true);
    }
    // An OTA pause must not turn two short bursts into a sustained loss.
    sensor_clear_streaks();
    now+=10000000;
    for(int i=0;i<8;i++) {
        now+=20000;
        no_sample(true);
        ready();
    }
    bus_timeout=0;
    now+=20000;
    assert(sensor_poll(out));
    assert(resets==initial && writes==configured && diagnostic(" io=")==io+16);
    puts("PASS   pause clears failure streaks but preserves cumulative I/O diagnostics");
}

static void check_stalled_data(bool mixed) {
    now+=6000000;
    int initial=resets, configured=writes;
    unsigned before=diagnostic(" auto=");
    float invalid=NAN, valid=0;
    memcpy(map+38,&invalid,4);
    // Elapsed time alone does not suffice if only seven attempts were made.
    now+=10000;
    for(int i=0;i<7;i++,now+=350000) {
        no_sample(true);
        ready();
    }
    memcpy(map+38,&valid,4);
    assert(sensor_poll(out));
    // Bad attitudes, even when interleaved with transport errors, must
    // never masquerade as continuous bus loss or stall indefinitely.
    memcpy(map+38,&invalid,4);
    now+=20000;
    for(int i=0;i<100;i++,now+=20000) {
        fail_reg=(mixed && i%2)?REG_GYRO:0;
        no_sample(true);
        ready();
    }
    fail_reg=0;
    no_sample(true); // Exactly 2 s without a good sample.
    assert(!strcmp(sensor_status(),"error") && resets==initial);
    now+=20000;
    no_sample(true); // Still invalid during preflight, no write allowed.
    assert(resets==initial+1 && writes==configured);
    memcpy(map+38,&valid,4);
    now+=40000;
    no_sample(false);
    assert(writes==configured+1);
    now+=1000000;
    assert(sensor_poll(out));
    ready();
    assert(diagnostic(" auto=")==before+1);
    printf("PASS   2 s watchdog for %s, sparse failures do not trigger recovery\n",
           mixed?"mixed I/O and attitude failures":"invalid attitudes");
}

static void check_recovery(void) {
    motion_clock_t clock={.seq=123};
    motion_ring_t ring={0};
    motion_subscribe(&ring,0,MOTION_V2);
    motion_subscribe(&ring,1,MOTION_V1);
    now+=6000000;
    int initial=resets, configured=writes, first_probe=0;
    // Disconnect for 10 s at 50 Hz and plug back in, without any command.
    // Allow up to 200 ms to detect the return plus 1 s to settle.
    for(int us=-20000;us<=12020000;us+=20000,now+=20000){
        motion_sample_t f={.us=now},delivered;
        exists=us<0 || us>=10000000;
        map[4]++;
        bool ok=sensor_poll(f.axes);
        motion_observe(&clock,&f,ok,sensor_attempted(),0,1000);
        assert(f.seq==(uint32_t)(124+us/20000));
        if(us>=0 && us<300000)ready();
        if(us==300000)assert(!strcmp(sensor_status(),"error"));
        assert(resets==initial+(us>=320000));
        if(us==1000000)first_probe=probes;
        if(us==9000000)assert(probes-first_probe==40);
        if(us<10000000)assert(writes==configured);
        if(us>=11000000)assert(writes==configured+1);
        if(us<0 || us>=11200000)assert(ok);
        if(ok) {
            assert(us<0 || (us>=11000000 && now-last_write>=1000000));
            assert(f.axes[0]==map[4]);
            motion_enqueue(&ring,&f);
        }
        for(int link=0;link<2;link++){
            int version=motion_dequeue(&ring,link,&delivered);
            assert(version==(ok?(link?MOTION_V1:MOTION_V2):0));
            if(ok)assert(delivered.seq==f.seq && delivered.us==f.us);
        }
    }
    ready();
    assert(clock.stats.ok>=3 && clock.stats.fail && clock.stats.idle);
    puts("PASS   10 s unplug, return within 1.2 s, persistent USB/BLE subscriptions and sequence gaps");
}

static void check_retry(void) {
    // The time threshold is reached on the seventh failure. Only the
    // eighth should arm a rebuild. Defer teardown until the following poll.
    now+=6000000;
    int initial=resets, configured=writes;
    bus_timeout=1;
    for(int i=0;i<7;i++,now+=50000) {
        no_sample(true);
        ready();
    }
    no_sample(true);
    assert(!strcmp(sensor_status(),"error") && !strcmp(sensor_mode(),"wait"));
    assert(resets==initial);
    bus_timeout=0;
    now+=20000;
    // The first teardown or reattach can itself fail. Keep retrying once
    // per second, never touch a stale handle or emit a preflight sample.
    int *faults[]={&fail_remove,&fail_delete,&fail_gpio,&fail_new,&fail_add};
    for(unsigned i=0;i<sizeof(faults)/sizeof(*faults);i++){
        *faults[i]=1;
        no_sample(true);
        assert(!strcmp(sensor_status(),"error"));
        *faults[i]=0;
        now+=999999;
        no_sample(false);
        now++;
    }
    no_sample(false);
    assert(writes==configured+1);
    now+=1000000;
    assert(sensor_poll(out));
    ready();
    puts("PASS   eight-attempt threshold and retry after failed teardown/attach");
}

static void check_setup_timeout(void) {
    int configured=writes;
    now+=6000000;
    assert(sensor_recover(NULL,NULL)==ESP_OK);
    int initial=resets;
    // ACK but persistently unreadable version, followed by a stuck bus
    // after a valid configuration. Both must back off and eventually retry.
    for(int phase=0;phase<2;phase++) {
        fail_reg=phase?0:REG_VERSION;
        bus_timeout=phase;
        for(int i=0;i<9;i++) {
            if(i)now+=40000;
            no_sample(true);
            assert(resets==initial+phase && writes==configured+phase);
        }
        fail_reg=bus_timeout=0;
        now+=999999;
        no_sample(false);
        now++;
        no_sample(false);
        assert(resets==initial+phase+1 && writes==configured+phase+1);
        now+=1000000;
    }
    assert(writes==configured+2);
    assert(sensor_poll(out));
    ready();
    puts("PASS   persistent preflight and post-settle probe timeout backoff");
}

static void check_line_recovery(void) {
    int before=writes, seen=probes;
    int sda,scl;
    hold_scl=true;
    assert(sensor_recover(&sda,&scl)==ESP_ERR_TIMEOUT);
    assert(sda==16 && !scl && !created && !drive_scl && !drive_sda);
    assert(!pulses && !stops && !strcmp(stage,"scl_low"));
    // Poll detached wires without allocating a controller or writing to them.
    for(int i=0;i<3;i++){
        now+=199999;
        no_sample(false);
        now++;
        int64_t start=now;
        no_sample(true);
        assert(now-start<=5100 && !created && !pulses && !stops);
    }
    hold_scl=false;
    held_clocks=10;
    now+=200000;
    no_sample(true);
    assert(!created && pulses==9 && !stops && !strcmp(stage,"sda_low"));
    assert(!drive_sda && !drive_scl && sda_released && scl_released);
    // Simulate a stuck clock in the middle of clearing SDA.
    held_clocks=7;
    stretch_on_pulse=pulses+2;
    now+=200000;
    int64_t start=now;
    no_sample(true);
    assert(now-start<=5200 && pulses==11 && !stops && !created);
    assert(!drive_sda && !drive_scl && sda_released && scl_released);
    assert(writes==before && probes==seen);
    stretch_ticks=stretch_on_pulse=0;
    now+=200000;
    no_sample(false);
    assert(pulses==16 && stops==1 && created && attached);
    assert(writes==before+1 && probes==seen+1);
    now+=1000000;
    assert(sensor_poll(out));
    ready();
    puts("PASS   low SCL, 9-clock SDA limit, bounded stretching, STOP and automatic reattach");
}

static void check_blank_preflight(void) {
    uint8_t version[3];
    memcpy(version,map+REG_VERSION,3);
    memset(map+REG_VERSION,0,3);
    assert(sensor_recover(NULL,NULL)==ESP_OK);
    int start=resets, old=writes;
    for(int i=0;i<=50;i++,now+=40000){
        no_sample(true);
        assert(writes==old && resets==start && rebuild_pending==(i==50));
    }
    // An ACK with blank data must not cause a write even after a rebuild.
    now+=960000;
    no_sample(true);
    assert(resets==start+1 && writes==old);
    memcpy(map+REG_VERSION,version,3);
    now+=40000;
    no_sample(false);
    assert(writes==old+1);
    now+=1000000;
    fail_reg=REG_ACCEL;
    no_sample(true);
    assert(strcmp(sensor_status(),"ready"));
    fail_reg=0;
    now+=20000;
    assert(sensor_poll(out) && writes==old+1);
    ready();
    puts("PASS   blank preflight recovers, no unverified writes or ready before first valid sample");
}

static void check_nack_with_stuck_line(void) {
    assert(sensor_recover(NULL,NULL)==ESP_OK);
    int before=writes, seen=pulses;
    exists=0;
    held_clocks=3;
    for(int i=0;i<9;i++,now+=40000)no_sample(true);
    assert(rebuild_pending && writes==before);
    exists=1;
    no_sample(false);
    assert(writes==before+1 && pulses==seen+3);
    now+=1000000;
    assert(sensor_poll(out));
    ready();
    puts("PASS   a stuck wire overrides the absent-device NACK backoff");
}

static void check_rapid_replug(void) {
    for(int cycle=0;cycle<8;cycle++) {
        const int period=cycle%2 ? 20000 : 10000;
        int old=writes;
        exists=0;
        for(int t=0;t<=300000;t+=period) {
            now+=period;
            no_sample(true);
        }
        // Replug just before teardown, well inside the old five-second guard.
        exists=1;
        held_clocks=cycle+1;
        int prior=pulses, prior_stops=stops;
        now+=period;
        no_sample(false);
        assert(pulses==prior+cycle+1 && stops==prior_stops+1);
        assert(writes==old+1 && !strcmp(stage,"settle"));
        now+=999999;
        no_sample(false);
        now++;
        assert(sensor_poll(out));
        ready();
    }
    puts("PASS   eight rapid 50/100 Hz unplug cycles, no stale cooldown after valid data");
}

int main(void) {
    check_startup();
    check_read_order();
    check_accel();
    check_jitter();
    check_pause();
    check_stalled_data(false);
    check_stalled_data(true);
    check_recovery();
    check_retry();
    check_setup_timeout();
    check_line_recovery();
    check_blank_preflight();
    check_nack_with_stuck_line();
    check_rapid_replug();
}
