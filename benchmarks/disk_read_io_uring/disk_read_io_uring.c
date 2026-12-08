/* disk_read_io_uring: O_DIRECT reads through io_uring with one or more worker
 * queues kept full, from the Fixture the box made at boot.
 *
 * Parameters:
 *   LM_PARAM_DISK           root_volume, instance_store, or an EBS volume name:
 *                           the Series' name for the disk. Never read here; the
 *                           binary reports what it found
 *   LM_PARAM_DIR            the directory holding the Fixture (ledgermath-fixture-v1)
 *   LM_PARAM_ACCESS         sequential: consecutive requests from the start of the span,
 *                           wrapping at its end; random: the requests of a seeded
 *                           permutation of the span's blocks
 *   LM_PARAM_REQUEST_BYTES  bytes per read; a multiple of 512
 *   LM_PARAM_QUEUE_DEPTH    reads kept submitted and not yet reaped per worker; 1 to 4096
 *   LM_PARAM_SPAN_BYTES     bytes of the Fixture the reads cover, from its start
 *
 * Optional parameters (defaulting to single-worker behaviour when unset):
 *   LM_PARAM_THREADS        worker threads, each with its own io_uring ring and
 *                           disjoint block slice; 1 to 64 (default 1; alias WORKERS)
 *   LM_PARAM_WORKLOAD       "read", "seq_read", or "rand_read" (default: follows access)
 *   LM_PARAM_WARMUP_MS      unmeasured warmup duration in milliseconds before
 *                           sampling starts; 0 to 60000 (default 0)
 *
 * With threads=1, before measuring, queue_depth reads are submitted. One
 * repetition reaps one completion, checks that it read the whole request, and
 * submits one read in its place, so the binary has queue_depth reads submitted,
 * or queue_depth - 1 between a reap and the next submission, across every
 * sample and every sample edge. The samples are lm_measure()'s, taken by
 * lm_deferred_measure() (lm_deferred.h).
 *
 * With threads>1, each pinned worker thread opens its own io_uring ring and
 * operates on a disjoint slice of the span with zero lock contention. All
 * workers fill their queues before measuring and keep them full across sample
 * edges, coordinated at sample boundaries by pthread barriers and an atomic
 * stop flag. One warmup sample and LM_SAMPLES counted samples of ~1s each
 * (0.1s under --quick) are buffered in memory and emitted after all workers
 * drain and join, so nothing is written to stdout while reads are in flight.
 *
 * Each read's time from submission to reap is timed too: the clock is read
 * once before each io_uring_enter that submits reads, and once as soon as a
 * completion is seen, before anything else (the submission of what is pending
 * included). The times of the completions reaped in the counted samples make
 * the op_histogram (io_uring_read_latency), merged across all workers.
 *
 * The ring is made with raw io_uring system calls: Amazon Linux 2023's
 * liburing-devel (2.6) has no static library, and a benchmark is one static
 * binary. Reads are IORING_OP_READ into buffers of the process's own, on rings
 * made with no setup flags.
 *
 * Exit status 2 when this kernel or its sandbox refuses io_uring or parameters
 * are invalid; 1 when the Fixture is missing, smaller than span_bytes, or
 * wrong, a read fails or comes back short, or the checksum of what was read
 * differs from the pattern's.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "disk_read_io_uring requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_deferred.h"
#include "lm_disk.h"
#include "lm_event.h"
#include "lm_fixture.h"
#include "lm_hist.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/io_uring.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define SHUFFLE_SEED 0x9e3779b97f4a7c15ULL /* disk_read_random's */
#define QUICK_SPAN_BYTES (64ULL << 20)
#define MAX_REQUEST_BYTES (16ULL << 20)
#define MAX_QUEUE_DEPTH 4096
#define MAX_THREADS 64
#define MAX_WARMUP_MS 60000ULL
#define QUICK_WARMUP_MS 200ULL
#define SAMPLE_TARGET_NS 1000000000ULL
#define SAMPLE_TARGET_QUICK_NS 100000000ULL
#define QUICK_SAMPLES 3

typedef struct {
    int ring_fd;
    unsigned sq_entries, cq_entries;
    unsigned features;
    /* submission ring */
    _Atomic unsigned *sq_tail;
    unsigned *sq_mask;
    unsigned *sq_array;
    struct io_uring_sqe *sqes;
    unsigned sq_tail_local;
    /* completion ring */
    _Atomic unsigned *cq_head;
    _Atomic unsigned *cq_tail;
    unsigned *cq_mask;
    struct io_uring_cqe *cqes;
} ring_t;

typedef struct pool pool_t;

