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
typedef struct { int dev_addr_length,device_address,scl_speed_hz; } i2c_device_config_t;
enum {ESP_OK=0, ESP_ERR_INVALID_ARG, ESP_ERR_NOT_FOUND, ESP_ERR_TIMEOUT, I2C_NUM_0=0,
      CONFIG_MOTION_SDA=17, CONFIG_MOTION_SCL=16, I2C_CLK_SRC_DEFAULT=0, I2C_ADDR_BIT_LEN_7=7};
static int64_t now;
static int calls,probes,exists,fail_reg,writes,fail_write,bus_timeout;
static int resets, fail_new, fail_add, fail_remove, fail_delete, fail_gpio;
static bool attached, created;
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
enum { GPIO_MODE_INPUT=1, GPIO_PULLUP_ENABLE=1, GPIO_PULLDOWN_DISABLE=0, GPIO_INTR_DISABLE=0 };
#define pdMS_TO_TICKS(t) (t)
#define vTaskDelay(t) (now+=(t)*1000)
static int gpio_config(const gpio_config_t *pins) {
    assert(!created && !attached);
    if(fail_gpio)return ESP_ERR_TIMEOUT;
    assert(pins->pin_bit_mask==((1ULL<<17) | (1ULL<<16)));
    assert(pins->mode==GPIO_MODE_INPUT && pins->pull_up_en==1);
    return ESP_OK;
}
static int gpio_get_level(int pin) { return pin==CONFIG_MOTION_SDA; }
static int i2c_new_master_bus(const i2c_master_bus_config_t *cfg, void **bus) {
    assert(cfg->sda_io_num==17 && cfg->scl_io_num==16);
    assert(!created);
    if(fail_new)return ESP_ERR_TIMEOUT;
    created=true;
    *bus=map;
    return ESP_OK;
}
static int i2c_master_bus_add_device(void *bus, const i2c_device_config_t *dev,void **imu) {
    assert(bus==map && dev->device_address==0x23 && dev->scl_speed_hz==100000);
    assert(created && !attached);
    if(fail_add)return ESP_ERR_TIMEOUT;
    attached=true;
    *imu=map;
    return ESP_OK;
}
static int i2c_master_probe(void *bus,int addr,int timeout) {
    probes++;
    assert(bus==map && created && attached && addr==0x23 && timeout>0);
    if(bus_timeout) return ESP_ERR_TIMEOUT;
    return exists?ESP_OK:ESP_ERR_NOT_FOUND;
}
static int i2c_master_transmit_receive(void *dev,const uint8_t *reg,size_t n,void *dst,size_t len,int timeout) {
    assert(dev==map && created && attached && n==1 && timeout>0 && *reg + len <= 0x32);
    calls++;
    if(bus_timeout) return ESP_ERR_TIMEOUT;
    if(!exists || *reg==fail_reg) return ESP_ERR_NOT_FOUND;
    memcpy(dst,map+*reg,len);
    return ESP_OK;
}
static int i2c_master_transmit(void *dev,const uint8_t *bytes,size_t n,int timeout) {
    assert(dev==map && exists && timeout>0);
    assert(n==2 && bytes[0]==0x61 && bytes[1]==6);
    ++writes;
    return fail_write?ESP_ERR_NOT_FOUND:ESP_OK;
}
#include "sensor.c"

