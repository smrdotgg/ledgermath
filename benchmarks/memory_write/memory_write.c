/* memory_write: write every 64-byte element of a large buffer, front to back
 * or in a shuffled order.
 *
 * Parameters:
 *   LM_PARAM_SIZE_BYTES  bytes written per repetition; a multiple of 64
 *   LM_PARAM_THREADS     "1" writes on the main thread, unpinned;
 *                        "all" writes on one pinned thread per allowed CPU, each
 *                        its own slice of the buffer
 *   LM_PARAM_ORDER       "sequential" (front to back) or "random" (a shuffled order)
 *
 * Observed:
 *   bytes_per_repetition  bytes the write loops cover in one repetition
 *   threads_used          threads that wrote
 *   order_taken           the write loop that was dispatched
 *
 * The write loops, the element layout, the shuffle and its seed are the ones
 * the July 2026 proof of concept ran, unchanged. Each element is written with
 * two 32-byte AVX2 stores, then its last word is read back through a volatile
 * load, so the stores cannot be dropped. With "all", each pinned worker runs
 * the same loop over a slice it allocated and first wrote itself (and, for
 * random, an order of its own slice shuffled from the same seed), between the
 * barriers memory_read's workers use.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "memory_write requires Linux x86_64 or aarch64"
#endif

#include "lm.h"

#include <errno.h>
#if defined(__x86_64__)
#include <immintrin.h>
#elif defined(__aarch64__)
#include <arm_neon.h>
#endif
#include <pthread.h>
#include <sched.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#define ELEMENT_BYTES   64ULL
#define ALLOC_ALIGNMENT 4096ULL
#define SHUFFLE_SEED    0x6eed0e9da4d94a4fULL

typedef struct {
    uint64_t w[8];
} memory_element_t;

_Static_assert(sizeof(memory_element_t) == ELEMENT_BYTES, "memory element must be 64 bytes");

typedef struct {
    memory_element_t *data;
    size_t *order;
    size_t elements;
} memory_write_ctx_t;

static uint64_t shuffle_next(uint64_t *state) {
    uint64_t x = *state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    return x;
}

static void shuffle_order(size_t *order, size_t elements) {
    uint64_t state = SHUFFLE_SEED;
    for (size_t i = elements - 1; i > 0; i--) {
        size_t j = (size_t)(shuffle_next(&state) % (uint64_t)(i + 1));
        size_t tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
    }
}

#if defined(__x86_64__)
__attribute__((target("avx2")))
static void fill_element(memory_element_t *element, uint64_t v) {
    __m256i value = _mm256_set1_epi64x((long long)v);
    _mm256_store_si256((__m256i *)(void *)&element->w[0], value);
    _mm256_store_si256((__m256i *)(void *)&element->w[4], value);
}

__attribute__((target("avx2")))
static void initialize_memory(memory_element_t *data, size_t elements) {
    for (size_t i = 0; i < elements; i++) fill_element(&data[i], 0);
}

/* One repetition: every element written once, front to back. */
__attribute__((noinline, target("avx2")))
static uint64_t memory_write_sequential(void *arg) {
    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;
    uint64_t checksum = 0;
    for (size_t i = 0; i < ctx->elements; i++) {
        fill_element(&ctx->data[i], (uint64_t)i);
        checksum += *(const volatile uint64_t *)&ctx->data[i].w[7];
    }
    return checksum;
}

/* One repetition: every element written once, in the shuffled order. */
__attribute__((noinline, target("avx2")))
static uint64_t memory_write_random(void *arg) {
    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;
    uint64_t checksum = 0;
    for (size_t i = 0; i < ctx->elements; i++) {
        size_t idx = ctx->order[i];
        fill_element(&ctx->data[idx], (uint64_t)idx);
        checksum += *(const volatile uint64_t *)&ctx->data[idx].w[7];
    }
    return checksum;
}
#elif defined(__aarch64__)
static void fill_element(memory_element_t *element, uint64_t v) {
    uint64x2_t value = vdupq_n_u64(v);
    vst1q_u64(&element->w[0], value);
    vst1q_u64(&element->w[2], value);
    vst1q_u64(&element->w[4], value);
    vst1q_u64(&element->w[6], value);
}

static void initialize_memory(memory_element_t *data, size_t elements) {
    for (size_t i = 0; i < elements; i++) fill_element(&data[i], 0);
}

