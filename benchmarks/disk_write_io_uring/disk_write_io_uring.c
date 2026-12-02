/* disk_write_io_uring: O_DIRECT writes through io_uring with a queue that
 * stays full, to a scratch file of the binary's own, each write durable on
 * completion (RWF_DSYNC) or not.
 *
 * Parameters:
 *   LM_PARAM_DISK           root_volume or instance_store: the Series' name for the
 *                           disk. Never read here; the binary reports what it found
 *   LM_PARAM_DIR            the directory the scratch file is made in
 *   LM_PARAM_ACCESS         sequential: consecutive blocks from the start of the
 *                           file, wrapping at its end; random: the blocks of a seeded
 *                           permutation of the file's blocks
 *   LM_PARAM_REQUEST_BYTES  bytes per write; a multiple of 512
 *   LM_PARAM_QUEUE_DEPTH    writes kept submitted and not yet reaped; 1 to 4096
 *   LM_PARAM_FILE_BYTES     the scratch file's size; at least queue_depth requests
 *   LM_PARAM_SYNC           dsync: each write carries RWF_DSYNC, so it completes once
 *                           the device has it durably (O_DSYNC's meaning, per write);
 *                           none: O_DIRECT alone, which completes once the device
 *                           has taken the data, in its volatile cache if it has one
 *
 * The scratch file, ledgermath-disk_write_io_uring.scratch in dir, is made as
 * disk_write makes its own: exclusively (O_CREAT | O_EXCL | O_NOFOLLOW,
 * relative to dir), refusing any existing name and touching nothing; written
 * in full with O_DIRECT and fdatasync, so every block is allocated and
 * written (FIEMAP must find no unwritten extent); deleted at the end, only if
 * the name is still the file it created.
 *
 * Before measuring, queue_depth writes are submitted. One repetition reaps one
 * completion, checks that it wrote the whole request, and submits one write
 * in its place, so queue_depth writes stay submitted across every sample and
 * every sample edge, as disk_read_io_uring keeps its reads. Two writes in
 * flight never share a block: the blocks of queue_depth consecutive writes
 * are distinct. A sample's time over its repetitions is the time per
 * completion. Each write's time from submission to reap is timed too, and the
 * counted samples' make the op_histogram (io_uring_write_latency).
 *
 * The first word of every write is a tag of the write's index, the rest the
 * Fixture pattern of block 0. Exit status 2 when this kernel or its sandbox
 * refuses io_uring; 1 when the scratch file cannot be made as described, a
 * write fails or comes back short, or what is read back differs from what was
 * written.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "disk_write_io_uring requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_disk.h"
#include "lm_event.h"
#include "lm_fixture.h"
#include "lm_hist.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/fs.h>
#include <linux/io_uring.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define SCRATCH_NAME "ledgermath-disk_write_io_uring.scratch"
#define SHUFFLE_SEED 0x9e3779b97f4a7c15ULL /* disk_read_random's */
#define TAG_SEED 0x5bd1e9955bd1e995ULL      /* disk_write's */
#define QUICK_FILE_BYTES (64ULL << 20)
#define PREALLOCATE_CHUNK (1ULL << 20)
#define MAX_REQUEST_BYTES (16ULL << 20)
#define MAX_QUEUE_DEPTH 4096
#define READ_BACK_MIN 64
#define LM_QUICK_SAMPLES 3 /* lm.c's counted samples under --quick when LM_SAMPLES is unset */
#define EPOCHS 64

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

typedef struct {
    ring_t ring;
    int fd;
    bool random;
    bool dsync;
    uint64_t request;
    uint64_t blocks;
    const uint32_t *order;   /* random: the permutation */
    unsigned char *buffers;  /* queue_depth buffers of `request` bytes */
    uint64_t submitted;      /* writes submitted so far; the next one's index */
    uint64_t completed;
    unsigned pending;        /* SQEs prepared but not yet submitted */
    unsigned in_flight;
    uint64_t enters;
    uint64_t waits;
    uint64_t sum;            /* the tag of every write completed */
    uint64_t *submit_ns;     /* per slot: the clock before the io_uring_enter that submitted its write */
    unsigned *pending_slots; /* the slots of the SQEs prepared but not yet submitted */
    bool timing;             /* while lm_measure runs */
    uint64_t timed;          /* completions reaped while timing: the next one's index */
    lm_hist *epochs;         /* EPOCHS histograms; see times_per_epoch */
} ctx_t;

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

/* What the first word of the write with index `i` holds. */
static inline uint64_t tag(uint64_t i) {
    return lm_mix64(i ^ TAG_SEED);
}

