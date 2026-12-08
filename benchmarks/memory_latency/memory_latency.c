/* memory_latency: single-read dependent pointer-chasing latency across cache
 * levels (L1, L2, L3) and DRAM, with explicit Transparent Huge Page advisory
 * control (MADV_HUGEPAGE vs MADV_NOHUGEPAGE).
 *
 * Parameters:
 *   LM_PARAM_SIZE_BYTES  working-set size in bytes; multiple of 64, 4096 to 16 GiB
 *   LM_PARAM_HUGEPAGE    "always" (MADV_HUGEPAGE), "never" (MADV_NOHUGEPAGE),
 *                        or "default" (no madvise)
 *
 * One repetition is one dependent pointer dereference (`p = *(void **)p`) on a
 * single 64-byte-strided Sattolo cycle spanning the entire working set. Because
 * every load address depends strictly on the previous load result, memory-level
 * parallelism (MLP) is 1 and hardware stream/stride prefetchers cannot predict
 * the next cache line.
 *
 * Observed:
 *   working_set_bytes       working-set size in bytes
 *   stride_bytes            node stride in bytes (64, one cache line)
 *   nodes                   number of 64-byte nodes in the Sattolo cycle
 *   cycle_verified          true after walking all nodes and returning to node 0
 *   hugepage_mode           "always", "never", or "default"
 *   madvise_status          "applied", "skipped", or "failed"
 *   smaps_readable          true when /proc/self/smaps was parsed for the region
 *   anon_huge_pages_bytes   AnonHugePages backing the region (when smaps_readable)
 *   smaps_vm_flag           "hg", "nh", or "none" from VmFlags (when smaps_readable)
 *   cpu                     pinned CPU read back from sched_getcpu()
 *   core_id                 topology/core_id of the pinned CPU (when readable)
 *   package_id              topology/physical_package_id (when readable)
 *   repetitions_per_sample  calibrated dependent loads timed in each sample
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "memory_latency requires Linux x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_event.h"
#include "lm_fixed.h"

#include <errno.h>
#include <inttypes.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define NODE_BYTES        64ULL
#define MIN_SIZE_BYTES    4096ULL
#define MAX_SIZE_BYTES    (16ULL << 30) /* 16 GiB */
#define HUGE_ALIGN_BYTES  (2ULL << 20)  /* 2 MiB THP boundary */
#define SATTOLO_SEED      0x9e3779b97f4a7c15ULL

/* Target wall-clock duration per sample: 100 ms gives >5e6x clock-read
 * resolution while keeping 5 parameter sets around ~3-5 s per box. */
#define TARGET_SAMPLE_NS  100000000ULL
#define TARGET_QUICK_NS    20000000ULL
#define MIN_REPS               4096ULL
#define MAX_REPS         (1ULL << 28)

typedef struct {
    void *next;
    uint64_t pad[7];
} __attribute__((aligned(64))) chase_node_t;

_Static_assert(sizeof(chase_node_t) == NODE_BYTES, "chase_node_t must be 64 bytes");

typedef enum {
    HP_DEFAULT = 0,
    HP_ALWAYS  = 1,
    HP_NEVER   = 2,
} hugepage_mode_t;

/* ---- deterministic PRNG ---- */

static uint64_t xorshift64(uint64_t *state) {
    uint64_t x = *state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    return x;
}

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

/* ---- topology helpers ---- */

static bool read_sysfs_int(const char *path, int *out) {
    FILE *f = fopen(path, "r");
    if (f == NULL) return false;
    char buf[64];
    bool ok = false;
    if (fgets(buf, sizeof(buf), f) != NULL) {
        buf[strcspn(buf, "\n")] = '\0';
        char *end = NULL;
        long val = strtol(buf, &end, 10);
        if (end != buf && *end == '\0') {
            *out = (int)val;
            ok = true;
        }
    }
    fclose(f);
    return ok;
}

static int pin_first_allowed_cpu(void) {
    static int allowed[CPU_SETSIZE];
    int n = lm_allowed_cpus(allowed, CPU_SETSIZE);
    if (n <= 0) lm_die("no CPU is allowed to this process");
    int cpu = allowed[0];
    lm_pin_to_cpu(cpu);

    cpu_set_t set;
    if (sched_getaffinity(0, sizeof(set), &set) != 0) {
        lm_die("sched_getaffinity: %s", strerror(errno));
    }
    if (CPU_COUNT(&set) != 1 || !CPU_ISSET(cpu, &set)) {
        lm_die("thread was pinned to CPU %d, but affinity reads back otherwise", cpu);
    }
    int seen = sched_getcpu();
    if (seen != cpu) {
        lm_die("thread was pinned to CPU %d, but sched_getcpu() returned %d", cpu, seen);
    }
    return seen;
}

