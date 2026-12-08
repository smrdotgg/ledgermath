/* memory_stream: sustained DRAM bandwidth via McCalpin STREAM Triad and Copy,
 * with local first-touch or cross-socket remote NUMA placement.
 *
 * Parameters:
 *   LM_PARAM_ARRAY_BYTES  bytes in ONE double array; a multiple of 64.
 *                         Total working set is 3 * array_bytes for triad
 *                         (a, b, c) and 2 * array_bytes for copy (a, c).
 *   LM_PARAM_KERNEL       "triad" (a[i] = b[i] + scalar * c[i]) or
 *                         "copy"  (a[i] = c[i])
 *   LM_PARAM_THREADS      "1" runs on one pinned CPU of NUMA node 0;
 *                         "all" runs one pinned thread per allowed CPU
 *                         (or per allowed CPU of NUMA node 0 in remote mode)
 *   LM_PARAM_NUMA         "local" (each worker first-touches its own slice) or
 *                         "remote" (memory allocated and first-touched on NUMA
 *                         node 1, executed on NUMA node 0; exits 2 on a
 *                         single-NUMA machine)
 *
 * Observed:
 *   bytes_per_repetition    standard McCalpin STREAM accounting:
 *                           3 * array_bytes for triad (2 loads + 1 store),
 *                           2 * array_bytes for copy (1 load + 1 store)
 *   array_bytes             bytes in one array
 *   kernel_taken            "triad" or "copy"
 *   threads_used            threads that ran the kernel
 *   numa_mode               "local" or "remote"
 *   numa_nodes              NUMA nodes with at least one allowed CPU
 *   exec_numa_node          NUMA node id where threads ran, or "all"
 *   requested_mem_numa_node requested NUMA node id for arrays, or "local"
 *   numa_bound              true if SYS_mbind pinned pages (and get_mempolicy
 *                           confirmed residency where permitted), else false
 *   mem_numa_node           omitted unless numa_bound is true; verified node id
 *                           where arrays live, or "local"
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "memory_stream requires Linux x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_event.h"

#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <pthread.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#define LINE_BYTES     64ULL
#define LINE_DOUBLES   (LINE_BYTES / sizeof(double))
#define STREAM_SCALAR  3.0
#define MAX_NUMA_NODES 64

/* Linux mempolicy constants (avoiding a libnuma header dependency). */
#define LM_MPOL_BIND      2
#define LM_MPOL_MF_STRICT (1U << 0)
#define LM_MPOL_MF_MOVE   (1U << 1)
#define LM_MPOL_F_NODE    (1U << 0)
#define LM_MPOL_F_ADDR    (1U << 1)

_Static_assert(sizeof(double) == sizeof(uint64_t), "double must be 64 bits");

typedef enum {
    KERNEL_TRIAD = 0,
    KERNEL_COPY  = 1
} stream_kernel_t;

typedef struct {
    int id;
    int cpus[CPU_SETSIZE];
    int ncpus;
} numa_node_t;

typedef struct {
    numa_node_t nodes[MAX_NUMA_NODES];
    int count;
} numa_topo_t;

static size_t page_align(size_t bytes) {
    long ps = sysconf(_SC_PAGESIZE);
    size_t page = ps > 0 ? (size_t)ps : 4096U;
    if (bytes > SIZE_MAX - page) lm_die("mapping size overflow");
    return ((bytes + page - 1U) / page) * page;
}

static double *mmap_doubles(size_t elements, size_t *out_map_bytes) {
    if (elements > SIZE_MAX / sizeof(double)) lm_die("array size overflow");
    size_t bytes = elements * sizeof(double);
    size_t map_bytes = page_align(bytes);
    void *p = mmap(NULL, map_bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p == MAP_FAILED) lm_die("mmap(%zu bytes): %s", map_bytes, strerror(errno));
    *out_map_bytes = map_bytes;
    return (double *)p;
}

