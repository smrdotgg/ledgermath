/* sort: copy an unsorted array of 64-bit keys into a scratch buffer and sort it
 * with an LSD radix sort, one byte per pass.
 *
 * Parameters:
 *   LM_PARAM_SIZE_BYTES  bytes of keys sorted per repetition; a multiple of 8
 *   LM_PARAM_THREADS     optional; "1" (default when unset) sorts on the main
 *                        thread, pinned to the first allowed CPU; "all" runs a
 *                        parallel 8-pass LSD radix sort across one pinned
 *                        thread per allowed CPU
 *
 * Observed:
 *   bytes_per_repetition  bytes of keys one repetition copies and sorts
 *   threads_used          threads that sorted (1, or one per allowed CPU)
 *   pinned_cpu            for threads="1" (or unset): Linux CPU number pinned to
 *
 * The input (xorshift64* from a fixed seed), the copy, the single-threaded
 * radix sort and the checksum are the ones the July 2026 proof of concept ran,
 * unchanged. Each repetition sorts a fresh copy of the same unsorted input, and
 * returns a sum of every 512th key of the sorted result, so the sort cannot be
 * dropped.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "sort requires Linux x86_64 or aarch64"
#endif

#include "lm.h"

#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define RADIX_BUCKETS 256U
#define INPUT_SEED 0x6a09e667f3bcc909ULL

typedef struct {
    const uint64_t *input;
    uint64_t *scratch;
    uint64_t *tmp;
    size_t len;
} sort_ctx_t;

static uint64_t xorshift64star(uint64_t *state) {
    uint64_t x = *state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    return x * 2685821657736338717ULL;
}

__attribute__((noinline))
static void radix_sort_u64(uint64_t *values, uint64_t *tmp, size_t len) {
    uint64_t *in = values;
    uint64_t *out = tmp;
    size_t counts[RADIX_BUCKETS];
    size_t offsets[RADIX_BUCKETS];

    for (unsigned shift = 0; shift < 64; shift += 8) {
        memset(counts, 0, sizeof(counts));
        for (size_t i = 0; i < len; i++) {
            counts[(in[i] >> shift) & 0xffU]++;
        }

        size_t total = 0;
        for (unsigned i = 0; i < RADIX_BUCKETS; i++) {
            offsets[i] = total;
            total += counts[i];
        }

        for (size_t i = 0; i < len; i++) {
            unsigned bucket = (unsigned)((in[i] >> shift) & 0xffU);
            out[offsets[bucket]++] = in[i];
        }

        uint64_t *swap = in;
        in = out;
        out = swap;
    }

    if (in != values) memcpy(values, in, len * sizeof(uint64_t));
}

typedef struct {
    uint64_t sum;
    uint64_t xor_all;
    uint64_t mix_sum;
} multiset_fp_t;

static inline uint64_t mix64(uint64_t z) {
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

static bool is_sorted_u64(const uint64_t *values, size_t len) {
    for (size_t i = 1; i < len; i++) {
        if (values[i - 1] > values[i]) return false;
    }
    return true;
}

static multiset_fp_t multiset_fingerprint_u64(const uint64_t *values, size_t len) {
    multiset_fp_t fp = { 0, 0, 0 };
    for (size_t i = 0; i < len; i++) {
        uint64_t v = values[i];
        fp.sum += v;
        fp.xor_all ^= v;
        fp.mix_sum += mix64(v);
    }
    return fp;
}

static bool multiset_fp_equal(multiset_fp_t a, multiset_fp_t b) {
    return a.sum == b.sum && a.xor_all == b.xor_all && a.mix_sum == b.mix_sum;
}

static void verify_sorted_output(const uint64_t *values, size_t len, multiset_fp_t input_fp) {
    if (!is_sorted_u64(values, len)) lm_die("the sorted copy is not in order");
    if (!multiset_fp_equal(multiset_fingerprint_u64(values, len), input_fp)) {
        lm_die("the sorted copy does not hold the input's keys");
    }
}

/* Sparse probe of the sorted output: it depends on the completed sort, but is
 * cheap beside it. */
static uint64_t checksum_u64(const uint64_t *values, size_t len) {
    uint64_t sum = values[0] ^ values[len / 2] ^ values[len - 1];
    for (size_t i = 0; i < len; i += 512) sum += values[i];
    return sum;
}

/* One repetition: copy the unsorted input, then sort the copy. */
__attribute__((noinline))
static uint64_t sort_run(void *arg) {
    sort_ctx_t *ctx = (sort_ctx_t *)arg;
    memcpy(ctx->scratch, ctx->input, ctx->len * sizeof(uint64_t));
    radix_sort_u64(ctx->scratch, ctx->tmp, ctx->len);
    return checksum_u64(ctx->scratch, ctx->len);
}

/* ---- parallel 8-pass LSD radix sort across one pinned thread per allowed CPU ---- */

typedef struct {
    size_t c[RADIX_BUCKETS];
} __attribute__((aligned(64))) hist_row_t;

typedef struct sort_pool sort_pool_t;

