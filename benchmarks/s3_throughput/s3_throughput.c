/* s3_throughput: multi-connection concurrent HTTPS/HTTP GET streaming benchmark.
 *
 * Spawns `concurrency` worker threads (1..512), each maintaining a kept
 * TLS 1.2/1.3 (or plaintext HTTP) connection (reopening on server close,
 * fanning out across all DNS A records) and streaming GET bodies through a
 * fixed 64 KiB buffer per thread while verifying every 2xx body against the
 * deterministic mix64 Fixture pattern (lm_fixture.h) via incremental SHA-256
 * or hardware-accelerated CRC32C.
 *
 * Modes (all new parameters default to existing behavior):
 *   - Whole-object timed loop (`range_bytes == 0`, default): workers issue
 *     repeated GETs for `duration_ms` (warmup uses `warmup_ms`, defaulting to
 *     `duration_ms`), bounded by hard deadline `window_ms + timeout_ms`.
 *   - Parallel full-object Range GET (`range_bytes > 0`): each sample downloads
 *     the entire `object_bytes` (up to 16 GiB) once by pulling disjoint
 *     `Range: bytes=<start>-<end>` slices from an atomic cursor, verifying 206
 *     Partial Content, exact Content-Range, and per-slice fixture checksums,
 *     and emitting end-to-end wall-clock TTLB + tail-straggler drag metrics.
 *   - Key topology (`key_mode`): `single` (default), `single_prefix`
 *     (`<key>/%03llu`), or `spread_prefix` (`%02x/<key>` across 00..ff).
 *   - Checksum (`checksum`): `sha256` (default) or `crc32c` (SSE4.2 / ARMv8
 *     CRC32 hardware instructions with portable table fallback).
 *   - Scheme (`scheme`): `https` (default, AWS-LC TLS 1.2/1.3) or `http`
 *     (plaintext TCP with SigV4 authentication for measuring TLS overhead).
 */
#include "lm_s3_common.h"
#include "lm_hist.h"
#include "lm_progress.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if defined(__x86_64__)
#include <nmmintrin.h>
#elif defined(__aarch64__)
#include <sys/auxv.h>
#ifndef HWCAP_CRC32
#define HWCAP_CRC32 (1UL << 7)
#endif
#else
#error "s3_throughput requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-s3_throughput/1"
#define STREAM_BUF_BYTES 65536
#define MAX_CONCURRENCY 512
#define MAX_OBJECT_BYTES (16ULL << 30) /* 16 GiB */
#define MAX_RANGE_SLICES 65536
#define MAX_POOL_SIZE_SINGLE_PREFIX 4096
#define MAX_POOL_SIZE_SPREAD_PREFIX 256
#define MAX_DNS_ADDRS 32
#define MAX_SEC_BUCKETS 400
/* After the hard deadline, the worker's timer signals it this often until it stops. */
#define DEADLINE_REPEAT_MS 5
/* Exponential jittered backoff on HTTP 503 SlowDown (2 ms doubling to 50 ms). */
#define BACKOFF_INITIAL_US 2000ULL
#define BACKOFF_MAX_US 50000ULL
/* The most requests per sample whose progress points are written (transfer_progress). */
#define PROGRESS_TRACES 16

#ifndef sigev_notify_thread_id
#define sigev_notify_thread_id _sigev_un._tid
#endif

typedef enum {
    KEY_MODE_SINGLE = 0,
    KEY_MODE_SINGLE_PREFIX = 1,
    KEY_MODE_SPREAD_PREFIX = 2
} key_mode_t;

typedef enum {
    CHECKSUM_SHA256 = 0,
    CHECKSUM_CRC32C = 1
} checksum_mode_t;

typedef enum {
    SCHEME_HTTPS = 0,
    SCHEME_HTTP = 1
} scheme_mode_t;

static struct {
    uint64_t object_bytes;
    const char *key;
    unsigned concurrency;
    uint64_t duration_ms;
    uint64_t warmup_ms;
    bool warmup_ms_set;
    uint64_t timeout_ms;
    const char *ca_file;
    const char *resolv_conf;
    lm_s3_auth_mode auth;
    uint64_t range_bytes;
    key_mode_t key_mode;
    uint64_t key_pool_size;
    checksum_mode_t checksum;
    scheme_mode_t scheme;
} P;

static lm_s3_service S;
static char g_single_target[3 * 1024 + 32];
static char **g_pool_targets;
static size_t g_pool_count;
static _Atomic uint64_t g_key_seq;

static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static unsigned char g_fixture_sha256[32];
static uint32_t g_fixture_crc32c;
static uint64_t g_num_slices;
static uint32_t *g_slice_crc32c;
static unsigned char (*g_slice_sha256)[32];
static lm_lines g_out;

/* Atomic byte-progress tracking for Range GET p95 milestone (range_bytes > 0). */
static _Atomic uint64_t g_next_slice;
static _Atomic uint64_t g_range_rx_bytes;
static _Atomic uint64_t g_range_p95_ns;
static uint64_t g_range_p95_target;

/* Barrier-coordinated sample state (mutated by main between barriers). */
static pthread_barrier_t g_start_barrier;
static pthread_barrier_t g_end_barrier;
static pthread_mutex_t g_done_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_done_cond;
static unsigned g_workers_remaining;
static bool g_shutdown;
static bool g_sample_counted;
static uint64_t g_sample_start_ns;
static uint64_t g_sample_deadline_ns;      /* no new request starts after it (whole-object mode) */
static uint64_t g_sample_hard_deadline_ns; /* no response is read after it */
static _Atomic unsigned g_conn_seq;

/* One traced request: its progress and how it ended. The clocks are lm_now_ns(). */
typedef struct {
    uint64_t t0;
    uint64_t head;
    uint64_t t1;
    uint64_t bytes;
    unsigned status;
    const char *outcome;
    lm_progress progress;
} trace_t;

typedef struct {
    unsigned id;
    pthread_t thread;
    lm_s3_conn conn;
    unsigned conn_attempt;
    unsigned char buf[STREAM_BUF_BYTES];
    SHA256_CTX digest_acc;
    lm_hist lat;
    uint64_t rcvtimeo_ms;
    timer_t deadline_timer;
    int last_read_errno;
    uint64_t backoff_rng;
    uint64_t backoff_us;

    /* Live wire-byte counter polled once per second by main thread for per_second_bps. */
    _Atomic uint64_t live_bytes;
    uint64_t live_bytes_local;

    /* Unique IPv4 addresses connected to by this worker across the Run. */
    uint32_t seen_ips[MAX_DNS_ADDRS];
    unsigned seen_ip_count;

    /* Per-sample counters (written by worker during sample, read by main after end_barrier). */
    uint64_t sample_bytes;
    uint64_t sample_ok;
    uint64_t sample_failed;
    uint64_t sample_cut;
    uint64_t sample_stale_retries;
    uint64_t sample_mismatch;
    uint64_t sample_conns_opened;
    uint64_t sample_slowest_range_ns;
    unsigned sample_statuses[1000];
    unsigned sample_failures[LM_S3_F_COUNT];

    /* Traced requests of the current sample. */
    unsigned trace_quota;
    unsigned traces;
    trace_t trace[PROGRESS_TRACES];
    lm_progress untraced;
} worker_t;

/* ---- Castagnoli CRC32C (hardware SSE4.2 / ARMv8 + portable fallback + combine) ---- */

static uint32_t g_crc32c_table[256];
static bool g_crc32c_hw;

static void crc32c_init_table(void) {
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) c = (c & 1U) ? (0x82f63b78U ^ (c >> 1)) : (c >> 1);
        g_crc32c_table[i] = c;
    }
}

static uint32_t crc32c_sw(uint32_t crc, const unsigned char *buf, size_t len) {
    uint32_t c = ~crc;
    for (size_t i = 0; i < len; i++) {
        c = g_crc32c_table[(c ^ buf[i]) & 0xffU] ^ (c >> 8);
    }
    return ~c;
}

#if defined(__x86_64__)
__attribute__((target("sse4.2")))
static uint32_t crc32c_hw_impl(uint32_t crc, const unsigned char *buf, size_t len) {
    uint64_t c = (uint64_t)(~crc);
    size_t i = 0;
    while (i + 8 <= len) {
        uint64_t v;
        memcpy(&v, buf + i, 8);
        c = _mm_crc32_u64(c, v);
        i += 8;
    }
    uint32_t c32 = (uint32_t)c;
    while (i < len) {
        c32 = _mm_crc32_u8(c32, buf[i]);
        i++;
    }
    return ~c32;
}
#elif defined(__aarch64__)
__attribute__((target("+crc")))
static uint32_t crc32c_hw_impl(uint32_t crc, const unsigned char *buf, size_t len) {
    uint32_t c = ~crc;
    size_t i = 0;
    while (i + 8 <= len) {
        uint64_t v;
        memcpy(&v, buf + i, 8);
        __asm__("crc32cx %w0, %w0, %x1" : "+r"(c) : "r"(v));
        i += 8;
    }
    while (i < len) {
        uint8_t b = buf[i];
        __asm__("crc32cb %w0, %w0, %w1" : "+r"(c) : "r"(b));
        i++;
    }
    return ~c;
}
#endif

static inline uint32_t crc32c_update(uint32_t crc, const unsigned char *buf, size_t len) {
    if (g_crc32c_hw) return crc32c_hw_impl(crc, buf, len);
    return crc32c_sw(crc, buf, len);
}

/* GF(2) matrix multiply & squaring for combining Castagnoli CRC32C values. */
static uint32_t gf2_matrix_times(const uint32_t *mat, uint32_t vec) {
    uint32_t sum = 0;
    while (vec) {
        if (vec & 1U) sum ^= *mat;
        vec >>= 1;
        mat++;
    }
    return sum;
}

static void gf2_matrix_square(uint32_t *square, const uint32_t *mat) {
    for (int n = 0; n < 32; n++) square[n] = gf2_matrix_times(mat, mat[n]);
}

static uint32_t crc32c_combine(uint32_t crc1, uint32_t crc2, uint64_t len2) {
    if (len2 == 0) return crc1;
    uint32_t odd[32], even[32];
    odd[0] = 0x82f63b78U; /* Castagnoli reflected polynomial */
    uint32_t row = 1;
    for (int n = 1; n < 32; n++) {
        odd[n] = row;
        row <<= 1;
    }
    gf2_matrix_square(even, odd);
    gf2_matrix_square(odd, even);
    do {
        gf2_matrix_square(even, odd);
        if (len2 & 1ULL) crc1 = gf2_matrix_times(even, crc1);
        len2 >>= 1;
        if (len2 == 0) break;
        gf2_matrix_square(odd, even);
        if (len2 & 1ULL) crc1 = gf2_matrix_times(odd, crc1);
        len2 >>= 1;
    } while (len2 != 0);
    return crc1 ^ crc2;
}

static void crc32c_init(void) {
    crc32c_init_table();
#if defined(__x86_64__)
    g_crc32c_hw = __builtin_cpu_supports("sse4.2") != 0;
#elif defined(__aarch64__)
    g_crc32c_hw = (getauxval(AT_HWCAP) & HWCAP_CRC32) != 0;
#endif
    static const unsigned char tv[9] = "123456789";
    uint32_t sw = crc32c_sw(0, tv, 9);
    uint32_t hw = crc32c_update(0, tv, 9);
    if (sw != 0xe3069283U || hw != 0xe3069283U) {
        lm_die("CRC32C self-check failed: sw=0x%08x hw=0x%08x", sw, hw);
    }
}