typedef struct {
    ring_t ring;
    int fd;
    unsigned id;
    int cpu;
    bool pin;
    bool random;
    uint64_t request;
    uint64_t block_base;     /* first block index owned by this worker */
    uint64_t blocks;         /* number of blocks owned by this worker */
    uint64_t depth;
    uint32_t *order;         /* random: permutation of [0, blocks) */
    unsigned char *buffers;  /* depth buffers of `request` bytes */
    uint64_t submitted;      /* reads submitted so far; the next one's index */
    uint64_t completed;
    uint64_t submitted_before;
    uint64_t completed_before;
    uint64_t enters_before;
    uint64_t waits_before;
    uint64_t measured_completions;
    uint64_t measured_enters;
    uint64_t measured_waits;
    uint64_t in_flight_after;
    uint64_t warmup_completed;
    uint64_t sample_reps;
    uint64_t sample_first_ns;
    uint64_t sample_last_ns;
    uint64_t last_reap_ns;
    unsigned pending;        /* SQEs prepared but not yet submitted */
    unsigned in_flight;
    uint64_t enters;         /* io_uring_enter calls */
    uint64_t waits;          /* of them, the ones that waited for a completion */
    uint64_t sum;            /* the first word of every block read */
    uint64_t *submit_ns;     /* per slot: the clock before the io_uring_enter that submitted its read */
    unsigned *pending_slots; /* the slots of the SQEs prepared but not yet submitted */
    bool timing;             /* while the samples are taken */
    bool counted;            /* while the counted samples are taken */
    lm_hist *times[2];       /* the warmup samples' completions, and the counted samples' */
    pthread_t thread;
    pool_t *pool;
} ctx_t;

struct pool {
    ctx_t *workers;
    unsigned nthreads;
    uint64_t warmup_ms;
    pthread_barrier_t ready;
    pthread_barrier_t arm;
    pthread_barrier_t go;
    pthread_barrier_t done;
    _Atomic bool sample_stop;
    bool sample_counted;
    bool stop;
};

/* Between the warmup samples and the counted ones (lm_deferred.h): from here
 * the completions' times go to the counted histogram. Every repetition does
 * the same work either way. */
static void on_phase(void *arg, bool counted) {
    ((ctx_t *)arg)->counted = counted;
}

static int ring_setup(unsigned entries, struct io_uring_params *p) {
    return (int)syscall(__NR_io_uring_setup, entries, p);
}

static int ring_enter(int fd, unsigned to_submit, unsigned min_complete, unsigned flags) {
    return (int)syscall(__NR_io_uring_enter, fd, to_submit, min_complete, flags, NULL, 0);
}

static void *map_ring(int fd, size_t size, off_t offset, const char *what) {
    void *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, fd, offset);
    if (p == MAP_FAILED) lm_die("mmap of the io_uring %s: %s", what, strerror(errno));
    return p;
}

static void ring_init(ring_t *r, unsigned entries) {
    struct io_uring_params p;
    memset(&p, 0, sizeof(p));
    r->ring_fd = ring_setup(entries, &p);
    if (r->ring_fd < 0) {
        int error = errno;
        if (error == ENOSYS || error == EPERM) {
            fprintf(stderr, "error: io_uring is not available here: io_uring_setup: %s "
                            "(a kernel without it, kernel.io_uring_disabled, or a seccomp filter such as Docker's default)\n",
                    strerror(error));
            exit(2);
        }
        lm_die("io_uring_setup(%u): %s", entries, strerror(error));
    }
    r->sq_entries = p.sq_entries;
    r->cq_entries = p.cq_entries;
    r->features = p.features;

    size_t sq_size = p.sq_off.array + p.sq_entries * sizeof(unsigned);
    size_t cq_size = p.cq_off.cqes + p.cq_entries * sizeof(struct io_uring_cqe);
    unsigned char *sq, *cq;
    if (p.features & IORING_FEAT_SINGLE_MMAP) {
        if (cq_size > sq_size) sq_size = cq_size;
        sq = cq = map_ring(r->ring_fd, sq_size, IORING_OFF_SQ_RING, "rings");
    } else {
        sq = map_ring(r->ring_fd, sq_size, IORING_OFF_SQ_RING, "submission ring");
        cq = map_ring(r->ring_fd, cq_size, IORING_OFF_CQ_RING, "completion ring");
    }
    r->sqes = map_ring(r->ring_fd, p.sq_entries * sizeof(struct io_uring_sqe), IORING_OFF_SQES, "submission entries");
    r->sq_tail = (_Atomic unsigned *)(void *)(sq + p.sq_off.tail);
    r->sq_mask = (unsigned *)(void *)(sq + p.sq_off.ring_mask);
    r->sq_array = (unsigned *)(void *)(sq + p.sq_off.array);
    r->sq_tail_local = atomic_load_explicit(r->sq_tail, memory_order_relaxed);
    r->cq_head = (_Atomic unsigned *)(void *)(cq + p.cq_off.head);
    r->cq_tail = (_Atomic unsigned *)(void *)(cq + p.cq_off.tail);
    r->cq_mask = (unsigned *)(void *)(cq + p.cq_off.ring_mask);
    r->cqes = (struct io_uring_cqe *)(void *)(cq + p.cq_off.cqes);
}

