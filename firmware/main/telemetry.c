#include "telemetry.h"
#include <string.h>

// The caller serializes access to the ring. A slow peer loses its own oldest
// data only. New subscriptions start from the next live sample.
void motion_subscribe(motion_ring_t *r, unsigned link, uint8_t version)
{
    r->next[link] = r->head;
    r->version[link] = version;
}

void motion_enqueue(motion_ring_t *r, const motion_sample_t *sample)
{
    for (unsigned i = 0; i < 2; ++i) {
        if (r->version[i] && r->head - r->next[i] == MOTION_SLOTS) {
            ++r->overflow[i];
            ++r->next[i];
        }
    }
    r->samples[r->head++ % MOTION_SLOTS] = *sample;
}

uint8_t motion_dequeue(motion_ring_t *r, unsigned link, motion_sample_t *out)
{
    if (!r->version[link] || r->next[link] == r->head) return 0;
    *out = r->samples[r->next[link]++ % MOTION_SLOTS];
    return r->version[link];
}

uint16_t motion_crc(const uint8_t *data, size_t n)
{
    uint16_t crc = 0xffff;
    for (size_t i = 0; i < n; ++i) {
        crc ^= (uint16_t)data[i] << 8;
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (uint16_t)((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0));
    }
    return crc;
}

static void put_le(uint8_t *p, uint64_t value, unsigned n)
{
    for (unsigned i = 0; i < n; ++i, value >>= 8) p[i] = (uint8_t)value;
}

size_t motion_pack(const motion_sample_t *s, uint8_t version, uint8_t out[48])
{
    if (version == MOTION_V1) {
        put_le(out, s->us / 1000, 4);
        put_le(out + 4, s->seq, 2);
        memcpy(out + 6, s->axes, 32);
        return 38;
    }
    put_le(out, s->us, 8);
    put_le(out + 8, s->seq, 4);
    put_le(out + 12, s->hz, 2);
    memcpy(out + 14, s->axes, 32);
    put_le(out + 46, motion_crc(out, 46), 2);
    return 48;
}

const char *motion_health(rate_health_t state)
{
    static const char *const names[] = {"base", "trial", "pass", "fallback"};
    return names[state];
}

uint16_t motion_rate(rate_health_t state)
{
    return state == RATE_TRIAL || state == RATE_PASS ? 100 : 50;
}

static void window(motion_clock_t *c, rate_health_t state)
{
    c->stats.health = state;
    c->count = c->same = c->invalid = 0;
    c->window_start = 0;
}

void motion_restart_window(motion_clock_t *c)
{
    window(c, RATE_BASE);
    c->prev_us = 0;
}

// Sequence numbers count scheduled slots, not just successful reads. Compare
// the raw accelerometer + gyroscope to detect likely slow module updates.
// Equality alone cannot establish the sensor's true data-ready frequency.
void motion_observe(motion_clock_t *c, motion_sample_t *s, bool success,
                    bool attempted, uint32_t skipped, uint32_t cost_us)
{
    const rate_health_t state = c->stats.health;
    s->hz = motion_rate(state);
    c->stats.skip += skipped;
    c->seq += skipped;
    s->seq = c->seq++;
    if (attempted) {
        c->stats.last_cost_us = cost_us;
        if (cost_us > c->stats.peak_cost_us) c->stats.peak_cost_us = cost_us;
    }
    bool repeated = false;
    if (!success) {
        if (attempted) ++c->stats.fail;
        else ++c->stats.idle;
    } else {
        ++c->stats.ok;
        repeated = c->prev_us && !skipped && !memcmp(c->prev, s->axes, sizeof(c->prev));
        if (repeated) ++c->stats.repeat;
        memcpy(c->prev, s->axes, sizeof(c->prev));
    }
    bool adjacent = c->prev_us != 0;
    uint64_t dt = s->us - c->prev_us;
    c->prev_us = success ? s->us : 0;

    // Stay at 50 Hz after a failed trial until explicit RECOVER or reboot.
    if (state == RATE_FALLBACK) return;
    unsigned period = 1000000 / s->hz;
    // Keep the cadence on an isolated rejection. Count its slot for the
    // timing window, but never publish data or compare across that gap.
    if ((!success && (!attempted || state == RATE_BASE || ++c->invalid > 3)) ||
        skipped || cost_us > 9000 ||
        (c->count && adjacent && (dt < period * 3 / 4 || dt > period * 5 / 4))) {
        window(c, state == RATE_BASE ? RATE_BASE : RATE_FALLBACK);
        return;
    }
    if (!c->count) c->window_start = s->us;
    else if (repeated) ++c->same;
    ++c->count;
    if (state == RATE_BASE) {
        if (c->count >= 100) window(c, RATE_TRIAL);
    } else if (c->count >= 300) {
        uint64_t span = s->us - c->window_start;
        uint64_t expected = (c->count - 1) * 10000ULL;
        bool stable = span >= expected * 98 / 100 && span <= expected * 102 / 100;
        bool fresh = c->same * 20U <= (unsigned)(c->count - c->invalid - 1);
        window(c, stable && fresh ? RATE_PASS : RATE_FALLBACK);
    }
}
