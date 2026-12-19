#include <assert.h>
#include <stdio.h>
#include <math.h>
#include "lean_sample.h"

int main(void) {
    LeanStream s={0};
    LeanResult r;
    uint8_t f[32]={0};
    assert(!lean_sample(&s,f,0,50,&r));
    f[5]=8; // +1g Z
    f[19]=64;
    assert(lean_sample(&s,f,0,50,&r));
    assert(fabsf(r.linear_g[2])<0.0001f);
    assert(!lean_sample(&s,f,0,50,&r));
    assert(lean_sample(&s,f,40000,50,&r));
    f[10]=0xc3; f[11]=0x05; // approx. 90 deg/s
    for(int i=1;i<=100;i++) assert(lean_sample(&s,f,40000+10000*i,100,&r));
    assert(fabsf(r.q[3]-0.7071f)<0.01f);
    assert(lean_sample(&s,f,2000000,100,&r));
    assert(fabsf(r.q[3])<0.001f);
    printf("PASS raw adapter: stationary, duplicate, drop, 90 deg yaw, rate switch, reseed. State %u bytes\n",(unsigned)sizeof s);
}
