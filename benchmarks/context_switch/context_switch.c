/* context_switch: 2-thread pinned OS context-switch and wakeup latency using
 * blocking Linux pipes or private futexes.
 *
 * Parameters:
 *   LM_PARAM_MECHANISM  "pipe"  (two pipes, 1-byte write/read ping-pong)
 *                       "futex" (SYS_futex FUTEX_WAIT_PRIVATE / FUTEX_WAKE_PRIVATE)
 *   LM_PARAM_PLACEMENT  "same_cpu"       (both threads pinned to the same logical CPU)
 *                       "distinct_cores" (pinned to 2 distinct physical cores,
 *                                         deduplicated by (package_id, core_id),
 *                                         preferring the same socket)
 *
 * One round trip wakes the peer thread and blocks waiting for its reply,
 * performing 2 one-way context switches / wakeups. Each sample reports
 * `repetitions = 2 * round_trips` so `time_per_repetition_ns` is directly the
 * one-way context-switch / wakeup latency in nanoseconds.
 *
 * Observed:
 *   mechanism                "pipe" or "futex"
 *   placement                "same_cpu" or "distinct_cores"
 *   threads_used             2
 *   cpus                     each thread's CPU read back from sched_getcpu()
 *   core_ids                 each thread's topology/core_id
 *   package_ids              each thread's topology/physical_package_id
 *   same_package             true when both threads share a physical socket
 *   handoffs_per_round_trip  2 (one-way switches per round trip)
 *   round_trips_per_sample   calibrated round trips per sample
 *   repetitions_per_sample   one-way switches per sample (2 * round_trips)
 *
 * Events of its own:
 *   context_switch_threads   after measuring: each thread's switches,
 *                            voluntary/involuntary context switches, CPU times,
 *                            and CPU at end
 *
 * Exit status 2 when the placement is impossible on the allowed CPUs (matching
 * mutex's refusal line: `error: placement <placement> is impossible here: ...`).
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "context_switch requires Linux x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_event.h"
#include "lm_fixed.h"

#include <errno.h>
#include <inttypes.h>
#include <linux/futex.h>
#include <pthread.h>
#include <sched.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Target wall-clock duration per sample: 100 ms gives >5e6x clock-read
 * resolution while keeping 4 parameter sets around ~2.5-3.5 s per box. */
#define TARGET_SAMPLE_NS   100000000ULL
#define TARGET_QUICK_NS     20000000ULL
#define VERIFY_ROUND_TRIPS        64ULL
#define MIN_ROUND_TRIPS          128ULL
#define MAX_ROUND_TRIPS      2000000ULL

/* Pipe control bytes (normal ping-pong bytes are 1..128). */
#define PIPE_CMD_EXIT      0x00U
#define PIPE_CMD_SNAP_BEG  0xfeU
#define PIPE_CMD_SNAP_END  0xffU

/* Futex turn states. */
#define FUTEX_WORKER_TURN  0U
#define FUTEX_MAIN_TURN    1U
#define FUTEX_CMD_EXIT     2U
#define FUTEX_CMD_SNAP_BEG 3U
#define FUTEX_CMD_SNAP_END 4U

typedef enum {
    MECH_PIPE  = 0,
    MECH_FUTEX = 1,
} mech_t;

typedef struct {
    int cpu;
    int core_id;
    int package_id;
} cpu_info_t;

/* Cache-line aligned futex shared state: keep turn and token together on one
 * line so distinct_cores measures one cache-line handoff per wakeup. */
typedef struct {
    _Atomic uint32_t turn;
    uint32_t pad;
    uint64_t token;
} __attribute__((aligned(64))) futex_state_t;

typedef struct {
    mech_t mech;
    int p2c[2];
    int c2p[2];
    int ready_pipe[2];
    futex_state_t fstate;

    int cpu_target[2];
    int cpu_seen[2];
    int cpu_at_end[2];

    uint64_t main_round_trips;
    uint64_t worker_round_trips;
    uint64_t checksum;

    struct rusage usage_begin[2];
    struct rusage usage_end[2];
    uint64_t worker_switches_begin;
    uint64_t worker_switches_end;
    uint64_t main_switches_begin;
    uint64_t main_switches_end;
} ctx_t;

/* ---- stdout helper ---- */

