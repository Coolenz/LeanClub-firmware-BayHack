#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// All fields are host values. Encode the wire format explicitly, without ABI padding.
typedef struct {
    uint64_t us;
    uint32_t seq;
    uint16_t hz;
    uint8_t axes[32];
} motion_sample_t;

enum { MOTION_SLOTS = 128, MOTION_V1 = 1, MOTION_V2 = 2 };
typedef struct {
    motion_sample_t samples[MOTION_SLOTS];
    uint32_t head, next[2], overflow[2];
    uint8_t version[2];
} motion_ring_t;

void motion_subscribe(motion_ring_t *r, unsigned link, uint8_t version);
void motion_enqueue(motion_ring_t *r, const motion_sample_t *sample);
uint8_t motion_dequeue(motion_ring_t *r, unsigned link, motion_sample_t *out);
uint16_t motion_crc(const uint8_t *data, size_t n);
size_t motion_pack(const motion_sample_t *sample, uint8_t version, uint8_t out[48]);

typedef enum { RATE_BASE, RATE_TRIAL, RATE_PASS, RATE_FALLBACK } rate_health_t;
typedef struct {
    uint32_t ok, fail, skip, idle, repeat;
    uint32_t last_cost_us, peak_cost_us;
    rate_health_t health;
} motion_stats_t;
typedef struct {
    motion_stats_t stats;
    uint32_t seq;
    uint64_t window_start, prev_us;
    uint16_t count, same, invalid;
    uint8_t prev[12];
} motion_clock_t;

const char *motion_health(rate_health_t state);
uint16_t motion_rate(rate_health_t state);
void motion_restart_window(motion_clock_t *clock);
void motion_observe(motion_clock_t *clock, motion_sample_t *sample, bool success,
                    bool attempted, uint32_t skipped, uint32_t cost_us);