static void munmap_checked(void *ptr, size_t map_bytes) {
    if (ptr == NULL) return;
    if (munmap(ptr, map_bytes) != 0) lm_die("munmap(%zu bytes): %s", map_bytes, strerror(errno));
}

static bool try_mbind_node(void *ptr, size_t map_bytes, int node_id) {
#ifdef SYS_mbind
    if (node_id < 0 || node_id >= MAX_NUMA_NODES) return false;
    unsigned long nodemask[1] = { 1UL << (unsigned)node_id };
    unsigned long maxnode = (unsigned long)(node_id + 2);
    long rc = syscall(SYS_mbind, ptr, (unsigned long)map_bytes, (unsigned long)LM_MPOL_BIND,
                      nodemask, maxnode, (unsigned long)(LM_MPOL_MF_STRICT | LM_MPOL_MF_MOVE));
    return rc == 0;
#else
    (void)ptr;
    (void)map_bytes;
    (void)node_id;
    return false;
#endif
}

/* Returns 1 if get_mempolicy confirms sampled pages reside on expected_node,
 * 0 if any sampled page resides on another node, or -1 if get_mempolicy is
 * unavailable or denied. */
static int check_page_node(const void *ptr, size_t map_bytes, int expected_node) {
#ifdef SYS_get_mempolicy
    if (ptr == NULL || map_bytes == 0) return -1;
    const uint8_t *p = (const uint8_t *)ptr;
    size_t offsets[3] = { 0, map_bytes / 2, map_bytes - 1 };
    for (int i = 0; i < 3; i++) {
        int node = -1;
        long rc = syscall(SYS_get_mempolicy, &node, NULL, 0UL,
                          (void *)(p + offsets[i]),
                          (unsigned long)(LM_MPOL_F_NODE | LM_MPOL_F_ADDR));
        if (rc != 0) return -1;
        if (node != expected_node) return 0;
    }
    return 1;
#else
    (void)ptr;
    (void)map_bytes;
    (void)expected_node;
    return -1;
#endif
}

/* Exact dyadic double values (denominators of 1024) so b[i] + 3.0 * c[i]
 * rounds to zero error on every x86_64 and aarch64 SIMD or scalar path. */
static inline double init_b_val(uint64_t idx) {
    return 1.0 + (double)(idx & 1023U) * (1.0 / 1024.0);
}

static inline double init_c_val(uint64_t idx) {
    return 2.0 + (double)((idx >> 10) & 1023U) * (1.0 / 1024.0);
}

static inline double expected_val(stream_kernel_t kernel, uint64_t idx) {
    double c = init_c_val(idx);
    if (kernel == KERNEL_COPY) return c;
    return init_b_val(idx) + STREAM_SCALAR * c;
}

static void init_slice(double *a, double *b, double *c, size_t n, uint64_t base_idx) {
    for (size_t i = 0; i < n; i++) {
        uint64_t idx = base_idx + (uint64_t)i;
        a[i] = 0.0;
        if (b != NULL) b[i] = init_b_val(idx);
        c[i] = init_c_val(idx);
    }
}

static bool bind_and_init_arrays(double *a, size_t map_a, double *b, size_t map_b,
                                 double *c, size_t map_c, size_t elements,
                                 uint64_t base_idx, int node_id) {
    bool ok_a = try_mbind_node(a, map_a, node_id);
    bool ok_b = (b == NULL) || try_mbind_node(b, map_b, node_id);
    bool ok_c = try_mbind_node(c, map_c, node_id);
    bool mbind_ok = ok_a && ok_b && ok_c;

    /* First-touch every page on the pinned CPU. */
    init_slice(a, b, c, elements, base_idx);

    if (!mbind_ok) return false;

    /* Where get_mempolicy is permitted, confirm sampled pages landed on node_id. */
    int res_a = check_page_node(a, map_a, node_id);
    int res_b = (b == NULL) ? 1 : check_page_node(b, map_b, node_id);
    int res_c = check_page_node(c, map_c, node_id);
    if (res_a == 0 || res_b == 0 || res_c == 0) return false;
    return true;
}