static void emit_raw(const char *text, size_t len) {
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

/* ---- topology and placement ---- */

static void read_file(const char *path, char *buf, size_t size) {
    FILE *f = fopen(path, "r");
    if (f == NULL) lm_die("cannot read %s: %s", path, strerror(errno));
    if (fgets(buf, (int)size, f) == NULL) lm_die("cannot read %s: empty", path);
    fclose(f);
    buf[strcspn(buf, "\n")] = '\0';
}

static int read_int(const char *path) {
    char buf[64];
    read_file(path, buf, sizeof(buf));
    char *end = NULL;
    long value = strtol(buf, &end, 10);
    if (end == buf || *end != '\0') lm_die("%s holds \"%s\", not a number", path, buf);
    return (int)value;
}

static cpu_info_t read_cpu_info(int cpu) {
    char path[128];
    cpu_info_t info = { .cpu = cpu, .core_id = 0, .package_id = 0 };
    snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu%d/topology/core_id", cpu);
    info.core_id = read_int(path);
    snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu%d/topology/physical_package_id", cpu);
    info.package_id = read_int(path);
    return info;
}

static void format_cpus(const cpu_info_t *cpus, int n, char *buf, size_t size) {
    size_t len = 0;
    buf[0] = '\0';
    for (int i = 0; i < n; i++) {
        int j = i;
        while (j + 1 < n && cpus[j + 1].cpu == cpus[j].cpu + 1) j++;
        int written = j > i
            ? snprintf(buf + len, size - len, "%s%d-%d", len ? "," : "", cpus[i].cpu, cpus[j].cpu)
            : snprintf(buf + len, size - len, "%s%d", len ? "," : "", cpus[i].cpu);
        if (written < 0 || (size_t)written >= size - len) {
            snprintf(buf + (size > 4 ? size - 4 : 0), 4, "...");
            return;
        }
        len += (size_t)written;
        i = j;
    }
}

static void impossible(const char *placement, const char *fmt, ...) __attribute__((format(printf, 2, 3), noreturn));
static void impossible(const char *placement, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "error: placement %s is impossible here: ", placement);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
    exit(2);
}

static void choose_placement(const char *placement, cpu_info_t out[2]) {
    static int allowed_cpus[CPU_SETSIZE];
    static cpu_info_t allowed[CPU_SETSIZE];
    int n = lm_allowed_cpus(allowed_cpus, CPU_SETSIZE);
    if (n <= 0) lm_die("no CPU is allowed to this process");
    for (int i = 0; i < n; i++) allowed[i] = read_cpu_info(allowed_cpus[i]);

    if (strcmp(placement, "same_cpu") == 0) {
        out[0] = allowed[0];
        out[1] = allowed[0];
        return;
    }

    if (strcmp(placement, "distinct_cores") != 0) {
        lm_usage("parameter placement must be \"same_cpu\" or \"distinct_cores\", got \"%s\"", placement);
    }

    /* Deduplicate physical cores strictly by (package_id, core_id) so SMT
     * siblings on the same core are never treated as distinct physical cores,
     * and identical core_id numbers on different sockets stay distinct. */
    static cpu_info_t unique_cores[CPU_SETSIZE];
    int ncores = 0;
    for (int i = 0; i < n; i++) {
        bool seen = false;
        for (int k = 0; k < ncores; k++) {
            if (unique_cores[k].package_id == allowed[i].package_id &&
                unique_cores[k].core_id == allowed[i].core_id) {
                seen = true;
                break;
            }
        }
        if (!seen) unique_cores[ncores++] = allowed[i];
    }

    if (ncores < 2) {
        char list[512];
        format_cpus(allowed, n, list, sizeof(list));
        impossible(placement,
                   "2 threads need CPUs on 2 different cores, and the CPUs this process may run on (%s) are on %d core%s",
                   list, ncores, ncores == 1 ? "" : "s");
    }

    /* Prefer two distinct physical cores on the same socket (package_id). */
    for (int i = 0; i < ncores; i++) {
        for (int j = i + 1; j < ncores; j++) {
            if (unique_cores[i].package_id == unique_cores[j].package_id) {
                out[0] = unique_cores[i];
                out[1] = unique_cores[j];
                return;
            }
        }
    }

    /* Fallback when the allowed cpuset has only one core per socket. */
    out[0] = unique_cores[0];
    out[1] = unique_cores[1];
}