typedef struct {
    pthread_t thread;
    sort_pool_t *pool;
    int tid;
    int cpu;
    size_t start;
    size_t end;
} sort_worker_t;

struct sort_pool {
    const uint64_t *input;
    uint64_t *scratch;
    uint64_t *tmp;
    size_t len;
    sort_worker_t *workers;
    hist_row_t *hist;
    int nthreads;
    pthread_barrier_t ready;
    pthread_barrier_t go;
    pthread_barrier_t phase;
    pthread_barrier_t done;
    volatile bool stop;
};

static size_t page_align(size_t bytes) {
    long ps = sysconf(_SC_PAGESIZE);
    size_t page = ps > 0 ? (size_t)ps : 4096U;
    if (bytes > SIZE_MAX - page) lm_die("mapping size overflow");
    return ((bytes + page - 1U) / page) * page;
}

static void munmap_checked(void *ptr, size_t map_bytes) {
    if (ptr == NULL) return;
    if (munmap(ptr, map_bytes) != 0) lm_die("munmap(%zu bytes): %s", map_bytes, strerror(errno));
}

static uint64_t *mmap_u64(size_t len, size_t *out_map_bytes) {
    if (len > SIZE_MAX / sizeof(uint64_t)) lm_die("array size overflow");
    size_t map_bytes = page_align(len * sizeof(uint64_t));
    void *p = mmap(NULL, map_bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p == MAP_FAILED) lm_die("mmap(%zu bytes): %s", map_bytes, strerror(errno));
    *out_map_bytes = map_bytes;
    return (uint64_t *)p;
}

static void *sort_worker_main(void *arg) {
    sort_worker_t *w = (sort_worker_t *)arg;
    sort_pool_t *pool = w->pool;
    lm_pin_to_cpu(w->cpu);

    /* First-touch this worker's slices of scratch and tmp so pages distribute
     * across NUMA nodes instead of landing entirely on node 0. */
    size_t count = w->end - w->start;
    memset(pool->scratch + w->start, 0, count * sizeof(uint64_t));
    memset(pool->tmp + w->start, 0, count * sizeof(uint64_t));
    pthread_barrier_wait(&pool->ready);

    size_t offsets[RADIX_BUCKETS];
    for (;;) {
        pthread_barrier_wait(&pool->go);
        if (pool->stop) break;

        memcpy(pool->scratch + w->start, pool->input + w->start, count * sizeof(uint64_t));

        uint64_t *in = pool->scratch;
        uint64_t *out = pool->tmp;
        size_t *my_hist = pool->hist[w->tid].c;

        for (unsigned shift = 0; shift < 64; shift += 8) {
            memset(my_hist, 0, RADIX_BUCKETS * sizeof(size_t));
            for (size_t i = w->start; i < w->end; i++) {
                my_hist[(in[i] >> shift) & 0xffU]++;
            }
            pthread_barrier_wait(&pool->phase);

            size_t running = 0;
            for (unsigned b = 0; b < RADIX_BUCKETS; b++) {
                size_t before_me = 0;
                size_t bucket_total = 0;
                for (int k = 0; k < pool->nthreads; k++) {
                    size_t c = pool->hist[k].c[b];
                    if (k < w->tid) before_me += c;
                    bucket_total += c;
                }
                offsets[b] = running + before_me;
                running += bucket_total;
            }

            for (size_t i = w->start; i < w->end; i++) {
                uint64_t key = in[i];
                unsigned bucket = (unsigned)((key >> shift) & 0xffU);
                out[offsets[bucket]++] = key;
            }
            pthread_barrier_wait(&pool->phase);

            uint64_t *swap = in;
            in = out;
            out = swap;
        }

        pthread_barrier_wait(&pool->done);
    }

    pthread_barrier_wait(&pool->done);
    return NULL;
}

__attribute__((noinline))
static uint64_t sort_pool_run(void *arg) {
    sort_pool_t *pool = (sort_pool_t *)arg;
    pthread_barrier_wait(&pool->go);
    pthread_barrier_wait(&pool->done);
    return checksum_u64(pool->scratch, pool->len);
}

static void sort_pool_init(sort_pool_t *pool, const uint64_t *input, uint64_t *scratch,
                           uint64_t *tmp, size_t len, const int *cpus, int nthreads) {
    pool->input = input;
    pool->scratch = scratch;
    pool->tmp = tmp;
    pool->len = len;
    pool->nthreads = nthreads;
    pool->stop = false;

    pool->workers = calloc((size_t)nthreads, sizeof(sort_worker_t));
    if (!pool->workers) lm_die("calloc workers");
    pool->hist = (hist_row_t *)lm_alloc(64, (size_t)nthreads * sizeof(hist_row_t));

    unsigned main_parties = (unsigned)nthreads + 1U;
    if (pthread_barrier_init(&pool->ready, NULL, main_parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->go, NULL, main_parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->phase, NULL, (unsigned)nthreads) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->done, NULL, main_parties) != 0) lm_die("pthread_barrier_init");

    size_t base = len / (size_t)nthreads;
    size_t rem = len % (size_t)nthreads;
    size_t off = 0;
    for (int i = 0; i < nthreads; i++) {
        sort_worker_t *w = &pool->workers[i];
        size_t count = base + ((size_t)i < rem ? 1U : 0U);
        w->pool = pool;
        w->tid = i;
        w->cpu = cpus[i];
        w->start = off;
        w->end = off + count;
        off += count;
        if (pthread_create(&w->thread, NULL, sort_worker_main, w) != 0) lm_die("pthread_create");
    }
    pthread_barrier_wait(&pool->ready);
}

