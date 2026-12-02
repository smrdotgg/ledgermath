#ifndef LEDGERMATH_LM_DEFERRED_H
#define LEDGERMATH_LM_DEFERRED_H

/* lm_measure()'s samples, with every event written after the work ends, for
 * the C harness.
 *
 * lm_measure() (lm.h) writes each sample's two events between samples. For
 * work that keeps going on its own between samples, such as an io_uring queue
 * kept full, a write to stdout there lands while requests are in flight, and
 * its time is inside their times. lm_deferred_measure() takes exactly
 * lm_measure()'s samples: one warmup sample of one repetition, warmup samples
 * of 1, 2, 4, ... repetitions until one lasts the target (a second, a tenth of
 * that under --quick: lm.c's), then LM_SAMPLES counted samples of that many
 * (3 under --quick when LM_SAMPLES is unset). It keeps each sample's edges in
 * memory, allocated and touched before the first sample, and writes nothing.
 * Once the caller has finished the work (drained its queue),
 * lm_deferred_emit() writes every sample's sample_started and sample_ended,
 * then `verified` with fn's last return value: the same lines, in the same
 * order, with the same numbers, as lm_measure() writes, so a Method reads the
 * stream exactly as it reads lm_measure()'s.
 *
 *     static lm_deferred m;
 *     lm_deferred_measure(&m, complete_one, &ctx, on_phase);
 *     ... drain the queue ...
 *     lm_deferred_emit(&m);
 *     ... the benchmark's own events ...
 *     lm_finish();
 *
 * Use it instead of lm_measure(), never as well: each numbers its samples from
 * 0. lm.c is not changed, so every binary already built on it keeps its bytes.
 */

#include <stdbool.h>
#include <stdint.h>

#include "lm.h"

/* Called once, between the last warmup sample and the first counted one,
 * outside both: the work may start or stop counting what it times there. */
typedef void (*lm_phase_fn)(void *ctx, bool counted);

typedef struct {
    uint64_t t0, t1;
    uint64_t repetitions;
    bool warmup;
} lm_deferred_sample;

typedef struct {
    lm_deferred_sample *samples;
    unsigned count, cap;
    unsigned counted;          /* counted samples taken */
    uint64_t repetitions;      /* per counted sample */
    uint64_t checksum;         /* fn's last return value */
    bool measured, emitted;
} lm_deferred;

/* Takes the samples (see above), writing nothing; `phase` may be NULL. Call
 * once, after lm_start(). */
void lm_deferred_measure(lm_deferred *d, lm_fn fn, void *ctx, lm_phase_fn phase);

/* Writes every sample's two events and then `verified`, and the repetitions
 * per counted sample to stderr, as lm_measure() does. Call once, after
 * lm_deferred_measure() and after the work has ended. */
void lm_deferred_emit(lm_deferred *d);

#endif /* LEDGERMATH_LM_DEFERRED_H */
