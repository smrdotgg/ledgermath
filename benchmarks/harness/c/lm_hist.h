#ifndef LEDGERMATH_LM_HIST_H
#define LEDGERMATH_LM_HIST_H

/* A histogram of operation times in nanoseconds, and samples of one operation
 * each, for the C harness.
 *
 * The bins are Method `requests` v1's (methods/requests/v1/numbers.ts, binOf):
 * below 128 ns every nanosecond is a bin of its own; from 128 ns, with
 * e = floor(log2 ns), each doubling [2^e, 2^(e+1)) is cut into 64 bins of
 * width 2^(e-6), so a time is held to within 1/64 of itself. Bin b's lower
 * bound is binLower(b), its upper bound (exclusive) that plus binWidth(b).
 * Times from 2^LM_HIST_MAX_LOG2 ns (about 3.3 days) up are counted in
 * `overflow` instead of a bin.
 *
 *     static lm_hist h;                      // about 22 KB: static, never on the stack
 *     lm_hist_init(&h);
 *     lm_hist_add(&h, t1 - t0);             // allocates nothing, calls nothing
 *     lm_hist_emit("read_latency", &h);      // one `op_histogram` event
 *
 * This is the one `op_histogram` of the C harness: every benchmark that emits
 * one (disk, S3, network, EC2) does it here, so a Method reads them all alike.
 * lm_hist_emit writes
 *
 *     {"event":"op_histogram","t":...,"metric":"read_latency","unit":"ns",
 *      ["interval":"counted_samples",]"sub_bins":64,"count":...,"min_ns":...,
 *      "max_ns":...,"sum_ns":...,"overflow":...,"overflow_from_ns":2^48,
 *      "bins":[[lower_ns,upper_ns,count],...]}
 *
 * with only the bins that hold a time, in rising order, `upper_ns` exclusive;
 * `overflow` (0 when none) counts the times past the last bin, so `count` is
 * the bins' counts plus `overflow`; `interval` is there when the caller set
 * one. An empty histogram (lm_hist_emit_any only) has min_ns and max_ns 0 and
 * no bins. Emitting runs outside measured intervals (it allocates and writes
 * stdout).
 *
 * lm_hist_measure takes samples of one repetition each, as lm_measure_fixed
 * (lm_fixed.h) does with repetitions 1, and adds each counted sample's time,
 * from the very clock reads at its edges, to a histogram: the histogram is the
 * samples' own times, nothing else. Use it instead of lm_measure() or
 * lm_measure_fixed(), never as well: each numbers its samples from 0. lm.c is
 * not changed, so every binary already built on it keeps its bytes.
 */

#include <stdbool.h>
#include <stdint.h>

#include "lm.h"

#define LM_HIST_SUB_BINS 64
#define LM_HIST_MAX_LOG2 48
/* The last bin is that of 2^LM_HIST_MAX_LOG2 - 1: 64 x (47 - 5) + 127 - 64. */
#define LM_HIST_BINS (LM_HIST_SUB_BINS * (LM_HIST_MAX_LOG2 - 6) + LM_HIST_SUB_BINS)

typedef struct {
    uint64_t count;          /* times added, overflow included */
    uint64_t min_ns;
    uint64_t max_ns;
    uint64_t sum_ns;
    uint64_t overflow;       /* times of 2^LM_HIST_MAX_LOG2 ns or more */
    const char *interval;    /* what the times cover, emitted when not NULL */
    uint64_t bins[LM_HIST_BINS];
} lm_hist;

/* The bin of a time below 2^LM_HIST_MAX_LOG2 ns; binOf in numbers.ts. */
static inline unsigned lm_hist_bin(uint64_t ns) {
    if (ns < 2 * LM_HIST_SUB_BINS) return (unsigned)ns;
    unsigned e = 63u - (unsigned)__builtin_clzll(ns);
    return LM_HIST_SUB_BINS * (e - 5) + (unsigned)(ns >> (e - 6)) - LM_HIST_SUB_BINS;
}

/* Adds one time. No call, no allocation, no branch the predictor misses for
 * times of one size. */
static inline void lm_hist_add(lm_hist *h, uint64_t ns) {
    h->count++;
    h->sum_ns += ns;
    if (ns < h->min_ns) h->min_ns = ns;
    if (ns > h->max_ns) h->max_ns = ns;
    if (__builtin_expect(ns >> LM_HIST_MAX_LOG2, 0)) h->overflow++;
    else h->bins[lm_hist_bin(ns)]++;
}

/* Empties a histogram. */
void lm_hist_init(lm_hist *h);

/* Adds every time of `from` to `into`. */
void lm_hist_merge(lm_hist *into, const lm_hist *from);

/* A bin's width and least time; binWidth and binLower in numbers.ts. */
uint64_t lm_hist_bin_width(unsigned bin);
uint64_t lm_hist_bin_lower(unsigned bin);

/* Emits one `op_histogram` event naming `metric`. Exits 1 on an empty
 * histogram: a benchmark that says it timed operations timed some. */
void lm_hist_emit(const char *metric, const lm_hist *h);

/* The same event, empty or not: for operations that may all fail, such as
 * probes of a network path, where an empty histogram is a result. */
void lm_hist_emit_any(const char *metric, const lm_hist *h);

/* Takes one warmup sample of `warmup_repetitions` calls of fn (none when 0),
 * then LM_SAMPLES counted samples of one call each (`quick_samples` under
 * --quick when LM_SAMPLES is unset), adding each counted sample's time to
 * `h`. The clock is read twice per sample, at its edges, and both of a
 * sample's events are written after it ends. Then emits `verified` with fn's
 * last return value. Call once, after lm_start(). */
void lm_hist_measure(lm_fn fn, void *ctx, uint64_t warmup_repetitions, unsigned quick_samples, lm_hist *h);

#endif /* LEDGERMATH_LM_HIST_H */