/* Computes CRC32C of the deterministic Fixture bytes in [offset, offset + len). */
static uint32_t fixture_range_crc32c(uint64_t offset, uint64_t len) {
    uint32_t crc = 0;
    unsigned char chunk[65536];
    uint64_t pos = offset;
    uint64_t end = offset + len;
    while (pos < end) {
        uint64_t rem = end - pos;
        size_t take = rem < sizeof(chunk) ? (size_t)rem : sizeof(chunk);
        size_t out = 0;
        while (out < take) {
            uint64_t word_off = (pos + out) & ~7ULL;
            unsigned byte_in_word = (unsigned)((pos + out) & 7ULL);
            uint64_t word = lm_fixture_word(word_off);
            unsigned char le[8];
            for (int k = 0; k < 8; k++) le[k] = (unsigned char)(word >> (8 * k));
            size_t avail = 8 - byte_in_word;
            size_t copy = (take - out) < avail ? (take - out) : avail;
            memcpy(chunk + out, le + byte_in_word, copy);
            out += copy;
        }
        crc = crc32c_update(crc, chunk, take);
        pos += take;
    }
    return crc;
}

/* Computes SHA-256 of the deterministic Fixture bytes in [offset, offset + len). */
static void fixture_range_sha256(uint64_t offset, uint64_t len, unsigned char out_digest[32]) {
    SHA256_CTX ctx;
    SHA256_Init(&ctx);
    unsigned char chunk[65536];
    uint64_t pos = offset;
    uint64_t end = offset + len;
    while (pos < end) {
        uint64_t rem = end - pos;
        size_t take = rem < sizeof(chunk) ? (size_t)rem : sizeof(chunk);
        size_t out = 0;
        while (out < take) {
            uint64_t word_off = (pos + out) & ~7ULL;
            unsigned byte_in_word = (unsigned)((pos + out) & 7ULL);
            uint64_t word = lm_fixture_word(word_off);
            unsigned char le[8];
            for (int k = 0; k < 8; k++) le[k] = (unsigned char)(word >> (8 * k));
            size_t avail = 8 - byte_in_word;
            size_t copy = (take - out) < avail ? (take - out) : avail;
            memcpy(chunk + out, le + byte_in_word, copy);
            out += copy;
        }
        SHA256_Update(&ctx, chunk, take);
        pos += take;
    }
    SHA256_Final(out_digest, &ctx);
}

/* Parallel fixture expected-checksum precomputation for large objects / range slices. */
typedef struct {
    unsigned id;
    unsigned threads;
    uint64_t chunk_len;
    uint32_t part_crc;
} precompute_task_t;

static void *precompute_slices_worker(void *arg) {
    precompute_task_t *t = (precompute_task_t *)arg;
    for (uint64_t idx = t->id; idx < g_num_slices; idx += t->threads) {
        uint64_t start = idx * P.range_bytes;
        uint64_t len = (P.object_bytes - start) < P.range_bytes ? (P.object_bytes - start) : P.range_bytes;
        if (P.checksum == CHECKSUM_CRC32C) {
            g_slice_crc32c[idx] = fixture_range_crc32c(start, len);
        } else {
            fixture_range_sha256(start, len, g_slice_sha256[idx]);
        }
    }
    return NULL;
}

static void *precompute_whole_crc_worker(void *arg) {
    precompute_task_t *t = (precompute_task_t *)arg;
    uint64_t start = (uint64_t)t->id * t->chunk_len;
    if (start >= P.object_bytes) {
        t->part_crc = 0;
        return NULL;
    }
    uint64_t len = (P.object_bytes - start) < t->chunk_len ? (P.object_bytes - start) : t->chunk_len;
    t->part_crc = fixture_range_crc32c(start, len);
    return NULL;
}

static unsigned precompute_thread_count(void) {
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    unsigned procs = n > 0 ? (unsigned)n : 1;
    if (procs > 16) procs = 16;
    return procs;
}

static void precompute_expected_checksums(void) {
    if (P.range_bytes > 0) {
        if (P.checksum == CHECKSUM_CRC32C) {
            g_slice_crc32c = calloc(g_num_slices, sizeof(uint32_t));
            if (g_slice_crc32c == NULL) lm_die("cannot allocate slice crc32c table");
        } else {
            g_slice_sha256 = calloc(g_num_slices, 32);
            if (g_slice_sha256 == NULL) lm_die("cannot allocate slice sha256 table");
        }
        unsigned nthreads = P.object_bytes >= (32ULL << 20) ? precompute_thread_count() : 1;
        if (nthreads > g_num_slices) nthreads = (unsigned)g_num_slices;
        if (nthreads <= 1) {
            precompute_task_t task = { .id = 0, .threads = 1 };
            precompute_slices_worker(&task);
        } else {
            pthread_t th[16];
            precompute_task_t tasks[16];
            for (unsigned i = 0; i < nthreads; i++) {
                tasks[i].id = i;
                tasks[i].threads = nthreads;
                if (pthread_create(&th[i], NULL, precompute_slices_worker, &tasks[i]) != 0) lm_die("pthread_create precompute failed");
            }
            for (unsigned i = 0; i < nthreads; i++) pthread_join(th[i], NULL);
        }
        if (P.checksum == CHECKSUM_CRC32C) {
            uint32_t combined = 0;
            for (uint64_t idx = 0; idx < g_num_slices; idx++) {
                uint64_t start = idx * P.range_bytes;
                uint64_t len = (P.object_bytes - start) < P.range_bytes ? (P.object_bytes - start) : P.range_bytes;
                combined = idx == 0 ? g_slice_crc32c[idx] : crc32c_combine(combined, g_slice_crc32c[idx], len);
            }
            g_fixture_crc32c = combined;
        }
    } else if (P.checksum == CHECKSUM_CRC32C) {
        unsigned nthreads = P.object_bytes >= (32ULL << 20) ? precompute_thread_count() : 1;
        if (nthreads <= 1) {
            g_fixture_crc32c = fixture_range_crc32c(0, P.object_bytes);
        } else {
            uint64_t chunk = ((P.object_bytes + nthreads - 1) / nthreads + 7ULL) & ~7ULL;
            pthread_t th[16];
            precompute_task_t tasks[16];
            for (unsigned i = 0; i < nthreads; i++) {
                tasks[i].id = i;
                tasks[i].threads = nthreads;
                tasks[i].chunk_len = chunk;
                tasks[i].part_crc = 0;
                if (pthread_create(&th[i], NULL, precompute_whole_crc_worker, &tasks[i]) != 0) lm_die("pthread_create precompute failed");
            }
            for (unsigned i = 0; i < nthreads; i++) pthread_join(th[i], NULL);
            uint32_t combined = 0;
            for (unsigned i = 0; i < nthreads; i++) {
                uint64_t start = (uint64_t)i * chunk;
                if (start >= P.object_bytes) break;
                uint64_t len = (P.object_bytes - start) < chunk ? (P.object_bytes - start) : chunk;
                combined = i == 0 ? tasks[i].part_crc : crc32c_combine(combined, tasks[i].part_crc, len);
            }
            g_fixture_crc32c = combined;
        }
    } else {
        lm_s3_fixture_sha256(P.object_bytes, g_fixture_sha256);
    }
}

/* ---- parameter & service parsing ---- */

static const char *env_required_local(const char *name) {
    const char *value = getenv(name);
    if (value == NULL || value[0] == '\0') lm_usage("%s is not set", name);
    return value;
}

static void read_service_for_scheme(void) {
    if (P.scheme == SCHEME_HTTPS) {
        lm_s3_read_service(&S, P.auth);
        return;
    }
    /* Plaintext HTTP mode: accept http:// or https:// in LM_SERVICE_ENDPOINT
     * (AWS s3_fixtures always delivers https://<bucket>.s3.<region>.amazonaws.com).
     * When no explicit port is present, connect on port 80. */
    memset(&S, 0, sizeof(S));
    const char *endpoint = env_required_local("LM_SERVICE_ENDPOINT");
    const char *host = NULL;
    if (strncmp(endpoint, "http://", 7) == 0) host = endpoint + 7;
    else if (strncmp(endpoint, "https://", 8) == 0) host = endpoint + 8;
    else lm_usage("LM_SERVICE_ENDPOINT must start with http:// or https:// when scheme=http");

    const char *end = host;
    while (*end && *end != ':' && *end != '/') end++;
    size_t host_len = (size_t)(end - host);
    if (host_len == 0 || host_len >= sizeof(S.host)) lm_usage("LM_SERVICE_ENDPOINT has no host, or one longer than 253 bytes");
    for (const char *p = host; p < end; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '.')) lm_usage("LM_SERVICE_ENDPOINT's host must be a DNS name");
    }
    memcpy(S.host, host, host_len);
    S.host[host_len] = '\0';
    S.port = 80;
    if (*end == ':') {
        char *after = NULL;
        unsigned long port = strtoul(end + 1, &after, 10);
        if (after == end + 1 || port == 0 || port > 65535) lm_usage("LM_SERVICE_ENDPOINT has a bad port");
        S.port = (uint16_t)port;
        end = after;
    }
    if (*end == '/' && end[1] == '\0') end++;
    if (*end != '\0') lm_usage("LM_SERVICE_ENDPOINT must be http[s]://<host>[:<port>], with no path");
    if (S.port == 80) snprintf(S.host_header, sizeof(S.host_header), "%s", S.host);
    else snprintf(S.host_header, sizeof(S.host_header), "%s:%u", S.host, S.port);

    if (P.auth == LM_S3_AUTH_NONE) return;
    S.region = env_required_local("LM_SERVICE_REGION");
    for (const char *p = S.region; *p; p++) {
        if (!(islower((unsigned char)*p) || isdigit((unsigned char)*p) || *p == '-')) {
            lm_usage("LM_SERVICE_REGION must be a Region code such as us-east-2");
        }
    }
    S.key_id = env_required_local("LM_SERVICE_AWS_ACCESS_KEY_ID");
    S.secret = env_required_local("LM_SERVICE_AWS_SECRET_ACCESS_KEY");
    S.token = getenv("LM_SERVICE_AWS_SESSION_TOKEN");
    if (S.token != NULL && S.token[0] == '\0') S.token = NULL;
    size_t id_len = strlen(S.key_id);
    bool id_ok = id_len >= 16 && id_len <= 128;
    for (const char *p = S.key_id; *p; p++) id_ok = id_ok && (isupper((unsigned char)*p) || isdigit((unsigned char)*p));
    if (!id_ok) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID is not an access key ID (16 to 128 capital letters and digits)");
    if (strlen(S.secret) < 16) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY is shorter than any secret key (16 characters)");
    if (S.token != NULL && strlen(S.token) < 16) lm_usage("LM_SERVICE_AWS_SESSION_TOKEN is shorter than any session token (16 characters)");
    for (const char *p = S.secret; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY holds a character no secret key holds");
    }
    for (const char *p = S.token ? S.token : ""; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SESSION_TOKEN holds a character no session token holds");
    }
    if (!lm_secret_add(LM_S3_SECRET_KEY_ID, S.key_id, id_len)) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID could be mistaken for the stream's own text");
    if (!lm_secret_add(LM_S3_SECRET_KEY, S.secret, strlen(S.secret))) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY could be mistaken for the stream's own text");
    if (S.token != NULL && !lm_secret_add(LM_S3_SECRET_TOKEN, S.token, strlen(S.token))) {
        lm_usage("LM_SERVICE_AWS_SESSION_TOKEN could be mistaken for the stream's own text");
    }
}