/* ---- memory allocation and smaps inspection ---- */

static void *alloc_region(size_t size_bytes, bool align_2m, size_t *out_map_bytes, size_t *out_guard_bytes) {
    long ps = sysconf(_SC_PAGESIZE);
    size_t page = ps > 0 ? (size_t)ps : 4096U;
    if (size_bytes > SIZE_MAX - page) lm_die("mapping size overflow");
    size_t map_bytes = ((size_bytes + page - 1U) / page) * page;
    size_t align = (align_2m && map_bytes >= (size_t)HUGE_ALIGN_BYTES) ? (size_t)HUGE_ALIGN_BYTES : page;

    if (map_bytes > SIZE_MAX - align - 2U * page) lm_die("aligned mapping size overflow");
    /* Reserve a PROT_NONE guard page on both sides so Linux never merges this
     * mapping with an adjacent VMA in /proc/self/smaps. */
    size_t req = map_bytes + align + 2U * page;
    void *raw = mmap(NULL, req, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (raw == MAP_FAILED) lm_die("mmap(%zu): %s", req, strerror(errno));

    uintptr_t start = (uintptr_t)raw;
    uintptr_t aligned = (start + page + align - 1U) & ~(uintptr_t)(align - 1U);
    uintptr_t keep_lo = aligned - page;
    uintptr_t keep_hi = aligned + map_bytes + page;

    size_t lead = (size_t)(keep_lo - start);
    if (lead > 0 && munmap(raw, lead) != 0) {
        lm_die("munmap(lead=%zu): %s", lead, strerror(errno));
    }
    size_t trail = (size_t)((start + req) - keep_hi);
    if (trail > 0 && munmap((void *)keep_hi, trail) != 0) {
        lm_die("munmap(trail=%zu): %s", trail, strerror(errno));
    }
    if (mprotect((void *)aligned, map_bytes, PROT_READ | PROT_WRITE) != 0) {
        lm_die("mprotect(%zu): %s", map_bytes, strerror(errno));
    }
    *out_map_bytes = map_bytes;
    *out_guard_bytes = page;
    return (void *)aligned;
}

typedef struct {
    bool readable;
    bool exact_bounds;
    uint64_t anon_huge_pages_bytes;
    bool has_hg;
    bool has_nh;
} smaps_info_t;

static smaps_info_t read_smaps_region(void *addr, size_t len) {
    smaps_info_t info = {0};
    FILE *f = fopen("/proc/self/smaps", "r");
    if (f == NULL) return info;

    uintptr_t target_lo = (uintptr_t)addr;
    uintptr_t target_hi = target_lo + len;
    bool in_target = false;
    bool matched_any = false;
    bool exact_bounds = true;
    char line[512];

    while (fgets(line, sizeof(line), f) != NULL) {
        unsigned long long lo = 0, hi = 0;
        char perms[8];
        if (sscanf(line, "%llx-%llx %7s", &lo, &hi, perms) == 3 && strchr(line, '-') != NULL) {
            in_target = ((uintptr_t)lo < target_hi && (uintptr_t)hi > target_lo);
            if (in_target) {
                matched_any = true;
                if ((uintptr_t)lo < target_lo || (uintptr_t)hi > target_hi) exact_bounds = false;
            }
            continue;
        }
        if (!in_target) continue;

        unsigned long long kb = 0;
        if (sscanf(line, "AnonHugePages: %llu kB", &kb) == 1) {
            info.anon_huge_pages_bytes += (uint64_t)kb * 1024ULL;
        } else if (strncmp(line, "VmFlags:", 8) == 0) {
            char *p = line + 8;
            char *tok = NULL;
            char *save = NULL;
            for (tok = strtok_r(p, " \t\r\n", &save); tok != NULL;
                 tok = strtok_r(NULL, " \t\r\n", &save)) {
                if (strcmp(tok, "hg") == 0) info.has_hg = true;
                else if (strcmp(tok, "nh") == 0) info.has_nh = true;
            }
        }
    }
    fclose(f);
    info.readable = matched_any;
    info.exact_bounds = matched_any && exact_bounds;
    return info;
}

/* ---- Sattolo cycle construction and verification ---- */

static uint64_t build_and_verify_cycle(chase_node_t *nodes, size_t n_nodes) {
    /* First-touch every 64-byte node on the pinned CPU (local NUMA allocation). */
    for (size_t i = 0; i < n_nodes; i++) {
        nodes[i].next = &nodes[i];
    }

    /* Sattolo's algorithm: swapping index i with j in [0, i-1] produces a
     * uniformly random single cyclic permutation of exact length n_nodes. */
    uint64_t rng = SATTOLO_SEED;
    for (size_t i = n_nodes - 1; i > 0; i--) {
        size_t j = (size_t)(xorshift64(&rng) % (uint64_t)i);
        void *tmp = nodes[i].next;
        nodes[i].next = nodes[j].next;
        nodes[j].next = tmp;
    }

    /* Walk the full cycle to prove every node is visited once and returns to node 0. */
    uintptr_t base = (uintptr_t)nodes;
    uintptr_t end = base + n_nodes * NODE_BYTES;
    void *start = &nodes[0];
    void *p = start;
    uint64_t digest = 0xcbf29ce484222325ULL;

    for (size_t step = 0; step < n_nodes; step++) {
        p = *(void **)p;
        uintptr_t addr = (uintptr_t)p;
        if (addr < base || addr >= end || ((addr - base) % NODE_BYTES) != 0) {
            lm_die("cycle verification failed at step %zu: out-of-bounds pointer", step);
        }
        if (step + 1 < n_nodes && p == start) {
            lm_die("cycle verification failed: premature return to node 0 at step %zu of %zu",
                   step + 1, n_nodes);
        }
        uint64_t idx = (uint64_t)((addr - base) / NODE_BYTES);
        digest ^= idx;
        digest *= 0x100000001b3ULL;
    }
    if (p != start) {
        lm_die("cycle verification failed: did not return to node 0 after %zu steps", n_nodes);
    }
    return digest;
}

/* ---- hot pointer-chasing loop ---- */

/* Strict serial data dependency: every load address is the result of the
 * previous load, eliminating memory-level parallelism (MLP = 1). */
__attribute__((noinline))
static void *chase_pointers(void *start, uint64_t steps) {
    void *p = start;
    __asm__ __volatile__("" : "+r"(p) :: "memory");
    for (uint64_t i = 0; i < steps; i++) {
        p = *(void **)p;
    }
    __asm__ __volatile__("" : "+r"(p) :: "memory");
    return p;
}

static uint64_t calibrate_steps(void **cursor, uint64_t target_ns) {
    uint64_t steps = MIN_REPS;
    for (;;) {
        uint64_t t0 = lm_now_ns();
        *cursor = chase_pointers(*cursor, steps);
        uint64_t elapsed = lm_now_ns() - t0;
        if (elapsed >= target_ns / 4ULL || steps >= MAX_REPS) {
            if (elapsed == 0) return MAX_REPS;
            double scaled = (double)steps * ((double)target_ns / (double)elapsed);
            if (scaled < (double)MIN_REPS) return MIN_REPS;
            if (scaled > (double)MAX_REPS) return MAX_REPS;
            uint64_t out = (uint64_t)scaled;
            /* Round to a clean multiple of 64. */
            out = ((out + 63ULL) / 64ULL) * 64ULL;
            if (out < MIN_REPS) out = MIN_REPS;
            if (out > MAX_REPS) out = MAX_REPS;
            return out;
        }
        steps *= 2ULL;
    }
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    uint64_t size_bytes = lm_param_u64("size_bytes", "65536");
    const char *hp_str = lm_param("hugepage", "default");

    if (size_bytes < MIN_SIZE_BYTES || size_bytes > MAX_SIZE_BYTES || (size_bytes % NODE_BYTES) != 0) {
        lm_usage("parameter size_bytes must be a multiple of %llu between %llu and %llu, got %" PRIu64,
                 (unsigned long long)NODE_BYTES,
                 (unsigned long long)MIN_SIZE_BYTES,
                 (unsigned long long)MAX_SIZE_BYTES,
                 size_bytes);
    }

    hugepage_mode_t hp_mode = HP_DEFAULT;
    if (strcmp(hp_str, "default") == 0) {
        hp_mode = HP_DEFAULT;
    } else if (strcmp(hp_str, "always") == 0) {
        hp_mode = HP_ALWAYS;
    } else if (strcmp(hp_str, "never") == 0) {
        hp_mode = HP_NEVER;
    } else {
        lm_usage("parameter hugepage must be \"always\", \"never\", or \"default\", got \"%s\"", hp_str);
    }

    unsigned counted_samples = lm_fixed_samples();

    /* Pin BEFORE allocating or touching memory so first-touch places all pages
     * on this CPU's local NUMA node. */
    int cpu = pin_first_allowed_cpu();

    char sys_path[128];
    int core_id = -1;
    int package_id = -1;
    snprintf(sys_path, sizeof(sys_path), "/sys/devices/system/cpu/cpu%d/topology/core_id", cpu);
    bool has_core_id = read_sysfs_int(sys_path, &core_id);
    snprintf(sys_path, sizeof(sys_path), "/sys/devices/system/cpu/cpu%d/topology/physical_package_id", cpu);
    bool has_package_id = read_sysfs_int(sys_path, &package_id);

    size_t n_nodes = (size_t)(size_bytes / NODE_BYTES);
    size_t map_bytes = 0;
    size_t guard_bytes = 0;
    chase_node_t *nodes = (chase_node_t *)alloc_region((size_t)size_bytes, hp_mode == HP_ALWAYS, &map_bytes, &guard_bytes);

    const char *madvise_status = "skipped";
    if (hp_mode == HP_ALWAYS) {
#ifdef MADV_HUGEPAGE
        if (madvise(nodes, map_bytes, MADV_HUGEPAGE) == 0) {
            madvise_status = "applied";
        } else {
            madvise_status = "failed";
            fprintf(stderr, "warning: madvise(MADV_HUGEPAGE) failed: %s\n", strerror(errno));
        }
#else
        madvise_status = "failed";
#endif
    } else if (hp_mode == HP_NEVER) {
#ifdef MADV_NOHUGEPAGE
        if (madvise(nodes, map_bytes, MADV_NOHUGEPAGE) == 0) {
            madvise_status = "applied";
        } else {
            madvise_status = "failed";
            fprintf(stderr, "warning: madvise(MADV_NOHUGEPAGE) failed: %s\n", strerror(errno));
        }
#else
        madvise_status = "failed";
#endif
    }

    uint64_t cycle_digest = build_and_verify_cycle(nodes, n_nodes);
    smaps_info_t smaps = read_smaps_region(nodes, map_bytes);

    void *cursor = &nodes[0];
    uint64_t target_ns = lm_quick() ? TARGET_QUICK_NS : TARGET_SAMPLE_NS;
    uint64_t reps = calibrate_steps(&cursor, target_ns);

    /* Emit observed properties before measuring. */
    lm_event obs;
    lm_observed_begin(&obs, lm_now_ns());
    lm_event_u64(&obs, "working_set_bytes", size_bytes);
    lm_event_u64(&obs, "stride_bytes", NODE_BYTES);
    lm_event_u64(&obs, "nodes", (uint64_t)n_nodes);
    lm_event_bool(&obs, "cycle_verified", true);
    lm_event_str(&obs, "hugepage_mode", hp_str);
    lm_event_str(&obs, "madvise_status", madvise_status);
    lm_event_bool(&obs, "smaps_readable", smaps.readable);
    if (smaps.readable) {
        if (smaps.exact_bounds) {
            lm_event_u64(&obs, "anon_huge_pages_bytes", smaps.anon_huge_pages_bytes);
        }
        lm_event_str(&obs, "smaps_vm_flag", smaps.has_hg ? "hg" : smaps.has_nh ? "nh" : "none");
    }
    lm_event_u64(&obs, "cpu", (uint64_t)cpu);
    if (has_core_id) lm_event_i64(&obs, "core_id", core_id);
    if (has_package_id) lm_event_i64(&obs, "package_id", package_id);
    lm_event_u64(&obs, "repetitions_per_sample", reps);
    lm_event_emit(&obs);

    /* 1 warmup sample followed by LM_SAMPLES counted samples. Each repetition
     * is one dependent pointer dereference, so (t1 - t0) / reps is directly the
     * single-read latency in nanoseconds. */
    unsigned total_samples = 1U + counted_samples;
    char line[512];
    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0U);
        uint64_t t0 = lm_now_ns();
        cursor = chase_pointers(cursor, reps);
        uint64_t t1 = lm_now_ns();

        int n = snprintf(line, sizeof(line),
                         "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                         "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                         t0, s, warmup ? "true" : "false", reps, t1, s);
        if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
        emit_raw(line, (size_t)n);
    }

    /* Deterministic elision guard mixing the verified cycle digest and the
     * final node offset (ASLR-independent). */
    uintptr_t final_offset = (uintptr_t)cursor - (uintptr_t)nodes;
    uint64_t checksum = cycle_digest ^ ((uint64_t)final_offset * 0x9e3779b97f4a7c15ULL);
    int n = snprintf(line, sizeof(line),
                     "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n",
                     lm_now_ns(), checksum);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    emit_raw(line, (size_t)n);

    if (munmap((void *)((uintptr_t)nodes - guard_bytes), map_bytes + 2U * guard_bytes) != 0) {
        lm_die("munmap(%zu): %s", map_bytes + 2U * guard_bytes, strerror(errno));
    }
    lm_finish();
    return 0;
}