static int pin_and_verify(int thread_idx, int cpu) {
    lm_pin_to_cpu(cpu);
    cpu_set_t set;
    if (sched_getaffinity(0, sizeof(set), &set) != 0) {
        lm_die("sched_getaffinity: %s", strerror(errno));
    }
    if (CPU_COUNT(&set) != 1 || !CPU_ISSET(cpu, &set)) {
        lm_die("thread %d was pinned to CPU %d, but its affinity reads back otherwise", thread_idx, cpu);
    }
    int seen = sched_getcpu();
    if (seen != cpu) {
        lm_die("thread %d was pinned to CPU %d, but sched_getcpu() returned %d", thread_idx, cpu, seen);
    }
    return seen;
}

/* ---- IO & futex helpers ---- */

static void write_byte(int fd, uint8_t b, const char *who) {
    ssize_t n;
    do {
        n = write(fd, &b, 1);
    } while (n < 0 && errno == EINTR);
    if (n != 1) lm_die("%s write: %s", who, n < 0 ? strerror(errno) : "short write");
}

static uint8_t read_byte(int fd, const char *who) {
    uint8_t b = 0;
    ssize_t n;
    do {
        n = read(fd, &b, 1);
    } while (n < 0 && errno == EINTR);
    if (n != 1) lm_die("%s read: %s", who, n < 0 ? strerror(errno) : "unexpected EOF");
    return b;
}

static inline uint8_t transform_pipe_byte(uint8_t b) {
    uint8_t r = (uint8_t)(b ^ 0x55U);
    return (r == 0 || r == PIPE_CMD_SNAP_BEG || r == PIPE_CMD_SNAP_END) ? 1U : r;
}

static inline uint64_t next_futex_token(uint64_t prev) {
    return (prev ^ 0x9e3779b97f4a7c15ULL) + 1ULL;
}

static void futex_wait(_Atomic uint32_t *word, uint32_t expected, const char *who) {
    long rc = syscall(SYS_futex, (uint32_t *)word, FUTEX_WAIT_PRIVATE, expected, NULL, NULL, 0);
    if (rc < 0 && errno != EAGAIN && errno != EINTR) {
        lm_die("%s futex(FUTEX_WAIT_PRIVATE): %s", who, strerror(errno));
    }
}