static void build_key_targets(void) {
    if (P.key_mode == KEY_MODE_SINGLE) {
        lm_s3_encode_key_target(P.key, 0, 0, g_single_target, sizeof(g_single_target));
        return;
    }
    g_pool_count = (size_t)P.key_pool_size;
    g_pool_targets = calloc(g_pool_count, sizeof(char *));
    if (g_pool_targets == NULL) lm_die("cannot allocate key pool targets");
    char raw[1100];
    char encoded[3 * 1024 + 32];
    for (size_t i = 0; i < g_pool_count; i++) {
        int n;
        if (P.key_mode == KEY_MODE_SPREAD_PREFIX) {
            n = snprintf(raw, sizeof(raw), "%02x/%s", (unsigned)i, P.key);
        } else {
            n = snprintf(raw, sizeof(raw), "%s/%03zu", P.key, i);
        }
        if (n < 0 || (size_t)n >= sizeof(raw)) lm_die("pooled key is too long");
        if (lm_sigv4_encode_path(raw, encoded + 1, sizeof(encoded) - 1) == 0) {
            lm_die("encoded key target is too long");
        }
        encoded[0] = '/';
        g_pool_targets[i] = strdup(encoded);
        if (g_pool_targets[i] == NULL) lm_die("out of memory");
    }
}

static const char *pick_target(void) {
    if (P.key_mode == KEY_MODE_SINGLE) return g_single_target;
    uint64_t seq = atomic_fetch_add_explicit(&g_key_seq, 1, memory_order_relaxed);
    return g_pool_targets[seq % g_pool_count];
}

static const char *optional_str_param(const char *env_name, const char *def) {
    const char *v = getenv(env_name);
    return (v == NULL || v[0] == '\0') ? def : v;
}

static void read_params(void) {
    P.object_bytes = lm_param_u64("object_bytes", "65536");
    if (P.object_bytes == 0 || P.object_bytes > MAX_OBJECT_BYTES) {
        lm_usage("parameter object_bytes must be 1 to %" PRIu64, (uint64_t)MAX_OBJECT_BYTES);
    }
    P.key = lm_param("key", "http_get/v1/65536");
    if (P.key[0] == '\0' || P.key[0] == '/' || strlen(P.key) > 1024) {
        lm_usage("parameter key must be an object key of 1 to 1024 bytes, not starting with /");
    }
    uint64_t conc = lm_param_u64("concurrency", "2");
    if (conc == 0 || conc > MAX_CONCURRENCY) {
        lm_usage("parameter concurrency must be 1 to %d, got %" PRIu64, MAX_CONCURRENCY, conc);
    }
    P.concurrency = (unsigned)conc;
    P.duration_ms = lm_param_u64("duration_ms", "200");
    if (P.duration_ms < 10 || P.duration_ms > 600000) {
        lm_usage("parameter duration_ms must be 10 to 600000");
    }
    if (lm_quick() && P.duration_ms > 200) P.duration_ms = 200;

    bool warmup_set = false;
    uint64_t warmup_val = lm_s3_optional_u64_param("warmup_ms", 600000, &warmup_set);
    if (warmup_set) {
        if (warmup_val < 10) lm_usage("parameter warmup_ms must be 10 to 600000");
        P.warmup_ms = lm_quick() && warmup_val > 200 ? 200 : warmup_val;
        P.warmup_ms_set = true;
    } else {
        P.warmup_ms = P.duration_ms;
        P.warmup_ms_set = false;
    }

    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms == 0 || P.timeout_ms > 600000) {
        lm_usage("parameter timeout_ms must be 1 to 600000");
    }
    const char *sc = optional_str_param("LM_PARAM_SCHEME", "https");
    if (strcmp(sc, "https") == 0) P.scheme = SCHEME_HTTPS;
    else if (strcmp(sc, "http") == 0) P.scheme = SCHEME_HTTP;
    else lm_usage("parameter scheme must be https or http, got \"%s\"", sc);

    P.ca_file = P.scheme == SCHEME_HTTP
        ? optional_str_param("LM_PARAM_CA_FILE", "/etc/pki/tls/certs/ca-bundle.crt")
        : lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
    P.auth = lm_s3_parse_auth(lm_param("auth", "sigv4"));

    bool range_set = false;
    P.range_bytes = lm_s3_optional_u64_param("range_bytes", MAX_OBJECT_BYTES, &range_set);
    if (P.range_bytes > 0) {
        if (P.range_bytes > P.object_bytes) {
            lm_usage("parameter range_bytes (%" PRIu64 ") cannot exceed object_bytes (%" PRIu64 ")", P.range_bytes, P.object_bytes);
        }
        g_num_slices = (P.object_bytes + P.range_bytes - 1) / P.range_bytes;
        if (g_num_slices == 0 || g_num_slices > MAX_RANGE_SLICES) {
            lm_usage("object_bytes / range_bytes produces %" PRIu64 " slices (max %d)", g_num_slices, MAX_RANGE_SLICES);
        }
    }

    const char *km = optional_str_param("LM_PARAM_KEY_MODE", "single");
    if (strcmp(km, "single") == 0) P.key_mode = KEY_MODE_SINGLE;
    else if (strcmp(km, "single_prefix") == 0) P.key_mode = KEY_MODE_SINGLE_PREFIX;
    else if (strcmp(km, "spread_prefix") == 0) P.key_mode = KEY_MODE_SPREAD_PREFIX;
    else lm_usage("parameter key_mode must be single, single_prefix, or spread_prefix, got \"%s\"", km);

    bool pool_set = false;
    uint64_t pool = lm_s3_optional_u64_param("key_pool_size", MAX_POOL_SIZE_SINGLE_PREFIX, &pool_set);
    if (P.key_mode == KEY_MODE_SINGLE) {
        if (pool_set && pool > 0) lm_usage("parameter key_pool_size requires key_mode=single_prefix or spread_prefix");
        P.key_pool_size = 0;
    } else if (P.key_mode == KEY_MODE_SPREAD_PREFIX) {
        P.key_pool_size = pool_set ? pool : 256;
        if (P.key_pool_size == 0 || P.key_pool_size > MAX_POOL_SIZE_SPREAD_PREFIX) {
            lm_usage("parameter key_pool_size for spread_prefix must be 1 to %d", MAX_POOL_SIZE_SPREAD_PREFIX);
        }
    } else {
        P.key_pool_size = pool_set ? pool : 256;
        if (P.key_pool_size == 0 || P.key_pool_size > MAX_POOL_SIZE_SINGLE_PREFIX) {
            lm_usage("parameter key_pool_size for single_prefix must be 1 to %d", MAX_POOL_SIZE_SINGLE_PREFIX);
        }
    }

    const char *cs = optional_str_param("LM_PARAM_CHECKSUM", "sha256");
    if (strcmp(cs, "sha256") == 0) P.checksum = CHECKSUM_SHA256;
    else if (strcmp(cs, "crc32c") == 0) P.checksum = CHECKSUM_CRC32C;
    else lm_usage("parameter checksum must be sha256 or crc32c, got \"%s\"", cs);

    build_key_targets();
}

static void ensure_nofile_limit(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) != 0) lm_die("getrlimit(RLIMIT_NOFILE): %s", strerror(errno));
    rlim_t need = (rlim_t)P.concurrency + 256;
    if (need < 1024) need = 1024;
    if (rl.rlim_cur < need) {
        rl.rlim_cur = need <= rl.rlim_max ? need : rl.rlim_max;
        if (setrlimit(RLIMIT_NOFILE, &rl) != 0) {
            lm_die("setrlimit(RLIMIT_NOFILE, %lu): %s", (unsigned long)rl.rlim_cur, strerror(errno));
        }
    }
    if (rl.rlim_cur < (rlim_t)P.concurrency + 32) {
        lm_die("RLIMIT_NOFILE (%lu) is too low for concurrency %u", (unsigned long)rl.rlim_cur, P.concurrency);
    }
}

static unsigned counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) return lm_quick() ? 2 : 3;
    return (unsigned)strtoul(text, NULL, 10);
}

/* ---- thread-safe request builder (no global mutable state) ---- */

static size_t build_get_request(const char *target, bool has_range, uint64_t range_start, uint64_t range_end, char *out, size_t cap) {
    char range_val[64];
    if (has_range) snprintf(range_val, sizeof(range_val), "bytes=%" PRIu64 "-%" PRIu64, range_start, range_end);

    int n;
    if (P.auth == LM_S3_AUTH_NONE) {
        if (has_range) {
            n = snprintf(out, cap,
                         "GET %s HTTP/1.1\r\nHost: %s\r\nRange: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n\r\n",
                         target, S.host_header, range_val);
        } else {
            n = snprintf(out, cap,
                         "GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n\r\n",
                         target, S.host_header);
        }
        if (n < 0 || (size_t)n >= cap) lm_die("request too long");
        return (size_t)n;
    }

    struct timespec wall;
    clock_gettime(CLOCK_REALTIME, &wall);
    struct tm utc;
    gmtime_r(&wall.tv_sec, &utc);
    char amz_date[17];
    strftime(amz_date, sizeof(amz_date), "%Y%m%dT%H%M%SZ", &utc);

    const char *service = lm_s3_auth_service(P.auth);
    const char *token_hdr = lm_s3_auth_token_header(P.auth);
    /* Strictly alphabetical order by lowercase header name for SigV4. */
    lm_sigv4_header headers[6];
    size_t hcount = 0;
    headers[hcount++] = (lm_sigv4_header){ "host", S.host_header };
    if (has_range) headers[hcount++] = (lm_sigv4_header){ "range", range_val };
    headers[hcount++] = (lm_sigv4_header){ "x-amz-checksum-mode", "ENABLED" };
    headers[hcount++] = (lm_sigv4_header){ "x-amz-content-sha256", LM_S3_EMPTY_SHA256 };
    headers[hcount++] = (lm_sigv4_header){ "x-amz-date", amz_date };
    if (S.token != NULL) headers[hcount++] = (lm_sigv4_header){ token_hdr, S.token };

    lm_sigv4_request sr = {
        .method = "GET",
        .canonical_uri = target,
        .canonical_query = "",
        .headers = headers,
        .header_count = hcount,
        .payload_sha256 = LM_S3_EMPTY_SHA256,
        .amz_date = amz_date,
        .region = S.region,
        .service = service,
        .access_key_id = S.key_id,
        .secret_access_key = S.secret,
    };
    lm_sigv4_result signed_;
    const char *why = lm_sigv4_sign(&sr, &signed_);
    if (why != NULL) lm_die("cannot sign request: %s", why);

    n = snprintf(out, cap,
                 "GET %s HTTP/1.1\r\nHost: %s\r\n%s%s%sUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n"
                 "x-amz-content-sha256: " LM_S3_EMPTY_SHA256 "\r\nx-amz-date: %s\r\n%s%s%s%sAuthorization: %s\r\n\r\n",
                 target, S.host_header,
                 has_range ? "Range: " : "", has_range ? range_val : "", has_range ? "\r\n" : "",
                 amz_date,
                 S.token ? token_hdr : "", S.token ? ": " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                 signed_.authorization);
    OPENSSL_cleanse(&signed_, sizeof(signed_));
    if (n < 0 || (size_t)n >= cap) lm_die("request too long");
    return (size_t)n;
}

