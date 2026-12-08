/* disk_write_io_uring: O_DIRECT writes and mixed 70/30 random read/write
 * workloads through io_uring with one or more worker queues kept full, against
 * a scratch file of the binary's own, each write durable on completion
 * (RWF_DSYNC) or not.
 *
 * Parameters:
 *   LM_PARAM_DISK           root_volume, instance_store, or an EBS volume name:
 *                           the Series' name for the disk. Never read here; the
 *                           binary reports what it found
 *   LM_PARAM_DIR            the directory the scratch file is made in
 *   LM_PARAM_ACCESS         sequential: consecutive blocks from the start of the
 *                           file, wrapping at its end; random: the blocks of a seeded
 *                           permutation of the file's blocks
 *   LM_PARAM_REQUEST_BYTES  bytes per request; a multiple of 512
 *   LM_PARAM_QUEUE_DEPTH    requests kept submitted and not yet reaped per worker;
 *                           1 to 4096
 *   LM_PARAM_FILE_BYTES     the scratch file's size; at least threads * queue_depth
 *                           requests and a whole number of 4096-byte blocks
 *                           (fallback: LM_PARAM_SPAN_BYTES when FILE_BYTES is unset)
 *   LM_PARAM_SYNC           dsync: each write carries RWF_DSYNC, so it completes once
 *                           the device has it durably (O_DSYNC's meaning, per write);
 *                           none: O_DIRECT alone, which completes once the device
 *                           has taken the data, in its volatile cache if it has one
 *
 * Optional parameters (defaulting to single-worker write-only behaviour when unset):
 *   LM_PARAM_THREADS        worker threads, each with its own io_uring ring and
 *                           disjoint block slice; 1 to 64 (default 1; alias WORKERS)
 *   LM_PARAM_WORKLOAD       "write" (default), "seq_write", or "mixed_70_30"
 *                           (70% random reads / 30% random writes; emits separate
 *                           read_latency and write_latency op_histograms)
 *   LM_PARAM_PRECONDITION_MIB
 *                           MiB of unmeasured writes issued through io_uring
 *                           before measuring starts, outside the timed samples;
 *                           0 to 65536 (default 0)
 *   LM_PARAM_WARMUP_MS      unmeasured timed warmup in milliseconds before sampling
 *                           starts; 0 to 60000 (default 0)
 *
 * The scratch file, ledgermath-disk_write_io_uring.scratch in dir, is made as
 * disk_write makes its own: exclusively (O_CREAT | O_EXCL | O_NOFOLLOW,
 * relative to dir), refusing any existing name and touching nothing; written
 * in full with O_DIRECT and fdatasync, so every block is allocated and
 * written (FIEMAP must find no unwritten extent); deleted at the end, only if
 * the name is still the file it created.
 *
 * With threads=1, before measuring, queue_depth requests are submitted. One
 * repetition reaps one completion, checks that it transferred the whole
 * request, and submits one request in its place, using lm_deferred_measure().
 * With threads>1, each pinned worker thread opens its own io_uring ring on a
 * disjoint slice of the file, keeping queue_depth requests in flight across
 * sample edges, coordinated by pthread barriers and an atomic stop flag.
 * Nothing is written to stdout while requests are in flight; every sample's
 * events are written after all workers drain.
 *
 * Two requests in flight never share a block, within or across workers.
 * Exit status 2 when this kernel or its sandbox refuses io_uring or parameters
 * are invalid; 1 when the scratch file cannot be made or does not fit, a
 * request fails or comes back short, or verification fails.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "disk_write_io_uring requires Linux on x86_64 or aarch64"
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
#include <linux/fs.h>
#include <linux/io_uring.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define SCRATCH_NAME "ledgermath-disk_write_io_uring.scratch"
#define SHUFFLE_SEED 0x9e3779b97f4a7c15ULL /* disk_read_random's */
#define TAG_SEED 0x5bd1e9955bd1e995ULL      /* disk_write's */
#define QUICK_FILE_BYTES (64ULL << 20)
#define PREALLOCATE_CHUNK (1ULL << 20)
#define MAX_REQUEST_BYTES (16ULL << 20)
#define MAX_QUEUE_DEPTH 4096
#define MAX_THREADS 64
#define MAX_PRECONDITION_MIB 65536ULL
#define QUICK_PRECONDITION_MIB 4ULL
#define MAX_WARMUP_MS 60000ULL
#define QUICK_WARMUP_MS 200ULL
#define READ_BACK_MIN 64
#define SAMPLE_TARGET_NS 1000000000ULL
#define SAMPLE_TARGET_QUICK_NS 100000000ULL
#define QUICK_SAMPLES 3
#define NO_BLOCK UINT32_MAX

typedef struct {
    uint32_t local;
    uint64_t op_index;
    uint64_t tag;
} recent_write_t;

typedef enum {
    WORKLOAD_WRITE = 0,
    WORKLOAD_SEQ_WRITE = 1,
    WORKLOAD_MIXED_70_30 = 2,
} workload_t;