/* One repetition: every element written once, front to back. */
__attribute__((noinline))
static uint64_t memory_write_sequential(void *arg) {
    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;
    uint64_t checksum = 0;
    for (size_t i = 0; i < ctx->elements; i++) {
        fill_element(&ctx->data[i], (uint64_t)i);
        checksum += *(const volatile uint64_t *)&ctx->data[i].w[7];
    }
    return checksum;
}

/* One repetition: every element written once, in the shuffled order. */
__attribute__((noinline))
static uint64_t memory_write_random(void *arg) {
    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;
    uint64_t checksum = 0;
    for (size_t i = 0; i < ctx->elements; i++) {
        size_t idx = ctx->order[i];
        fill_element(&ctx->data[idx], (uint64_t)idx);
        checksum += *(const volatile uint64_t *)&ctx->data[idx].w[7];
    }
    return checksum;
}
#endif

static bool order_is_identity(const size_t *order, size_t elements) {
    for (size_t i = 0; i < elements; i++) {
        if (order[i] != i) return false;
    }
    return true;
}

/* sum(0..count-1), with 64-bit wraparound */
static uint64_t sum_below(uint64_t count) {
    if (count == 0) return 0;
    uint64_t last = count - 1;
    return (count & 1ULL) == 0 ? (count / 2) * last : count * (last / 2);
}

/* Allocates a buffer of `elements`, writes each once, and, for the random
 * loop, builds its shuffled order: on the calling thread, whose pages these
 * are, before anything is measured. */
static void ctx_init(memory_write_ctx_t *ctx, size_t elements, lm_fn write) {
    ctx->elements = elements;
    ctx->order = NULL;
    ctx->data = (memory_element_t *)lm_alloc(ALLOC_ALIGNMENT, elements * ELEMENT_BYTES);
    initialize_memory(ctx->data, elements);
    if (madvise(ctx->data, elements * ELEMENT_BYTES, MADV_RANDOM) != 0) {
        fprintf(stderr, "warning: madvise(MADV_RANDOM): %s\n", strerror(errno));
    }

    /* The shuffled order is built only for the random loop, which reads it. */
    if (write == memory_write_random) {
        ctx->order = (size_t *)lm_alloc(64, elements * sizeof(size_t));
        for (size_t i = 0; i < elements; i++) ctx->order[i] = i;
        shuffle_order(ctx->order, elements);
        /* A short slice can shuffle back to front-to-back (two elements do
         * when the seed's first draw is even, as it is): its first two then
         * trade places, so the random loop never writes in order. An order
         * already shuffled, every one of the July 2026 sizes, is untouched. */
        if (elements >= 2 && order_is_identity(ctx->order, elements)) {
            ctx->order[0] = 1;
            ctx->order[1] = 0;
        }
        if (order_is_identity(ctx->order, elements)) lm_die("the random write order was not shuffled");
    }
}

/* ---- one pinned thread per allowed CPU ---- */

typedef struct pool pool_t;

typedef struct {
    pthread_t thread;
    pool_t *pool;
    int cpu;
    memory_write_ctx_t ctx;  /* the worker's own slice: its buffer and, for random, its order */
    uint64_t checksum;
} worker_t;

struct pool {
    worker_t *workers;
    int nthreads;
    lm_fn write;
    pthread_barrier_t ready;
    pthread_barrier_t go;
    pthread_barrier_t done;
    volatile bool stop;
};

static void *worker_main(void *arg) {
    worker_t *w = (worker_t *)arg;
    pool_t *pool = w->pool;
    lm_pin_to_cpu(w->cpu);

    /* Each pinned worker allocates and first-touches its own slice, so its
     * pages land on its own NUMA node. */
    ctx_init(&w->ctx, w->ctx.elements, pool->write);
    pthread_barrier_wait(&pool->ready);

    for (;;) {
        pthread_barrier_wait(&pool->go);
        if (pool->stop) break;
        w->checksum = pool->write(&w->ctx);
        pthread_barrier_wait(&pool->done);
    }
    pthread_barrier_wait(&pool->done);
    free(w->ctx.order);
    free(w->ctx.data);
    return NULL;
}

/* One repetition: every worker writes every element of its slice once, between
 * the two barriers; the sum of what they read back. */
static uint64_t pool_run(void *arg) {
    pool_t *pool = (pool_t *)arg;
    pthread_barrier_wait(&pool->go);
    pthread_barrier_wait(&pool->done);
    uint64_t sum = 0;
    for (int i = 0; i < pool->nthreads; i++) sum += pool->workers[i].checksum;
    return sum;
}