/* ---- body verification accumulator (SHA-256 or CRC32C) ---- */

typedef struct {
    checksum_mode_t mode;
    bool active;
    SHA256_CTX sha;
    uint32_t crc;
} body_hash_t;

static inline void body_hash_init(body_hash_t *h, bool active) {
    h->mode = P.checksum;
    h->active = active;
    h->crc = 0;
    if (active && h->mode == CHECKSUM_SHA256) SHA256_Init(&h->sha);
}

static inline void body_hash_update(body_hash_t *h, const unsigned char *data, size_t len) {
    if (!h->active || len == 0) return;
    if (h->mode == CHECKSUM_CRC32C) h->crc = crc32c_update(h->crc, data, len);
    else SHA256_Update(&h->sha, data, len);
}

/* ---- streaming chunked decoder (fixed memory, incremental checksum) ---- */

typedef struct {
    int state; /* 0=size, 1=data, 2=data_crlf, 3=trailer, 4=done, -1=error */
    uint64_t left;
    unsigned char line[1024];
    size_t line_len;
    body_hash_t *hash;
    uint64_t body_len;
} stream_chunked;

static int hex_digit(unsigned char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static bool chunked_line_byte(stream_chunked *sc, unsigned char c) {
    if (sc->line_len > 0 && sc->line[sc->line_len - 1] == '\r') {
        if (c != '\n') {
            sc->state = -1;
            return false;
        }
        sc->line_len--;
        return true;
    }
    if (c == '\n' || sc->line_len == sizeof(sc->line)) {
        sc->state = -1;
        return false;
    }
    sc->line[sc->line_len++] = c;
    return false;
}

static size_t stream_chunked_feed(stream_chunked *sc, const unsigned char *data, size_t len) {
    size_t used = 0;
    while (used < len && sc->state >= 0 && sc->state < 4) {
        if (sc->state == 1) {
            size_t take = len - used;
            if (take > sc->left) take = (size_t)sc->left;
            body_hash_update(sc->hash, data + used, take);
            sc->body_len += take;
            sc->left -= take;
            used += take;
            if (sc->left == 0) {
                sc->state = 2;
                sc->line_len = 0;
            }
            continue;
        }
        unsigned char c = data[used++];
        if (!chunked_line_byte(sc, c)) continue;
        size_t n = sc->line_len;
        sc->line_len = 0;
        if (sc->state == 0) {
            size_t i = 0;
            uint64_t sz = 0;
            while (i < n) {
                int d = hex_digit(sc->line[i]);
                if (d < 0) break;
                if (sz > (UINT64_C(1) << 56)) {
                    sc->state = -1;
                    return used;
                }
                sz = sz * 16 + (uint64_t)d;
                i++;
            }
            if (i == 0) {
                sc->state = -1;
                return used;
            }
            if (sz == 0) sc->state = 3;
            else {
                sc->left = sz;
                sc->state = 1;
            }
        } else if (sc->state == 2) {
            if (n != 0) {
                sc->state = -1;
                return used;
            }
            sc->state = 0;
        } else if (sc->state == 3) {
            if (n == 0) sc->state = 4;
        }
    }
    return used;
}

/* ---- Content-Range strict parser ---- */

static bool parse_u64_span(const char *s, const char *end, uint64_t *out) {
    if (s >= end) return false;
    uint64_t v = 0;
    for (const char *p = s; p < end; p++) {
        if (*p < '0' || *p > '9') return false;
        uint64_t d = (uint64_t)(*p - '0');
        if (v > (UINT64_MAX - d) / 10) return false;
        v = v * 10 + d;
    }
    *out = v;
    return true;
}

/* Strictly parses "bytes <start>-<end>/<total>". */
static bool parse_content_range(const unsigned char *val, size_t len, uint64_t *start, uint64_t *end, uint64_t *total) {
    if (val == NULL || len < 10) return false;
    const char *s = (const char *)val;
    const char *e = s + len;
    if (strncasecmp(s, "bytes ", 6) != 0) return false;
    s += 6;
    while (s < e && *s == ' ') s++;
    const char *dash = memchr(s, '-', (size_t)(e - s));
    if (dash == NULL) return false;
    const char *slash = memchr(dash + 1, '/', (size_t)(e - (dash + 1)));
    if (slash == NULL) return false;
    return parse_u64_span(s, dash, start) &&
           parse_u64_span(dash + 1, slash, end) &&
           parse_u64_span(slash + 1, e, total);
}

/* ---- worker connection & DNS multi-VIP fan-out ---- */

static void worker_record_ip(worker_t *w, uint32_t addr) {
    for (unsigned i = 0; i < w->seen_ip_count; i++) {
        if (w->seen_ips[i] == addr) return;
    }
    if (w->seen_ip_count < MAX_DNS_ADDRS) w->seen_ips[w->seen_ip_count++] = addr;
}

static void worker_close_conn(worker_t *w, bool notify) {
    if (!w->conn.open) return;
    if (notify && w->conn.tls != NULL) lm_tls_shutdown(w->conn.tls);
    close(w->conn.fd);
    w->conn.fd = -1;
    if (w->conn.tls != NULL) {
        lm_tls_free(w->conn.tls);
        w->conn.tls = NULL;
    }
    w->conn.open = false;
}

static void set_sndtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_SNDTIMEO: %s", strerror(errno));
}

static void set_rcvtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_RCVTIMEO: %s", strerror(errno));
    w->rcvtimeo_ms = ms;
}

/* The time left before the sample's hard deadline, in whole milliseconds
 * rounded up, at most timeout_ms; 0 once it has passed. */
static uint64_t ms_before_hard_deadline(void) {
    uint64_t now = lm_s3_monotonic_ns();
    if (now >= g_sample_hard_deadline_ns) return 0;
    uint64_t left_ms = (g_sample_hard_deadline_ns - now + 999999) / 1000000;
    return left_ms < P.timeout_ms ? left_ms : P.timeout_ms;
}

/* Collects all distinct A records owned by the reply's canonical name. */
static unsigned extract_dns_addrs(const uint8_t *msg, size_t len, const lm_dns_reply *reply, uint32_t out[MAX_DNS_ADDRS]) {
    char canonical[LM_DNS_NAME_MAX];
    lm_dns_name_text(msg, len, reply->canonical_at, canonical);
    unsigned count = 0;
    for (unsigned i = 0; i < reply->answers && count < MAX_DNS_ADDRS; i++) {
        const lm_dns_record *rec = &reply->answer[i];
        if (rec->type != LM_DNS_TYPE_A || rec->class_ != 1 || rec->rdlength != 4) continue;
        if (!lm_dns_name_is(msg, len, rec->owner_at, canonical)) continue;
        bool dup = false;
        for (unsigned k = 0; k < count; k++) {
            if (out[k] == rec->a) {
                dup = true;
                break;
            }
        }
        if (!dup) out[count++] = rec->a;
    }
    if (count == 0 && reply->has_address) out[count++] = reply->address;
    return count;
}

/* Resolves DNS (spreading across all A records per worker & reconnect), opens
 * TCP (falling back across remaining A records on ECONNREFUSED/UNREACHABLE),
 * and runs TLS handshake when scheme == https. */
static bool worker_open_conn(worker_t *w, int *out_fail_kind, bool in_sample) {
    uint64_t timeout_ms = in_sample ? ms_before_hard_deadline() : P.timeout_ms;
    if (timeout_ms == 0) {
        if (out_fail_kind != NULL) *out_fail_kind = LM_S3_F_TIMEOUT;
        return false;
    }

    lm_s3_dns_query q;
    lm_s3_dns_prepare(&q, &g_resolver, g_resolver_text, S.host, timeout_ms);
    ssize_t sent = send(q.fd, q.query, q.query_len, 0);
    if (sent != (ssize_t)q.query_len) {
        int saved = errno;
        close(q.fd);
        if (out_fail_kind != NULL) *out_fail_kind = lm_s3_failure_of_errno(saved);
        return false;
    }
    uint8_t dns_buf[LM_S3_DNS_BUFFER];
    ssize_t got = recv(q.fd, dns_buf, sizeof(dns_buf), MSG_TRUNC);
    if (got < 0) {
        int saved = errno;
        close(q.fd);
        if (out_fail_kind != NULL) *out_fail_kind = lm_s3_failure_of_errno(saved);
        return false;
    }
    close(q.fd);

    size_t read_len = (size_t)got < sizeof(dns_buf) ? (size_t)got : sizeof(dns_buf);
    lm_dns_reply reply;
    const char *why = lm_dns_parse(dns_buf, read_len, &reply);
    if (why == NULL) {
        if (reply.id != q.id) why = "id mismatch";
        else if (!reply.qr) why = "not response";
        else if (!reply.has_question || !lm_dns_name_is(dns_buf, read_len, reply.qname_at, S.host) || reply.qtype != LM_DNS_TYPE_A) {
            why = "question mismatch";
        } else if (reply.tc) why = "truncated";
        else if (reply.rcode != 0) why = "rcode";
        else if (!reply.has_address) why = "no A record";
    }
    if (why != NULL) {
        if (out_fail_kind != NULL) *out_fail_kind = LM_S3_F_DNS;
        return false;
    }

    uint32_t addrs[MAX_DNS_ADDRS];
    unsigned n_addrs = extract_dns_addrs(dns_buf, read_len, &reply, addrs);
    unsigned start = (w->id + w->conn_attempt++) % n_addrs;

    int last_fail = LM_S3_F_SYSTEM;
    for (unsigned attempt = 0; attempt < n_addrs; attempt++) {
        uint64_t rem_ms = in_sample ? ms_before_hard_deadline() : P.timeout_ms;
        if (rem_ms == 0) {
            last_fail = LM_S3_F_TIMEOUT;
            break;
        }
        uint32_t addr = addrs[(start + attempt) % n_addrs];
        int fd = lm_s3_new_tcp_socket(rem_ms);
        struct sockaddr_in peer = { .sin_family = AF_INET, .sin_port = htons(S.port) };
        peer.sin_addr.s_addr = addr;

        if (connect(fd, (struct sockaddr *)&peer, sizeof(peer)) != 0) {
            int saved = errno;
            close(fd);
            last_fail = lm_s3_failure_of_errno(saved);
            if ((saved == ECONNREFUSED || saved == EHOSTUNREACH || saved == ENETUNREACH) && attempt + 1 < n_addrs) {
                continue;
            }
            break;
        }

        unsigned num = atomic_fetch_add_explicit(&g_conn_seq, 1, memory_order_relaxed);
        w->conn.fd = fd;
        w->conn.address = addr;
        w->conn.number = num;
        w->conn.requests = 0;
        w->conn.open = true;
        w->conn.tls = NULL;
        w->sample_conns_opened++;

        if (P.scheme == SCHEME_HTTPS) {
            w->conn.tls = lm_tls_new(S.host);
            if (w->conn.tls == NULL) lm_die("cannot make a TLS connection object");
            int e = lm_tls_handshake(w->conn.tls, w->conn.fd);
            if (e != LM_TLS_OK) {
                last_fail = lm_s3_failure_of_tls(e == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : e);
                worker_close_conn(w, false);
                break;
            }
        }

        worker_record_ip(w, addr);
        w->rcvtimeo_ms = rem_ms;
        if (rem_ms != P.timeout_ms) set_sndtimeo(w, P.timeout_ms);
        return true;
    }

    if (out_fail_kind != NULL) *out_fail_kind = last_fail;
    return false;
}

