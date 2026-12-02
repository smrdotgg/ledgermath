#include "lm_hist.h"

#include "lm_event.h"

#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static bool g_hist_measured;

void lm_hist_init(lm_hist *h) {
    memset(h, 0, sizeof(*h));
    h->min_ns = UINT64_MAX;
}

void lm_hist_merge(lm_hist *into, const lm_hist *from) {
    if (from->count == 0) return;
    into->count += from->count;
    into->sum_ns += from->sum_ns;
    into->overflow += from->overflow;
    if (from->min_ns < into->min_ns) into->min_ns = from->min_ns;
    if (from->max_ns > into->max_ns) into->max_ns = from->max_ns;
    for (unsigned b = 0; b < LM_HIST_BINS; b++) into->bins[b] += from->bins[b];
}

uint64_t lm_hist_bin_width(unsigned bin) {
    return bin < 2 * LM_HIST_SUB_BINS ? 1 : 1ULL << (bin / LM_HIST_SUB_BINS - 1);
}

uint64_t lm_hist_bin_lower(unsigned bin) {
    if (bin < 2 * LM_HIST_SUB_BINS) return bin;
    return (LM_HIST_SUB_BINS + bin % LM_HIST_SUB_BINS) * lm_hist_bin_width(bin);
}

void lm_hist_emit(const char *metric, const lm_hist *h) {
    if (h->count == 0) lm_die("the histogram of %s holds no time", metric);
    lm_hist_emit_any(metric, h);
}

void lm_hist_emit_any(const char *metric, const lm_hist *h) {
    bool empty = h->count == 0;
    lm_event e;
    lm_event_begin(&e, "op_histogram", lm_now_ns());
    lm_event_str(&e, "metric", metric);
    lm_event_str(&e, "unit", "ns");
    if (h->interval != NULL) lm_event_str(&e, "interval", h->interval);
    lm_event_u64(&e, "sub_bins", LM_HIST_SUB_BINS);
    lm_event_u64(&e, "count", h->count);
    lm_event_u64(&e, "min_ns", empty ? 0 : h->min_ns);
    lm_event_u64(&e, "max_ns", empty ? 0 : h->max_ns);
    lm_event_u64(&e, "sum_ns", h->sum_ns);
    lm_event_u64(&e, "overflow", h->overflow);
    lm_event_u64(&e, "overflow_from_ns", 1ULL << LM_HIST_MAX_LOG2);
    lm_event_array(&e, "bins");
    for (unsigned b = 0; b < LM_HIST_BINS; b++) {
        if (h->bins[b] == 0) continue;
        uint64_t lower = lm_hist_bin_lower(b);
        lm_event_array(&e, NULL);
        lm_event_u64(&e, NULL, lower);
        lm_event_u64(&e, NULL, lower + lm_hist_bin_width(b));
        lm_event_u64(&e, NULL, h->bins[b]);
        lm_event_close(&e);
    }
    lm_event_close(&e);
    lm_event_emit(&e);
}

/* One write per line set, as lm.c does: stdio is not used for stdout. */
static void hist_write(const char *text, size_t len) {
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

static void hist_sample_events(uint64_t t0, uint64_t t1, unsigned sample, bool warmup, uint64_t repetitions) {
    char line[512];
    int n = snprintf(line, sizeof(line),
                     "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                     "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                     t0, sample, warmup ? "true" : "false", repetitions, t1, sample);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    hist_write(line, (size_t)n);
}

/* LM_SAMPLES, which lm_start() has already checked; `quick_samples` under
 * --quick when it is unset. */
static unsigned hist_samples(unsigned quick_samples) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) {
        if (!lm_quick()) lm_usage("LM_SAMPLES is not set");
        return quick_samples;
    }
    char *end = NULL;
    long n = strtol(text, &end, 10);
    if (end == text || *end != '\0' || n < 1 || n > 1000000) lm_usage("LM_SAMPLES must be a whole number of at least 1, got \"%s\"", text);
    return (unsigned)n;
}

void lm_hist_measure(lm_fn fn, void *ctx, uint64_t warmup_repetitions, unsigned quick_samples, lm_hist *h) {
    if (g_hist_measured) lm_die("lm_hist_measure was already called");
    if (quick_samples < 1) lm_die("lm_hist_measure: quick_samples must be at least 1");
    g_hist_measured = true;

    unsigned counted = hist_samples(quick_samples);
    unsigned sample = 0;
    uint64_t last = 0;
    if (warmup_repetitions > 0) {
        uint64_t t0 = lm_now_ns();
        for (uint64_t i = 0; i < warmup_repetitions; i++) last = fn(ctx);
        uint64_t t1 = lm_now_ns();
        hist_sample_events(t0, t1, sample++, true, warmup_repetitions);
    }
    for (unsigned s = 0; s < counted; s++) {
        uint64_t t0 = lm_now_ns();
        last = fn(ctx);
        uint64_t t1 = lm_now_ns();
        lm_hist_add(h, t1 - t0);
        hist_sample_events(t0, t1, sample++, false, 1);
    }
    char line[128];
    int n = snprintf(line, sizeof(line), "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n", lm_now_ns(), last);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    hist_write(line, (size_t)n);
}