static bool verify_slice(const double *a, size_t n, uint64_t base_idx, stream_kernel_t kernel) {
    for (size_t i = 0; i < n; i++) {
        if (a[i] != expected_val(kernel, base_idx + (uint64_t)i)) return false;
    }
    return true;
}

/* Sparse volatile probe of the output array so stores cannot be elided,
 * cheap beside the full memory sweep. Reads through volatile double and copies
 * object representation with memcpy to avoid strict-aliasing UB. */
static inline uint64_t load_double_bits(const double *p) {
    double v = *(const volatile double *)p;
    uint64_t bits;
    memcpy(&bits, &v, sizeof(bits));
    return bits;
}

static uint64_t probe_doubles(const double *a, size_t n) {
    uint64_t sum = load_double_bits(&a[0]) ^ load_double_bits(&a[n / 2]) ^ load_double_bits(&a[n - 1]);
    for (size_t i = 0; i < n; i += 4096) sum += load_double_bits(&a[i]);
    return sum;
}

__attribute__((noinline))
static uint64_t stream_triad_slice(double * restrict a, const double * restrict b,
                                   const double * restrict c, size_t n, double scalar) {
    for (size_t i = 0; i < n; i++) {
        a[i] = b[i] + scalar * c[i];
    }
    __asm__ volatile("" : : "r"(a), "r"(b), "r"(c) : "memory");
    return probe_doubles(a, n);
}

__attribute__((noinline))
static uint64_t stream_copy_slice(double * restrict a, const double * restrict c, size_t n) {
    for (size_t i = 0; i < n; i++) {
        a[i] = c[i];
    }
    __asm__ volatile("" : : "r"(a), "r"(c) : "memory");
    return probe_doubles(a, n);
}

/* ---- Linux sysfs NUMA discovery (no libnuma dependency) ---- */

static int parse_id_list(const char *path, int *out, int max_out) {
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char buf[4096];
    size_t nr = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[nr] = '\0';

    int count = 0;
    const char *p = buf;
    while (*p != '\0') {
        while (*p != '\0' && (isspace((unsigned char)*p) || *p == ',')) p++;
        if (*p == '\0') break;
        char *end = NULL;
        long lo = strtol(p, &end, 10);
        if (end == p || lo < 0 || lo > INT_MAX) break;
        long hi = lo;
        p = end;
        if (*p == '-') {
            p++;
            hi = strtol(p, &end, 10);
            if (end == p || hi < lo || hi > INT_MAX) break;
            p = end;
        }
        for (long v = lo; v <= hi && count < max_out; v++) {
            out[count++] = (int)v;
        }
    }
    return count;
}

static void discover_numa(const int *allowed_cpus, int nallowed, numa_topo_t *topo) {
    memset(topo, 0, sizeof(*topo));
    bool allowed[CPU_SETSIZE];
    memset(allowed, 0, sizeof(allowed));
    for (int i = 0; i < nallowed; i++) {
        if (allowed_cpus[i] >= 0 && allowed_cpus[i] < CPU_SETSIZE) {
            allowed[allowed_cpus[i]] = true;
        }
    }

    int online[MAX_NUMA_NODES];
    int nonline = parse_id_list("/sys/devices/system/node/online", online, MAX_NUMA_NODES);
    if (nonline > 0) {
        for (int i = 0; i < nonline && topo->count < MAX_NUMA_NODES; i++) {
            int nid = online[i];
            char path[128];
            snprintf(path, sizeof(path), "/sys/devices/system/node/node%d/cpulist", nid);
            int node_cpus[CPU_SETSIZE];
            int n = parse_id_list(path, node_cpus, CPU_SETSIZE);
            if (n <= 0) continue;

            numa_node_t *node = &topo->nodes[topo->count];
            node->id = nid;
            node->ncpus = 0;
            for (int j = 0; j < n; j++) {
                int cpu = node_cpus[j];
                if (cpu >= 0 && cpu < CPU_SETSIZE && allowed[cpu]) {
                    node->cpus[node->ncpus++] = cpu;
                }
            }
            if (node->ncpus > 0) topo->count++;
        }
    }

    /* Fallback when sysfs NUMA files are absent (containers, synthetic kernels). */
    if (topo->count == 0) {
        topo->count = 1;
        topo->nodes[0].id = 0;
        topo->nodes[0].ncpus = nallowed;
        for (int i = 0; i < nallowed; i++) topo->nodes[0].cpus[i] = allowed_cpus[i];
    }
}