typedef struct {
    int ring_fd;
    unsigned sq_entries, cq_entries;
    unsigned features;
    _Atomic unsigned *sq_tail;
    unsigned *sq_mask;
    unsigned *sq_array;
    struct io_uring_sqe *sqes;
    unsigned sq_tail_local;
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
    bool dsync;
    workload_t workload;
    uint64_t request;
    uint64_t block_base;     /* first block index owned by this worker */
    uint64_t blocks;         /* number of blocks owned by this worker */
    uint64_t depth;
    uint64_t precond_ops;    /* unmeasured writes issued before measuring */
    uint32_t *order;         /* random: permutation of [0, blocks) */
    unsigned char *buffers;  /* depth write buffers of `request` bytes */
    unsigned char *read_buffers; /* mixed_70_30: depth read buffers of `request` bytes */
    uint64_t submitted;      /* requests submitted so far; the next one's index */
    uint64_t completed;
    uint64_t reads_completed;
    uint64_t writes_completed;
    uint64_t submitted_before;
    uint64_t completed_before;
    uint64_t reads_completed_before;
    uint64_t writes_completed_before;
    uint64_t enters_before;
    uint64_t waits_before;
    uint64_t measured_completions;
    uint64_t measured_reads;
    uint64_t measured_writes;
    uint64_t measured_enters;
    uint64_t measured_waits;
    uint64_t in_flight_after;
    uint64_t warmup_completed;
    uint64_t sample_reps;
    uint64_t sample_first_ns;
    uint64_t sample_last_ns;
    uint64_t last_reap_ns;
    uint64_t cursor;         /* next position in the worker's block schedule */
    unsigned pending;        /* SQEs prepared but not yet submitted */
    unsigned in_flight;
    uint64_t enters;
    uint64_t waits;
    uint64_t sum;            /* tag sum of completed writes */
    uint64_t read_sum;       /* first-word sum of completed reads (mixed_70_30) */
    uint64_t expected_read_sum; /* expected first-word sum of submitted reads */
    uint64_t *submit_ns;     /* per slot: clock before io_uring_enter that submitted it */
    unsigned *pending_slots; /* slots of SQEs prepared but not yet submitted */
    bool *slot_is_write;     /* per slot: true if in-flight op is a write */
    uint32_t *slot_block;    /* per slot: local block index pending/in-flight, or NO_BLOCK */
    uint32_t *inflight_ht;   /* open-addressed hash set of in-flight/pending local blocks */
    uint32_t ht_mask;
    uint64_t *block_tag;     /* mixed_70_30: expected word 0 on disk per local block */
    recent_write_t *recent_writes; /* ring buffer of recent writes for final readback */
    uint64_t recent_cap;
    uint64_t recent_writes_total;
    bool timing;             /* while the samples are taken */
    bool counted;            /* while the counted samples are taken */
    lm_hist *times[2];       /* write latency: warmup, counted */
    lm_hist *read_times[2];  /* read latency (mixed_70_30): warmup, counted */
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

static char g_scratch[4096];
static int g_dirfd = -1;
static int g_scratch_fd = -1;

/* Removes the scratch file, only if its name in dir is still the very file
 * this binary created (same device and inode, a regular file). */
static void remove_scratch(void) {
    if (g_scratch_fd < 0 || g_dirfd < 0) return;
    struct stat mine, named;
    if (fstat(g_scratch_fd, &mine) == 0 && fstatat(g_dirfd, SCRATCH_NAME, &named, AT_SYMLINK_NOFOLLOW) == 0 &&
        S_ISREG(named.st_mode) && named.st_dev == mine.st_dev && named.st_ino == mine.st_ino) {
        if (unlinkat(g_dirfd, SCRATCH_NAME, 0) != 0) fprintf(stderr, "warning: unlink %s: %s\n", g_scratch, strerror(errno));
    } else {
        fprintf(stderr, "warning: %s is no longer the file this binary created; it is left as it is\n", g_scratch);
    }
    g_scratch_fd = -1;
}

/* What the first word of the write with index `i` holds on worker `c`.
 * Worker 0 keeps the exact single-threaded formula lm_mix64(i ^ TAG_SEED). */
static inline uint64_t tag_of(const ctx_t *c, uint64_t i) {
    if (c->id == 0) return lm_mix64(i ^ TAG_SEED);
    return lm_mix64(i ^ TAG_SEED ^ lm_mix64((uint64_t)c->id));
}

/* Whether operation `op_seq` on worker `c` is a write (true) or read (false).
 * For mixed_70_30: preconditioning ops (< precond_ops) are all writes;
 * afterwards, a monotonic per-worker counter completely decoupled from
 * permutation pass wraps yields exact 30% writes and 70% reads in every
 * 10 consecutive operations (even for small non-power-of-two block counts). */
static inline bool op_is_write(const ctx_t *c, uint64_t op_seq) {
    if (c->workload != WORKLOAD_MIXED_70_30) return true;
    if (op_seq < c->precond_ops) return true;
    uint64_t m = ((op_seq - c->precond_ops) + c->id) % 10;
    return m == 0 || m == 3 || m == 7;
}

/* As disk_read_io_uring's: between the warmup samples and the counted ones,
 * the completions' times start going to the counted histogram. */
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

/* The byte offset of local block `local` on worker `c`. */
static inline uint64_t offset_of_local(const ctx_t *c, uint32_t local) {
    return (c->block_base + (uint64_t)local) * c->request;
}

static inline uint32_t ht_hash(uint32_t key, uint32_t mask) {
    key ^= key >> 16;
    key *= 0x7feb352dU;
    key ^= key >> 15;
    return key & mask;
}

static inline bool inflight_contains(const ctx_t *c, uint32_t local) {
    uint32_t mask = c->ht_mask;
    uint32_t idx = ht_hash(local, mask);
    for (;;) {
        uint32_t k = c->inflight_ht[idx];
        if (k == local) return true;
        if (k == NO_BLOCK) return false;
        idx = (idx + 1) & mask;
    }
}

static inline void inflight_insert(ctx_t *c, uint32_t local) {
    uint32_t mask = c->ht_mask;
    uint32_t idx = ht_hash(local, mask);
    while (c->inflight_ht[idx] != NO_BLOCK) {
        idx = (idx + 1) & mask;
    }
    c->inflight_ht[idx] = local;
}

static inline void inflight_remove(ctx_t *c, uint32_t local) {
    uint32_t mask = c->ht_mask;
    uint32_t idx = ht_hash(local, mask);
    while (c->inflight_ht[idx] != local) {
        if (c->inflight_ht[idx] == NO_BLOCK) {
            lm_die("worker %u: in-flight block %u missing from active set", c->id, local);
        }
        idx = (idx + 1) & mask;
    }
    uint32_t hole = idx;
    for (;;) {
        idx = (idx + 1) & mask;
        uint32_t k = c->inflight_ht[idx];
        if (k == NO_BLOCK) {
            c->inflight_ht[hole] = NO_BLOCK;
            return;
        }
        uint32_t home = ht_hash(k, mask);
        if (((idx - home) & mask) >= ((idx - hole) & mask)) {
            c->inflight_ht[hole] = k;
            hole = idx;
        }
    }
}

/* Picks the next block from the worker's schedule that is not currently
 * pending or in flight in any slot. Guaranteed to succeed when blocks >= depth. */
static inline uint32_t next_free_block(ctx_t *c) {
    for (uint64_t tries = 0; tries < c->blocks; tries++) {
        uint64_t pos = c->cursor++;
        uint32_t local = c->random ? c->order[pos % c->blocks] : (uint32_t)(pos % c->blocks);
        if (!inflight_contains(c, local)) return local;
    }
    lm_die("worker %u: no free block available (blocks=%" PRIu64 ", depth=%" PRIu64 ", in_flight=%u, pending=%u)",
           c->id, c->blocks, c->depth, c->in_flight, c->pending);
}

/* Prepares the next operation into buffer `slot`; it is submitted by the next
 * io_uring_enter. */
static inline void prepare(ctx_t *c, unsigned slot) {
    ring_t *r = &c->ring;
    if (__builtin_expect(c->slot_block[slot] != NO_BLOCK, 0)) {
        lm_die("worker %u: slot %u already holds block %u", c->id, slot, c->slot_block[slot]);
    }
    uint32_t local = next_free_block(c);
    inflight_insert(c, local);
    c->slot_block[slot] = local;

    bool is_write = op_is_write(c, c->submitted);
    unsigned char *buf;
    if (is_write) {
        buf = c->buffers + (uint64_t)slot * c->request;
        uint64_t t = tag_of(c, c->submitted);
        memcpy(buf, &t, sizeof(t));
        if (c->block_tag != NULL) c->block_tag[local] = t;
        uint64_t ridx = c->recent_writes_total % c->recent_cap;
        c->recent_writes[ridx].local = local;
        c->recent_writes[ridx].op_index = c->submitted;
        c->recent_writes[ridx].tag = t;
        c->recent_writes_total++;
    } else {
        buf = c->read_buffers + (uint64_t)slot * c->request;
        uint64_t expected_first = c->block_tag[local];
        c->expected_read_sum += expected_first;
        uint64_t poison = ~expected_first;
        memcpy(buf, &poison, sizeof(poison));
    }
    unsigned tail = r->sq_tail_local;
    unsigned index = tail & *r->sq_mask;
    struct io_uring_sqe *sqe = &r->sqes[index];
    memset(sqe, 0, sizeof(*sqe));
    sqe->opcode = is_write ? IORING_OP_WRITE : IORING_OP_READ;
    sqe->fd = c->fd;
    sqe->addr = (uint64_t)(uintptr_t)buf;
    sqe->len = (uint32_t)c->request;
    sqe->off = offset_of_local(c, local);
    sqe->rw_flags = (is_write && c->dsync) ? RWF_DSYNC : 0;
    sqe->user_data = slot;
    c->slot_is_write[slot] = is_write;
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
            if ((unsigned)n != c->pending) lm_die("io_uring_enter submitted %d of %u requests", n, c->pending);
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
    bool was_write = c->slot_is_write[slot];
    if (c->timing) {
        c->last_reap_ns = now;
        lm_hist *h = was_write ? c->times[c->counted] : c->read_times[c->counted];
        lm_hist_add(h, now - c->submit_ns[slot]);
    }
    if (c->pending) enter(c, false);
    if (__builtin_expect(res < 0, 0)) lm_die("a %s failed: %s", was_write ? "write" : "read", strerror(-res));
    if (__builtin_expect((uint64_t)res != c->request, 0)) lm_die("a %s returned %d of %" PRIu64 " bytes", was_write ? "write" : "read", res, c->request);
    c->in_flight--;
    uint32_t local = c->slot_block[slot];
    inflight_remove(c, local);
    c->slot_block[slot] = NO_BLOCK;
    c->completed++;
    uint64_t first;
    if (was_write) {
        c->writes_completed++;
        memcpy(&first, c->buffers + (uint64_t)slot * c->request, sizeof(first));
        c->sum += first;
    } else {
        c->reads_completed++;
        memcpy(&first, c->read_buffers + (uint64_t)slot * c->request, sizeof(first));
        c->read_sum += first;
    }
    return slot;
}

/* One repetition: one completion reaped, one request prepared in its place. */
__attribute__((noinline))
static uint64_t complete_one(void *arg) {
    ctx_t *c = (ctx_t *)arg;
    unsigned slot = reap(c);
    prepare(c, slot);
    return c->sum ^ c->read_sum;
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

/* Writes [start, end) through `fd` (O_DIRECT) using pwrite (never io_uring). */
static void preallocate_range(int fd, uint64_t start, uint64_t end) {
    uint64_t *chunk = lm_alloc(4096, PREALLOCATE_CHUNK);
    for (uint64_t offset = start; offset < end; offset += PREALLOCATE_CHUNK) {
        uint64_t len = end - offset < PREALLOCATE_CHUNK ? end - offset : PREALLOCATE_CHUNK;
        for (uint64_t w = 0; w < len / 8; w++) chunk[w] = lm_fixture_word(offset + w * 8);
        uint64_t done = 0;
        while (done < len) {
            ssize_t n = pwrite(fd, (char *)chunk + done, len - done, (off_t)(offset + done));
            if (n < 0) {
                if (errno == EINTR) continue;
                lm_die("writing %s in full: pwrite at %" PRIu64 ": %s", g_scratch, offset + done, strerror(errno));
            }
            done += (uint64_t)n;
        }
    }
    free(chunk);
}

typedef struct {
    int fd;
    uint64_t start;
    uint64_t end;
} prealloc_task_t;

static void *preallocate_worker(void *arg) {
    prealloc_task_t *t = (prealloc_task_t *)arg;
    preallocate_range(t->fd, t->start, t->end);
    return NULL;
}

/* Writes the whole file through `fd` (O_DIRECT), then fdatasync: every block
 * allocated and written, none of it in the page cache. Uses up to 4 parallel
 * pwrite threads when `threads > 1` so large NVMe spans (8-16 GiB) allocate
 * quickly without calling io_uring_enter before `observed`. */
static void preallocate(int fd, uint64_t file_bytes, unsigned threads) {
    unsigned nworkers = threads > 4 ? 4 : threads;
    uint64_t total_pages = file_bytes / 4096;
    if (nworkers <= 1 || file_bytes < 4 * PREALLOCATE_CHUNK || total_pages < nworkers) {
        preallocate_range(fd, 0, file_bytes);
    } else {
        pthread_t tids[4];
        prealloc_task_t tasks[4];
        for (unsigned i = 0; i < nworkers; i++) {
            uint64_t p0 = (total_pages * i) / nworkers;
            uint64_t p1 = (total_pages * (i + 1)) / nworkers;
            tasks[i].fd = fd;
            tasks[i].start = p0 * 4096;
            tasks[i].end = p1 * 4096;
            if (pthread_create(&tids[i], NULL, preallocate_worker, &tasks[i]) != 0) lm_die("pthread_create preallocate");
        }
        for (unsigned i = 0; i < nworkers; i++) pthread_join(tids[i], NULL);
    }
    if (fdatasync(fd) != 0) lm_die("fdatasync of %s: %s", g_scratch, strerror(errno));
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

/* Issues `c->precond_ops` unmeasured writes through io_uring and drains them
 * before measuring starts, outside the timed samples. */
static void run_precondition(ctx_t *c) {
    if (c->precond_ops == 0) return;
    uint64_t initial = c->precond_ops < c->depth ? c->precond_ops : c->depth;
    for (unsigned slot = 0; slot < (unsigned)initial; slot++) prepare(c, slot);
    enter(c, false);
    while (c->submitted < c->precond_ops) {
        unsigned slot = reap(c);
        prepare(c, slot);
    }
    if (c->pending) enter(c, false);
    while (c->in_flight > 0) (void)reap(c);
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

static void init_worker_buffers(ctx_t *c) {
    c->buffers = lm_alloc(4096, c->depth * c->request);
    for (uint64_t s = 0; s < c->depth; s++) {
        uint64_t *b = (uint64_t *)(void *)(c->buffers + s * c->request);
        for (uint64_t w = 0; w < c->request / 8; w++) b[w] = lm_fixture_word(w * 8);
    }
    if (c->workload == WORKLOAD_MIXED_70_30) {
        c->read_buffers = lm_alloc(4096, c->depth * c->request);
        memset(c->read_buffers, 0, c->depth * c->request);
        c->block_tag = lm_alloc(64, c->blocks * sizeof(uint64_t));
        for (uint64_t b = 0; b < c->blocks; b++) {
            c->block_tag[b] = lm_fixture_word((c->block_base + b) * c->request);
        }
    }
    c->submit_ns = lm_alloc(64, c->depth * sizeof(uint64_t));
    c->pending_slots = lm_alloc(64, c->depth * sizeof(unsigned));
    c->slot_is_write = lm_alloc(64, c->depth * sizeof(bool));
    memset(c->slot_is_write, 0, c->depth * sizeof(bool));
    c->slot_block = lm_alloc(64, c->depth * sizeof(uint32_t));
    for (uint64_t s = 0; s < c->depth; s++) c->slot_block[s] = NO_BLOCK;

    c->recent_cap = c->depth > READ_BACK_MIN ? c->depth : READ_BACK_MIN;
    c->recent_writes = lm_alloc(64, c->recent_cap * sizeof(recent_write_t));

    uint32_t ht_size = 128;
    while (ht_size < c->recent_cap * 2) ht_size <<= 1;
    c->ht_mask = ht_size - 1;
    c->inflight_ht = lm_alloc(64, ht_size * sizeof(uint32_t));
    for (uint32_t i = 0; i < ht_size; i++) c->inflight_ht[i] = NO_BLOCK;
}

/* ---- multi-worker pool ---- */

static void *worker_main(void *arg) {
    ctx_t *c = (ctx_t *)arg;
    pool_t *pool = c->pool;
    if (c->pin) lm_pin_to_cpu(c->cpu);

    init_worker_buffers(c);
    c->times[0] = lm_alloc(64, sizeof(lm_hist));
    c->times[1] = lm_alloc(64, sizeof(lm_hist));
    lm_hist_init(c->times[0]);
    lm_hist_init(c->times[1]);
    c->times[1]->interval = "counted_samples";
    if (c->workload == WORKLOAD_MIXED_70_30) {
        c->read_times[0] = lm_alloc(64, sizeof(lm_hist));
        c->read_times[1] = lm_alloc(64, sizeof(lm_hist));
        lm_hist_init(c->read_times[0]);
        lm_hist_init(c->read_times[1]);
        c->read_times[1]->interval = "counted_samples";
    }
    if (c->random) c->order = permutation(c->blocks, SHUFFLE_SEED ^ lm_mix64((uint64_t)(c->id + 1)));

    /* Wait until main has emitted `observed`. */
    pthread_barrier_wait(&pool->ready);

    /* Unmeasured steady-state preconditioning, then fill queue & optional warmup. */
    run_precondition(c);
    for (unsigned slot = 0; slot < c->depth; slot++) prepare(c, slot);
    enter(c, false);
    run_warmup_ms(c, pool->warmup_ms);

    c->submitted_before = c->submitted;
    c->completed_before = c->completed;
    c->reads_completed_before = c->reads_completed;
    c->writes_completed_before = c->writes_completed;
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
    c->measured_reads = c->reads_completed - c->reads_completed_before;
    c->measured_writes = c->writes_completed - c->writes_completed_before;
    c->measured_enters = c->enters - c->enters_before;
    c->measured_waits = c->waits - c->waits_before;
    c->in_flight_after = c->in_flight + c->pending;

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
    uint64_t got = c->times[1]->count + (c->workload == WORKLOAD_MIXED_70_30 ? c->read_times[1]->count : 0);
    if (got != want) lm_die("the counted samples' histogram holds %" PRIu64 " times, not %" PRIu64, got, want);
}

/* End-to-end elision guard and readback check for one worker's disjoint slice. */
static void verify_worker(ctx_t *c, uint64_t *check, uint64_t *expect) {
    if (c->in_flight != 0 || c->pending != 0) {
        lm_die("worker %u: %u in-flight and %u pending requests remain after drain", c->id, c->in_flight, c->pending);
    }
    if (c->completed != c->submitted) {
        lm_die("worker %u: %" PRIu64 " requests were submitted but %" PRIu64 " completed", c->id, c->submitted, c->completed);
    }
    if (c->reads_completed + c->writes_completed != c->completed) {
        lm_die("worker %u: reads (%" PRIu64 ") + writes (%" PRIu64 ") != completed (%" PRIu64 ")", c->id, c->reads_completed, c->writes_completed, c->completed);
    }
    uint64_t want_write_sum = 0;
    for (uint64_t i = 0; i < c->submitted; i++) {
        if (op_is_write(c, i)) want_write_sum += tag_of(c, i);
    }
    if (want_write_sum != c->sum) {
        lm_die("worker %u: the writes' tags sum to 0x%016" PRIx64 ", expected 0x%016" PRIx64, c->id, c->sum, want_write_sum);
    }
    if (c->workload == WORKLOAD_MIXED_70_30 && c->expected_read_sum != c->read_sum) {
        lm_die("worker %u: the reads' first words sum to 0x%016" PRIx64 ", expected 0x%016" PRIx64, c->id, c->read_sum, c->expected_read_sum);
    }

    /* After drain, inflight_ht is empty; reuse it to deduplicate the newest write
     * per block across the last recent_cap writes. */
    uint64_t check_n = c->recent_writes_total < c->recent_cap ? c->recent_writes_total : c->recent_cap;
    for (uint64_t k = 0; k < check_n; k++) {
        uint64_t pos = (c->recent_writes_total - 1 - k) % c->recent_cap;
        recent_write_t rw = c->recent_writes[pos];
        if (inflight_contains(c, rw.local)) continue;
        inflight_insert(c, rw.local);
        if (c->block_tag != NULL && c->block_tag[rw.local] != rw.tag) {
            lm_die("worker %u: block %u tag mismatch (tracked 0x%016" PRIx64 ", last write 0x%016" PRIx64 ")",
                   c->id, rw.local, c->block_tag[rw.local], rw.tag);
        }
        uint64_t offset = offset_of_local(c, rw.local);
        lm_pread_exact(c->fd, check, c->request, offset, "reading back a write");
        expect[0] = rw.tag;
        if (memcmp(check, expect, c->request) != 0) {
            lm_die("worker %u: the write of index %" PRIu64 ", at offset %" PRIu64 ", did not read back as written", c->id, rw.op_index, offset);
        }
    }
}

static const char *workload_name(workload_t w) {
    if (w == WORKLOAD_SEQ_WRITE) return "seq_write";
    if (w == WORKLOAD_MIXED_70_30) return "mixed_70_30";
    return "write";
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *dir = lm_param("dir", "/var/tmp/ledgermath/disk");
    const char *workload_env = getenv("LM_PARAM_WORKLOAD");
    workload_t workload = WORKLOAD_WRITE;
    if (workload_env != NULL) {
        if (strcmp(workload_env, "write") == 0) workload = WORKLOAD_WRITE;
        else if (strcmp(workload_env, "seq_write") == 0) workload = WORKLOAD_SEQ_WRITE;
        else if (strcmp(workload_env, "mixed_70_30") == 0) workload = WORKLOAD_MIXED_70_30;
        else lm_usage("parameter workload must be \"write\", \"seq_write\", or \"mixed_70_30\", got \"%s\"", workload_env);
    }

    const char *access_env = getenv("LM_PARAM_ACCESS");
    const char *access;
    if (access_env != NULL) {
        access = access_env;
    } else if (workload == WORKLOAD_MIXED_70_30) {
        access = "random";
    } else if (workload == WORKLOAD_SEQ_WRITE) {
        access = "sequential";
    } else {
        access = lm_param("access", "sequential");
    }

    uint64_t request = lm_param_u64("request_bytes", "4096");
    uint64_t depth = lm_param_u64("queue_depth", "16");

    const char *file_bytes_env = getenv("LM_PARAM_FILE_BYTES");
    const char *span_bytes_env = getenv("LM_PARAM_SPAN_BYTES");
    uint64_t file_bytes;
    if (file_bytes_env != NULL) file_bytes = parse_u64("file_bytes", file_bytes_env);
    else if (span_bytes_env != NULL) file_bytes = parse_u64("span_bytes", span_bytes_env);
    else file_bytes = lm_param_u64("file_bytes", "1073741824");

    const char *sync = lm_param("sync", "dsync");

    const char *threads_env = getenv("LM_PARAM_THREADS");
    if (threads_env == NULL) threads_env = getenv("LM_PARAM_WORKERS");
    uint64_t threads = threads_env != NULL ? parse_u64("threads", threads_env) : 1;

    const char *precond_env = getenv("LM_PARAM_PRECONDITION_MIB");
    uint64_t precondition_mib = precond_env != NULL ? parse_u64("precondition_mib", precond_env) : 0;

    const char *warmup_env = getenv("LM_PARAM_WARMUP_MS");
    uint64_t warmup_ms = warmup_env != NULL ? parse_u64("warmup_ms", warmup_env) : 0;

    bool random, dsync;
    if (strcmp(access, "sequential") == 0) random = false;
    else if (strcmp(access, "random") == 0) random = true;
    else lm_usage("parameter access must be \"sequential\" or \"random\", got \"%s\"", access);

    if (workload == WORKLOAD_SEQ_WRITE && random) {
        lm_usage("parameter workload \"seq_write\" requires access \"sequential\", got \"%s\"", access);
    }
    if (workload == WORKLOAD_MIXED_70_30 && !random) {
        lm_usage("parameter workload \"mixed_70_30\" requires access \"random\", got \"%s\"", access);
    }

    if (strcmp(sync, "dsync") == 0) dsync = true;
    else if (strcmp(sync, "none") == 0) dsync = false;
    else lm_usage("parameter sync must be \"dsync\" or \"none\", got \"%s\"", sync);

    if (request < 512 || request % 512 != 0 || request > MAX_REQUEST_BYTES) {
        lm_usage("parameter request_bytes must be a multiple of 512 from 512 to %llu, got %" PRIu64, MAX_REQUEST_BYTES, request);
    }
    if (depth < 1 || depth > MAX_QUEUE_DEPTH) {
        lm_usage("parameter queue_depth must be 1 to %d, got %" PRIu64, MAX_QUEUE_DEPTH, depth);
    }
    if (threads < 1 || threads > MAX_THREADS) {
        lm_usage("parameter threads must be 1 to %d, got %" PRIu64, MAX_THREADS, threads);
    }
    if (precondition_mib > MAX_PRECONDITION_MIB) {
        lm_usage("parameter precondition_mib must be 0 to %llu, got %" PRIu64, MAX_PRECONDITION_MIB, precondition_mib);
    }
    if (warmup_ms > MAX_WARMUP_MS) {
        lm_usage("parameter warmup_ms must be 0 to %llu, got %" PRIu64, MAX_WARMUP_MS, warmup_ms);
    }

    uint64_t effective_precond_mib = precondition_mib;
    if (lm_quick() && effective_precond_mib > QUICK_PRECONDITION_MIB) effective_precond_mib = QUICK_PRECONDITION_MIB;
    uint64_t effective_warmup_ms = warmup_ms;
    if (lm_quick() && effective_warmup_ms > QUICK_WARMUP_MS) effective_warmup_ms = QUICK_WARMUP_MS;
    if (lm_quick() && file_bytes > QUICK_FILE_BYTES) file_bytes = QUICK_FILE_BYTES;

    if (file_bytes < request * depth * threads || file_bytes % request != 0 || file_bytes % 4096 != 0) {
        lm_usage("parameter file_bytes must be a whole number of requests and of 4096-byte blocks, at least threads * queue_depth requests, got %" PRIu64, file_bytes);
    }
    uint64_t blocks = file_bytes / request;
    if (blocks > UINT32_MAX) lm_usage("parameter file_bytes holds more than 2^32 requests");

    int n = snprintf(g_scratch, sizeof(g_scratch), "%s/%s", dir, SCRATCH_NAME);
    if (n < 0 || (size_t)n >= sizeof(g_scratch)) lm_usage("parameter dir is too long");
    g_dirfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (g_dirfd < 0) lm_die("cannot open the directory %s: %s", dir, strerror(errno));

    struct statvfs vfs;
    if (fstatvfs(g_dirfd, &vfs) == 0 && vfs.f_frsize > 0 && vfs.f_bavail > 0) {
        uint64_t avail = (uint64_t)vfs.f_bavail * (uint64_t)vfs.f_frsize;
        if (file_bytes > avail) {
            close(g_dirfd);
            g_dirfd = -1;
            lm_die("requested file_bytes (%" PRIu64 ") exceeds available space (%" PRIu64 ") in %s", file_bytes, avail, dir);
        }
    }

    /* Exclusively, and never through a symbolic link: an existing name of any
     * kind, a leftover scratch file included, is refused and left untouched. */
    int fd = openat(g_dirfd, SCRATCH_NAME, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_DIRECT | O_CLOEXEC, 0600);
    if (fd < 0) {
        int error = errno;
        if (error == EEXIST) lm_die("%s exists already (as a file, a directory or a symbolic link); this binary creates its scratch file only where nothing is, and has touched nothing", g_scratch);
        lm_die("cannot create the scratch file %s: %s", g_scratch, strerror(error));
    }
    g_scratch_fd = fd;
    atexit(remove_scratch);
    if (ftruncate(fd, (off_t)file_bytes) != 0) lm_die("ftruncate %s: %s", g_scratch, strerror(errno));
    preallocate(fd, file_bytes, (unsigned)threads);
    lm_file_extents x = lm_file_extents_of(fd, file_bytes);
    if (x.ok && (x.unwritten_extents != 0 || x.delalloc_extents != 0 || x.mapped_bytes != file_bytes)) {
        lm_die("after writing %s in full, FIEMAP finds %" PRIu64 " unwritten and %" PRIu64 " unallocated extents, and %" PRIu64 " of %" PRIu64 " bytes mapped",
               g_scratch, x.unwritten_extents, x.delalloc_extents, x.mapped_bytes, file_bytes);
    }

    uint64_t precond_ops_per_worker = 0;
    if (effective_precond_mib > 0) {
        uint64_t precond_bytes = effective_precond_mib << 20;
        uint64_t total_precond_ops = precond_bytes / request;
        if (total_precond_ops < threads) total_precond_ops = threads;
        precond_ops_per_worker = total_precond_ops / threads;
        if (precond_ops_per_worker == 0) precond_ops_per_worker = 1;
    }

    lm_disk d;
    lm_disk_find(&d, fd);

    uint64_t *check = lm_alloc(4096, request);
    uint64_t *expect = lm_alloc(4096, request);
    for (uint64_t w = 0; w < request / 8; w++) expect[w] = lm_fixture_word(w * 8);

    if (threads == 1) {
        ctx_t c = {
            .fd = fd,
            .id = 0,
            .random = random,
            .dsync = dsync,
            .workload = workload,
            .request = request,
            .block_base = 0,
            .blocks = blocks,
            .depth = depth,
            .precond_ops = precond_ops_per_worker,
        };
        init_worker_buffers(&c);
        static lm_hist warmup_times, counted_times; /* lm_hist_init touches every page before measuring */
        static lm_hist warmup_read_times, counted_read_times;
        lm_hist_init(&warmup_times);
        lm_hist_init(&counted_times);
        counted_times.interval = "counted_samples";
        c.times[0] = &warmup_times;
        c.times[1] = &counted_times;
        if (workload == WORKLOAD_MIXED_70_30) {
            lm_hist_init(&warmup_read_times);
            lm_hist_init(&counted_read_times);
            counted_read_times.interval = "counted_samples";
            c.read_times[0] = &warmup_read_times;
            c.read_times[1] = &counted_read_times;
        }
        if (random) c.order = permutation(blocks, SHUFFLE_SEED);
        ring_init(&c.ring, (unsigned)depth);
        if (c.ring.sq_entries < depth || c.ring.cq_entries < depth) {
            lm_die("the ring has %u submission and %u completion entries, fewer than %" PRIu64, c.ring.sq_entries, c.ring.cq_entries, depth);
        }

        lm_event e;
        lm_observed_begin(&e, lm_now_ns());
        lm_disk_observe(&d, &e, file_bytes);
        lm_event_str(&e, "access", random ? "random" : "sequential");
        lm_event_str(&e, "sync_flag", dsync ? "RWF_DSYNC" : "none");
        if (workload_env != NULL) lm_event_str(&e, "workload", workload_name(workload));
        lm_event_u64(&e, "request_bytes", request);
        lm_event_u64(&e, "queue_depth", depth);
        lm_event_u64(&e, "threads", 1);
        lm_event_u64(&e, "total_queue_depth", depth);
        lm_event_u64(&e, "file_blocks", blocks);
        lm_event_u64(&e, "bytes_per_repetition", request);
        if (precond_env != NULL) lm_event_u64(&e, "precondition_mib", precondition_mib);
        if (warmup_env != NULL) lm_event_u64(&e, "warmup_ms", warmup_ms);
        lm_event_u64(&e, "ring_sq_entries", c.ring.sq_entries);
        lm_event_u64(&e, "ring_cq_entries", c.ring.cq_entries);
        char features[32];
        snprintf(features, sizeof(features), "0x%x", c.ring.features);
        lm_event_str(&e, "ring_features", features);
        lm_event_emit(&e);

        /* Optional preconditioning, fill the queue, optional warmup, then measure. */
        run_precondition(&c);
        for (unsigned slot = 0; slot < depth; slot++) prepare(&c, slot);
        enter(&c, false);
        run_warmup_ms(&c, effective_warmup_ms);
        uint64_t submitted_before = c.submitted, completed_before = c.completed;
        uint64_t reads_before = c.reads_completed, writes_before = c.writes_completed;
        uint64_t enters_before = c.enters, waits_before = c.waits;
        lm_disk_stat before, after;
        lm_disk_stat_read(&d, &before);
        static lm_deferred samples;
        c.timing = true;
        lm_deferred_measure(&samples, complete_one, &c, on_phase);
        c.timing = false;
        lm_disk_stat_read(&d, &after);
        uint64_t measured_completions = c.completed - completed_before;
        uint64_t measured_reads = c.reads_completed - reads_before;
        uint64_t measured_writes = c.writes_completed - writes_before;
        uint64_t measured_enters = c.enters - enters_before, measured_waits = c.waits - waits_before;
        uint64_t in_flight_after = c.in_flight + c.pending;

        /* Drain: submit what is pending and reap every request still in flight. Only
         * then is anything written: every sample's events, and `verified`. */
        if (c.pending) enter(&c, false);
        while (c.in_flight > 0) (void)reap(&c);
        lm_deferred_emit(&samples);

        lm_disk_counters_emit(&d, &before, &after, "lm_measure", file_bytes);
        lm_event_begin(&e, "work", lm_now_ns());
        lm_event_u64(&e, "submitted", c.submitted);
        lm_event_u64(&e, "completed", c.completed);
        lm_event_u64(&e, "submitted_before_measuring", submitted_before);
        lm_event_u64(&e, "completed_during_measuring", measured_completions);
        lm_event_u64(&e, "in_flight_after_measuring", in_flight_after);
        lm_event_u64(&e, "enters_during_measuring", measured_enters);
        lm_event_u64(&e, "waits_during_measuring", measured_waits);
        if (precond_ops_per_worker > 0) {
            lm_event_u64(&e, "precondition_completed", precond_ops_per_worker);
            lm_event_u64(&e, "precondition_bytes", precond_ops_per_worker * request);
        }
        if (effective_warmup_ms > 0) lm_event_u64(&e, "warmup_completed", c.warmup_completed);
        if (workload == WORKLOAD_MIXED_70_30) {
            lm_event_u64(&e, "reads_completed", c.reads_completed);
            lm_event_u64(&e, "writes_completed", c.writes_completed);
            lm_event_u64(&e, "reads_completed_during_measuring", measured_reads);
            lm_event_u64(&e, "writes_completed_during_measuring", measured_writes);
            lm_event_u64(&e, "bytes_read", c.reads_completed * request);
            lm_event_u64(&e, "bytes_written", c.writes_completed * request);
        } else {
            lm_event_u64(&e, "bytes_written", c.completed * request);
        }
        lm_event_u64(&e, "file_passes", c.submitted / blocks);
        lm_event_emit(&e);

        check_counted(&c, &samples);
        if (workload == WORKLOAD_MIXED_70_30) {
            lm_hist_emit("read_latency", c.read_times[1]);
            lm_hist_emit("write_latency", c.times[1]);
        } else {
            lm_hist_emit("io_uring_write_latency", c.times[1]);
        }

        verify_worker(&c, check, expect);

        close(c.ring.ring_fd);
        free(c.order);
        free(c.buffers);
        free(c.read_buffers);
        free(c.submit_ns);
        free(c.pending_slots);
        free(c.slot_is_write);
        free(c.slot_block);
        free(c.inflight_ht);
        free(c.block_tag);
        free(c.recent_writes);
        free(check);
        free(expect);
        remove_scratch();
        close(fd);
        close(g_dirfd);
        lm_finish();
        return 0;
    }

    /* ---- multi-worker path (threads > 1) ---- */
    unsigned ncounted = sample_count();
    unsigned total_samples = 1 + ncounted;
    uint64_t target_ns = lm_quick() ? SAMPLE_TARGET_QUICK_NS : SAMPLE_TARGET_NS;

    int cpus[MAX_THREADS];
    int ncpus = lm_allowed_cpus(cpus, MAX_THREADS);

    ctx_t *workers = calloc((size_t)threads, sizeof(ctx_t));
    if (workers == NULL) lm_die("calloc workers");

    pool_t pool;
    memset(&pool, 0, sizeof(pool));
    pool.workers = workers;
    pool.nthreads = (unsigned)threads;
    pool.warmup_ms = effective_warmup_ms;
    atomic_init(&pool.sample_stop, false);
    unsigned parties = (unsigned)threads + 1;
    if (pthread_barrier_init(&pool.ready, NULL, parties) != 0) lm_die("pthread_barrier_init ready");
    if (pthread_barrier_init(&pool.arm, NULL, parties) != 0) lm_die("pthread_barrier_init arm");
    if (pthread_barrier_init(&pool.go, NULL, parties) != 0) lm_die("pthread_barrier_init go");
    if (pthread_barrier_init(&pool.done, NULL, parties) != 0) lm_die("pthread_barrier_init done");

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        ctx_t *c = &workers[w];
        c->fd = fd;
        c->id = w;
        c->pin = ncpus > 0;
        c->cpu = ncpus > 0 ? cpus[w % (unsigned)ncpus] : 0;
        c->random = random;
        c->dsync = dsync;
        c->workload = workload;
        c->request = request;
        c->block_base = (blocks * w) / threads;
        c->blocks = (blocks * (w + 1)) / threads - c->block_base;
        c->depth = depth;
        c->precond_ops = precond_ops_per_worker;
        c->pool = &pool;
        if (c->blocks < depth) lm_die("worker %u slice has %" PRIu64 " blocks, fewer than queue_depth %" PRIu64, w, c->blocks, depth);
        ring_init(&c->ring, (unsigned)depth);
        if (c->ring.sq_entries < depth || c->ring.cq_entries < depth) {
            lm_die("worker %u ring has %u submission and %u completion entries, fewer than %" PRIu64, w, c->ring.sq_entries, c->ring.cq_entries, depth);
        }
    }

    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_disk_observe(&d, &e, file_bytes);
    lm_event_str(&e, "access", random ? "random" : "sequential");
    lm_event_str(&e, "sync_flag", dsync ? "RWF_DSYNC" : "none");
    if (workload_env != NULL) lm_event_str(&e, "workload", workload_name(workload));
    lm_event_u64(&e, "request_bytes", request);
    lm_event_u64(&e, "queue_depth", depth);
    lm_event_u64(&e, "threads", threads);
    lm_event_u64(&e, "total_queue_depth", threads * depth);
    lm_event_u64(&e, "file_blocks", blocks);
    lm_event_u64(&e, "bytes_per_repetition", request);
    if (precond_env != NULL) lm_event_u64(&e, "precondition_mib", precondition_mib);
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

    pthread_barrier_wait(&pool.ready);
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
    uint64_t total_reads = 0, total_writes = 0;
    uint64_t total_measured_reads = 0, total_measured_writes = 0;
    uint64_t total_precond = 0, total_warmup_completed = 0, total_sum = 0;

    static lm_hist merged_write_counted, merged_read_counted;
    lm_hist_init(&merged_write_counted);
    merged_write_counted.interval = "counted_samples";
    lm_hist_init(&merged_read_counted);
    merged_read_counted.interval = "counted_samples";

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        ctx_t *c = &workers[w];
        total_submitted += c->submitted;
        total_completed += c->completed;
        total_submitted_before += c->submitted_before;
        total_measured_completions += c->measured_completions;
        total_in_flight_after += c->in_flight_after;
        total_measured_enters += c->measured_enters;
        total_measured_waits += c->measured_waits;
        total_reads += c->reads_completed;
        total_writes += c->writes_completed;
        total_measured_reads += c->measured_reads;
        total_measured_writes += c->measured_writes;
        total_precond += c->precond_ops;
        total_warmup_completed += c->warmup_completed;
        total_sum += (c->sum ^ c->read_sum);
        lm_hist_merge(&merged_write_counted, c->times[1]);
        if (workload == WORKLOAD_MIXED_70_30) lm_hist_merge(&merged_read_counted, c->read_times[1]);
    }

    emit_multi_samples(samples, total_samples, total_sum);
    free(samples);

    lm_disk_counters_emit(&d, &before, &after, "lm_measure", file_bytes);
    lm_event_begin(&e, "work", lm_now_ns());
    lm_event_u64(&e, "submitted", total_submitted);
    lm_event_u64(&e, "completed", total_completed);
    lm_event_u64(&e, "submitted_before_measuring", total_submitted_before);
    lm_event_u64(&e, "completed_during_measuring", total_measured_completions);
    lm_event_u64(&e, "in_flight_after_measuring", total_in_flight_after);
    lm_event_u64(&e, "enters_during_measuring", total_measured_enters);
    lm_event_u64(&e, "waits_during_measuring", total_measured_waits);
    if (total_precond > 0) {
        lm_event_u64(&e, "precondition_completed", total_precond);
        lm_event_u64(&e, "precondition_bytes", total_precond * request);
    }
    if (effective_warmup_ms > 0) lm_event_u64(&e, "warmup_completed", total_warmup_completed);
    if (workload == WORKLOAD_MIXED_70_30) {
        lm_event_u64(&e, "reads_completed", total_reads);
        lm_event_u64(&e, "writes_completed", total_writes);
        lm_event_u64(&e, "reads_completed_during_measuring", total_measured_reads);
        lm_event_u64(&e, "writes_completed_during_measuring", total_measured_writes);
        lm_event_u64(&e, "bytes_read", total_reads * request);
        lm_event_u64(&e, "bytes_written", total_writes * request);
    } else {
        lm_event_u64(&e, "bytes_written", total_completed * request);
    }
    lm_event_u64(&e, "file_passes", total_submitted / blocks);
    lm_event_emit(&e);

    uint64_t hist_total = merged_write_counted.count + (workload == WORKLOAD_MIXED_70_30 ? merged_read_counted.count : 0);
    if (hist_total != counted_reps_total) {
        lm_die("the counted samples' histogram holds %" PRIu64 " times, not %" PRIu64, hist_total, counted_reps_total);
    }
    if (workload == WORKLOAD_MIXED_70_30) {
        lm_hist_emit("read_latency", &merged_read_counted);
        lm_hist_emit("write_latency", &merged_write_counted);
    } else {
        lm_hist_emit("io_uring_write_latency", &merged_write_counted);
    }

    for (unsigned w = 0; w < (unsigned)threads; w++) {
        verify_worker(&workers[w], check, expect);
        close(workers[w].ring.ring_fd);
        free(workers[w].order);
        free(workers[w].buffers);
        free(workers[w].read_buffers);
        free(workers[w].submit_ns);
        free(workers[w].pending_slots);
        free(workers[w].slot_is_write);
        free(workers[w].slot_block);
        free(workers[w].inflight_ht);
        free(workers[w].block_tag);
        free(workers[w].recent_writes);
        free(workers[w].times[0]);
        free(workers[w].times[1]);
        free(workers[w].read_times[0]);
        free(workers[w].read_times[1]);
    }

    pthread_barrier_destroy(&pool.ready);
    pthread_barrier_destroy(&pool.arm);
    pthread_barrier_destroy(&pool.go);
    pthread_barrier_destroy(&pool.done);
    free(workers);
    free(check);
    free(expect);
    remove_scratch();
    close(fd);
    close(g_dirfd);
    lm_finish();
    return 0;
}
