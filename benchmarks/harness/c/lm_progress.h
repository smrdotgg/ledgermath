#ifndef LEDGERMATH_LM_PROGRESS_H
#define LEDGERMATH_LM_PROGRESS_H

/* Progress points inside one large transfer, for the C harness.
 *
 * A transfer of an object of 1 MiB or more (LM_PROGRESS_MIN_BYTES) records,
 * as its bytes move, one point each time its byte count reaches the next
 * multiple of a step: the clock (lm_now_ns(), CLOCK_MONOTONIC_RAW) and the
 * byte count at that moment. A 16 MiB transfer has a step of 1 MiB and
 * records 16 points. The points show how the transfer's rate changed inside
 * it: TCP's slow start at its beginning, a stall in its middle. A transfer
 * that fails or is cut off keeps the points it reached.
 *
 * The step is 1 MiB times the least power of two that keeps the points (the
 * whole steps in the object, total / step rounded down) at
 * LM_PROGRESS_MAX_POINTS (64) or fewer: 1 MiB below 65 MiB, 2 MiB below
 * 130 MiB, 4 MiB below 260 MiB, and so on. Bytes past the last whole step
 * take no point: the transfer's own end is its benchmark's event. The
 * points live in the struct, a
 * fixed array of 64 (1 KiB), wherever its owner put it (the stack, or a
 * struct allocated before any measuring): nothing is allocated, here or by
 * the caller, while the transfer runs.
 *
 *     lm_progress p;
 *     lm_progress_init(&p, object_bytes);        // before the transfer; 0 points, maybe off
 *     while (...) {
 *         n = read(...);                         // or write
 *         done += n;
 *         lm_progress_note(&p, done);            // after the bytes are counted
 *     }
 *     ... after the measured interval ends, write p's points (below) ...
 *
 * lm_progress_note() costs one comparison when no point is due, and on a
 * transfer under 1 MiB it never reads the clock: such a transfer is off, its
 * next point 0, which lm_progress_note() takes to mean "never". A struct of
 * zero bytes (memset, a static) is off too, so a transfer whose owner never
 * called lm_progress_init() records nothing rather than everything. When a
 * point is due it reads the clock once and records the byte count it was
 * given, which may be past the step's multiple (a read of 64 KiB that
 * crossed it); the next point is then due at the next multiple above that
 * count, so one read that crosses two multiples records one point, never
 * two at the same moment.
 *
 * The points are absolute clock values. The writers below give each point
 * as [ns, bytes], ns counted from a moment the caller names (the anchor), so
 * a reader adds ns to the anchor's t to place the point in the stream.
 *
 * Writing: lm_progress_lines() (when lm_lines.h is included first) and
 * lm_progress_event() (when lm_event.h is included first) write an object
 *     {"step_bytes":1048576,"anchor":"<name>","points":[[ns,bytes],...]}
 * as member `key` of an open object, or add its three members to the event
 * itself when `key` is NULL. They allocate and write, so they run outside
 * the measured interval, like every writer of the harness.
 */

#include <stdbool.h>
#include <stdint.h>

#include "lm.h"

#define LM_PROGRESS_MIN_BYTES (1ULL << 20)
#define LM_PROGRESS_MAX_POINTS 64

typedef struct {
    uint64_t t;      /* lm_now_ns() when the point was taken */
    uint64_t bytes;  /* the transfer's byte count then */
} lm_progress_point;

typedef struct {
    uint64_t step;   /* bytes between points; 0 when off */
    uint64_t next;   /* the byte count at which the next point is due; 0 when none is (off, or full) */
    unsigned count;  /* points taken */
    lm_progress_point points[LM_PROGRESS_MAX_POINTS];
} lm_progress;

/* The step for a transfer of `total` bytes: 0 under LM_PROGRESS_MIN_BYTES. */
static inline uint64_t lm_progress_step(uint64_t total) {
    if (total < LM_PROGRESS_MIN_BYTES) return 0;
    uint64_t step = LM_PROGRESS_MIN_BYTES;
    while (total / step > LM_PROGRESS_MAX_POINTS) step <<= 1;
    return step;
}

/* Readies `p` for a transfer of `total` bytes, with no point taken. Off when
 * `total` is under LM_PROGRESS_MIN_BYTES. */
static inline void lm_progress_init(lm_progress *p, uint64_t total) {
    p->step = lm_progress_step(total);
    p->next = p->step;
    p->count = 0;
}

static inline bool lm_progress_on(const lm_progress *p) { return p->step != 0; }

/* Records a point at time `t` for a byte count of `bytes`, which has reached
 * p->next (lm_progress_note() checks that), and moves p->next to the step's
 * next multiple above `bytes`; to 0 once the array is full. */
static inline void lm_progress_take_at(lm_progress *p, uint64_t bytes, uint64_t t) {
    p->points[p->count].t = t;
    p->points[p->count].bytes = bytes;
    p->count++;
    p->next = p->count < LM_PROGRESS_MAX_POINTS ? (bytes / p->step + 1) * p->step : 0;
}

/* After the transfer's byte count has grown to `bytes`: a point when one is due. */
static inline void lm_progress_note(lm_progress *p, uint64_t bytes) {
    if (__builtin_expect(p->next != 0 && bytes >= p->next, 0)) lm_progress_take_at(p, bytes, lm_now_ns());
}

#ifdef LEDGERMATH_LM_LINES_H
/* Writes p's points, ns from `anchor_t`, as member `key` (NULL: as the open
 * level's own members). A point before the anchor is written as 0. */
static inline void lm_progress_lines(lm_lines *b, const char *key, const lm_progress *p, const char *anchor, uint64_t anchor_t) {
    if (key != NULL) lm_lines_object(b, key);
    lm_lines_u64(b, "step_bytes", p->step);
    lm_lines_str(b, "anchor", anchor);
    lm_lines_array(b, "points");
    for (unsigned i = 0; i < p->count; i++) {
        lm_lines_array(b, NULL);
        lm_lines_u64(b, NULL, p->points[i].t >= anchor_t ? p->points[i].t - anchor_t : 0);
        lm_lines_u64(b, NULL, p->points[i].bytes);
        lm_lines_close(b);
    }
    lm_lines_close(b);
    if (key != NULL) lm_lines_close(b);
}
#endif

#ifdef LEDGERMATH_LM_EVENT_H
/* lm_progress_lines(), for an event built with lm_event.h. */
static inline void lm_progress_event(lm_event *e, const char *key, const lm_progress *p, const char *anchor, uint64_t anchor_t) {
    if (key != NULL) lm_event_object(e, key);
    lm_event_u64(e, "step_bytes", p->step);
    lm_event_str(e, "anchor", anchor);
    lm_event_array(e, "points");
    for (unsigned i = 0; i < p->count; i++) {
        lm_event_array(e, NULL);
        lm_event_u64(e, NULL, p->points[i].t >= anchor_t ? p->points[i].t - anchor_t : 0);
        lm_event_u64(e, NULL, p->points[i].bytes);
        lm_event_close(e);
    }
    lm_event_close(e);
    if (key != NULL) lm_event_close(e);
}
#endif

#endif /* LEDGERMATH_LM_PROGRESS_H */