/* As disk_read_io_uring's: the histogram a completion of index i is added to.
 * Epoch k >= 2 holds [2^(k-1), 2^k), epoch 1 holds 0 and 1; lm_measure's
 * counted samples start at index 2R, a power of two. */
static inline unsigned times_per_epoch(uint64_t i) {
    return 64u - (unsigned)__builtin_clzll(i | 1);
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

/* The offset of the write with index `i`. */
static inline uint64_t offset_of(const ctx_t *c, uint64_t i) {
    uint64_t block = c->random ? c->order[i % c->blocks] : i % c->blocks;
    return block * c->request;
}

/* Prepares the next write from buffer `slot`, tagged with its index; it is
 * submitted by the next io_uring_enter. */
static inline void prepare(ctx_t *c, unsigned slot) {
    ring_t *r = &c->ring;
    unsigned char *buf = c->buffers + (uint64_t)slot * c->request;
    uint64_t t = tag(c->submitted);
    memcpy(buf, &t, sizeof(t));
    unsigned tail = r->sq_tail_local;
    unsigned index = tail & *r->sq_mask;
    struct io_uring_sqe *sqe = &r->sqes[index];
    memset(sqe, 0, sizeof(*sqe));
    sqe->opcode = IORING_OP_WRITE;
    sqe->fd = c->fd;
    sqe->addr = (uint64_t)(uintptr_t)buf;
    sqe->len = (uint32_t)c->request;
    sqe->off = offset_of(c, c->submitted);
    sqe->rw_flags = c->dsync ? RWF_DSYNC : 0;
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
            if ((unsigned)n != c->pending) lm_die("io_uring_enter submitted %d of %u writes", n, c->pending);
            c->in_flight += c->pending;
            c->pending = 0;
            c->waits += wait;
            return;
        }
        if (errno == EINTR) continue;
        lm_die("io_uring_enter: %s", strerror(errno));
    }
}

/* Takes one completion, waiting for it if there is none yet; returns its slot. */
static inline unsigned reap(ctx_t *c) {
    ring_t *r = &c->ring;
    unsigned head = atomic_load_explicit(r->cq_head, memory_order_relaxed);
    if (head == atomic_load_explicit(r->cq_tail, memory_order_acquire)) {
        enter(c, true);
        while (head == atomic_load_explicit(r->cq_tail, memory_order_acquire)) enter(c, true);
    } else if (c->pending) {
        enter(c, false);
    }
    const struct io_uring_cqe *cqe = &r->cqes[head & *r->cq_mask];
    unsigned slot = (unsigned)cqe->user_data;
    int res = cqe->res;
    atomic_store_explicit(r->cq_head, head + 1, memory_order_release);
    if (c->timing) {
        uint64_t now = lm_now_ns();
        lm_hist_add(&c->epochs[times_per_epoch(c->timed)], now - c->submit_ns[slot]);
        c->timed++;
    }
    if (__builtin_expect(res < 0, 0)) lm_die("a write failed: %s", strerror(-res));
    if (__builtin_expect((uint64_t)res != c->request, 0)) lm_die("a write returned %d of %" PRIu64 " bytes", res, c->request);
    c->in_flight--;
    c->completed++;
    uint64_t first;
    memcpy(&first, c->buffers + (uint64_t)slot * c->request, sizeof(first));
    c->sum += first;
    return slot;
}

/* One repetition: one completion reaped, one write prepared in its place. */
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

static uint32_t *permutation(uint64_t blocks) {
    uint32_t *order = lm_alloc(64, blocks * sizeof(uint32_t));
    for (uint64_t i = 0; i < blocks; i++) order[i] = (uint32_t)i;
    uint64_t state = SHUFFLE_SEED;
    for (uint64_t i = blocks - 1; i > 0; i--) {
        uint64_t j = xorshift64(&state) % (i + 1);
        uint32_t t = order[i];
        order[i] = order[j];
        order[j] = t;
    }
    return order;
}

/* Writes the whole file through `fd` (O_DIRECT), then fdatasync: every block
 * allocated and written, none of it in the page cache. */