static bool conn_is_idle(worker_t *w) {
    if (P.scheme == SCHEME_HTTPS) return lm_tls_check_idle(w->conn.tls, w->conn.fd) == LM_TLS_IDLE;
    unsigned char peek;
    ssize_t r = recv(w->conn.fd, &peek, 1, MSG_PEEK | MSG_DONTWAIT);
    return r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK);
}

static int conn_write_all(worker_t *w, const void *buf, size_t len) {
    if (P.scheme == SCHEME_HTTPS) {
        int we = lm_tls_write(w->conn.tls, buf, len);
        if (we == LM_TLS_OK) return -1;
        return lm_s3_failure_of_tls(we == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : we);
    }
    const unsigned char *p = (const unsigned char *)buf;
    size_t left = len;
    while (left > 0) {
        ssize_t n = send(w->conn.fd, p, left, MSG_NOSIGNAL);
        if (n > 0) {
            p += n;
            left -= (size_t)n;
        } else if (n < 0) {
            return lm_s3_failure_of_errno(errno);
        } else {
            return LM_S3_F_EOF;
        }
    }
    return -1;
}

static size_t conn_pending(const worker_t *w) {
    return P.scheme == SCHEME_HTTPS ? lm_tls_pending(w->conn.tls) : 0;
}

/* One read of a response, bounded by the sample's hard deadline. */
static long bounded_read(worker_t *w, void *buf, size_t cap, bool *late) {
    uint64_t now = lm_s3_monotonic_ns();
    if (now >= g_sample_hard_deadline_ns) {
        *late = true;
        return -1;
    }
    uint64_t left_ms = (g_sample_hard_deadline_ns - now + 999999) / 1000000;
    uint64_t want = left_ms < P.timeout_ms ? left_ms : P.timeout_ms;
    if (want != w->rcvtimeo_ms) set_rcvtimeo(w, want);

    long n;
    if (P.scheme == SCHEME_HTTPS) {
        n = lm_tls_read(w->conn.tls, buf, cap);
    } else {
        ssize_t r = recv(w->conn.fd, buf, cap, 0);
        if (r < 0) w->last_read_errno = errno;
        n = (long)r;
    }
    if (n < 0 && lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) *late = true;
    return n;
}

static int read_failure(const worker_t *w, long n, bool late) {
    if (late) return LM_S3_F_TIMEOUT;
    if (P.scheme == SCHEME_HTTPS) {
        int e = (int)-n;
        return lm_s3_failure_of_tls(e == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : e);
    }
    return lm_s3_failure_of_errno(w->last_read_errno);
}

static inline void note_live_bytes(worker_t *w, uint64_t add) {
    w->live_bytes_local += add;
    atomic_store_explicit(&w->live_bytes, w->live_bytes_local, memory_order_relaxed);
}

static inline void note_chunk_bytes(worker_t *w, uint64_t add, bool ok_status, bool track_range_p95,
                                    uint64_t expected_bytes, uint64_t *range_credited) {
    if (!ok_status || add == 0) return;
    note_live_bytes(w, add);
    if (!track_range_p95) return;
    uint64_t room = expected_bytes > *range_credited ? expected_bytes - *range_credited : 0;
    uint64_t credit = add < room ? add : room;
    if (credit == 0) return;
    *range_credited += credit;
    uint64_t after = atomic_fetch_add_explicit(&g_range_rx_bytes, credit, memory_order_relaxed) + credit;
    if (after >= g_range_p95_target &&
        atomic_load_explicit(&g_range_p95_ns, memory_order_relaxed) == UINT64_MAX) {
        uint64_t now = lm_now_ns();
        uint64_t rel = now >= g_sample_start_ns ? now - g_sample_start_ns : 0;
        uint64_t expected = UINT64_MAX;
        (void)atomic_compare_exchange_strong_explicit(
            &g_range_p95_ns, &expected, rel, memory_order_release, memory_order_relaxed);
    }
}

static bool has_hyphen(const unsigned char *s, size_t len) {
    return memchr(s, '-', len) != NULL;
}

static bool crc32c_header_matches(const unsigned char *value, size_t len, uint32_t crc) {
    unsigned char be[4] = {
        (unsigned char)(crc >> 24),
        (unsigned char)(crc >> 16),
        (unsigned char)(crc >> 8),
        (unsigned char)(crc),
    };
    char expected[16];
    if (lm_base64(be, 4, expected) != 8) return false;
    return len == 8 && memcmp(value, expected, 8) == 0;
}

/* Runs one GET (whole-object or Range slice) over w->conn, streaming body
 * through w->buf (64 KiB) with incremental SHA-256 or CRC32C verification. */