static void check_recovery(void) {
    motion_clock_t clock={.seq=123};
    motion_ring_t ring={0};
    motion_subscribe(&ring,0,MOTION_V2);
    motion_subscribe(&ring,1,MOTION_V1);
    now+=6000000;
    int initial=resets, configured=writes;
    // Bad payloads, then two isolated I/O losses. No reconfiguration.
    // Disconnect for 10 seconds and plug back in, without issuing a command.
    for(int i=0;i<570;i++,now+=20000){
        motion_sample_t f={.us=now},out;
        float euler=(i>=2&&i<=10)?NAN:0;
        memcpy(map+38,&euler,4);
        fail_reg=(i==1||i==11||i==12)?REG_GYRO:0;
        exists=i<15||i>=515;
        bool ok=sensor_poll(f.axes);
        motion_observe(&clock,&f,ok,sensor_attempted(),0,1000);
        assert(f.seq==(uint32_t)(123+i));
        assert(ok==(i==0||i==13||i==14||i>=568));
        if(ok)motion_enqueue(&ring,&f);
        assert(resets==initial+(i>=18));
        assert(writes==configured+(i>=518));
        for(int link=0;link<2;link++){
            int version=motion_dequeue(&ring,link,&out);
            assert(version==(ok?(link?MOTION_V1:MOTION_V2):0));
            if(ok)assert(out.seq==f.seq && out.us==f.us);
        }
    }
    assert(clock.stats.ok==5 && !strcmp(sensor_status(),"ready"));

    // The first teardown or reattach can itself fail. Keep retrying once
    // per second, never touch a stale handle or emit a preflight sample.
    now+=6000000;
    uint8_t prev[32],buf[32];
    assert(sensor_poll(buf));
    memcpy(prev,buf,32);
    bus_timeout=1;
    for(int i=0;i<3;i++)assert(!sensor_poll(buf));
    bus_timeout=0;
    int *faults[]={&fail_remove,&fail_delete,&fail_gpio,&fail_new,&fail_add};
    for(unsigned i=0;i<sizeof(faults)/sizeof(*faults);i++){
        *faults[i]=1;
        assert(!sensor_poll(buf)&&sensor_attempted());
        assert(!strcmp(sensor_status(),"error")&&!memcmp(prev,buf,32));
        *faults[i]=0;
        now+=999999;
        assert(!sensor_poll(buf)&&!sensor_attempted());
        now++;
    }
    assert(!sensor_poll(buf)&&!sensor_attempted()&&writes==configured+2);
    now+=1000000;
    assert(sensor_poll(buf)&&!strcmp(sensor_status(),"ready"));
    puts("PASS   automatic I2C rebuild, persistent USB/BLE subscriptions, dropped slots, retry after failed teardown/attach");
}