static void pool_init(pool_t *pool, size_t elements, lm_fn write, const int *cpus, int nthreads) {
    pool->workers = calloc((size_t)nthreads, sizeof(worker_t));
    if (!pool->workers) lm_die("calloc workers");
    pool->nthreads = nthreads;
    pool->write = write;
    pool->stop = false;
    unsigned parties = (unsigned)nthreads + 1;
    if (pthread_barrier_init(&pool->ready, NULL, parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->go, NULL, parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->done, NULL, parties) != 0) lm_die("pthread_barrier_init");
    size_t slice = elements / (size_t)nthreads;
    for (int i = 0; i < nthreads; i++) {
        worker_t *w = &pool->workers[i];
        w->pool = pool;
        w->cpu = cpus[i];
        w->ctx.elements = (i + 1 == nthreads) ? elements - (size_t)i * slice : slice;
        if (pthread_create(&w->thread, NULL, worker_main, w) != 0) lm_die("pthread_create");
    }
    pthread_barrier_wait(&pool->ready);
}

static void pool_destroy(pool_t *pool) {
    pool->stop = true;
    pthread_barrier_wait(&pool->go);
    pthread_barrier_wait(&pool->done);
    for (int i = 0; i < pool->nthreads; i++) pthread_join(pool->workers[i].thread, NULL);
    pthread_barrier_destroy(&pool->ready);
    pthread_barrier_destroy(&pool->go);
    pthread_barrier_destroy(&pool->done);
    free(pool->workers);
}

/* ---- main ---- */

int main(int argc, char **argv) {
    lm_start(argc, argv);

    uint64_t size_bytes = lm_param_u64("size_bytes", "67108864");
    const char *threads = lm_param("threads", "1");
    const char *order = lm_param("order", "sequential");
    if (size_bytes < 2 * ELEMENT_BYTES || size_bytes % ELEMENT_BYTES != 0) {
        lm_usage("parameter size_bytes must be a multiple of 64 of at least 128, got %llu", (unsigned long long)size_bytes);
    }
    bool all = strcmp(threads, "all") == 0;
    if (!all && strcmp(threads, "1") != 0) lm_usage("parameter threads must be \"1\" or \"all\", got \"%s\"", threads);

    lm_fn write;
    if (strcmp(order, "sequential") == 0) write = memory_write_sequential;
    else if (strcmp(order, "random") == 0) write = memory_write_random;
    else lm_usage("parameter order must be \"sequential\" or \"random\", got \"%s\"", order);

#if defined(__x86_64__)
    __builtin_cpu_init();
    if (!__builtin_cpu_supports("avx2")) lm_die("this CPU does not support AVX2, which the write loop uses");
#endif

    size_t elements = (size_t)(size_bytes / ELEMENT_BYTES);
    const char *order_taken = write == memory_write_random ? "random" : "sequential";

    if (!all) {
        memory_write_ctx_t ctx;
        ctx_init(&ctx, elements, write);
        if (write(&ctx) != sum_below((uint64_t)ctx.elements)) lm_die("the sum read back is wrong");

        lm_observe_u64("bytes_per_repetition", (uint64_t)ctx.elements * ELEMENT_BYTES);
        lm_observe_u64("threads_used", 1);
        lm_observe_str("order_taken", order_taken);
        lm_observed();

        lm_measure(write, &ctx);

        free(ctx.order);
        free(ctx.data);
    } else {
        int cpus[CPU_SETSIZE];
        int ncpus = lm_allowed_cpus(cpus, CPU_SETSIZE);
        if (ncpus <= 0) lm_die("no CPU is allowed to this process");
        /* Two elements a slice at least, so a random slice can be shuffled. */
        if ((size_t)ncpus * 2 > elements) lm_usage("parameter size_bytes is too small for %d threads", ncpus);

        pool_t pool;
        pool_init(&pool, elements, write, cpus, ncpus);
        uint64_t expected = 0;
        for (int i = 0; i < pool.nthreads; i++) expected += sum_below((uint64_t)pool.workers[i].ctx.elements);
        if (pool_run(&pool) != expected) lm_die("the sum read back is wrong");

        uint64_t covered = 0;
        for (int i = 0; i < pool.nthreads; i++) covered += (uint64_t)pool.workers[i].ctx.elements;
        lm_observe_u64("bytes_per_repetition", covered * ELEMENT_BYTES);
        lm_observe_u64("threads_used", (uint64_t)pool.nthreads);
        lm_observe_str("order_taken", order_taken);
        lm_observed();

        lm_measure(pool_run, &pool);
        pool_destroy(&pool);
    }

    lm_finish();
    return 0;
}