static void futex_wake(_Atomic uint32_t *word, const char *who) {
    long rc = syscall(SYS_futex, (uint32_t *)word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
    if (rc < 0) {
        lm_die("%s futex(FUTEX_WAKE_PRIVATE): %s", who, strerror(errno));
    }
}

static void take_rusage(struct rusage *ru, const char *who) {
    if (getrusage(RUSAGE_THREAD, ru) != 0) {
        lm_die("%s getrusage(RUSAGE_THREAD): %s", who, strerror(errno));
    }
}

static uint64_t timeval_us(struct timeval tv) {
    return (uint64_t)tv.tv_sec * 1000000ULL + (uint64_t)tv.tv_usec;
}

/* ---- worker thread ---- */

static void *worker_main(void *arg) {
    ctx_t *c = (ctx_t *)arg;
    c->cpu_seen[1] = pin_and_verify(1, c->cpu_target[1]);

    /* Tell thread 0 that pinning is complete and we are about to block. */
    write_byte(c->ready_pipe[1], 'R', "worker ready");

    if (c->mech == MECH_PIPE) {
        for (;;) {
            uint8_t b = read_byte(c->p2c[0], "worker pipe");
            if (b == PIPE_CMD_EXIT) {
                break;
            }
            if (b == PIPE_CMD_SNAP_BEG) {
                take_rusage(&c->usage_begin[1], "worker");
                c->worker_switches_begin = c->worker_round_trips;
                write_byte(c->c2p[1], PIPE_CMD_SNAP_BEG, "worker snap beg");
                continue;
            }
            if (b == PIPE_CMD_SNAP_END) {
                take_rusage(&c->usage_end[1], "worker");
                c->worker_switches_end = c->worker_round_trips;
                c->cpu_at_end[1] = sched_getcpu();
                write_byte(c->c2p[1], PIPE_CMD_SNAP_END, "worker snap end");
                continue;
            }
            c->worker_round_trips++;
            write_byte(c->c2p[1], transform_pipe_byte(b), "worker pipe");
        }
    } else {
        for (;;) {
            uint32_t v;
            while ((v = atomic_load_explicit(&c->fstate.turn, memory_order_acquire)) == FUTEX_MAIN_TURN) {
                futex_wait(&c->fstate.turn, FUTEX_MAIN_TURN, "worker");
            }
            if (v == FUTEX_CMD_EXIT) {
                break;
            }
            if (v == FUTEX_CMD_SNAP_BEG) {
                take_rusage(&c->usage_begin[1], "worker");
                c->worker_switches_begin = c->worker_round_trips;
                atomic_store_explicit(&c->fstate.turn, FUTEX_MAIN_TURN, memory_order_release);
                futex_wake(&c->fstate.turn, "worker snap beg");
                continue;
            }
            if (v == FUTEX_CMD_SNAP_END) {
                take_rusage(&c->usage_end[1], "worker");
                c->worker_switches_end = c->worker_round_trips;
                c->cpu_at_end[1] = sched_getcpu();
                atomic_store_explicit(&c->fstate.turn, FUTEX_MAIN_TURN, memory_order_release);
                futex_wake(&c->fstate.turn, "worker snap end");
                continue;
            }
            /* v == FUTEX_WORKER_TURN */
            c->worker_round_trips++;
            c->fstate.token = next_futex_token(c->fstate.token);
            atomic_store_explicit(&c->fstate.turn, FUTEX_MAIN_TURN, memory_order_release);
            futex_wake(&c->fstate.turn, "worker");
        }
    }
    return NULL;
}

/* ---- main thread control & ping-pong ---- */

static void run_pipe_batch(ctx_t *c, uint64_t round_trips) {
    uint64_t acc = c->checksum;
    for (uint64_t i = 0; i < round_trips; i++) {
        uint8_t send = (uint8_t)(1U + (i & 0x7fU));
        uint8_t expect = transform_pipe_byte(send);
        write_byte(c->p2c[1], send, "main pipe");
        uint8_t got = read_byte(c->c2p[0], "main pipe");
        if (got != expect) {
            lm_die("pipe token mismatch at step %" PRIu64 ": sent %u, expected %u, got %u",
                   i, send, expect, got);
        }
        acc = acc * 6364136223846793005ULL + got + 1ULL;
    }
    c->checksum = acc;
    c->main_round_trips += round_trips;
}

static void run_futex_batch(ctx_t *c, uint64_t round_trips) {
    uint64_t acc = c->checksum;
    for (uint64_t i = 0; i < round_trips; i++) {
        uint64_t expect = next_futex_token(c->fstate.token);
        atomic_store_explicit(&c->fstate.turn, FUTEX_WORKER_TURN, memory_order_release);
        futex_wake(&c->fstate.turn, "main");
        while (atomic_load_explicit(&c->fstate.turn, memory_order_acquire) == FUTEX_WORKER_TURN) {
            futex_wait(&c->fstate.turn, FUTEX_WORKER_TURN, "main");
        }
        if (c->fstate.token != expect) {
            lm_die("futex token mismatch at step %" PRIu64, i);
        }
        acc ^= c->fstate.token;
        acc *= 0x100000001b3ULL;
    }
    c->checksum = acc;
    c->main_round_trips += round_trips;
}

static void run_batch(ctx_t *c, uint64_t round_trips) {
    if (c->mech == MECH_PIPE) run_pipe_batch(c, round_trips);
    else run_futex_batch(c, round_trips);
}

static void snapshot_both(ctx_t *c, bool begin) {
    if (begin) {
        take_rusage(&c->usage_begin[0], "main");
        c->main_switches_begin = c->main_round_trips;
    } else {
        take_rusage(&c->usage_end[0], "main");
        c->main_switches_end = c->main_round_trips;
        c->cpu_at_end[0] = sched_getcpu();
    }

    if (c->mech == MECH_PIPE) {
        uint8_t cmd = begin ? PIPE_CMD_SNAP_BEG : PIPE_CMD_SNAP_END;
        write_byte(c->p2c[1], cmd, "main snap");
        uint8_t ack = read_byte(c->c2p[0], "main snap ack");
        if (ack != cmd) lm_die("unexpected snapshot ack %u", ack);
    } else {
        uint32_t cmd = begin ? FUTEX_CMD_SNAP_BEG : FUTEX_CMD_SNAP_END;
        atomic_store_explicit(&c->fstate.turn, cmd, memory_order_release);
        futex_wake(&c->fstate.turn, "main snap");
        while (atomic_load_explicit(&c->fstate.turn, memory_order_acquire) == cmd) {
            futex_wait(&c->fstate.turn, cmd, "main snap ack");
        }
    }
}

static void stop_worker(ctx_t *c) {
    if (c->mech == MECH_PIPE) {
        write_byte(c->p2c[1], PIPE_CMD_EXIT, "main exit");
    } else {
        atomic_store_explicit(&c->fstate.turn, FUTEX_CMD_EXIT, memory_order_release);
        futex_wake(&c->fstate.turn, "main exit");
    }
}

static uint64_t calibrate_round_trips(ctx_t *c, uint64_t target_ns) {
    uint64_t rt = MIN_ROUND_TRIPS;
    for (;;) {
        uint64_t t0 = lm_now_ns();
        run_batch(c, rt);
        uint64_t elapsed = lm_now_ns() - t0;
        if (elapsed >= target_ns / 4ULL || rt >= MAX_ROUND_TRIPS) {
            if (elapsed == 0) return MAX_ROUND_TRIPS;
            double scaled = (double)rt * ((double)target_ns / (double)elapsed);
            if (scaled < (double)MIN_ROUND_TRIPS) return MIN_ROUND_TRIPS;
            if (scaled > (double)MAX_ROUND_TRIPS) return MAX_ROUND_TRIPS;
            uint64_t out = (uint64_t)scaled;
            out = ((out + 63ULL) / 64ULL) * 64ULL;
            if (out < MIN_ROUND_TRIPS) out = MIN_ROUND_TRIPS;
            if (out > MAX_ROUND_TRIPS) out = MAX_ROUND_TRIPS;
            return out;
        }
        rt *= 2ULL;
    }
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *mech_str = lm_param("mechanism", "pipe");
    const char *placement = lm_param("placement", "same_cpu");

    mech_t mech = MECH_PIPE;
    if (strcmp(mech_str, "pipe") == 0) {
        mech = MECH_PIPE;
    } else if (strcmp(mech_str, "futex") == 0) {
        mech = MECH_FUTEX;
    } else {
        lm_usage("parameter mechanism must be \"pipe\" or \"futex\", got \"%s\"", mech_str);
    }

    unsigned counted_samples = lm_fixed_samples();

    cpu_info_t placed[2];
    choose_placement(placement, placed);

    ctx_t *c = (ctx_t *)lm_alloc(64, sizeof(ctx_t));
    memset(c, 0, sizeof(ctx_t));
    c->mech = mech;
    c->cpu_target[0] = placed[0].cpu;
    c->cpu_target[1] = placed[1].cpu;
    c->checksum = 0xcbf29ce484222325ULL;
    atomic_init(&c->fstate.turn, FUTEX_MAIN_TURN);
    c->fstate.token = 0x123456789abcdef0ULL;

    if (pipe(c->ready_pipe) != 0) lm_die("pipe(ready): %s", strerror(errno));
    if (mech == MECH_PIPE) {
        if (pipe(c->p2c) != 0) lm_die("pipe(p2c): %s", strerror(errno));
        if (pipe(c->c2p) != 0) lm_die("pipe(c2p): %s", strerror(errno));
    }

    c->cpu_seen[0] = pin_and_verify(0, c->cpu_target[0]);

    pthread_t worker;
    int rc = pthread_create(&worker, NULL, worker_main, c);
    if (rc != 0) lm_die("pthread_create: %s", strerror(rc));

    /* Wait for worker to finish pinning before starting ping-pong. */
    uint8_t ready = read_byte(c->ready_pipe[0], "main ready");
    if (ready != 'R') lm_die("unexpected ready byte %u", ready);

    /* Sanity-check ping-pong before calibration and observation. */
    run_batch(c, VERIFY_ROUND_TRIPS);

    uint64_t target_ns = lm_quick() ? TARGET_QUICK_NS : TARGET_SAMPLE_NS;
    uint64_t round_trips = calibrate_round_trips(c, target_ns);
    uint64_t reps = round_trips * 2ULL;

    char cpus[64], core_ids[64], package_ids[64];
    snprintf(cpus, sizeof(cpus), "%d,%d", c->cpu_seen[0], c->cpu_seen[1]);
    snprintf(core_ids, sizeof(core_ids), "%d,%d", placed[0].core_id, placed[1].core_id);
    snprintf(package_ids, sizeof(package_ids), "%d,%d", placed[0].package_id, placed[1].package_id);

    lm_event obs;
    lm_observed_begin(&obs, lm_now_ns());
    lm_event_str(&obs, "mechanism", mech_str);
    lm_event_str(&obs, "placement", placement);
    lm_event_u64(&obs, "threads_used", 2);
    lm_event_str(&obs, "cpus", cpus);
    lm_event_str(&obs, "core_ids", core_ids);
    lm_event_str(&obs, "package_ids", package_ids);
    lm_event_bool(&obs, "same_package", placed[0].package_id == placed[1].package_id);
    lm_event_u64(&obs, "handoffs_per_round_trip", 2);
    lm_event_u64(&obs, "round_trips_per_sample", round_trips);
    lm_event_u64(&obs, "repetitions_per_sample", reps);
    lm_event_emit(&obs);

    /* Snapshot per-thread rusage across the measurement window (1 warmup +
     * LM_SAMPLES counted samples). */
    snapshot_both(c, true);

    unsigned total_samples = 1U + counted_samples;
    char line[512];
    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0U);
        uint64_t t0 = lm_now_ns();
        run_batch(c, round_trips);
        uint64_t t1 = lm_now_ns();

        int n = snprintf(line, sizeof(line),
                         "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                         "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                         t0, s, warmup ? "true" : "false", reps, t1, s);
        if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
        emit_raw(line, (size_t)n);
    }

    snapshot_both(c, false);
    stop_worker(c);

    rc = pthread_join(worker, NULL);
    if (rc != 0) lm_die("pthread_join: %s", strerror(rc));

    /* Verify exact round-trip agreement between thread 0 and thread 1. */
    if (c->worker_round_trips != c->main_round_trips) {
        lm_die("round-trip mismatch: main did %" PRIu64 ", worker did %" PRIu64,
               c->main_round_trips, c->worker_round_trips);
    }

    uint64_t checksum = c->checksum ^ (c->main_round_trips * 0x9e3779b97f4a7c15ULL);
    int n = snprintf(line, sizeof(line),
                     "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n",
                     lm_now_ns(), checksum);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    emit_raw(line, (size_t)n);

    lm_event te;
    lm_event_begin(&te, "context_switch_threads", lm_now_ns());
    lm_event_array(&te, "threads");
    for (int i = 0; i < 2; i++) {
        uint64_t switches = i == 0
            ? (c->main_switches_end - c->main_switches_begin)
            : (c->worker_switches_end - c->worker_switches_begin);
        lm_event_object(&te, NULL);
        lm_event_u64(&te, "thread", (uint64_t)i);
        lm_event_u64(&te, "cpu", (uint64_t)c->cpu_seen[i]);
        lm_event_i64(&te, "cpu_at_end", c->cpu_at_end[i]);
        lm_event_u64(&te, "round_trips", switches);
        lm_event_u64(&te, "voluntary_switches",
                     (uint64_t)(c->usage_end[i].ru_nvcsw - c->usage_begin[i].ru_nvcsw));
        lm_event_u64(&te, "involuntary_switches",
                     (uint64_t)(c->usage_end[i].ru_nivcsw - c->usage_begin[i].ru_nivcsw));
        lm_event_u64(&te, "user_time_us",
                     timeval_us(c->usage_end[i].ru_utime) - timeval_us(c->usage_begin[i].ru_utime));
        lm_event_u64(&te, "system_time_us",
                     timeval_us(c->usage_end[i].ru_stime) - timeval_us(c->usage_begin[i].ru_stime));
        lm_event_close(&te);
    }
    lm_event_close(&te);
    lm_event_emit(&te);

    close(c->ready_pipe[0]);
    close(c->ready_pipe[1]);
    if (mech == MECH_PIPE) {
        close(c->p2c[0]);
        close(c->p2c[1]);
        close(c->c2p[0]);
        close(c->c2p[1]);
    }
    free(c);

    lm_finish();
    return 0;
}