/* ---- single-thread execution ---- */

typedef struct {
    double *a;
    double *b;
    double *c;
    size_t elements;
    stream_kernel_t kernel;
} single_ctx_t;

static uint64_t single_run(void *arg) {
    single_ctx_t *s = (single_ctx_t *)arg;
    if (s->kernel == KERNEL_COPY) return stream_copy_slice(s->a, s->c, s->elements);
    return stream_triad_slice(s->a, s->b, s->c, s->elements, STREAM_SCALAR);
}

/* ---- remote allocator helper thread (pinned to memory NUMA node) ---- */

typedef struct {
    int mem_cpu;
    int mem_node;
    size_t elements;
    stream_kernel_t kernel;
    double *a;
    double *b;
    double *c;
    size_t map_bytes;
    bool numa_bound;
} remote_alloc_t;

static void *remote_alloc_main(void *arg) {
    remote_alloc_t *r = (remote_alloc_t *)arg;
    lm_pin_to_cpu(r->mem_cpu);

    size_t map_a = 0, map_b = 0, map_c = 0;
    r->a = mmap_doubles(r->elements, &map_a);
    r->b = (r->kernel == KERNEL_TRIAD) ? mmap_doubles(r->elements, &map_b) : NULL;
    r->c = mmap_doubles(r->elements, &map_c);
    r->map_bytes = map_a;

    r->numa_bound = bind_and_init_arrays(r->a, map_a, r->b, map_b, r->c, map_c,
                                         r->elements, 0, r->mem_node);
    return NULL;
}

/* ---- multi-threaded pinned worker pool ---- */

typedef struct pool pool_t;

typedef struct {
    pthread_t thread;
    pool_t *pool;
    int cpu;
    int numa_node;
    double *a;
    double *b;
    double *c;
    size_t map_bytes;
    size_t elements;
    uint64_t base_idx;
    bool owns_memory;
    bool numa_bound;
    uint64_t checksum;
} worker_t;

struct pool {
    worker_t *workers;
    int nthreads;
    stream_kernel_t kernel;
    pthread_barrier_t ready;
    pthread_barrier_t go;
    pthread_barrier_t done;
    volatile bool stop;
};

static void *worker_main(void *arg) {
    worker_t *w = (worker_t *)arg;
    pool_t *pool = w->pool;
    lm_pin_to_cpu(w->cpu);

    if (w->owns_memory) {
        /* Local NUMA mode: each pinned worker binds and first-touches
         * its own slice so pages fault on its own NUMA node. */
        size_t map_a = 0, map_b = 0, map_c = 0;
        w->a = mmap_doubles(w->elements, &map_a);
        w->b = (pool->kernel == KERNEL_TRIAD) ? mmap_doubles(w->elements, &map_b) : NULL;
        w->c = mmap_doubles(w->elements, &map_c);
        w->map_bytes = map_a;
        w->numa_bound = bind_and_init_arrays(w->a, map_a, w->b, map_b, w->c, map_c,
                                             w->elements, w->base_idx, w->numa_node);
    }

    pthread_barrier_wait(&pool->ready);

    for (;;) {
        pthread_barrier_wait(&pool->go);
        if (pool->stop) break;
        if (pool->kernel == KERNEL_COPY) {
            w->checksum = stream_copy_slice(w->a, w->c, w->elements);
        } else {
            w->checksum = stream_triad_slice(w->a, w->b, w->c, w->elements, STREAM_SCALAR);
        }
        pthread_barrier_wait(&pool->done);
    }

    pthread_barrier_wait(&pool->done);
    if (w->owns_memory) {
        munmap_checked(w->a, w->map_bytes);
        munmap_checked(w->b, w->map_bytes);
        munmap_checked(w->c, w->map_bytes);
    }
    return NULL;
}