int main(void) {
    uint8_t out[32]={0},prev[32]={0};
    char diag[175];
    fail_new=1;
    assert(sensor_init()==ESP_ERR_TIMEOUT);
    assert(!sensor_poll(out)&&!sensor_attempted());
    fail_new=0;
    now+=1000000;
    for(int i=0;i<50;i++,now+=20000) {
        assert(!sensor_poll(out));
        assert(sensor_attempted()==(i==0));
    }
    assert(probes==1 && !calls && !writes && !strcmp(sensor_status(),"missing"));
    assert(!strcmp(sensor_mode(),"wait"));
    exists=1;
    int16_t axes[9]={-45,99,2048,123,-831,2345,600,700,-2100};
    float q[4]={.5f,-.5f,.5f,-.5f}, rpy[3]={1.57079633f,0,4.71238898f};
    memcpy(map+4,axes,18); memcpy(map+22,q,16); memcpy(map+38,rpy,12);
    // A responding address alone must not trigger a configuration write.
    assert(!sensor_poll(out) && sensor_attempted() && !writes);
    assert(!strcmp(sensor_mode(),"failed") && !strcmp(sensor_status(),"error"));
    now+=1000000;
    memset(map+1,0xff,3);
    assert(!sensor_poll(out) && !writes);
    now+=1000000;
    memcpy(map+1,"\x01\x00\x02",3);
    memset(map+22,0,16);
    assert(!sensor_poll(out) && !writes);
    now+=1000000;
    memcpy(map+22,q,16);
    fail_reg=1;
    assert(!sensor_poll(out) && !writes);
    fail_reg=0;

    // The preflight sample is never published. The main task never sleeps.
    now+=1000000;
    assert(!sensor_poll(out) && !sensor_attempted() && writes==1);
    assert(!memcmp(prev,out,32) && now==6000000 && !strcmp(sensor_mode(),"wait"));
    int before=calls, probed=probes;
    now+=999999;
    sensor_diagnostics(diag,sizeof(diag));
    assert(strstr(diag,"stage=settle"));
    assert(!sensor_poll(out) && !sensor_attempted());
    assert(probes==probed && calls==before && writes==1);
    ++now;
    assert(sensor_poll(out) && sensor_attempted() && calls==before+5);
    assert(!strcmp(sensor_status(),"ready") && !strcmp(sensor_mode(),"sent"));
    assert(!memcmp(axes,out,18));
    int16_t expected[]={8192,-8192,8192,-8192,9000,0,-9000};
    assert(!memcmp(expected,out+18,14));
    memcpy(prev,out,32);
    map[4]=1;
    exists=0;
    for(int i=0;i<2;i++) {
        assert(!sensor_poll(out) && sensor_attempted() && !strcmp(sensor_status(),"ready"));
        now+=10000;
    }
    assert(!sensor_poll(out) && sensor_attempted() && !memcmp(prev,out,32));
    assert(!strcmp(sensor_status(),"error") && !strcmp(sensor_mode(),"wait"));
    now+=1000000;
    assert(!sensor_poll(out) && !strcmp(sensor_status(),"missing") && writes==1);
    exists=1;
    now+=1000000;
    assert(!sensor_poll(out) && !sensor_attempted() && writes==1);
    now+=2000000;
    fail_write=1;
    assert(!sensor_poll(out) && sensor_attempted() && writes==2);
    assert(!strcmp(sensor_mode(),"failed") && !memcmp(prev,out,32));
    fail_write=0;
    for(int i=0;i<499;i++) {
        now+=10000;
        assert(!sensor_poll(out) && !sensor_attempted() && writes==2);
    }
    now+=10000;
    assert(!sensor_poll(out) && !sensor_attempted() && writes==3);
    assert(!strcmp(sensor_mode(),"wait"));
    now+=1000000;
    assert(sensor_poll(out) && !strcmp(sensor_mode(),"sent"));
    assert(out[0]==1 && !memcmp(out+12,axes+6,6));
    // Corrupted floats after a valid write must not cause repeated writes.
    now+=6000000;
    memset(map+22,0,16);
    assert(!sensor_poll(out) && sensor_attempted());
    assert(!strcmp(sensor_status(),"ready"));
    now+=10000;
    memcpy(map+22,q,16);
    assert(sensor_poll(out) && sensor_attempted());
    now+=10000;
    float invalid=NAN;
    memcpy(map+38,&invalid,4);
    assert(!sensor_poll(out) && sensor_attempted());
    assert(!strcmp(sensor_status(),"ready"));
    now+=10000;
    memcpy(map+38,rpy,12);
    assert(sensor_poll(out) && out[0]==1 && writes==3);
    before=calls;
    probed=probes;
    sensor_diagnostics(diag,sizeof(diag));
    assert(strstr(diag,"stage=ready") && strstr(diag,"cached=1") && strstr(diag,"26:"));
    assert(calls==before && probes==probed);
    int sda_high, scl_high;
    assert(sensor_recover(&sda_high,&scl_high)==0);
    assert(sda_high==16 && scl_high==0 && !strcmp(sensor_mode(),"wait"));
    assert(!sensor_poll(out) && !sensor_attempted() && writes==4);
    now+=1000000;
    for(int i=0;i<600;i++,now+=10000) assert(sensor_poll(out) && sensor_attempted());
    assert(writes==4 && !strcmp(sensor_mode(),"sent"));
    bus_timeout=1;
    assert(!sensor_poll(out) && !strcmp(sensor_status(),"ready"));
    bus_timeout=0;
    now+=10000;
    assert(sensor_poll(out) && writes==4);
    bus_timeout=1;
    for(int i=0;i<2;i++) assert(!sensor_poll(out) && !strcmp(sensor_status(),"ready"));
    assert(!sensor_poll(out) && sensor_attempted() && !strcmp(sensor_mode(),"wait"));
    now+=1000000;
    assert(!sensor_poll(out) && sensor_attempted() && !strcmp(sensor_status(),"error"));
    bus_timeout=0;
    now+=1000000;
    assert(!sensor_poll(out) && !sensor_attempted() && writes==5);
    now+=1000000;
    assert(sensor_poll(out) && sensor_attempted() && !strcmp(sensor_mode(),"sent"));
    check_recovery();
    puts("PASS   I2C probe, identity, six-axis setup, settle, failed write, cooldown, reconnect, timeout, 9 raw axes, quaternion, Euler, NaN");
}