/* The offset of the read with index `i`. */
static inline uint64_t offset_of(const ctx_t *c, uint64_t i) {
    uint64_t local = c->random ? c->order[i % c->blocks] : i % c->blocks;
    return (c->block_base + local) * c->request;
}

/* Prepares the next read into buffer `slot`; it is submitted by the next
 * io_uring_enter. */
static inline void prepare(ctx_t *c, unsigned slot) {
    ring_t *r = &c->ring;
    unsigned tail = r->sq_tail_local;
    unsigned index = tail & *r->sq_mask;
    struct io_uring_sqe *sqe = &r->sqes[index];
    memset(sqe, 0, sizeof(*sqe));
    sqe->opcode = IORING_OP_READ;
    sqe->fd = c->fd;
    sqe->addr = (uint64_t)(uintptr_t)(c->buffers + (uint64_t)slot * c->request);
    sqe->len = (uint32_t)c->request;
    sqe->off = offset_of(c, c->submitted);
    sqe->user_data = slot;
    c->pending_slots[c->pending] = slot;
    r->sq_array[index] = index;
    r->sq_tail_local = tail + 1;
    atomic_store_explicit(r->sq_tail, tail + 1, memory_order_release);
    c->submitted++;
    c->pending++;
}

/* Submits what is pending and, when asked, waits for at least one completion. */
static inline void enter(ctx_t *c, bool wait) {
    if (c->pending) {
        uint64_t now = lm_now_ns();
        for (unsigned i = 0; i < c->pending; i++) c->submit_ns[c->pending_slots[i]] = now;
    }
    for (;;) {
        int n = ring_enter(c->ring.ring_fd, c->pending, wait ? 1 : 0, wait ? IORING_ENTER_GETEVENTS : 0);
        c->enters++;
        if (n >= 0) {
            if ((unsigned)n != c->pending) lm_die("io_uring_enter submitted %d of %u reads", n, c->pending);
            c->in_flight += c->pending;
            c->pending = 0;
            c->waits += wait;
            return;
        }
        if (errno == EINTR) continue;
        lm_die("io_uring_enter: %s", strerror(errno));
    }
}

/* Takes one completion, waiting for it if there is none yet (the wait submits
 * what is pending), and returns its slot. The clock is read the moment the
 * completion is seen, before anything else: when one was already waiting, what
 * is pending is submitted after the clock is read, never inside its time. */
static inline unsigned reap(ctx_t *c) {
    ring_t *r = &c->ring;
    unsigned head = atomic_load_explicit(r->cq_head, memory_order_relaxed);
    while (head == atomic_load_explicit(r->cq_tail, memory_order_acquire)) enter(c, true);
    uint64_t now = c->timing ? lm_now_ns() : 0;
    const struct io_uring_cqe *cqe = &r->cqes[head & *r->cq_mask];
    unsigned slot = (unsigned)cqe->user_data;
    int res = cqe->res;
    atomic_store_explicit(r->cq_head, head + 1, memory_order_release);
    if (c->timing) {
        c->last_reap_ns = now;
        lm_hist_add(c->times[c->counted], now - c->submit_ns[slot]);
    }
    if (c->pending) enter(c, false);
    if (__builtin_expect(res < 0, 0)) lm_die("a read failed: %s", strerror(-res));
    if (__builtin_expect((uint64_t)res != c->request, 0)) lm_die("a read returned %d of %" PRIu64 " bytes", res, c->request);
    c->in_flight--;
    c->completed++;
    uint64_t first;
    memcpy(&first, c->buffers + (uint64_t)slot * c->request, sizeof(first));
    c->sum += first;
    return slot;
}

/* One repetition: one completion reaped, one read submitted in its place (by
 * the next repetition's io_uring_enter, or this one's when it must wait). */
__attribute__((noinline))
static uint64_t complete_one(void *arg) {
    ctx_t *c = (ctx_t *)arg;
    unsigned slot = reap(c);
    prepare(c, slot);
    return c->sum;
}

static uint64_t xorshift64(uint64_t *state) {
    uint64_t x = *state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    return x;
}

static uint32_t *permutation(uint64_t blocks, uint64_t seed) {
    uint32_t *order = lm_alloc(64, blocks * sizeof(uint32_t));
    for (uint64_t i = 0; i < blocks; i++) order[i] = (uint32_t)i;
    uint64_t state = seed;
    for (uint64_t i = blocks - 1; i > 0; i--) {
        uint64_t j = xorshift64(&state) % (i + 1);
        uint32_t t = order[i];
        order[i] = order[j];
        order[j] = t;
    }
    return order;
}

