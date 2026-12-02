#include "lm_deferred.h"

#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* lm.c's: how long lm_measure() makes a sample at least, and its counted
 * samples under --quick when LM_SAMPLES is unset. */
#define DEFERRED_TARGET_NS 1000000000ULL
#define DEFERRED_TARGET_QUICK_NS 100000000ULL
#define DEFERRED_QUICK_SAMPLES 3
/* lm_measure() stops doubling once repetitions passes 2^40: the warmup
 * samples are at most 1 + 42 of them. */
#define DEFERRED_MAX_WARMUP 44

/* LM_SAMPLES, which lm_start() has already checked. */
static unsigned deferred_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) {
        if (!lm_quick()) lm_usage("LM_SAMPLES is not set");
        return DEFERRED_QUICK_SAMPLES;
    }
    char *end = NULL;
    long n = strtol(text, &end, 10);
    if (end == text || *end != '\0' || n < 1 || n > 1000000) lm_usage("LM_SAMPLES must be a whole number of at least 1, got \"%s\"", text);
    return (unsigned)n;
}

/* One sample, its edges kept; nothing written. */
static uint64_t deferred_sample(lm_deferred *d, lm_fn fn, void *ctx, bool warmup, uint64_t repetitions) {
    if (d->count >= d->cap) lm_die("lm_deferred: more samples than were allowed for");
    uint64_t last = 0;
    uint64_t t0 = lm_now_ns();
    for (uint64_t i = 0; i < repetitions; i++) last = fn(ctx);
    uint64_t t1 = lm_now_ns();
    lm_deferred_sample *s = &d->samples[d->count++];
    s->t0 = t0;
    s->t1 = t1;
    s->repetitions = repetitions;
    s->warmup = warmup;
    d->checksum = last;
    return t1 - t0;
}

void lm_deferred_measure(lm_deferred *d, lm_fn fn, void *ctx, lm_phase_fn phase) {
    if (d->measured) lm_die("lm_deferred_measure was already called");
    unsigned counted = deferred_samples();
    memset(d, 0, sizeof(*d));
    d->measured = true;
    d->cap = DEFERRED_MAX_WARMUP + counted;
    d->samples = lm_alloc(64, (size_t)d->cap * sizeof(lm_deferred_sample));
    memset(d->samples, 0, (size_t)d->cap * sizeof(lm_deferred_sample)); /* every page touched before the first sample */
    uint64_t target = lm_quick() ? DEFERRED_TARGET_QUICK_NS : DEFERRED_TARGET_NS;

    /* lm_measure()'s warmup: one of 1, then doubling until a sample lasts the target. */
    uint64_t repetitions = 1;
    deferred_sample(d, fn, ctx, true, 1);
    for (;;) {
        uint64_t elapsed = deferred_sample(d, fn, ctx, true, repetitions);
        if (elapsed >= target || repetitions > (1ULL << 40)) break;
        repetitions *= 2;
    }
    d->repetitions = repetitions;
    if (phase != NULL) phase(ctx, true);
    for (unsigned s = 0; s < counted; s++) deferred_sample(d, fn, ctx, false, repetitions);
    d->counted = counted;
    if (phase != NULL) phase(ctx, false);
}

/* One write per call, as lm.c does: stdio is not used for stdout. */
static void deferred_write(const char *text, size_t len) {
    while (len > 0) {
        ssize_t n = write(STDOUT_FILENO, text, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "error: write to stdout: %s\n", strerror(errno));
            _exit(3);
        }
        text += n;
        len -= (size_t)n;
    }
}

void lm_deferred_emit(lm_deferred *d) {
    if (!d->measured) lm_die("lm_deferred_emit before lm_deferred_measure");
    if (d->emitted) lm_die("lm_deferred_emit was already called");
    d->emitted = true;
    static char buffer[65536];
    size_t used = 0;
    for (unsigned i = 0; i < d->count; i++) {
        const lm_deferred_sample *s = &d->samples[i];
        char line[512];
        int n = snprintf(line, sizeof(line),
                         "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                         "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                         s->t0, i, s->warmup ? "true" : "false", s->repetitions, s->t1, i);
        if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
        if (used + (size_t)n > sizeof(buffer)) {
            deferred_write(buffer, used);
            used = 0;
        }
        memcpy(buffer + used, line, (size_t)n);
        used += (size_t)n;
    }
    if (used > 0) deferred_write(buffer, used);
    fprintf(stderr, "repetitions per sample: %" PRIu64 "\n", d->repetitions);
    char line[128];
    int n = snprintf(line, sizeof(line), "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n", lm_now_ns(), d->checksum);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    deferred_write(line, (size_t)n);
    free(d->samples);
    d->samples = NULL;
}