static void sort_pool_destroy(sort_pool_t *pool) {
    pool->stop = true;
    pthread_barrier_wait(&pool->go);
    pthread_barrier_wait(&pool->done);
    for (int i = 0; i < pool->nthreads; i++) pthread_join(pool->workers[i].thread, NULL);
    pthread_barrier_destroy(&pool->ready);
    pthread_barrier_destroy(&pool->go);
    pthread_barrier_destroy(&pool->phase);
    pthread_barrier_destroy(&pool->done);
    free(pool->hist);
    free(pool->workers);
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    uint64_t size_bytes = lm_param_u64("size_bytes", "1048576");
    if (size_bytes == 0 || size_bytes % sizeof(uint64_t) != 0) {
        lm_usage("parameter size_bytes must be a positive multiple of 8, got %llu", (unsigned long long)size_bytes);
    }

    /* Optional so existing Series that omit LM_PARAM_THREADS keep their Series id and single-threaded path. */
    const char *threads_env = getenv("LM_PARAM_THREADS");
    const char *threads = (threads_env != NULL) ? threads_env : "1";
    bool all_threads = strcmp(threads, "all") == 0;
    if (!all_threads && strcmp(threads, "1") != 0) {
        lm_usage("parameter threads must be \"1\" or \"all\", got \"%s\"", threads);
    }

    size_t len = (size_t)(size_bytes / sizeof(uint64_t));

    if (!all_threads) {
        int cpus[CPU_SETSIZE];
        int ncpus = lm_allowed_cpus(cpus, CPU_SETSIZE);
        int pinned_cpu = -1;
        if (ncpus > 0) {
            lm_pin_to_cpu(cpus[0]);
            pinned_cpu = cpus[0];
        }

        uint64_t *input = (uint64_t *)lm_alloc(64, (size_t)size_bytes);
        uint64_t *scratch = (uint64_t *)lm_alloc(64, (size_t)size_bytes);
        uint64_t *tmp = (uint64_t *)lm_alloc(64, (size_t)size_bytes);

        uint64_t seed = INPUT_SEED;
        for (size_t i = 0; i < len; i++) input[i] = xorshift64star(&seed);
        multiset_fp_t input_fp = multiset_fingerprint_u64(input, len);

        sort_ctx_t ctx = { input, scratch, tmp, len };
        sort_run(&ctx);
        verify_sorted_output(ctx.scratch, len, input_fp);

        lm_observe_u64("bytes_per_repetition", (uint64_t)len * sizeof(uint64_t));
        lm_observe_u64("threads_used", 1);
        if (pinned_cpu >= 0) lm_observe_u64("pinned_cpu", (uint64_t)pinned_cpu);
        lm_observed();

        lm_measure(sort_run, &ctx);
        verify_sorted_output(ctx.scratch, len, input_fp);

        free(input);
        free(scratch);
        free(tmp);
    } else {
        int cpus[CPU_SETSIZE];
        int ncpus = lm_allowed_cpus(cpus, CPU_SETSIZE);
        if (ncpus <= 0) lm_die("no CPU is allowed to this process");
        if ((size_t)ncpus > len) {
            lm_usage("parameter size_bytes is too small for %d threads", ncpus);
        }

        size_t map_input = 0, map_scratch = 0, map_tmp = 0;
        uint64_t *input = mmap_u64(len, &map_input);
        uint64_t *scratch = mmap_u64(len, &map_scratch);
        uint64_t *tmp = mmap_u64(len, &map_tmp);

        uint64_t seed = INPUT_SEED;
        for (size_t i = 0; i < len; i++) input[i] = xorshift64star(&seed);
        multiset_fp_t input_fp = multiset_fingerprint_u64(input, len);

        sort_pool_t pool;
        sort_pool_init(&pool, input, scratch, tmp, len, cpus, ncpus);
        sort_pool_run(&pool);
        verify_sorted_output(scratch, len, input_fp);

        lm_observe_u64("bytes_per_repetition", (uint64_t)len * sizeof(uint64_t));
        lm_observe_u64("threads_used", (uint64_t)pool.nthreads);
        lm_observed();

        lm_measure(sort_pool_run, &pool);
        sort_pool_destroy(&pool);
        verify_sorted_output(scratch, len, input_fp);

        munmap_checked(input, map_input);
        munmap_checked(scratch, map_scratch);
        munmap_checked(tmp, map_tmp);
    }

    lm_finish();
    return 0;
}