static uint64_t pool_run(void *arg) {
    pool_t *pool = (pool_t *)arg;
    pthread_barrier_wait(&pool->go);
    pthread_barrier_wait(&pool->done);
    uint64_t sum = 0;
    for (int i = 0; i < pool->nthreads; i++) sum += pool->workers[i].checksum;
    return sum;
}

static int node_of_cpu(const numa_topo_t *topo, int cpu) {
    for (int i = 0; i < topo->count; i++) {
        for (int j = 0; j < topo->nodes[i].ncpus; j++) {
            if (topo->nodes[i].cpus[j] == cpu) return topo->nodes[i].id;
        }
    }
    return topo->count > 0 ? topo->nodes[0].id : 0;
}

static void pool_init(pool_t *pool, size_t elements, stream_kernel_t kernel,
                      const numa_topo_t *topo, const int *cpus, int nthreads,
                      double *shared_a, double *shared_b, double *shared_c) {
    pool->workers = calloc((size_t)nthreads, sizeof(worker_t));
    if (!pool->workers) lm_die("calloc workers");
    pool->nthreads = nthreads;
    pool->kernel = kernel;
    pool->stop = false;

    unsigned parties = (unsigned)nthreads + 1U;
    if (pthread_barrier_init(&pool->ready, NULL, parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->go, NULL, parties) != 0) lm_die("pthread_barrier_init");
    if (pthread_barrier_init(&pool->done, NULL, parties) != 0) lm_die("pthread_barrier_init");

    /* Split in 64-byte cache-line units so remote slices never false-share. */
    size_t lines = elements / LINE_DOUBLES;
    size_t base_lines = lines / (size_t)nthreads;
    size_t rem_lines = lines % (size_t)nthreads;
    size_t offset = 0;

    for (int i = 0; i < nthreads; i++) {
        worker_t *w = &pool->workers[i];
        size_t slice = (base_lines + ((size_t)i < rem_lines ? 1U : 0U)) * LINE_DOUBLES;
        w->pool = pool;
        w->cpu = cpus[i];
        w->numa_node = node_of_cpu(topo, cpus[i]);
        w->elements = slice;
        w->base_idx = (uint64_t)offset;
        if (shared_a != NULL) {
            w->owns_memory = false;
            w->a = shared_a + offset;
            w->b = (shared_b != NULL) ? (shared_b + offset) : NULL;
            w->c = shared_c + offset;
        } else {
            w->owns_memory = true;
        }
        offset += slice;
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

static void emit_observed(uint64_t bytes_per_rep, uint64_t array_bytes, const char *kernel_str,
                          uint64_t threads_used, const char *numa_mode, uint64_t numa_nodes,
                          const char *exec_numa_node, const char *requested_mem_numa_node,
                          bool numa_bound) {
    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_event_u64(&e, "bytes_per_repetition", bytes_per_rep);
    lm_event_u64(&e, "array_bytes", array_bytes);
    lm_event_str(&e, "kernel_taken", kernel_str);
    lm_event_u64(&e, "threads_used", threads_used);
    lm_event_str(&e, "numa_mode", numa_mode);
    lm_event_u64(&e, "numa_nodes", numa_nodes);
    lm_event_str(&e, "exec_numa_node", exec_numa_node);
    lm_event_str(&e, "requested_mem_numa_node", requested_mem_numa_node);
    lm_event_bool(&e, "numa_bound", numa_bound);
    if (numa_bound) {
        lm_event_str(&e, "mem_numa_node", requested_mem_numa_node);
    }
    lm_event_emit(&e);
}

/* ---- main ---- */

int main(int argc, char **argv) {
    lm_start(argc, argv);

    uint64_t array_bytes = lm_param_u64("array_bytes", "8388608");
    const char *kernel_str = lm_param("kernel", "triad");
    const char *threads_str = lm_param("threads", "all");
    const char *numa_str = lm_param("numa", "local");

    if (array_bytes == 0 || array_bytes % LINE_BYTES != 0) {
        lm_usage("parameter array_bytes must be a positive multiple of 64, got %llu",
                 (unsigned long long)array_bytes);
    }

    stream_kernel_t kernel;
    if (strcmp(kernel_str, "triad") == 0) kernel = KERNEL_TRIAD;
    else if (strcmp(kernel_str, "copy") == 0) kernel = KERNEL_COPY;
    else lm_usage("parameter kernel must be \"triad\" or \"copy\", got \"%s\"", kernel_str);

    bool all_threads = strcmp(threads_str, "all") == 0;
    if (!all_threads && strcmp(threads_str, "1") != 0) {
        lm_usage("parameter threads must be \"1\" or \"all\", got \"%s\"", threads_str);
    }

    bool remote_numa = strcmp(numa_str, "remote") == 0;
    if (!remote_numa && strcmp(numa_str, "local") != 0) {
        lm_usage("parameter numa must be \"local\" or \"remote\", got \"%s\"", numa_str);
    }

    uint64_t traffic_factor = (kernel == KERNEL_TRIAD) ? 3ULL : 2ULL;
    if (array_bytes > UINT64_MAX / traffic_factor) {
        lm_usage("parameter array_bytes is too large: %llu", (unsigned long long)array_bytes);
    }
    uint64_t bytes_per_rep = array_bytes * traffic_factor;
    size_t elements = (size_t)(array_bytes / sizeof(double));
    size_t lines = elements / LINE_DOUBLES;

    int allowed_cpus[CPU_SETSIZE];
    int nallowed = lm_allowed_cpus(allowed_cpus, CPU_SETSIZE);
    if (nallowed <= 0) lm_die("no CPU is allowed to this process");

    numa_topo_t topo;
    discover_numa(allowed_cpus, nallowed, &topo);

    if (remote_numa && topo.count < 2) {
        lm_observe_u64("numa_nodes", (uint64_t)topo.count);
        lm_observe_str("numa_mode", "remote");
        lm_observe_u64("numa_remote_supported", 0);
        lm_observed();
        lm_usage("parameter numa=\"remote\" requires at least 2 NUMA nodes with allowed CPUs, found %d",
                 topo.count);
    }

    const int *exec_cpus = remote_numa ? topo.nodes[0].cpus : allowed_cpus;
    int nexec = remote_numa ? topo.nodes[0].ncpus : nallowed;
    int nthreads = all_threads ? nexec : 1;

    if ((size_t)nthreads > lines) {
        lm_usage("parameter array_bytes (%llu) is too small for %d threads (need at least 64 bytes per thread)",
                 (unsigned long long)array_bytes, nthreads);
    }

    char exec_node_buf[32];
    char mem_node_buf[32];

    if (remote_numa) {
        int exec_node = topo.nodes[0].id;
        int mem_node = topo.nodes[1].id;
        snprintf(exec_node_buf, sizeof(exec_node_buf), "%d", exec_node);
        snprintf(mem_node_buf, sizeof(mem_node_buf), "%d", mem_node);

        remote_alloc_t ralloc;
        memset(&ralloc, 0, sizeof(ralloc));
        ralloc.mem_cpu = topo.nodes[1].cpus[0];
        ralloc.mem_node = mem_node;
        ralloc.elements = elements;
        ralloc.kernel = kernel;

        pthread_t alloc_tid;
        if (pthread_create(&alloc_tid, NULL, remote_alloc_main, &ralloc) != 0) {
            lm_die("pthread_create remote allocator");
        }
        pthread_join(alloc_tid, NULL);

        if (!all_threads) {
            lm_pin_to_cpu(topo.nodes[0].cpus[0]);
            single_ctx_t ctx = { ralloc.a, ralloc.b, ralloc.c, elements, kernel };
            single_run(&ctx);
            if (!verify_slice(ralloc.a, elements, 0, kernel)) lm_die("STREAM result verification failed");

            emit_observed(bytes_per_rep, array_bytes, kernel_str, 1, "remote",
                          (uint64_t)topo.count, exec_node_buf, mem_node_buf, ralloc.numa_bound);

            lm_measure(single_run, &ctx);
        } else {
            pool_t pool;
            pool_init(&pool, elements, kernel, &topo, exec_cpus, nthreads, ralloc.a, ralloc.b, ralloc.c);
            pool_run(&pool);
            if (!verify_slice(ralloc.a, elements, 0, kernel)) lm_die("STREAM result verification failed");

            emit_observed(bytes_per_rep, array_bytes, kernel_str, (uint64_t)nthreads, "remote",
                          (uint64_t)topo.count, exec_node_buf, mem_node_buf, ralloc.numa_bound);

            lm_measure(pool_run, &pool);
            pool_destroy(&pool);
        }

        munmap_checked(ralloc.a, ralloc.map_bytes);
        munmap_checked(ralloc.b, ralloc.map_bytes);
        munmap_checked(ralloc.c, ralloc.map_bytes);
    } else if (!all_threads) {
        /* Local NUMA, single thread: pin to NUMA node 0's first allowed CPU
         * before binding and first-touching so pages stay strictly local. */
        lm_pin_to_cpu(topo.nodes[0].cpus[0]);
        snprintf(exec_node_buf, sizeof(exec_node_buf), "%d", topo.nodes[0].id);
        snprintf(mem_node_buf, sizeof(mem_node_buf), "%d", topo.nodes[0].id);

        size_t map_a = 0, map_b = 0, map_c = 0;
        double *a = mmap_doubles(elements, &map_a);
        double *b = (kernel == KERNEL_TRIAD) ? mmap_doubles(elements, &map_b) : NULL;
        double *c = mmap_doubles(elements, &map_c);
        bool numa_bound = bind_and_init_arrays(a, map_a, b, map_b, c, map_c,
                                               elements, 0, topo.nodes[0].id);

        single_ctx_t ctx = { a, b, c, elements, kernel };
        single_run(&ctx);
        if (!verify_slice(a, elements, 0, kernel)) lm_die("STREAM result verification failed");

        emit_observed(bytes_per_rep, array_bytes, kernel_str, 1, "local",
                      (uint64_t)topo.count, exec_node_buf, mem_node_buf, numa_bound);

        lm_measure(single_run, &ctx);

        munmap_checked(a, map_a);
        munmap_checked(b, map_b);
        munmap_checked(c, map_c);
    } else {
        /* Local NUMA, all threads: each pinned worker binds and first-touches
         * its own slice on its own NUMA node. */
        if (topo.count == 1) {
            snprintf(exec_node_buf, sizeof(exec_node_buf), "%d", topo.nodes[0].id);
            snprintf(mem_node_buf, sizeof(mem_node_buf), "%d", topo.nodes[0].id);
        } else {
            snprintf(exec_node_buf, sizeof(exec_node_buf), "all");
            snprintf(mem_node_buf, sizeof(mem_node_buf), "local");
        }

        pool_t pool;
        pool_init(&pool, elements, kernel, &topo, exec_cpus, nthreads, NULL, NULL, NULL);
        pool_run(&pool);
        bool all_bound = true;
        for (int i = 0; i < pool.nthreads; i++) {
            worker_t *w = &pool.workers[i];
            if (!w->numa_bound) all_bound = false;
            if (!verify_slice(w->a, w->elements, w->base_idx, kernel)) {
                lm_die("STREAM result verification failed on worker %d", i);
            }
        }

        emit_observed(bytes_per_rep, array_bytes, kernel_str, (uint64_t)nthreads, "local",
                      (uint64_t)topo.count, exec_node_buf, mem_node_buf, all_bound);

        lm_measure(pool_run, &pool);
        pool_destroy(&pool);
    }

    lm_finish();
    return 0;
}