static void preallocate(int fd, uint64_t file_bytes) {
    uint64_t *chunk = lm_alloc(4096, PREALLOCATE_CHUNK);
    for (uint64_t offset = 0; offset < file_bytes; offset += PREALLOCATE_CHUNK) {
        uint64_t len = file_bytes - offset < PREALLOCATE_CHUNK ? file_bytes - offset : PREALLOCATE_CHUNK;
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
    if (fdatasync(fd) != 0) lm_die("fdatasync of %s: %s", g_scratch, strerror(errno));
    free(chunk);
}

/* The counted samples' completions, from the epochs: lm_measure took
 * (S + 2) R of them, R a power of two, S its counted samples. */
static void counted_latency(lm_hist *out, const ctx_t *c) {
    const char *text = getenv("LM_SAMPLES");
    uint64_t samples = text != NULL ? strtoull(text, NULL, 10) : LM_QUICK_SAMPLES; /* lm_start() checked it */
    uint64_t n = c->timed;
    uint64_t r = n / (samples + 2);
    lm_hist_init(out);
    if (r == 0 || n != (samples + 2) * r || (r & (r - 1)) != 0)
        lm_die("%" PRIu64 " completions while measuring are not lm_measure's (LM_SAMPLES + 2) x R for a power of two R", n);
    for (unsigned k = times_per_epoch(2 * r); k < EPOCHS; k++) lm_hist_merge(out, &c->epochs[k]);
    if (out->count != samples * r) lm_die("the counted samples' histogram holds %" PRIu64 " times, not %" PRIu64, out->count, samples * r);
    out->interval = "counted_samples";
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *dir = lm_param("dir", "/var/tmp/ledgermath/disk");
    const char *access = lm_param("access", "sequential");
    uint64_t request = lm_param_u64("request_bytes", "4096");
    uint64_t depth = lm_param_u64("queue_depth", "16");
    uint64_t file_bytes = lm_param_u64("file_bytes", "1073741824");
    const char *sync = lm_param("sync", "dsync");
    bool random, dsync;
    if (strcmp(access, "sequential") == 0) random = false;
    else if (strcmp(access, "random") == 0) random = true;
    else lm_usage("parameter access must be \"sequential\" or \"random\", got \"%s\"", access);
    if (strcmp(sync, "dsync") == 0) dsync = true;
    else if (strcmp(sync, "none") == 0) dsync = false;
    else lm_usage("parameter sync must be \"dsync\" or \"none\", got \"%s\"", sync);
    if (request < 512 || request % 512 != 0 || request > MAX_REQUEST_BYTES) lm_usage("parameter request_bytes must be a multiple of 512 from 512 to %llu, got %" PRIu64, MAX_REQUEST_BYTES, request);
    if (depth < 1 || depth > MAX_QUEUE_DEPTH) lm_usage("parameter queue_depth must be 1 to %d, got %" PRIu64, MAX_QUEUE_DEPTH, depth);
    if (lm_quick() && file_bytes > QUICK_FILE_BYTES) file_bytes = QUICK_FILE_BYTES;
    if (file_bytes < request * depth || file_bytes % request != 0 || file_bytes % 4096 != 0)
        lm_usage("parameter file_bytes must be a whole number of requests and of 4096-byte blocks, at least queue_depth requests, got %" PRIu64, file_bytes);
    uint64_t blocks = file_bytes / request;
    if (blocks > UINT32_MAX) lm_usage("parameter file_bytes holds more than 2^32 requests");

    int n = snprintf(g_scratch, sizeof(g_scratch), "%s/%s", dir, SCRATCH_NAME);
    if (n < 0 || (size_t)n >= sizeof(g_scratch)) lm_usage("parameter dir is too long");
    g_dirfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (g_dirfd < 0) lm_die("cannot open the directory %s: %s", dir, strerror(errno));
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
    preallocate(fd, file_bytes);
    lm_file_extents x = lm_file_extents_of(fd, file_bytes);
    if (x.ok && (x.unwritten_extents != 0 || x.delalloc_extents != 0 || x.mapped_bytes != file_bytes)) {
        lm_die("after writing %s in full, FIEMAP finds %" PRIu64 " unwritten and %" PRIu64 " unallocated extents, and %" PRIu64 " of %" PRIu64 " bytes mapped",
               g_scratch, x.unwritten_extents, x.delalloc_extents, x.mapped_bytes, file_bytes);
    }

    ctx_t c = { .fd = fd, .random = random, .dsync = dsync, .request = request, .blocks = blocks };
    c.buffers = lm_alloc(4096, depth * request);
    for (uint64_t s = 0; s < depth; s++) {
        uint64_t *b = (uint64_t *)(void *)(c.buffers + s * request);
        for (uint64_t w = 0; w < request / 8; w++) b[w] = lm_fixture_word(w * 8);
    }
    c.submit_ns = lm_alloc(64, depth * sizeof(uint64_t));
    c.pending_slots = lm_alloc(64, depth * sizeof(unsigned));
    c.epochs = lm_alloc(64, EPOCHS * sizeof(lm_hist));
    for (unsigned k = 0; k < EPOCHS; k++) lm_hist_init(&c.epochs[k]); /* touches every page before measuring */
    if (random) c.order = permutation(blocks);
    ring_init(&c.ring, (unsigned)depth);
    if (c.ring.sq_entries < depth || c.ring.cq_entries < depth) lm_die("the ring has %u submission and %u completion entries, fewer than %" PRIu64, c.ring.sq_entries, c.ring.cq_entries, depth);

    lm_disk d;
    lm_disk_find(&d, fd);
    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_disk_observe(&d, &e, file_bytes);
    lm_event_str(&e, "access", random ? "random" : "sequential");
    lm_event_str(&e, "sync_flag", dsync ? "RWF_DSYNC" : "none");
    lm_event_u64(&e, "request_bytes", request);
    lm_event_u64(&e, "queue_depth", depth);
    lm_event_u64(&e, "file_blocks", blocks);
    lm_event_u64(&e, "bytes_per_repetition", request);
    lm_event_u64(&e, "ring_sq_entries", c.ring.sq_entries);
    lm_event_u64(&e, "ring_cq_entries", c.ring.cq_entries);
    char features[32];
    snprintf(features, sizeof(features), "0x%x", c.ring.features);
    lm_event_str(&e, "ring_features", features);
    lm_event_emit(&e);

    /* Fill the queue, then measure with it full. */
    for (unsigned slot = 0; slot < depth; slot++) prepare(&c, slot);
    enter(&c, false);
    uint64_t submitted_before = c.submitted, completed_before = c.completed, enters_before = c.enters, waits_before = c.waits;
    lm_disk_stat before, after;
    lm_disk_stat_read(&d, &before);
    c.timing = true;
    lm_measure(complete_one, &c);
    c.timing = false;
    lm_disk_stat_read(&d, &after);
    uint64_t measured_completions = c.completed - completed_before;
    uint64_t measured_enters = c.enters - enters_before, measured_waits = c.waits - waits_before;
    uint64_t in_flight_after = c.in_flight + c.pending;

    /* Drain: submit what is pending and reap every write still in flight. */
    if (c.pending) enter(&c, false);
    while (c.in_flight > 0) (void)reap(&c);

    lm_disk_counters_emit(&d, &before, &after, "lm_measure", file_bytes);
    lm_event_begin(&e, "work", lm_now_ns());
    lm_event_u64(&e, "submitted", c.submitted);
    lm_event_u64(&e, "completed", c.completed);
    lm_event_u64(&e, "submitted_before_measuring", submitted_before);
    lm_event_u64(&e, "completed_during_measuring", measured_completions);
    lm_event_u64(&e, "in_flight_after_measuring", in_flight_after);
    lm_event_u64(&e, "enters_during_measuring", measured_enters);
    lm_event_u64(&e, "waits_during_measuring", measured_waits);
    lm_event_u64(&e, "bytes_written", c.completed * request);
    lm_event_u64(&e, "file_passes", c.submitted / blocks);
    lm_event_emit(&e);

    static lm_hist latency;
    counted_latency(&latency, &c);
    lm_hist_emit("io_uring_write_latency", &latency);

    /* The elision guard: every write submitted completed; the tags of the
     * writes completed add up to the tags of the indexes submitted; and the
     * last writes, one per block, read back as written. */
    if (c.completed != c.submitted) lm_die("%" PRIu64 " writes were submitted but %" PRIu64 " completed", c.submitted, c.completed);
    uint64_t want = 0;
    for (uint64_t i = 0; i < c.submitted; i++) want += tag(i);
    if (want != c.sum) lm_die("the writes' tags sum to 0x%016" PRIx64 ", expected 0x%016" PRIx64, c.sum, want);
    uint64_t check_n = depth > READ_BACK_MIN ? depth : READ_BACK_MIN;
    if (check_n > blocks) check_n = blocks;
    if (check_n > c.submitted) check_n = c.submitted;
    uint64_t *check = lm_alloc(4096, request);
    uint64_t *expect = lm_alloc(4096, request);
    for (uint64_t w = 0; w < request / 8; w++) expect[w] = lm_fixture_word(w * 8);
    for (uint64_t i = c.submitted - check_n; i < c.submitted; i++) {
        uint64_t offset = offset_of(&c, i);
        lm_pread_exact(fd, check, request, offset, "reading back a write");
        expect[0] = tag(i);
        if (memcmp(check, expect, request) != 0) lm_die("the write of index %" PRIu64 ", at offset %" PRIu64 ", did not read back as written", i, offset);
    }

    close(c.ring.ring_fd);
    remove_scratch();
    close(fd);
    close(g_dirfd);
    lm_finish();
    return 0;
}
