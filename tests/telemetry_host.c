#include "telemetry.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static void packets(void)
{
    assert(motion_crc(NULL, 0) == 0xffff);
    assert(motion_crc((const uint8_t *)"123456789", 9) == 0x29b1);
    motion_sample_t s = {.us = 0x0102030405060708ULL, .seq = 0x89abcdef, .hz = 100};
    for (unsigned i = 0; i < sizeof(s.axes); ++i) s.axes[i] = i;
    // Independent little-endian reference generated with struct.pack and
    // binascii.crc_hqx(data, 0xffff). Both legacy fields intentionally wrap.
    const uint8_t ms_seq[] = {0x2e,0x72,0x5d,0x0f,0xef,0xcd};
    const uint8_t us_seq_hz[] = {8,7,6,5,4,3,2,1,0xef,0xcd,0xab,0x89,100,0};
    uint8_t out[49];
    memset(out, 0xaa, sizeof(out));
    assert(motion_pack(&s, MOTION_V1, out) == 38);
    assert(!memcmp(out, ms_seq, 6) && !memcmp(out + 6, s.axes, 32));
    for (unsigned i = 38; i < sizeof(out); ++i) assert(out[i] == 0xaa);
    assert(motion_pack(&s, MOTION_V2, out) == 48);
    assert(!memcmp(out, us_seq_hz, 14) && !memcmp(out + 14, s.axes, 32));
    assert(out[46] == 0x02 && out[47] == 0xab && out[48] == 0xaa);
    out[20] ^= 0x80;
    assert(motion_crc(out, 46) != 0xab02);
}

static void ring(unsigned fast, unsigned slow)
{
    motion_ring_t r = {.head = UINT32_MAX - 32};
    motion_sample_t s = {0}, out;
    motion_enqueue(&r, &s);
    motion_subscribe(&r, fast, MOTION_V2);
    motion_subscribe(&r, slow, MOTION_V1);
    assert(!motion_dequeue(&r, fast, &out) && !motion_dequeue(&r, slow, &out));
    // Exercise both the array wrap and uint32_t counter wrap.
    const unsigned lost = MOTION_SLOTS + 9;
    for (unsigned i = 0; i < MOTION_SLOTS + lost; ++i) {
        s.seq = i;
        s.axes[31] = i;
        motion_enqueue(&r, &s);
        assert(motion_dequeue(&r, fast, &out) == MOTION_V2 && out.seq == i);
        assert(!motion_dequeue(&r, fast, &out));
    }
    assert(r.overflow[fast] == 0 && r.overflow[slow] == lost);
    for (unsigned i = lost; i < MOTION_SLOTS + lost; ++i) {
        assert(motion_dequeue(&r, slow, &out) == MOTION_V1);
        assert(out.seq == i && out.axes[31] == (uint8_t)i);
    }
    assert(!motion_dequeue(&r, slow, &out));
    motion_subscribe(&r, slow, 0);
    for (unsigned i = 0; i <= MOTION_SLOTS; ++i) motion_enqueue(&r, &s);
    assert(!motion_dequeue(&r, slow, &out) && r.overflow[slow] == lost);
    assert(r.overflow[fast] == 1);
    motion_subscribe(&r, fast, MOTION_V1); // Discard queued data on format change.
    motion_subscribe(&r, slow, MOTION_V2);
    assert(!motion_dequeue(&r, slow, &out) && !motion_dequeue(&r, fast, &out));
    s.seq = 777;
    motion_enqueue(&r, &s);
    assert(motion_dequeue(&r, slow, &out) == MOTION_V2 && out.seq == 777);
    assert(motion_dequeue(&r, fast, &out) == MOTION_V1 && out.seq == 777);
}