static bool worker_one_request(worker_t *w, bool has_range, uint64_t slice_idx, bool *server_answered, unsigned *out_status) {
    *server_answered = false;
    *out_status = 0;

    uint64_t slice_start = 0, slice_end = 0, expected_bytes = P.object_bytes;
    if (has_range) {
        slice_start = slice_idx * P.range_bytes;
        uint64_t rem = P.object_bytes - slice_start;
        expected_bytes = rem < P.range_bytes ? rem : P.range_bytes;
        slice_end = slice_start + expected_bytes - 1;
    }

    const char *target = pick_target();

    for (int attempt = 0; attempt < 2; attempt++) {
        if (w->conn.open && !conn_is_idle(w)) {
            worker_close_conn(w, false);
        }
        /* RFC 9112: only a reused keep-alive connection that already served a
         * response may retry an idempotent GET once if the peer closed the
         * idle socket before sending any response bytes. */
        bool reused = (attempt == 0) && w->conn.open && w->conn.requests > 0;
        if (!w->conn.open) {
            int fk = LM_S3_F_SYSTEM;
            if (!worker_open_conn(w, &fk, true)) {
                bool cut = lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns;
                if (cut) {
                    w->sample_cut++;
                    if (!has_range) return false;
                    fk = LM_S3_F_TIMEOUT;
                }
                w->sample_failed++;
                w->sample_failures[fk]++;
                return false;
            }
        }

        char req_buf[16384];
        size_t req_len = build_get_request(target, has_range, slice_start, slice_end, req_buf, sizeof(req_buf));

        lm_http_response resp;
        lm_http_init(&resp, NULL, 0, LM_S3_MAX_HEAD);

        trace_t *tr = w->traces < w->trace_quota ? &w->trace[w->traces] : NULL;
        lm_progress *pg = &w->untraced;
        if (tr != NULL) {
            lm_progress_init(&tr->progress, expected_bytes);
            pg = &tr->progress;
        }

        uint64_t t0 = lm_now_ns();
        int wfk = conn_write_all(w, req_buf, req_len);
        OPENSSL_cleanse(req_buf, req_len);
        if (wfk >= 0) {
            bool cut = lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns;
            worker_close_conn(w, false);
            lm_http_free(&resp);
            if (reused && !cut &&
                (wfk == LM_S3_F_EOF || wfk == LM_S3_F_RESET || wfk == LM_S3_F_TLS)) {
                w->sample_stale_retries++;
                continue;
            }
            if (cut) {
                w->sample_cut++;
                if (!has_range) return false;
                wfk = LM_S3_F_TIMEOUT;
            }
            w->sample_failed++;
            w->sample_failures[wfk]++;
            return false;
        }

        /* Phase 1: read and parse HTTP response headers via lm_http_feed. */
        size_t leftover_off = 0, leftover_len = 0;
        size_t resp_bytes_received = 0;
        int fail_kind = -1;
        bool late = false;
        while (resp.state == LM_HTTP_HEAD) {
            long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
            if (n > 0) {
                resp_bytes_received += (size_t)n;
                size_t used = lm_http_feed(&resp, w->buf, (size_t)n);
                if (resp.state == LM_HTTP_ERROR) {
                    fail_kind = LM_S3_F_PROTOCOL;
                    break;
                }
                if (resp.state != LM_HTTP_HEAD) {
                    if (tr != NULL && resp.state == LM_HTTP_BODY) tr->head = lm_now_ns();
                    leftover_off = used;
                    leftover_len = (size_t)n - used;
                }
            } else if (n == 0) {
                fail_kind = LM_S3_F_EOF;
                break;
            } else {
                fail_kind = read_failure(w, n, late);
                break;
            }
        }

        if (fail_kind >= 0) {
            bool past_deadline = late || lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns;
            if (reused && !past_deadline && resp_bytes_received == 0 &&
                (fail_kind == LM_S3_F_EOF || fail_kind == LM_S3_F_RESET)) {
                worker_close_conn(w, false);
                lm_http_free(&resp);
                w->sample_stale_retries++;
                continue;
            }
            if (late) {
                w->sample_cut++;
                if (!has_range) {
                    worker_close_conn(w, false);
                    lm_http_free(&resp);
                    return false;
                }
            }
            w->sample_failed++;
            w->sample_failures[fail_kind]++;
            worker_close_conn(w, false);
            lm_http_free(&resp);
            return false;
        }

        if (resp.state != LM_HTTP_BODY) tr = NULL;

        bool ok_status = has_range ? (resp.status == 206) : (resp.status >= 200 && resp.status < 300);
        bool range_hdr_ok = true;
        if (ok_status && has_range) {
            size_t cr_len = 0;
            const unsigned char *cr = lm_http_get(&resp, "content-range", &cr_len);
            uint64_t rs = 0, re = 0, rt = 0;
            range_hdr_ok = parse_content_range(cr, cr_len, &rs, &re, &rt) &&
                           rs == slice_start && re == slice_end && rt == P.object_bytes;
        }
        bool track_range_p95 = has_range && ok_status && range_hdr_ok;
        uint64_t range_credited = 0;
        body_hash_t bh;
        body_hash_init(&bh, ok_status);
        uint64_t body_len = 0;

        /* Phase 2: stream body through w->buf (64 KiB) with incremental verification. */
        if (resp.state == LM_HTTP_DONE || resp.framing == LM_HTTP_NONE) {
            if (leftover_len > 0 || conn_pending(w) > 0) fail_kind = LM_S3_F_PROTOCOL;
        } else if (resp.framing == LM_HTTP_LENGTH) {
            uint64_t remaining = resp.content_length;
            if (leftover_len > 0) {
                if (leftover_len > remaining) {
                    fail_kind = LM_S3_F_PROTOCOL;
                } else {
                    body_hash_update(&bh, w->buf + leftover_off, leftover_len);
                    body_len += leftover_len;
                    remaining -= leftover_len;
                    note_chunk_bytes(w, leftover_len, ok_status, track_range_p95, expected_bytes, &range_credited);
                    lm_progress_note(pg, body_len);
                }
            }
            while (fail_kind < 0 && remaining > 0) {
                size_t want = remaining < sizeof(w->buf) ? (size_t)remaining : sizeof(w->buf);
                long n = bounded_read(w, w->buf, want, &late);
                if (n > 0) {
                    body_hash_update(&bh, w->buf, (size_t)n);
                    body_len += (uint64_t)n;
                    remaining -= (uint64_t)n;
                    note_chunk_bytes(w, (uint64_t)n, ok_status, track_range_p95, expected_bytes, &range_credited);
                    lm_progress_note(pg, body_len);
                } else if (n == 0) {
                    fail_kind = LM_S3_F_EOF;
                } else {
                    fail_kind = read_failure(w, n, late);
                }
            }
            if (fail_kind < 0 && conn_pending(w) > 0) fail_kind = LM_S3_F_PROTOCOL;
        } else if (resp.framing == LM_HTTP_CHUNKED) {
            stream_chunked sc;
            memset(&sc, 0, sizeof(sc));
            sc.hash = &bh;
            if (leftover_len > 0) {
                uint64_t prev_len = sc.body_len;
                size_t used = stream_chunked_feed(&sc, w->buf + leftover_off, leftover_len);
                if (sc.state < 0) fail_kind = LM_S3_F_PROTOCOL;
                else if (sc.state == 4 && used < leftover_len) fail_kind = LM_S3_F_PROTOCOL;
                if (sc.body_len > prev_len) {
                    note_chunk_bytes(w, sc.body_len - prev_len, ok_status, track_range_p95, expected_bytes, &range_credited);
                }
                lm_progress_note(pg, sc.body_len);
            }
            while (fail_kind < 0 && sc.state < 4) {
                long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
                if (n > 0) {
                    uint64_t prev_len = sc.body_len;
                    size_t used = stream_chunked_feed(&sc, w->buf, (size_t)n);
                    if (sc.state < 0) fail_kind = LM_S3_F_PROTOCOL;
                    else if (sc.state == 4 && used < (size_t)n) fail_kind = LM_S3_F_PROTOCOL;
                    if (sc.body_len > prev_len) {
                        note_chunk_bytes(w, sc.body_len - prev_len, ok_status, track_range_p95, expected_bytes, &range_credited);
                    }
                    lm_progress_note(pg, sc.body_len);
                } else if (n == 0) {
                    fail_kind = LM_S3_F_EOF;
                } else {
                    fail_kind = read_failure(w, n, late);
                }
            }
            body_len = sc.body_len;
            if (fail_kind < 0 && conn_pending(w) > 0) fail_kind = LM_S3_F_PROTOCOL;
        } else { /* LM_HTTP_CLOSE */
            if (leftover_len > 0) {
                body_hash_update(&bh, w->buf + leftover_off, leftover_len);
                body_len += leftover_len;
                note_chunk_bytes(w, leftover_len, ok_status, track_range_p95, expected_bytes, &range_credited);
                lm_progress_note(pg, body_len);
            }
            while (fail_kind < 0) {
                long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
                if (n > 0) {
                    body_hash_update(&bh, w->buf, (size_t)n);
                    body_len += (uint64_t)n;
                    note_chunk_bytes(w, (uint64_t)n, ok_status, track_range_p95, expected_bytes, &range_credited);
                    lm_progress_note(pg, body_len);
                } else if (n == 0) {
                    break;
                } else {
                    fail_kind = read_failure(w, n, late);
                }
            }
        }

        uint64_t t1 = lm_now_ns();
        w->conn.requests++;
        if (tr != NULL) {
            tr->t0 = t0;
            tr->t1 = t1;
            tr->bytes = body_len;
            tr->status = resp.status;
            tr->outcome = fail_kind < 0 ? "complete" : late ? "cut" : LM_S3_FAILURE_NAMES[fail_kind];
            w->traces++;
        }

        if (fail_kind >= 0) {
            if (late) {
                w->sample_cut++;
                if (!has_range) {
                    worker_close_conn(w, false);
                    lm_http_free(&resp);
                    return false;
                }
            }
            w->sample_failed++;
            w->sample_failures[fail_kind]++;
            worker_close_conn(w, false);
            lm_http_free(&resp);
            return false;
        }

        *server_answered = true;
        *out_status = resp.status;
        w->sample_statuses[resp.status]++;

        if (ok_status) {
            bool fixture_ok = false;
            bool csum_ok = true;
            unsigned char digest[32];
            if (P.checksum == CHECKSUM_SHA256) {
                SHA256_Final(digest, &bh.sha);
                const unsigned char *expected_dig = has_range ? g_slice_sha256[slice_idx] : g_fixture_sha256;
                fixture_ok = (body_len == expected_bytes && memcmp(digest, expected_dig, 32) == 0);
                if (!has_range) {
                    size_t csum_len = 0;
                    const unsigned char *csum = lm_http_get(&resp, "x-amz-checksum-sha256", &csum_len);
                    /* Verify full-object x-amz-checksum-sha256; ignore composite multipart forms ("<b64>-<parts>"). */
                    if (csum != NULL && !has_hyphen(csum, csum_len)) {
                        csum_ok = lm_s3_checksum_matches(csum, csum_len, digest);
                    }
                }
            } else {
                uint32_t expected_crc = has_range ? g_slice_crc32c[slice_idx] : g_fixture_crc32c;
                fixture_ok = (body_len == expected_bytes && bh.crc == expected_crc);
                if (!has_range) {
                    size_t csum_len = 0;
                    const unsigned char *csum = lm_http_get(&resp, "x-amz-checksum-crc32c", &csum_len);
                    if (csum != NULL && !has_hyphen(csum, csum_len)) {
                        csum_ok = crc32c_header_matches(csum, csum_len, bh.crc);
                    }
                }
            }

            bool verified = range_hdr_ok && fixture_ok && csum_ok;
            if (tr != NULL) tr->outcome = verified ? "verified" : "mismatch";
            if (verified) {
                uint64_t dur = t1 >= t0 ? t1 - t0 : 0;
                w->sample_ok++;
                w->sample_bytes += body_len;
                if (P.checksum == CHECKSUM_SHA256) SHA256_Update(&w->digest_acc, digest, 32);
                else SHA256_Update(&w->digest_acc, &bh.crc, sizeof(bh.crc));
                if (g_sample_counted) lm_hist_add(&w->lat, dur);
                if (has_range && dur > w->sample_slowest_range_ns) {
                    w->sample_slowest_range_ns = dur;
                }
            } else {
                w->sample_mismatch++;
                w->sample_failed++;
            }
        } else if (has_range && resp.status == 200) {
            /* Server ignored Range header and sent 200 OK instead of 206 Partial Content. */
            if (tr != NULL) tr->outcome = "mismatch";
            w->sample_mismatch++;
            w->sample_failed++;
        } else {
            w->sample_failed++;
        }

        if (!resp.keep_alive) worker_close_conn(w, true);
        lm_http_free(&resp);
        return true;
    }
    return false;
}

static void on_deadline_signal(int sig) { (void)sig; }

static uint64_t worker_next_rand(worker_t *w) {
    uint64_t x = w->backoff_rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    w->backoff_rng = x;
    return x * 2685821657736338717ULL;
}

/* Exponential jittered backoff on HTTP 503 SlowDown, clamped strictly to
 * stop_deadline_ns so backoff never overruns the sample window or drain deadline. */
static void worker_backoff_503(worker_t *w, uint64_t stop_deadline_ns) {
    uint64_t cap_us = w->backoff_us == 0 ? BACKOFF_INITIAL_US : w->backoff_us * 2ULL;
    if (cap_us > BACKOFF_MAX_US) cap_us = BACKOFF_MAX_US;
    w->backoff_us = cap_us;

    uint64_t half_us = cap_us / 2ULL;
    uint64_t jitter_us = half_us + (worker_next_rand(w) % (cap_us - half_us + 1ULL));
    uint64_t sleep_ns = jitter_us * 1000ULL;

    uint64_t now = lm_s3_monotonic_ns();
    if (now >= stop_deadline_ns) return;
    uint64_t rem_ns = stop_deadline_ns - now;
    if (sleep_ns > rem_ns) sleep_ns = rem_ns;

    uint64_t target_ns = now + sleep_ns;
    struct timespec ts = {
        .tv_sec = (time_t)(target_ns / 1000000000ULL),
        .tv_nsec = (long)(target_ns % 1000000000ULL),
    };
    while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL) == EINTR) {
        if (lm_s3_monotonic_ns() >= stop_deadline_ns) break;
    }
}

static void arm_deadline_timer(worker_t *w, uint64_t at_ns) {
    struct itimerspec when;
    memset(&when, 0, sizeof(when));
    if (at_ns != 0) {
        when.it_value.tv_sec = (time_t)(at_ns / 1000000000ULL);
        when.it_value.tv_nsec = (long)(at_ns % 1000000000ULL);
        when.it_interval.tv_nsec = DEADLINE_REPEAT_MS * 1000000L;
    }
    if (timer_settime(w->deadline_timer, at_ns != 0 ? TIMER_ABSTIME : 0, &when, NULL) != 0) lm_die("timer_settime: %s", strerror(errno));
}

static void *worker_main(void *arg) {
    worker_t *w = (worker_t *)arg;
    struct sigevent ev;
    memset(&ev, 0, sizeof(ev));
    ev.sigev_notify = SIGEV_THREAD_ID;
    ev.sigev_signo = SIGRTMIN;
    ev.sigev_notify_thread_id = (pid_t)syscall(SYS_gettid);
    if (timer_create(CLOCK_MONOTONIC, &ev, &w->deadline_timer) != 0) lm_die("timer_create: %s", strerror(errno));

    /* Pre-open initial connection before sample 0. */
    (void)worker_open_conn(w, NULL, false);

    for (;;) {
        if (w->conn.open && w->rcvtimeo_ms != P.timeout_ms) set_rcvtimeo(w, P.timeout_ms);
        pthread_barrier_wait(&g_start_barrier);
        if (g_shutdown) break;

        w->sample_bytes = 0;
        w->sample_ok = 0;
        w->sample_failed = 0;
        w->sample_cut = 0;
        w->sample_stale_retries = 0;
        w->sample_mismatch = 0;
        w->sample_conns_opened = 0;
        w->sample_slowest_range_ns = 0;
        w->live_bytes_local = 0;
        atomic_store_explicit(&w->live_bytes, 0, memory_order_relaxed);
        memset(w->sample_statuses, 0, sizeof(w->sample_statuses));
        memset(w->sample_failures, 0, sizeof(w->sample_failures));
        w->traces = 0;

        arm_deadline_timer(w, g_sample_hard_deadline_ns);
        unsigned consec_fail = 0;
        w->backoff_us = 0;

        if (P.range_bytes > 0) {
            for (;;) {
                if (lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) break;
                if (consec_fail >= LM_S3_UNREACHABLE_LIMIT) break;
                uint64_t idx = atomic_fetch_add_explicit(&g_next_slice, 1, memory_order_relaxed);
                if (idx >= g_num_slices) break;
                bool answered = false;
                unsigned status = 0;
                worker_one_request(w, true, idx, &answered, &status);
                if (answered) consec_fail = 0;
                else consec_fail++;
                if (status >= 200 && status < 300) {
                    w->backoff_us = 0;
                } else if (status == 503 && atomic_load_explicit(&g_next_slice, memory_order_relaxed) < g_num_slices) {
                    worker_backoff_503(w, g_sample_hard_deadline_ns);
                }
            }
        } else {
            uint64_t my_done = 0;
            for (;;) {
                uint64_t now = lm_s3_monotonic_ns();
                if (now >= g_sample_hard_deadline_ns) break;
                if (my_done > 0 && now >= g_sample_deadline_ns) break;
                if (consec_fail >= LM_S3_UNREACHABLE_LIMIT) break;
                bool answered = false;
                unsigned status = 0;
                worker_one_request(w, false, 0, &answered, &status);
                if (answered) consec_fail = 0;
                else consec_fail++;
                my_done++;
                if (status >= 200 && status < 300) {
                    w->backoff_us = 0;
                } else if (status == 503) {
                    uint64_t stop_ns = g_sample_deadline_ns < g_sample_hard_deadline_ns
                        ? g_sample_deadline_ns : g_sample_hard_deadline_ns;
                    worker_backoff_503(w, stop_ns);
                }
            }
        }
        arm_deadline_timer(w, 0);

        pthread_mutex_lock(&g_done_mu);
        if (--g_workers_remaining == 0) pthread_cond_signal(&g_done_cond);
        pthread_mutex_unlock(&g_done_mu);

        pthread_barrier_wait(&g_end_barrier);
    }

    worker_close_conn(w, true);
    timer_delete(w->deadline_timer);
    return NULL;
}