static uint64_t parse_u64(const char *key, const char *text) {
    char *end = NULL;
    errno = 0;
    unsigned long long value = strtoull(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' || text[0] == '-') {
        lm_usage("parameter %s must be a non-negative whole number, got \"%s\"", key, text);
    }
    return (uint64_t)value;
}

static unsigned sample_count(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) {
        if (!lm_quick()) lm_usage("LM_SAMPLES is not set");
        return QUICK_SAMPLES;
    }
    char *end = NULL;
    long n = strtol(text, &end, 10);
    if (end == text || *end != '\0' || n < 1 || n > 1000000) {
        lm_usage("LM_SAMPLES must be a whole number of at least 1, got \"%s\"", text);
    }
    return (unsigned)n;
}

static void sleep_until_ns(uint64_t deadline) {
    for (;;) {
        uint64_t now = lm_now_ns();
        if (now >= deadline) return;
        uint64_t rem = deadline - now;
        struct timespec ts = { .tv_sec = (time_t)(rem / 1000000000ULL), .tv_nsec = (long)(rem % 1000000000ULL) };
        if (nanosleep(&ts, NULL) == 0 || errno != EINTR) return;
    }
}

static void write_all_stdout(const char *text, size_t len) {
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

/* Timed unmeasured warmup on one context whose queue is already filled. */
static void run_warmup_ms(ctx_t *c, uint64_t warmup_ms) {
    if (warmup_ms == 0) return;
    uint64_t deadline = lm_now_ns() + warmup_ms * 1000000ULL;
    uint64_t before = c->completed;
    do {
        unsigned slot = reap(c);
        prepare(c, slot);
    } while (lm_now_ns() < deadline);
    c->warmup_completed = c->completed - before;
}

/* ---- multi-worker pool ---- */

static void *worker_main(void *arg) {
    ctx_t *c = (ctx_t *)arg;
    pool_t *pool = c->pool;
    if (c->pin) lm_pin_to_cpu(c->cpu);

    c->buffers = lm_alloc(4096, c->depth * c->request);
    memset(c->buffers, 0, c->depth * c->request);
    c->submit_ns = lm_alloc(64, c->depth * sizeof(uint64_t));
    c->pending_slots = lm_alloc(64, c->depth * sizeof(unsigned));
    c->times[0] = lm_alloc(64, sizeof(lm_hist));
    c->times[1] = lm_alloc(64, sizeof(lm_hist));
    lm_hist_init(c->times[0]);
    lm_hist_init(c->times[1]);
    c->times[1]->interval = "counted_samples";
    if (c->random) c->order = permutation(c->blocks, SHUFFLE_SEED ^ lm_mix64((uint64_t)(c->id + 1)));

    /* Wait until main has emitted `observed`, so no io_uring_enter precedes it. */
    pthread_barrier_wait(&pool->ready);

    /* Fill the queue, run optional timed warmup, then snapshot before measuring. */
    for (unsigned slot = 0; slot < c->depth; slot++) prepare(c, slot);
    enter(c, false);
    run_warmup_ms(c, pool->warmup_ms);
    c->submitted_before = c->submitted;
    c->completed_before = c->completed;
    c->enters_before = c->enters;
    c->waits_before = c->waits;

    pthread_barrier_wait(&pool->ready);

    for (;;) {
        pthread_barrier_wait(&pool->arm);
        pthread_barrier_wait(&pool->go);
        if (pool->stop) break;
        c->counted = pool->sample_counted;
        c->timing = true;
        uint64_t reps = 0;
        uint64_t first_ns = UINT64_MAX;
        uint64_t last_ns = 0;
        do {
            unsigned slot = reap(c);
            uint64_t ts = c->last_reap_ns;
            if (ts < first_ns) first_ns = ts;
            if (ts > last_ns) last_ns = ts;
            prepare(c, slot);
            reps++;
        } while (!atomic_load_explicit(&pool->sample_stop, memory_order_relaxed));
        c->timing = false;
        c->sample_reps = reps;
        c->sample_first_ns = first_ns;
        c->sample_last_ns = last_ns;
        pthread_barrier_wait(&pool->done);
    }

    c->measured_completions = c->completed - c->completed_before;
    c->measured_enters = c->enters - c->enters_before;
    c->measured_waits = c->waits - c->waits_before;
    c->in_flight_after = c->in_flight + c->pending;

    /* Drain before exiting, so every io_uring_enter ends before stdout writes resume. */
    if (c->pending) enter(c, false);
    while (c->in_flight > 0) (void)reap(c);

    pthread_barrier_wait(&pool->done);
    return NULL;
}

typedef struct {
    uint64_t t0, t1;
    uint64_t repetitions;
    bool warmup;
} multi_sample_t;

static void emit_multi_samples(const multi_sample_t *samples, unsigned count, uint64_t checksum) {
    static char buffer[65536];
    size_t used = 0;
    for (unsigned i = 0; i < count; i++) {
        const multi_sample_t *s = &samples[i];
        char line[512];
        int n = snprintf(line, sizeof(line),
                         "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                         "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                         s->t0, i, s->warmup ? "true" : "false", s->repetitions, s->t1, i);
        if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
        if (used + (size_t)n > sizeof(buffer)) {
            write_all_stdout(buffer, used);
            used = 0;
        }
        memcpy(buffer + used, line, (size_t)n);
        used += (size_t)n;
    }
    if (used > 0) write_all_stdout(buffer, used);
    char line[128];
    int n = snprintf(line, sizeof(line), "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n", lm_now_ns(), checksum);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    write_all_stdout(line, (size_t)n);
}

/* The counted samples' completions: one per repetition of each counted sample. */
static void check_counted(const ctx_t *c, const lm_deferred *m) {
    uint64_t want = (uint64_t)m->counted * m->repetitions;
    if (c->times[1]->count != want) lm_die("the counted samples' histogram holds %" PRIu64 " times, not %" PRIu64, c->times[1]->count, want);
}

static void verify_worker(const ctx_t *c) {
    if (c->completed != c->submitted) lm_die("worker %u: %" PRIu64 " reads were submitted but %" PRIu64 " completed", c->id, c->submitted, c->completed);
    uint64_t want = 0;
    for (uint64_t i = 0; i < c->submitted; i++) want += lm_fixture_word(offset_of(c, i));
    if (want != c->sum) {
        lm_die("worker %u: the reads returned 0x%016" PRIx64 " summed, but the Fixture's pattern at those offsets sums to 0x%016" PRIx64, c->id, c->sum, want);
    }
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *dir = lm_param("dir", "/var/tmp/ledgermath/disk");
    const char *workload_env = getenv("LM_PARAM_WORKLOAD");
    const char *access_env = getenv("LM_PARAM_ACCESS");
    const char *access = access_env != NULL ? access_env : lm_param("access", "sequential");
    uint64_t request = lm_param_u64("request_bytes", "32768");
    uint64_t depth = lm_param_u64("queue_depth", "64");
    uint64_t span = lm_param_u64("span_bytes", "1073741824");

    const char *threads_env = getenv("LM_PARAM_THREADS");
    if (threads_env == NULL) threads_env = getenv("LM_PARAM_WORKERS");
    uint64_t threads = threads_env != NULL ? parse_u64("threads", threads_env) : 1;

    const char *warmup_env = getenv("LM_PARAM_WARMUP_MS");
    uint64_t warmup_ms = warmup_env != NULL ? parse_u64("warmup_ms", warmup_env) : 0;

    bool random;
    if (strcmp(access, "sequential") == 0) random = false;
    else if (strcmp(access, "random") == 0) random = true;
    else lm_usage("parameter access must be \"sequential\" or \"random\", got \"%s\"", access);

    if (workload_env != NULL) {
        if (strcmp(workload_env, "seq_read") == 0) {
            if (random) lm_usage("parameter workload \"seq_read\" requires access \"sequential\", got \"%s\"", access);
        } else if (strcmp(workload_env, "rand_read") == 0) {
            if (!random) lm_usage("parameter workload \"rand_read\" requires access \"random\", got \"%s\"", access);
        } else if (strcmp(workload_env, "read") != 0) {
            lm_usage("parameter workload must be \"read\", \"seq_read\", or \"rand_read\", got \"%s\"", workload_env);
        }
    }

    if (request < 512 || request % 512 != 0 || request > MAX_REQUEST_BYTES) {
        lm_usage("parameter request_bytes must be a multiple of 512 from 512 to %llu, got %" PRIu64, MAX_REQUEST_BYTES, request);
    }
    if (depth < 1 || depth > MAX_QUEUE_DEPTH) {
        lm_usage("parameter queue_depth must be 1 to %d, got %" PRIu64, MAX_QUEUE_DEPTH, depth);
    }
    if (threads < 1 || threads > MAX_THREADS) {
        lm_usage("parameter threads must be 1 to %d, got %" PRIu64, MAX_THREADS, threads);
    }
    if (warmup_ms > MAX_WARMUP_MS) {
        lm_usage("parameter warmup_ms must be 0 to %llu, got %" PRIu64, MAX_WARMUP_MS, warmup_ms);
    }
    if (lm_quick() && warmup_ms > QUICK_WARMUP_MS) warmup_ms = QUICK_WARMUP_MS;
    if (lm_quick() && span > QUICK_SPAN_BYTES) span = QUICK_SPAN_BYTES;
    if (span < request * depth * threads || span % request != 0) {
        lm_usage("parameter span_bytes must be a whole number of requests, at least threads * queue_depth of them, got %" PRIu64, span);
    }
    uint64_t blocks = span / request;
    if (blocks > UINT32_MAX) lm_usage("parameter span_bytes holds more than 2^32 requests");

    char path[4096];
    int fd = lm_fixture_open(dir, O_RDONLY | O_DIRECT | O_CLOEXEC, path, sizeof(path));
    uint64_t file_size = lm_file_bytes(fd);
    if (span > file_size) {
        lm_die("requested span_bytes (%" PRIu64 ") exceeds Fixture size (%" PRIu64 ") at %s", span, file_size, path);
    }
    unsigned char *check_buf = lm_alloc(4096, request);
    lm_fixture_check(fd, span, request, check_buf);
    free(check_buf);

    lm_disk d;
    lm_disk_find(&d, fd);

    if (threads == 1) {
        ctx_t c = { .fd = fd, .id = 0, .random = random, .request = request, .block_base = 0, .blocks = blocks, .depth = depth };
        c.buffers = lm_alloc(4096, depth * request);
        c.submit_ns = lm_alloc(64, depth * sizeof(uint64_t));
        c.pending_slots = lm_alloc(64, depth * sizeof(unsigned));
        static lm_hist warmup_times, counted_times; /* lm_hist_init touches every page before measuring */
        lm_hist_init(&warmup_times);
        lm_hist_init(&counted_times);
        counted_times.interval = "counted_samples";
        c.times[0] = &warmup_times;
        c.times[1] = &counted_times;
        if (random) c.order = permutation(blocks, SHUFFLE_SEED);
        ring_init(&c.ring, (unsigned)depth);
        if (c.ring.sq_entries < depth || c.ring.cq_entries < depth) {
            lm_die("the ring has %u submission and %u completion entries, fewer than %" PRIu64, c.ring.sq_entries, c.ring.cq_entries, depth);
        }

        lm_event e;
        lm_observed_begin(&e, lm_now_ns());
        lm_disk_observe(&d, &e, span);
        lm_event_str(&e, "access", random ? "random" : "sequential");
        if (workload_env != NULL) lm_event_str(&e, "workload", workload_env);
        lm_event_u64(&e, "request_bytes", request);
        lm_event_u64(&e, "queue_depth", depth);
        lm_event_u64(&e, "threads", 1);
        lm_event_u64(&e, "total_queue_depth", depth);
        lm_event_u64(&e, "span_bytes", span);
        lm_event_u64(&e, "span_blocks", blocks);
        lm_event_u64(&e, "bytes_per_repetition", request);
        if (warmup_env != NULL) lm_event_u64(&e, "warmup_ms", warmup_ms);
        lm_event_u64(&e, "ring_sq_entries", c.ring.sq_entries);
        lm_event_u64(&e, "ring_cq_entries", c.ring.cq_entries);
        char features[32];
        snprintf(features, sizeof(features), "0x%x", c.ring.features);
        lm_event_str(&e, "ring_features", features);
        lm_event_emit(&e);

        /* Fill the queue, run optional warmup, then measure with it full. */
        for (unsigned slot = 0; slot < depth; slot++) prepare(&c, slot);
        enter(&c, false);
        run_warmup_ms(&c, warmup_ms);
        uint64_t submitted_before = c.submitted, completed_before = c.completed, enters_before = c.enters, waits_before = c.waits;
        lm_disk_stat before, after;
        lm_disk_stat_read(&d, &before);
        static lm_deferred samples;
        c.timing = true;
        lm_deferred_measure(&samples, complete_one, &c, on_phase);
        c.timing = false;
        lm_disk_stat_read(&d, &after);
        uint64_t measured_completions = c.completed - completed_before;
        uint64_t measured_enters = c.enters - enters_before, measured_waits = c.waits - waits_before;
        uint64_t in_flight_after = c.in_flight + c.pending;

        /* Drain: submit what is pending and reap every read still in flight. Only
         * then is anything written: every sample's events, and `verified`. */
        if (c.pending) enter(&c, false);
        while (c.in_flight > 0) (void)reap(&c);
        lm_deferred_emit(&samples);

        lm_disk_counters_emit(&d, &before, &after, "lm_measure", span);
        lm_event_begin(&e, "work", lm_now_ns());
        lm_event_u64(&e, "submitted", c.submitted);
        lm_event_u64(&e, "completed", c.completed);
        lm_event_u64(&e, "submitted_before_measuring", submitted_before);
        lm_event_u64(&e, "completed_during_measuring", measured_completions);
        lm_event_u64(&e, "in_flight_after_measuring", in_flight_after);
        lm_event_u64(&e, "enters_during_measuring", measured_enters);
        lm_event_u64(&e, "waits_during_measuring", measured_waits);
        if (warmup_ms > 0) lm_event_u64(&e, "warmup_completed", c.warmup_completed);
        lm_event_u64(&e, "bytes_read", c.completed * request);
        lm_event_u64(&e, "span_passes", c.submitted / blocks);
        lm_event_emit(&e);

        check_counted(&c, &samples);
        lm_hist_emit("io_uring_read_latency", c.times[1]);

        verify_worker(&c);

        close(c.ring.ring_fd);
        free(c.order);
        free(c.buffers);
        free(c.submit_ns);
        free(c.pending_slots);
        close(fd);
        lm_finish();
        return 0;
    }

    /* ---- multi-worker path (threads > 1) ---- */
    unsigned ncounted = sample_count();
    unsigned total_samples = 1 + ncounted; /* 1 warmup + ncounted counted */
    uint64_t target_ns = lm_quick() ? SAMPLE_TARGET_QUICK_NS : SAMPLE_TARGET_NS;

    int cpus[MAX_THREADS];
    int ncpus = lm_allowed_cpus(cpus, MAX_THREADS);

    ctx_t *workers = calloc((size_t)threads, sizeof(ctx_t));
    if (workers == NULL) lm_die("calloc workers");

    pool_t pool;
    memset(&pool, 0, sizeof(pool));
    pool.workers = workers;
    pool.nthreads = (unsigned)threads;
    pool.warmup_ms = warmup_ms;
    atomic_init(&pool.sample_stop, false);
    unsigned parties = (unsigned)threads + 1;
    if (pthread_barrier_init(&pool.ready, NULL, parties) != 0) lm_die("pthread_barrier_init ready");
    if (pthread_barrier_init(&pool.arm, NULL, parties) != 0) lm_die("pthread_barrier_init arm");
    if (pthread_barrier_init(&pool.go, NULL, parties) != 0) lm_die("pthread_barrier_init go");
    if (pthread_barrier_init(&pool.done, NULL, parties) != 0) lm_die("pthread_barrier_init done");

    /* Initialize all rings before spawning threads so ENOSYS/EPERM exits cleanly once. */
    for (unsigned w = 0; w < (unsigned)threads; w++) {
        ctx_t *c = &workers[w];
        c->fd = fd;
        c->id = w;
        c->pin = ncpus > 0;
        c->cpu = ncpus > 0 ? cpus[w % (unsigned)ncpus] : 0;
        c->random = random;
        c->request = request;
        c->block_base = (blocks * w) / threads;
        c->blocks = (blocks * (w + 1)) / threads - c->block_base;
        c->depth = depth;
        c->pool = &pool;
        if (c->blocks < depth) lm_die("worker %u slice has %" PRIu64 " blocks, fewer than queue_depth %" PRIu64, w, c->blocks, depth);
        ring_init(&c->ring, (unsigned)depth);
        if (c->ring.sq_entries < depth || c->ring.cq_entries < depth) {
            lm_die("worker %u ring has %u submission and %u completion entries, fewer than %" PRIu64, w, c->ring.sq_entries, c->ring.cq_entries, depth);
        }
    }

    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_disk_observe(&d, &e, span);
    lm_event_str(&e, "access", random ? "random" : "sequential");
    if (workload_env != NULL) lm_event_str(&e, "workload", workload_env);
    lm_event_u64(&e, "request_bytes", request);
    lm_event_u64(&e, "queue_depth", depth);
    lm_event_u64(&e, "threads", threads);
    lm_event_u64(&e, "total_queue_depth", threads * depth);
    lm_event_u64(&e, "span_bytes", span);
    lm_event_u64(&e, "span_blocks", blocks);
    lm_event_u64(&e, "bytes_per_repetition", request);
    if (warmup_env != NULL) lm_event_u64(&e, "warmup_ms", warmup_ms);
    lm_event_u64(&e, "ring_sq_entries", workers[0].ring.sq_entries);
    lm_event_u64(&e, "ring_cq_entries", workers[0].ring.cq_entries);
    char features[32];
    snprintf(features, sizeof(features), "0x%x", workers[0].ring.features);
    lm_event_str(&e, "ring_features", features);
    lm_event_emit(&e);

    multi_sample_t *samples = lm_alloc(64, (size_t)total_samples * sizeof(multi_sample_t));
    memset(samples, 0, (size_t)total_samples * sizeof(multi_sample_t));

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        if (pthread_create(&workers[w].thread, NULL, worker_main, &workers[w]) != 0) lm_die("pthread_create worker %u", w);
    }

    /* Release workers to fill queues and run optional warmup. */
    pthread_barrier_wait(&pool.ready);
    /* Wait until every worker's queue is full and warmed up. */
    pthread_barrier_wait(&pool.ready);

    lm_disk_stat before, after;
    lm_disk_stat_read(&d, &before);

    uint64_t counted_reps_total = 0;
    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0);
        pthread_barrier_wait(&pool.arm);
        pool.sample_counted = !warmup;
        atomic_store_explicit(&pool.sample_stop, false, memory_order_relaxed);
        uint64_t t0 = lm_now_ns();
        pthread_barrier_wait(&pool.go);
        sleep_until_ns(t0 + target_ns);
        atomic_store_explicit(&pool.sample_stop, true, memory_order_release);
        pthread_barrier_wait(&pool.done);
        uint64_t t1 = lm_now_ns();
        if (t1 <= t0) lm_die("sample %u ended at %" PRIu64 " <= start %" PRIu64, s, t1, t0);
        uint64_t reps = 0;
        for (unsigned w = 0; w < (unsigned)threads; w++) {
            if (workers[w].sample_reps > 0 && (workers[w].sample_first_ns < t0 || workers[w].sample_last_ns > t1)) {
                lm_die("sample %u worker %u completions [%" PRIu64 ", %" PRIu64 "] fell outside [%" PRIu64 ", %" PRIu64 "]",
                       s, w, workers[w].sample_first_ns, workers[w].sample_last_ns, t0, t1);
            }
            reps += workers[w].sample_reps;
        }
        samples[s].t0 = t0;
        samples[s].t1 = t1;
        samples[s].repetitions = reps;
        samples[s].warmup = warmup;
        if (!warmup) counted_reps_total += reps;
    }

    lm_disk_stat_read(&d, &after);

    pthread_barrier_wait(&pool.arm);
    pool.stop = true;
    pthread_barrier_wait(&pool.go);
    pthread_barrier_wait(&pool.done);
    for (unsigned w = 0; w < (unsigned)threads; w++) pthread_join(workers[w].thread, NULL);

    uint64_t total_submitted = 0, total_completed = 0, total_submitted_before = 0;
    uint64_t total_measured_completions = 0, total_in_flight_after = 0;
    uint64_t total_measured_enters = 0, total_measured_waits = 0;
    uint64_t total_warmup_completed = 0, total_sum = 0;

    static lm_hist merged_counted;
    lm_hist_init(&merged_counted);
    merged_counted.interval = "counted_samples";

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        ctx_t *c = &workers[w];
        total_submitted += c->submitted;
        total_completed += c->completed;
        total_submitted_before += c->submitted_before;
        total_measured_completions += c->measured_completions;
        total_in_flight_after += c->in_flight_after;
        total_measured_enters += c->measured_enters;
        total_measured_waits += c->measured_waits;
        total_warmup_completed += c->warmup_completed;
        total_sum += c->sum;
        lm_hist_merge(&merged_counted, c->times[1]);
    }

    emit_multi_samples(samples, total_samples, total_sum);
    free(samples);

    lm_disk_counters_emit(&d, &before, &after, "lm_measure", span);
    lm_event_begin(&e, "work", lm_now_ns());
    lm_event_u64(&e, "submitted", total_submitted);
    lm_event_u64(&e, "completed", total_completed);
    lm_event_u64(&e, "submitted_before_measuring", total_submitted_before);
    lm_event_u64(&e, "completed_during_measuring", total_measured_completions);
    lm_event_u64(&e, "in_flight_after_measuring", total_in_flight_after);
    lm_event_u64(&e, "enters_during_measuring", total_measured_enters);
    lm_event_u64(&e, "waits_during_measuring", total_measured_waits);
    if (warmup_ms > 0) lm_event_u64(&e, "warmup_completed", total_warmup_completed);
    lm_event_u64(&e, "bytes_read", total_completed * request);
    lm_event_u64(&e, "span_passes", total_submitted / blocks);
    lm_event_emit(&e);

    if (merged_counted.count != counted_reps_total) {
        lm_die("the counted samples' histogram holds %" PRIu64 " times, not %" PRIu64, merged_counted.count, counted_reps_total);
    }
    lm_hist_emit("io_uring_read_latency", &merged_counted);

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        verify_worker(&workers[w]);
        close(workers[w].ring.ring_fd);
        free(workers[w].order);
        free(workers[w].buffers);
        free(workers[w].submit_ns);
        free(workers[w].pending_slots);
        free(workers[w].times[0]);
        free(workers[w].times[1]);
    }

    pthread_barrier_destroy(&pool.ready);
    pthread_barrier_destroy(&pool.arm);
    pthread_barrier_destroy(&pool.go);
    pthread_barrier_destroy(&pool.done);
    free(workers);
    close(fd);
    lm_finish();
    return 0;
}
