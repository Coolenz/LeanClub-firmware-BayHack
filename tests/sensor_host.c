// Compile the production sensor driver with an in-memory I²C target.
#include <stdint.h>
#include <stdbool.h>
#include <math.h>
#include <assert.h>
#include <string.h>
#include <stdio.h>

typedef int esp_err_t;
typedef void *i2c_master_bus_handle_t, *i2c_master_dev_handle_t;
typedef struct {
    int i2c_port,sda_io_num,scl_io_num,clk_source,glitch_ignore_cnt;
    struct { bool enable_internal_pullup; } flags;
} i2c_master_bus_config_t;
typedef struct { int dev_addr_length,device_address,scl_speed_hz; } i2c_device_config_t;
enum {ESP_OK=0, ESP_ERR_INVALID_ARG, ESP_ERR_NOT_FOUND, I2C_NUM_0=0,
      CONFIG_MOTION_SDA=5, CONFIG_MOTION_SCL=4, I2C_CLK_SRC_DEFAULT=0, I2C_ADDR_BIT_LEN_7=7};
static int64_t now;
static int calls,probes,exists,fail_reg;
static uint8_t map[64];
#define esp_timer_get_time() now
#define i2c_del_master_bus(bus) (assert(bus==map), ESP_OK)
#define i2c_master_bus_reset(bus) (assert(bus==map), ESP_OK)
#define i2c_master_bus_rm_device(imu) (assert(imu==map), ESP_OK)
typedef struct { uint64_t pin_bit_mask; int mode,pull_up_en,pull_down_en,intr_type; } gpio_config_t;
enum { GPIO_MODE_INPUT=1, GPIO_PULLUP_ENABLE=1, GPIO_PULLDOWN_DISABLE=0, GPIO_INTR_DISABLE=0 };
#define pdMS_TO_TICKS(t) (t)
#define vTaskDelay(t) (now+=(t)*1000)
static int gpio_config(const gpio_config_t *pins) {
    assert(pins->pin_bit_mask==48 && pins->mode==GPIO_MODE_INPUT && pins->pull_up_en==1);
    return ESP_OK;
}
static int gpio_get_level(int pin) { return pin==CONFIG_MOTION_SDA; }
static int i2c_new_master_bus(const i2c_master_bus_config_t *cfg, void **bus) {
    assert(cfg->sda_io_num==5 && cfg->scl_io_num==4);
    *bus=map;
    return ESP_OK;
}
static int i2c_master_bus_add_device(void *bus, const i2c_device_config_t *dev,void **imu) {
    assert(bus==map && dev->device_address==0x23 && dev->scl_speed_hz==100000);
    *imu=map;
    return ESP_OK;
}
static int i2c_master_probe(void *bus,int addr,int timeout) {
    probes++;
    assert(bus==map && addr==0x23 && timeout>0);
    return exists?ESP_OK:ESP_ERR_NOT_FOUND;
}
static int i2c_master_transmit_receive(void *dev,const uint8_t *reg,size_t n,void *dst,size_t len,int timeout) {
    assert(dev==map && n==1 && timeout>0 && *reg + len <= 0x32);
    calls++;
    if(*reg==fail_reg) return ESP_ERR_NOT_FOUND;
    memcpy(dst,map+*reg,len);
    return ESP_OK;
}
#include "sensor.c"

int main(void) {
    uint8_t out[32]={0},prev[32];
    assert(sensor_init()==ESP_OK);
    for(int i=0;i<50;i++,now+=20000) assert(!sensor_poll(out));
    assert(probes==1 && !calls && !strcmp(sensor_status(),"missing"));
    exists=1;
    int16_t axes[9]={-45,99,2048,123,-831,2345,600,700,-2100};
    float q[4]={.5f,-.5f,.5f,-.5f}, rpy[3]={1.57079633f,0,4.71238898f};
    memcpy(map+4,axes,18); memcpy(map+22,q,16); memcpy(map+38,rpy,12);
    assert(sensor_poll(out) && probes==2 && calls==5 && !strcmp(sensor_status(),"ready"));
    assert(!memcmp(axes,out,18));
    int16_t expected[]={8192,-8192,8192,-8192,9000,0,-9000};
    assert(!memcmp(expected,out+18,14));
    memcpy(prev,out,32);
    map[4]=1;
    fail_reg=0x26;
    assert(!sensor_poll(out) && !memcmp(prev,out,32) && !strcmp(sensor_status(),"error"));
    fail_reg=0;
    now+=1000000;
    memset(map+22,0,16);
    assert(!sensor_poll(out));
    now+=1000000;
    memcpy(map+22,q,16);
    float invalid=NAN;
    memcpy(map+38,&invalid,4);
    assert(!sensor_poll(out));
    now+=1000000;
    memcpy(map+38,rpy,12);
    assert(sensor_poll(out) && out[0]==1);
    char diag[175];
    sensor_diagnostics(diag,sizeof(diag));
    assert(strstr(diag,"stage=ready") && strstr(diag,"probe=0") && strstr(diag,"26:"));
    int sda_high, scl_high;
    assert(sensor_recover(&sda_high,&scl_high)==0);
    assert(sda_high==16 && scl_high==0 && sensor_poll(out));
    puts("PASS   I2C missing, 1 Hz probe, recovery, 5 registers, axes, quaternion, wrapped angles, I/O failure, NaN");
}