/* ---- post-sample reporting helpers (main thread only) ---- */

static void progress_lines(const worker_t *workers, unsigned tracers, unsigned sample) {
    struct {
        const trace_t *tr;
        unsigned worker;
    } all[PROGRESS_TRACES];
    unsigned n = 0;
    for (unsigned i = 0; i < tracers; i++) {
        for (unsigned k = 0; k < workers[i].traces && n < PROGRESS_TRACES; k++) {
            all[n].tr = &workers[i].trace[k];
            all[n].worker = i;
            n++;
        }
    }
    for (unsigned i = 1; i < n; i++) {
        for (unsigned j = i; j > 0 && all[j].tr->t0 < all[j - 1].tr->t0; j--) {
            const trace_t *tr = all[j].tr;
            unsigned w = all[j].worker;
            all[j] = all[j - 1];
            all[j - 1].tr = tr;
            all[j - 1].worker = w;
        }
    }
    for (unsigned i = 0; i < n; i++) {
        const trace_t *tr = all[i].tr;
        lm_lines_begin(&g_out, "transfer_progress", tr->t0);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_u64(&g_out, "worker", all[i].worker);
        lm_lines_u64(&g_out, "status", tr->status);
        lm_lines_str(&g_out, "outcome", tr->outcome);
        lm_lines_u64(&g_out, "bytes", tr->bytes);
        lm_lines_u64(&g_out, "head_ns", tr->head - tr->t0);
        lm_lines_u64(&g_out, "end_ns", tr->t1 - tr->t0);
        lm_progress_lines(&g_out, NULL, &tr->progress, "request_start", tr->t0);
        lm_lines_end(&g_out);
    }
}

static uint64_t timeval_to_ns(struct timeval tv) {
    return (uint64_t)tv.tv_sec * 1000000000ULL + (uint64_t)tv.tv_usec * 1000ULL;
}

static uint64_t sum_live_bytes(const worker_t *workers) {
    uint64_t total = 0;
    for (unsigned i = 0; i < P.concurrency; i++) {
        total += atomic_load_explicit(&workers[i].live_bytes, memory_order_relaxed);
    }
    return total;
}

static const char *key_mode_name(key_mode_t m) {
    if (m == KEY_MODE_SINGLE_PREFIX) return "single_prefix";
    if (m == KEY_MODE_SPREAD_PREFIX) return "spread_prefix";
    return "single";
}