static void accounting(void)
{
    motion_clock_t c = {.seq = UINT32_MAX - 1};
    motion_sample_t s = {.us = 123456};
    motion_observe(&c, &s, true, true, 0, 8000);
    assert(s.seq == UINT32_MAX - 1 && s.hz == 50);
    s.us += 20000;
    ++s.axes[12]; // A magnetometer-only update still counts as repeated IMU6.
    motion_observe(&c, &s, true, true, 0, 7000);
    assert(s.seq == UINT32_MAX && c.stats.repeat == 1);
    s.us += 60000;
    motion_observe(&c, &s, true, true, 2, 7000);
    assert(s.seq == 2 && c.stats.skip == 2 && c.count == 0);
    s.us += 20000;
    motion_observe(&c, &s, false, true, 0, 20000);
    s.us += 20000;
    motion_observe(&c, &s, false, false, 0, 10); // Retry cooldown.
    assert(c.stats.fail == 1 && c.stats.last_cost_us == 20000);
    s.us += 20000;
    motion_observe(&c, &s, true, true, 0, 7000);
    assert(s.seq == 5 && c.stats.ok == 4 && c.stats.repeat == 1);
    assert(c.stats.idle == 1 && c.stats.skip == 2 && c.stats.fail == 1);
    assert(c.stats.peak_cost_us == 20000 && c.stats.last_cost_us == 7000);
    assert(c.stats.health == RATE_BASE && c.count == 1);
}

static void samples(motion_clock_t *c, motion_sample_t *s, unsigned n,
                    unsigned dt, unsigned repeats)
{
    for (unsigned i = 0; i < n; ++i) {
        s->us += dt;
        if (!i || i > repeats) ++s->axes[11];
        motion_observe(c, s, true, true, 0, 9000);
    }
}

static void rate_control(void)
{
    motion_clock_t c = {0};
    motion_sample_t s = {0};
    assert(!strcmp(motion_health(c.stats.health), "base"));
    samples(&c, &s, 99, 20000, 0);
    assert(c.stats.health == RATE_BASE);
    samples(&c, &s, 1, 20000, 0);
    assert(s.hz == 50 && !strcmp(motion_health(c.stats.health), "trial"));

    // Clone the start of the trial for single-fault tests.
    motion_clock_t trial = c;
    motion_sample_t start = s;
    samples(&c, &s, 299, 10000, 14);
    assert(c.stats.health == RATE_TRIAL && s.hz == 100);
    samples(&c, &s, 1, 10000, 0);
    assert(!strcmp(motion_health(c.stats.health), "pass") && c.stats.repeat == 14);
    samples(&c, &s, 300, 10200, 0);
    assert(c.stats.health == RATE_PASS);
    samples(&c, &s, 300, 10000, 15); // 15 of 299 pairs exceeds 5%.
    assert(!strcmp(motion_health(c.stats.health), "fallback") && s.hz == 100);
    samples(&c, &s, 500, 20000, 0);
    assert(c.stats.health == RATE_FALLBACK && s.hz == 50);
    motion_restart_window(&c);
    assert(c.stats.health == RATE_BASE && c.stats.ok == 1500 && c.seq == 1500);
    samples(&c, &s, 100, 20000, 0);
    assert(c.stats.health == RATE_TRIAL);

    // A rejected packet takes exactly one slot, without dropping the rate.
    samples(&c, &s, 100, 10000, 0);
    s.us+=10000;
    motion_observe(&c,&s,false,true,0,6200);
    uint32_t lost=s.seq;
    samples(&c,&s,1,10000,0);
    assert(s.seq==lost+1 && s.hz==100 && c.stats.fail==1);
    samples(&c,&s,198,10000,0);
    assert(c.stats.health==RATE_PASS);
    // Persistent faults or scheduling problems still trigger fallback.
    enum { IO_ERROR, SKIP, COST, EARLY, LATE, DRIFT, STALE };
    for (unsigned fault = IO_ERROR; fault <= STALE; ++fault) {
        c = trial;
        s = start;
        if (fault == IO_ERROR) {
            for(int i=0;i<4;i++){
                s.us+=10000;
                motion_observe(&c,&s,false,true,0,6200);
            }
        } else if (fault == DRIFT) {
            samples(&c, &s, 300, 10201, 0); // Valid individual deltas, bad mean.
        } else if (fault == STALE) {
            samples(&c, &s, 300, 10000, 299);
        } else {
            samples(&c, &s, 1, 10000, 0);
            s.us += fault == EARLY ? 7499 : fault == LATE ? 12501 : 10000;
            ++s.axes[0];
            motion_observe(&c, &s, fault != IO_ERROR, true, fault == SKIP,
                           fault == COST ? 9001 : 8000);
        }
        assert(c.stats.health == RATE_FALLBACK && motion_rate(c.stats.health) == 50);
    }
}

int main(void)
{
    packets();
    ring(0, 1);
    ring(1, 0);
    accounting();
    rate_control();
    puts("PASS   CRC, V1/V2, ring overflow and wrap, subscriptions, sequence gaps, 50/100 Hz trials and fallback");
    return 0;
}