int main(int argc, char **argv) {
    lm_s3_protect_memory();
    signal(SIGPIPE, SIG_IGN);
    struct sigaction deadline_action;
    memset(&deadline_action, 0, sizeof(deadline_action));
    deadline_action.sa_handler = on_deadline_signal;
    sigemptyset(&deadline_action.sa_mask);
    if (sigaction(SIGRTMIN, &deadline_action, NULL) != 0) lm_die("sigaction: %s", strerror(errno));

    lm_start(argc, argv);
    crc32c_init();
    read_params();
    ensure_nofile_limit();
    read_service_for_scheme();
    unsigned counted = counted_samples();
    unsigned total_samples = counted + 1; /* sample 0 = warmup */

    lm_s3_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text));
    unsigned char ca_sha256[32];
    char err[512];
    if (P.scheme == SCHEME_HTTPS) {
        lm_s3_sha256_file(P.ca_file, ca_sha256);
        if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    }
    precompute_expected_checksums();

    lm_lines_init(&g_out);
    lm_lines_set_filter(lm_s3_may_print);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "bytes_per_repetition", P.object_bytes);
    lm_lines_u64(&g_out, "concurrency", P.concurrency);
    lm_lines_u64(&g_out, "duration_ms", P.duration_ms);
    if (P.warmup_ms_set) lm_lines_u64(&g_out, "warmup_ms", P.warmup_ms);
    lm_lines_u64(&g_out, "drain_limit_ms", P.timeout_ms);
    lm_lines_str(&g_out, "scheme", P.scheme == SCHEME_HTTP ? "http" : "https");
    lm_lines_str(&g_out, "checksum", P.checksum == CHECKSUM_CRC32C ? "crc32c" : "sha256");
    if (P.checksum == CHECKSUM_CRC32C) lm_lines_bool(&g_out, "crc32c_hardware", g_crc32c_hw);
    lm_lines_str(&g_out, "key_mode", key_mode_name(P.key_mode));
    if (P.key_pool_size > 0) lm_lines_u64(&g_out, "key_pool_size", P.key_pool_size);
    if (P.range_bytes > 0) {
        lm_lines_u64(&g_out, "range_bytes", P.range_bytes);
        lm_lines_u64(&g_out, "slices_total", g_num_slices);
    }
    if (P.scheme == SCHEME_HTTPS) {
        lm_lines_str(&g_out, "tls_library", lm_tls_library());
        lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
        if (!lm_tls_describe_offer(&g_out, S.host, err, sizeof(err))) lm_die("%s", err);
        lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
        lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
        lm_lines_u64(&g_out, "ca_certificates_rejected", lm_tls_ca_rejected());
    }
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    if (P.checksum == CHECKSUM_SHA256 && P.range_bytes == 0) {
        lm_lines_hex(&g_out, "fixture_sha256", g_fixture_sha256, 32);
    } else if (P.checksum == CHECKSUM_CRC32C) {
        char crc_hex[16];
        snprintf(crc_hex, sizeof(crc_hex), "%08x", g_fixture_crc32c);
        lm_lines_str(&g_out, "fixture_crc32c", crc_hex);
    }
    lm_lines_u64(&g_out, "stream_buffer_bytes", STREAM_BUF_BYTES);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    worker_t *workers = calloc(P.concurrency, sizeof(worker_t));
    if (workers == NULL) lm_die("cannot allocate %u workers", P.concurrency);

    pthread_condattr_t cattr;
    if (pthread_condattr_init(&cattr) != 0 ||
        pthread_condattr_setclock(&cattr, CLOCK_MONOTONIC) != 0 ||
        pthread_cond_init(&g_done_cond, &cattr) != 0) {
        lm_die("pthread_cond_init failed");
    }
    pthread_condattr_destroy(&cattr);

    if (pthread_barrier_init(&g_start_barrier, NULL, P.concurrency + 1) != 0 ||
        pthread_barrier_init(&g_end_barrier, NULL, P.concurrency + 1) != 0) {
        lm_die("pthread_barrier_init failed");
    }

    uint64_t trace_unit = P.range_bytes > 0 ? P.range_bytes : P.object_bytes;
    unsigned tracers = trace_unit >= LM_PROGRESS_MIN_BYTES ? (P.concurrency < PROGRESS_TRACES ? P.concurrency : PROGRESS_TRACES) : 0;
    for (unsigned i = 0; i < tracers; i++) {
        workers[i].trace_quota = PROGRESS_TRACES / tracers;
        memset(workers[i].trace, 0, sizeof(workers[i].trace));
    }

    for (unsigned i = 0; i < P.concurrency; i++) {
        workers[i].id = i;
        workers[i].conn.fd = -1;
        uint64_t seed = lm_fixture_word((uint64_t)(i + 1) * 8ULL);
        workers[i].backoff_rng = seed != 0 ? seed : 0x9e3779b97f4a7c15ULL;
        SHA256_Init(&workers[i].digest_acc);
        lm_hist_init(&workers[i].lat);
        if (pthread_create(&workers[i].thread, NULL, worker_main, &workers[i]) != 0) {
            lm_die("pthread_create failed for worker %u", i);
        }
    }

    uint64_t total_ok = 0, total_failed = 0, total_cut = 0, total_stale_retries = 0, total_bytes = 0, total_conns = 0;
    bool body_mismatch = false, any_error = false;
    unsigned statuses[1000] = { 0 };
    unsigned failures[LM_S3_F_COUNT] = { 0 };
    uint64_t per_sec_bps[MAX_SEC_BUCKETS];

    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0);
        g_sample_counted = !warmup;
        uint64_t window_ms = warmup ? P.warmup_ms : P.duration_ms;
        if (P.range_bytes > 0) {
            g_range_p95_target = (uint64_t)(((__uint128_t)P.object_bytes * 95 + 99) / 100);
            if (g_range_p95_target == 0) g_range_p95_target = 1;
            atomic_store_explicit(&g_next_slice, 0, memory_order_relaxed);
            atomic_store_explicit(&g_range_rx_bytes, 0, memory_order_relaxed);
            atomic_store_explicit(&g_range_p95_ns, UINT64_MAX, memory_order_relaxed);
        }

        uint64_t mono_start = lm_s3_monotonic_ns();
        g_sample_deadline_ns = mono_start + window_ms * 1000000ULL;
        uint64_t hard_span_ms = P.range_bytes > 0
            ? (window_ms > P.timeout_ms ? window_ms : P.timeout_ms) + P.timeout_ms
            : window_ms + P.timeout_ms;
        g_sample_hard_deadline_ns = mono_start + hard_span_ms * 1000000ULL;

        g_workers_remaining = P.concurrency;
        struct rusage ru_before, ru_after;
        getrusage(RUSAGE_SELF, &ru_before);
        uint64_t t_start = lm_now_ns();
        g_sample_start_ns = t_start;

        pthread_barrier_wait(&g_start_barrier);

        /* Poll live bytes once per second while workers execute (zero worker overhead). */
        unsigned n_sec = 0;
        uint64_t prev_mono = mono_start;
        uint64_t prev_bytes = 0;
        pthread_mutex_lock(&g_done_mu);
        while (g_workers_remaining > 0) {
            if (n_sec >= MAX_SEC_BUCKETS) {
                pthread_cond_wait(&g_done_cond, &g_done_mu);
                continue;
            }
            uint64_t next_tick = mono_start + (uint64_t)(n_sec + 1) * 1000000000ULL;
            struct timespec ts = { (time_t)(next_tick / 1000000000ULL), (long)(next_tick % 1000000000ULL) };
            int rc = pthread_cond_timedwait(&g_done_cond, &g_done_mu, &ts);
            if (rc == ETIMEDOUT && g_workers_remaining > 0 && n_sec < MAX_SEC_BUCKETS) {
                uint64_t now_mono = lm_s3_monotonic_ns();
                uint64_t cur_bytes = sum_live_bytes(workers);
                uint64_t dt = now_mono > prev_mono ? now_mono - prev_mono : 1;
                uint64_t db = cur_bytes >= prev_bytes ? cur_bytes - prev_bytes : 0;
                per_sec_bps[n_sec++] = (uint64_t)(((__uint128_t)db * 1000000000ULL) / dt);
                prev_mono = now_mono;
                prev_bytes = cur_bytes;
            }
        }
        pthread_mutex_unlock(&g_done_mu);

        pthread_barrier_wait(&g_end_barrier);
        uint64_t t_end = lm_now_ns();
        getrusage(RUSAGE_SELF, &ru_after);

        uint64_t s_bytes = 0, s_ok = 0, s_failed = 0, s_cut = 0, s_stale_retries = 0, s_mismatch = 0, s_conns = 0;
        for (unsigned i = 0; i < P.concurrency; i++) {
            s_bytes += workers[i].sample_bytes;
            s_ok += workers[i].sample_ok;
            s_failed += workers[i].sample_failed;
            s_cut += workers[i].sample_cut;
            s_stale_retries += workers[i].sample_stale_retries;
            s_mismatch += workers[i].sample_mismatch;
            s_conns += workers[i].sample_conns_opened;
            for (unsigned c = 0; c < 1000; c++) statuses[c] += workers[i].sample_statuses[c];
            for (int f = 0; f < LM_S3_F_COUNT; f++) failures[f] += workers[i].sample_failures[f];
        }
        total_ok += s_ok;
        total_failed += s_failed;
        total_cut += s_cut;
        total_stale_retries += s_stale_retries;
        total_bytes += s_bytes;
        total_conns += s_conns;
        if (s_mismatch > 0) body_mismatch = true;
        if (s_failed > 0 || s_ok == 0 || (P.range_bytes > 0 && s_bytes != P.object_bytes)) any_error = true;

        uint64_t duration_ns = t_end > t_start ? (t_end - t_start) : 1;
        uint64_t throughput_bps = (uint64_t)(((__uint128_t)s_bytes * 1000000000ULL) / duration_ns);
        uint64_t reps = P.range_bytes > 0 ? 1 : (s_ok > 0 ? s_ok : 1);

        uint64_t u_before = timeval_to_ns(ru_before.ru_utime);
        uint64_t u_after = timeval_to_ns(ru_after.ru_utime);
        uint64_t s_before = timeval_to_ns(ru_before.ru_stime);
        uint64_t s_after = timeval_to_ns(ru_after.ru_stime);
        uint64_t cpu_user_ns = u_after >= u_before ? u_after - u_before : 0;
        uint64_t cpu_sys_ns = s_after >= s_before ? s_after - s_before : 0;

        /* Record final partial second bucket if sample >= 2s and >= 50 ms since last tick. */
        if (duration_ns >= 2000000000ULL && n_sec < MAX_SEC_BUCKETS) {
            uint64_t now_mono = lm_s3_monotonic_ns();
            uint64_t dt = now_mono > prev_mono ? now_mono - prev_mono : 0;
            if (dt >= 50000000ULL) {
                uint64_t cur_bytes = sum_live_bytes(workers);
                uint64_t db = cur_bytes >= prev_bytes ? cur_bytes - prev_bytes : 0;
                per_sec_bps[n_sec++] = (uint64_t)(((__uint128_t)db * 1000000000ULL) / dt);
            }
        }

        /* Tail-straggler drag metrics for parallel full-object Range GETs.
         * p95_bytes_done_ns and tail_drag_ns are emitted only when the full
         * object completed and verified (s_bytes == P.object_bytes), against
         * the live received-byte 95% milestone of P.object_bytes. */
        uint64_t p95_bytes_done_ns = 0, tail_drag_ns = 0, slowest_range_ns = 0;
        bool has_slowest_range = false;
        bool has_p95_straggler = false;
        if (P.range_bytes > 0 && s_ok > 0) {
            for (unsigned i = 0; i < P.concurrency; i++) {
                if (workers[i].sample_slowest_range_ns > slowest_range_ns) {
                    slowest_range_ns = workers[i].sample_slowest_range_ns;
                }
            }
            has_slowest_range = true;
            bool full_verified = (s_bytes == P.object_bytes && s_ok == g_num_slices && s_failed == 0 && s_mismatch == 0);
            uint64_t latched = atomic_load_explicit(&g_range_p95_ns, memory_order_acquire);
            if (full_verified && latched != UINT64_MAX) {
                p95_bytes_done_ns = latched > duration_ns ? duration_ns : latched;
                tail_drag_ns = duration_ns - p95_bytes_done_ns;
                has_p95_straggler = true;
            }
        }

        lm_lines_begin(&g_out, "sample_started", t_start);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_bool(&g_out, "warmup", warmup);
        lm_lines_u64(&g_out, "repetitions", reps);
        lm_lines_end(&g_out);
        progress_lines(workers, tracers, s);

        lm_lines_begin(&g_out, "throughput_sample", t_end);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_bool(&g_out, "warmup", warmup);
        lm_lines_u64(&g_out, "bytes", s_bytes);
        lm_lines_u64(&g_out, "requests_ok", s_ok);
        lm_lines_u64(&g_out, "requests_failed", s_failed);
        lm_lines_u64(&g_out, "requests_cut", s_cut);
        lm_lines_u64(&g_out, "duration_ns", duration_ns);
        lm_lines_u64(&g_out, "throughput_bps", throughput_bps);
        lm_lines_u64(&g_out, "cpu_user_ns", cpu_user_ns);
        lm_lines_u64(&g_out, "cpu_sys_ns", cpu_sys_ns);
        if (has_p95_straggler) {
            lm_lines_u64(&g_out, "p95_bytes_done_ns", p95_bytes_done_ns);
            lm_lines_u64(&g_out, "tail_drag_ns", tail_drag_ns);
        }
        if (has_slowest_range) {
            lm_lines_u64(&g_out, "slowest_range_ns", slowest_range_ns);
        }
        if (duration_ns >= 2000000000ULL && n_sec > 0) {
            lm_lines_array(&g_out, "per_second_bps");
            for (unsigned b = 0; b < n_sec; b++) lm_lines_u64(&g_out, NULL, per_sec_bps[b]);
            lm_lines_close(&g_out);
        }
        lm_lines_end(&g_out);

        lm_lines_begin(&g_out, "sample_ended", t_end);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_end(&g_out);
        lm_lines_flush(&g_out);
    }

    /* Shut down workers cleanly. */
    g_shutdown = true;
    pthread_barrier_wait(&g_start_barrier);
    for (unsigned i = 0; i < P.concurrency; i++) {
        pthread_join(workers[i].thread, NULL);
    }
    uint64_t pre_conns = atomic_load_explicit(&g_conn_seq, memory_order_relaxed);
    if (pre_conns > total_conns) total_conns = pre_conns;

    /* Count distinct IPv4 peer VIPs connected across all workers. */
    uint32_t all_ips[MAX_DNS_ADDRS * 4];
    unsigned distinct_ips = 0;
    for (unsigned i = 0; i < P.concurrency; i++) {
        for (unsigned k = 0; k < workers[i].seen_ip_count; k++) {
            uint32_t ip = workers[i].seen_ips[k];
            bool found = false;
            for (unsigned m = 0; m < distinct_ips; m++) {
                if (all_ips[m] == ip) {
                    found = true;
                    break;
                }
            }
            if (!found && distinct_ips < MAX_DNS_ADDRS * 4) all_ips[distinct_ips++] = ip;
        }
    }

    /* Merge per-worker latency histograms for counted requests and emit op_histogram. */
    static lm_hist merged;
    lm_hist_init(&merged);
    merged.interval = "counted_samples";
    SHA256_CTX final_guard;
    SHA256_Init(&final_guard);
    for (unsigned i = 0; i < P.concurrency; i++) {
        lm_hist_merge(&merged, &workers[i].lat);
        unsigned char wd[32];
        SHA256_Final(wd, &workers[i].digest_acc);
        SHA256_Update(&final_guard, wd, 32);
    }

    lm_lines_flush(&g_out);
    lm_hist_emit_any(P.range_bytes > 0 ? "range_latency" : "get_latency", &merged);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "requests_ok", total_ok);
    lm_lines_u64(&g_out, "requests_failed", total_failed);
    lm_lines_u64(&g_out, "requests_cut_at_deadline", total_cut);
    lm_lines_u64(&g_out, "stale_keepalive_retries", total_stale_retries);
    lm_lines_u64(&g_out, "total_bytes", total_bytes);
    lm_lines_bool(&g_out, "body_mismatch", body_mismatch);
    lm_lines_u64(&g_out, "connections_opened", total_conns);
    lm_lines_u64(&g_out, "distinct_peer_ips", distinct_ips);
    lm_lines_object(&g_out, "statuses");
    for (unsigned c = 0; c < 1000; c++) {
        if (statuses[c] == 0) continue;
        char code[8];
        snprintf(code, sizeof(code), "%u", c);
        lm_lines_u64(&g_out, code, statuses[c]);
    }
    lm_lines_close(&g_out);
    lm_lines_object(&g_out, "failures");
    for (int f = 0; f < LM_S3_F_COUNT; f++) {
        if (failures[f] > 0) lm_lines_u64(&g_out, LM_S3_FAILURE_NAMES[f], failures[f]);
    }
    lm_lines_close(&g_out);
    lm_lines_u64(&g_out, "fields_withheld", lm_lines_withheld_fields());
    lm_lines_u64(&g_out, "lines_withheld", lm_lines_withheld_lines());
    lm_lines_end(&g_out);

    unsigned char guard[32];
    SHA256_Final(guard, &final_guard);
    uint64_t checksum = 0;
    for (int i = 0; i < 8; i++) checksum = (checksum << 8) | guard[i];
    lm_lines_begin(&g_out, "verified", lm_now_ns());
    char text[24];
    snprintf(text, sizeof(text), "0x%016" PRIx64, checksum);
    lm_lines_str(&g_out, "checksum", text);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    pthread_barrier_destroy(&g_start_barrier);
    pthread_barrier_destroy(&g_end_barrier);
    pthread_cond_destroy(&g_done_cond);
    free(workers);
    free(g_slice_crc32c);
    free(g_slice_sha256);
    if (g_pool_targets != NULL) {
        for (size_t i = 0; i < g_pool_count; i++) free(g_pool_targets[i]);
        free(g_pool_targets);
    }
    lm_lines_free(&g_out);
    lm_finish();

    if (body_mismatch) return 1;
    if (any_error) return 4;
    return 0;
}
