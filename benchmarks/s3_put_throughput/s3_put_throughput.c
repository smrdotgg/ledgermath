/* s3_put_throughput: multi-connection concurrent S3 write throughput benchmark.
 *
 * Measures sustained aggregate S3 write throughput across `concurrency`
 * parallel worker threads (1..512), supporting:
 *   1. mode=put : parallel single-object PUT timed sweep (e.g., 4 KiB write RPS,
 *      16 MiB / 64 MiB ingest) over duration_ms, with single_prefix or
 *      spread_prefix (00/..ff/) key topologies and unique per-request keys.
 *   2. mode=mpu : full end-to-end S3 Multipart Upload lifecycle for large
 *      objects (e.g., 1 GiB / 10 GiB): CreateMultipartUpload -> parallel
 *      UploadPart across concurrency workers -> CompleteMultipartUpload
 *      (verifying HTTP 200 with <CompleteMultipartUploadResult> and no
 *      <Error>), followed outside the timed window by DELETE /<key> (or
 *      AbortMultipartUpload on any failure).
 *
 * Payloads are streamed on-the-fly from a fixed 64 KiB buffer per worker
 * thread filled with the deterministic mix64 Fixture pattern (zero large RAM
 * allocations, ~16 MiB buffer memory at concurrency=256 even for 10 GiB MPUs).
 *
 * Supports HTTPS (AWS-LC TLS 1.2/1.3) and plaintext HTTP (VPC Gateway Endpoint
 * comparison), SigV4 (s3), S3 Express One Zone (s3express), and unsigned local
 * stand-in (none), plus payload_hash modes unsigned (UNSIGNED-PAYLOAD), crc32c
 * (UNSIGNED-PAYLOAD + x-amz-checksum-crc32c), and sha256 (full SHA-256).
 * Connections spread across resolved DNS A records per worker.
 */
#include "lm_s3_common.h"
#include "lm_hist.h"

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
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "s3_put_throughput requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-s3_put_throughput/1"
#define STREAM_BUF_BYTES 65536
#define RESP_BODY_CAP 8192
#define CTRL_BODY_CAP 65536
#define MAX_CONCURRENCY 512
#define MAX_MPU_PARTS 10000
#define MIN_MPU_PART_BYTES (5ULL * 1024ULL * 1024ULL)
#define MAX_SAMPLE_SECS 1024
#define MAX_DISTINCT_IPS 256
#define DEADLINE_REPEAT_MS 5
/* Exponential jittered backoff on HTTP 503 SlowDown (2 ms doubling to 50 ms). */
#define BACKOFF_INITIAL_US 2000ULL
#define BACKOFF_MAX_US 50000ULL
#define PUT_CLEANUP_BUDGET_MS 15000
#define DEFAULT_COMPLETE_TIMEOUT_MS 120000ULL
#define DEFAULT_CLEANUP_RESERVE_MS 20000ULL
#define MAX_OP_TIMEOUT_MS 600000ULL

#ifndef sigev_notify_thread_id
#define sigev_notify_thread_id _sigev_un._tid
#endif

typedef enum { MODE_PUT = 0, MODE_MPU = 1 } write_mode;
typedef enum { KEY_SINGLE_PREFIX = 0, KEY_SPREAD_PREFIX = 1 } key_mode;
typedef enum { SCHEME_HTTPS = 0, SCHEME_HTTP = 1 } scheme_mode;
typedef enum { HASH_UNSIGNED = 0, HASH_CRC32C = 1, HASH_SHA256 = 2 } payload_hash_mode;

typedef enum {
    TASK_NONE = 0,
    TASK_PUT_SAMPLE,
    TASK_PUT_CLEANUP,
    TASK_MPU_PARTS,
    TASK_SHUTDOWN
} worker_task;

static const char *mode_name(write_mode m) { return m == MODE_MPU ? "mpu" : "put"; }
static const char *key_mode_name(key_mode k) { return k == KEY_SPREAD_PREFIX ? "spread_prefix" : "single_prefix"; }
static const char *scheme_name(scheme_mode s) { return s == SCHEME_HTTP ? "http" : "https"; }
static const char *payload_hash_name(payload_hash_mode h) {
    switch (h) {
    case HASH_UNSIGNED: return "unsigned";
    case HASH_CRC32C: return "crc32c";
    case HASH_SHA256: return "sha256";
    }
    return "unsigned";
}

static struct {
    write_mode mode;
    uint64_t object_bytes;
    uint64_t part_bytes;
    uint32_t num_parts;
    uint64_t last_part_bytes;
    char key_prefix[516];
    key_mode key_mode;
    unsigned concurrency;
    uint64_t duration_ms;
    uint64_t timeout_ms;
    uint64_t complete_timeout_ms;
    uint64_t cleanup_reserve_ms;
    uint64_t run_deadline_ms;
    scheme_mode scheme;
    payload_hash_mode payload_hash;
    bool cleanup;
    const char *ca_file;
    const char *resolv_conf;
    lm_s3_auth_mode auth;
} P;

typedef struct {
    char sha256_hex[65];
    char sha256_b64[48];
    char crc32c_b64[16];
} payload_digest;

static lm_s3_service S;
static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static char g_run_nonce[17];
static payload_digest g_main_digest; /* put: object_bytes; mpu: part_bytes */
static payload_digest g_last_digest; /* mpu: last_part_bytes */
static lm_lines g_out;

/* Distinct connected IPv4 addresses (protected by g_ips_mu on connect only). */
static pthread_mutex_t g_ips_mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t g_distinct_ips[MAX_DISTINCT_IPS];
static unsigned g_distinct_ip_count;

/* Barrier-coordinated sample state (mutated by main between barriers). */
static pthread_barrier_t g_ready_barrier;
static pthread_barrier_t g_start_barrier;
static pthread_barrier_t g_end_barrier;
static worker_task g_task;
static unsigned g_sample_index;
static bool g_sample_counted;
static uint64_t g_process_start_mono_ns;    /* CLOCK_MONOTONIC at process start */
static uint64_t g_run_hard_deadline_ns;     /* CLOCK_MONOTONIC: overall Run hard deadline (0 if unbounded) */
static uint64_t g_run_work_deadline_ns;     /* CLOCK_MONOTONIC: stop dispatching new work to preserve cleanup window */
static uint64_t g_mpu_work_deadline_ns;     /* CLOCK_MONOTONIC: per-sample absolute deadline for MPU work */
static uint64_t g_sample_start_ns;          /* lm_now_ns() at sample start (for per_second_bps) */
static uint64_t g_sample_deadline_ns;       /* CLOCK_MONOTONIC: no PUT starts after it */
static uint64_t g_sample_hard_deadline_ns;  /* CLOCK_MONOTONIC: hard cut-off for PUT/cleanup */
static _Atomic unsigned g_conn_seq;

/* MPU sample state shared across workers during TASK_MPU_PARTS. */
typedef struct {
    bool ok;
    char etag[256];
    uint64_t done_ns;
    uint64_t lat_ns;
    uint64_t bytes;
} mpu_part_result;

static char g_mpu_target_key[3 * 1024 + 32];
static char g_mpu_upload_id_enc[3072];
static mpu_part_result *g_mpu_parts;
static _Atomic uint32_t g_mpu_next_part;
static _Atomic bool g_mpu_abort;

typedef struct {
    unsigned id;
    unsigned reopens;
    pthread_t thread;
    lm_s3_conn conn;
    uint64_t rcvtimeo_ms;
    uint64_t sndtimeo_ms;
    timer_t deadline_timer;
    _Alignas(8) unsigned char buf[STREAM_BUF_BYTES];
    unsigned char resp_body[RESP_BODY_CAP];
    SHA256_CTX digest_acc;
    lm_hist lat;
    uint64_t backoff_rng;
    uint64_t backoff_us;

    /* Per-sample counters (worker writes during sample, main reads after end_barrier). */
    uint64_t sample_bytes;
    uint64_t sample_ok;
    uint64_t sample_failed;
    uint64_t sample_cut;
    uint64_t sample_conns_opened;
    uint64_t sample_seq_count;
    uint64_t sample_sec_bytes[MAX_SAMPLE_SECS];
    unsigned sample_statuses[1000];
    unsigned sample_failures[LM_S3_F_COUNT];

    /* Cleanup counters (worker writes during TASK_PUT_CLEANUP). */
    uint64_t cleanup_deleted;
    uint64_t cleanup_failed;
} worker_t;

/* ---- Castagnoli CRC32C (RFC 3720 / AWS S3 CRC32C) ---- */

static uint32_t g_crc32c_tab[8][256];

static void crc32c_init_tables(void) {
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) c = (c & 1U) ? (0x82f63b78U ^ (c >> 1)) : (c >> 1);
        g_crc32c_tab[0][i] = c;
    }
    for (int t = 1; t < 8; t++) {
        for (uint32_t i = 0; i < 256; i++) {
            uint32_t c = g_crc32c_tab[t - 1][i];
            g_crc32c_tab[t][i] = g_crc32c_tab[0][c & 0xffU] ^ (c >> 8);
        }
    }
}

static uint32_t crc32c_update(uint32_t crc, const unsigned char *data, size_t len) {
    size_t i = 0;
    while (i + 8 <= len) {
        uint32_t lo = (uint32_t)data[i] | ((uint32_t)data[i + 1] << 8) | ((uint32_t)data[i + 2] << 16) | ((uint32_t)data[i + 3] << 24);
        uint32_t hi = (uint32_t)data[i + 4] | ((uint32_t)data[i + 5] << 8) | ((uint32_t)data[i + 6] << 16) | ((uint32_t)data[i + 7] << 24);
        lo ^= crc;
        crc = g_crc32c_tab[7][lo & 0xffU] ^ g_crc32c_tab[6][(lo >> 8) & 0xffU] ^
              g_crc32c_tab[5][(lo >> 16) & 0xffU] ^ g_crc32c_tab[4][(lo >> 24) & 0xffU] ^
              g_crc32c_tab[3][hi & 0xffU] ^ g_crc32c_tab[2][(hi >> 8) & 0xffU] ^
              g_crc32c_tab[1][(hi >> 16) & 0xffU] ^ g_crc32c_tab[0][(hi >> 24) & 0xffU];
        i += 8;
    }
    while (i < len) {
        crc = g_crc32c_tab[0][(crc ^ data[i]) & 0xffU] ^ (crc >> 8);
        i++;
    }
    return crc;
}

/* ---- deterministic mix64 payload streaming & digest precomputation ---- */

static void fill_payload_chunk(unsigned char *buf, uint64_t offset, size_t len) {
    size_t full_words = len / 8;
    uint64_t *wptr = (uint64_t *)(void *)buf;
    uint64_t off = offset;
    for (size_t i = 0; i < full_words; i++, off += 8) {
        wptr[i] = lm_fixture_word(off);
    }
    size_t rem = len - full_words * 8;
    if (rem > 0) {
        uint64_t word = lm_fixture_word(off);
        for (size_t k = 0; k < rem; k++) {
            buf[full_words * 8 + k] = (unsigned char)(word >> (8 * k));
        }
    }
}

static void compute_payload_digest(uint64_t len, payload_digest *out) {
    memset(out, 0, sizeof(*out));
    if (P.payload_hash == HASH_UNSIGNED) return;
    _Alignas(8) unsigned char chunk[STREAM_BUF_BYTES];
    SHA256_CTX sha;
    uint32_t crc = 0xffffffffU;
    if (P.payload_hash == HASH_SHA256) SHA256_Init(&sha);
    for (uint64_t pos = 0; pos < len; ) {
        size_t take = (len - pos) < sizeof(chunk) ? (size_t)(len - pos) : sizeof(chunk);
        fill_payload_chunk(chunk, pos, take);
        if (P.payload_hash == HASH_SHA256) SHA256_Update(&sha, chunk, take);
        else if (P.payload_hash == HASH_CRC32C) crc = crc32c_update(crc, chunk, take);
        pos += take;
    }
    if (P.payload_hash == HASH_SHA256) {
        static const char hex[] = "0123456789abcdef";
        unsigned char raw[32];
        SHA256_Final(raw, &sha);
        for (int i = 0; i < 32; i++) {
            out->sha256_hex[2 * i] = hex[raw[i] >> 4];
            out->sha256_hex[2 * i + 1] = hex[raw[i] & 15];
        }
        out->sha256_hex[64] = '\0';
        lm_base64(raw, 32, out->sha256_b64);
    } else if (P.payload_hash == HASH_CRC32C) {
        crc = ~crc;
        unsigned char be[4] = {
            (unsigned char)(crc >> 24),
            (unsigned char)(crc >> 16),
            (unsigned char)(crc >> 8),
            (unsigned char)(crc)
        };
        lm_base64(be, 4, out->crc32c_b64);
    }
}

/* ---- URI query component encoding (RFC 3986 unreserved only) ---- */

static size_t uri_encode_component(const char *src, char *dst, size_t cap) {
    static const char digits[] = "0123456789ABCDEF";
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p; p++) {
        unsigned char c = *p;
        bool keep = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                    c == '-' || c == '.' || c == '_' || c == '~';
        if (o + (keep ? 1 : 3) >= cap) return 0;
        if (keep) {
            dst[o++] = (char)c;
        } else {
            dst[o++] = '%';
            dst[o++] = digits[c >> 4];
            dst[o++] = digits[c & 15];
        }
    }
    dst[o] = '\0';
    return o;
}

/* ---- parameters & service configuration ---- */

static void read_params(void) {
    const char *mode = lm_param("mode", "put");
    if (strcmp(mode, "put") == 0) P.mode = MODE_PUT;
    else if (strcmp(mode, "mpu") == 0) P.mode = MODE_MPU;
    else lm_usage("parameter mode must be put or mpu, got \"%s\"", mode);

    const char *default_obj = (P.mode == MODE_MPU) ? (lm_quick() ? "262144" : "1073741824") : "65536";
    P.object_bytes = lm_param_u64("object_bytes", default_obj);
    if (P.mode == MODE_PUT) {
        if (P.object_bytes == 0 || P.object_bytes > (5ULL << 30)) {
            lm_usage("parameter object_bytes in put mode must be 1 to 5368709120");
        }
    } else {
        if (P.object_bytes == 0 || P.object_bytes > (100ULL << 30)) {
            lm_usage("parameter object_bytes in mpu mode must be 1 to 107374182400");
        }
        const char *default_part = lm_quick() ? "262144" : "16777216";
        P.part_bytes = lm_param_u64("part_bytes", default_part);
        if (P.part_bytes == 0 || P.part_bytes > (5ULL << 30)) {
            lm_usage("parameter part_bytes must be 1 to 5368709120");
        }
        uint64_t np = (P.object_bytes + P.part_bytes - 1) / P.part_bytes;
        if (np == 0 || np > MAX_MPU_PARTS) {
            lm_usage("mpu part count (object_bytes / part_bytes) must be 1 to %d, got %" PRIu64, MAX_MPU_PARTS, np);
        }
        if (np > 1 && P.part_bytes < MIN_MPU_PART_BYTES) {
            lm_usage("parameter part_bytes must be at least %" PRIu64 " (5 MiB) for multi-part uploads (num_parts=%" PRIu64 "), got %" PRIu64,
                     (uint64_t)MIN_MPU_PART_BYTES, np, P.part_bytes);
        }
        P.num_parts = (uint32_t)np;
        P.last_part_bytes = P.object_bytes - (uint64_t)(P.num_parts - 1) * P.part_bytes;
    }

    const char *prefix = lm_param("key_prefix", "scratch/s3_put_throughput/v1");
    size_t plen = strlen(prefix);
    while (plen > 0 && prefix[plen - 1] == '/') plen--;
    if (plen == 0 || prefix[0] == '/' || plen > 512) {
        lm_usage("parameter key_prefix must be 1 to 512 bytes and not start with /");
    }
    memcpy(P.key_prefix, prefix, plen);
    P.key_prefix[plen] = '\0';

    const char *km = lm_param("key_mode", "single_prefix");
    if (strcmp(km, "single_prefix") == 0) P.key_mode = KEY_SINGLE_PREFIX;
    else if (strcmp(km, "spread_prefix") == 0) P.key_mode = KEY_SPREAD_PREFIX;
    else lm_usage("parameter key_mode must be single_prefix or spread_prefix, got \"%s\"", km);

    uint64_t conc = lm_param_u64("concurrency", "2");
    if (conc == 0 || conc > MAX_CONCURRENCY) {
        lm_usage("parameter concurrency must be 1 to %d, got %" PRIu64, MAX_CONCURRENCY, conc);
    }
    P.concurrency = (unsigned)conc;

    if (P.mode == MODE_PUT) {
        P.duration_ms = lm_param_u64("duration_ms", "200");
        if (P.duration_ms < 10 || P.duration_ms > 600000) {
            lm_usage("parameter duration_ms must be 10 to 600000");
        }
        if (lm_quick() && P.duration_ms > 200) P.duration_ms = 200;
    }

    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms == 0 || P.timeout_ms > MAX_OP_TIMEOUT_MS) {
        lm_usage("parameter timeout_ms must be 1 to %" PRIu64, (uint64_t)MAX_OP_TIMEOUT_MS);
    }

    bool complete_set = false;
    uint64_t complete_ms = lm_s3_optional_u64_param("complete_timeout_ms", MAX_OP_TIMEOUT_MS, &complete_set);
    if (complete_set) {
        if (complete_ms == 0) lm_usage("parameter complete_timeout_ms must be 1 to %" PRIu64, (uint64_t)MAX_OP_TIMEOUT_MS);
        P.complete_timeout_ms = complete_ms;
    } else {
        P.complete_timeout_ms = P.timeout_ms > DEFAULT_COMPLETE_TIMEOUT_MS ? P.timeout_ms : DEFAULT_COMPLETE_TIMEOUT_MS;
    }

    const char *run_dl_env = getenv("LM_RUN_DEADLINE_MS");
    if (run_dl_env != NULL && run_dl_env[0] != '\0') {
        char *end = NULL;
        errno = 0;
        unsigned long long v = strtoull(run_dl_env, &end, 10);
        if (errno != 0 || end == run_dl_env || *end != '\0' || run_dl_env[0] == '-' || v < 100 || v > 3600000ULL) {
            lm_usage("LM_RUN_DEADLINE_MS must be 100 to 3600000, got \"%s\"", run_dl_env);
        }
        P.run_deadline_ms = (uint64_t)v;
    }

    bool reserve_set = false;
    uint64_t reserve_ms = lm_s3_optional_u64_param("cleanup_reserve_ms", 300000ULL, &reserve_set);
    if (reserve_set) {
        if (reserve_ms == 0) lm_usage("parameter cleanup_reserve_ms must be 1 to 300000");
        P.cleanup_reserve_ms = reserve_ms;
    } else if (P.run_deadline_ms > 0 && P.run_deadline_ms < 3ULL * DEFAULT_CLEANUP_RESERVE_MS) {
        uint64_t scaled = P.run_deadline_ms / 3ULL;
        P.cleanup_reserve_ms = scaled > 0 ? scaled : 1ULL;
    } else {
        P.cleanup_reserve_ms = DEFAULT_CLEANUP_RESERVE_MS;
    }
    if (P.run_deadline_ms > 0 && P.cleanup_reserve_ms >= P.run_deadline_ms) {
        P.cleanup_reserve_ms = P.run_deadline_ms / 2ULL;
        if (P.cleanup_reserve_ms == 0) P.cleanup_reserve_ms = 1ULL;
    }

    const char *scheme = lm_param("scheme", "https");
    if (strcmp(scheme, "https") == 0) P.scheme = SCHEME_HTTPS;
    else if (strcmp(scheme, "http") == 0) P.scheme = SCHEME_HTTP;
    else lm_usage("parameter scheme must be https or http, got \"%s\"", scheme);

    const char *ph = lm_param("payload_hash", "unsigned");
    if (strcmp(ph, "unsigned") == 0) P.payload_hash = HASH_UNSIGNED;
    else if (strcmp(ph, "crc32c") == 0) P.payload_hash = HASH_CRC32C;
    else if (strcmp(ph, "sha256") == 0) P.payload_hash = HASH_SHA256;
    else lm_usage("parameter payload_hash must be unsigned, crc32c, or sha256, got \"%s\"", ph);

    /* Optional parameter: defaults to true even outside --quick. */
    const char *cleanup = getenv("LM_PARAM_CLEANUP");
    if (cleanup == NULL || cleanup[0] == '\0' || strcmp(cleanup, "true") == 0 || strcmp(cleanup, "1") == 0) {
        P.cleanup = true;
    } else if (strcmp(cleanup, "false") == 0 || strcmp(cleanup, "0") == 0) {
        P.cleanup = false;
    } else {
        lm_usage("parameter cleanup must be true or false, got \"%s\"", cleanup);
    }

    if (P.scheme == SCHEME_HTTPS) {
        P.ca_file = lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    } else {
        const char *ca = getenv("LM_PARAM_CA_FILE");
        P.ca_file = (ca != NULL && ca[0] != '\0') ? ca : "/etc/pki/tls/certs/ca-bundle.crt";
    }
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
    P.auth = lm_s3_parse_auth(lm_param("auth", "sigv4"));

    if (P.scheme == SCHEME_HTTP && P.auth != LM_S3_AUTH_NONE && P.payload_hash != HASH_SHA256) {
        lm_usage("parameter payload_hash must be sha256 when scheme=http and auth=%s (AWS S3 rejects UNSIGNED-PAYLOAD over plaintext HTTP)",
                 lm_s3_auth_service(P.auth));
    }
}

static const char *env_required_local(const char *name) {
    const char *value = getenv(name);
    if (value == NULL || value[0] == '\0') lm_usage("%s is not set", name);
    return value;
}

/* Parses LM_SERVICE_ENDPOINT allowing https:// (always) and http:// (when
 * scheme=http). When scheme=http and LM_SERVICE_ENDPOINT is https://<host>
 * with no explicit port (as runner/run.py supplies for s3_scratch), switches
 * port to 80 so plaintext HTTP hits the VPC Gateway Endpoint on port 80. */
static void read_service_with_scheme(lm_s3_service *s, lm_s3_auth_mode auth, scheme_mode scheme) {
    memset(s, 0, sizeof(*s));
    const char *endpoint = env_required_local("LM_SERVICE_ENDPOINT");
    const char *host = NULL;
    uint16_t default_port = (scheme == SCHEME_HTTP) ? 80 : 443;
    if (strncmp(endpoint, "https://", 8) == 0) {
        host = endpoint + 8;
    } else if (scheme == SCHEME_HTTP && strncmp(endpoint, "http://", 7) == 0) {
        host = endpoint + 7;
    } else {
        lm_usage(scheme == SCHEME_HTTP
                     ? "LM_SERVICE_ENDPOINT must start with https:// or http://"
                     : "LM_SERVICE_ENDPOINT must start with https://");
    }
    const char *end = host;
    while (*end && *end != ':' && *end != '/') end++;
    size_t host_len = (size_t)(end - host);
    if (host_len == 0 || host_len >= sizeof(s->host)) {
        lm_usage("LM_SERVICE_ENDPOINT has no host, or one longer than 253 bytes");
    }
    for (const char *p = host; p < end; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '.')) {
            lm_usage("LM_SERVICE_ENDPOINT's host must be a DNS name");
        }
    }
    memcpy(s->host, host, host_len);
    s->host[host_len] = '\0';
    s->port = default_port;
    if (*end == ':') {
        char *after = NULL;
        unsigned long port = strtoul(end + 1, &after, 10);
        if (after == end + 1 || port == 0 || port > 65535) lm_usage("LM_SERVICE_ENDPOINT has a bad port");
        s->port = (uint16_t)port;
        end = after;
    }
    if (*end == '/' && end[1] == '\0') end++;
    if (*end != '\0') lm_usage("LM_SERVICE_ENDPOINT must have no path");
    if (s->port == default_port) snprintf(s->host_header, sizeof(s->host_header), "%s", s->host);
    else snprintf(s->host_header, sizeof(s->host_header), "%s:%u", s->host, s->port);

    if (auth == LM_S3_AUTH_NONE) return;
    s->region = env_required_local("LM_SERVICE_REGION");
    for (const char *p = s->region; *p; p++) {
        if (!(islower((unsigned char)*p) || isdigit((unsigned char)*p) || *p == '-')) {
            lm_usage("LM_SERVICE_REGION must be a Region code such as us-east-2");
        }
    }
    s->key_id = env_required_local("LM_SERVICE_AWS_ACCESS_KEY_ID");
    s->secret = env_required_local("LM_SERVICE_AWS_SECRET_ACCESS_KEY");
    s->token = getenv("LM_SERVICE_AWS_SESSION_TOKEN");
    if (s->token != NULL && s->token[0] == '\0') s->token = NULL;
    size_t id_len = strlen(s->key_id);
    bool id_ok = id_len >= 16 && id_len <= 128;
    for (const char *p = s->key_id; *p; p++) id_ok = id_ok && (isupper((unsigned char)*p) || isdigit((unsigned char)*p));
    if (!id_ok) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID is not an access key ID (16 to 128 capital letters and digits)");
    if (strlen(s->secret) < 16) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY is shorter than any secret key (16 characters)");
    if (s->token != NULL && strlen(s->token) < 16) lm_usage("LM_SERVICE_AWS_SESSION_TOKEN is shorter than any session token (16 characters)");
    for (const char *p = s->secret; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY holds a character no secret key holds");
    }
    for (const char *p = s->token ? s->token : ""; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SESSION_TOKEN holds a character no session token holds");
    }
    if (!lm_secret_add(LM_S3_SECRET_KEY_ID, s->key_id, id_len)) {
        lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID could be mistaken for the stream's own text");
    }
    if (!lm_secret_add(LM_S3_SECRET_KEY, s->secret, strlen(s->secret))) {
        lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY could be mistaken for the stream's own text");
    }
    if (s->token != NULL && !lm_secret_add(LM_S3_SECRET_TOKEN, s->token, strlen(s->token))) {
        lm_usage("LM_SERVICE_AWS_SESSION_TOKEN could be mistaken for the stream's own text");
    }
}

static void init_run_nonce(void) {
    unsigned char raw[8];
    if (getrandom(raw, sizeof(raw), 0) != (ssize_t)sizeof(raw)) lm_die("getrandom: %s", strerror(errno));
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < sizeof(raw); i++) {
        g_run_nonce[2 * i] = hex[raw[i] >> 4];
        g_run_nonce[2 * i + 1] = hex[raw[i] & 15];
    }
    g_run_nonce[16] = '\0';
}

static unsigned counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) return lm_quick() ? 2 : 3;
    unsigned n = (unsigned)strtoul(text, NULL, 10);
    return n == 0 ? 1 : n;
}

static uint64_t rusage_user_ns(const struct rusage *ru) {
    return (uint64_t)ru->ru_utime.tv_sec * 1000000000ULL + (uint64_t)ru->ru_utime.tv_usec * 1000ULL;
}

static uint64_t rusage_sys_ns(const struct rusage *ru) {
    return (uint64_t)ru->ru_stime.tv_sec * 1000000000ULL + (uint64_t)ru->ru_stime.tv_usec * 1000ULL;
}

/* ---- per-worker DNS A-record spread & HTTPS/HTTP transport ---- */

static void record_connected_ip(uint32_t addr) {
    pthread_mutex_lock(&g_ips_mu);
    bool seen = false;
    for (unsigned i = 0; i < g_distinct_ip_count; i++) {
        if (g_distinct_ips[i] == addr) {
            seen = true;
            break;
        }
    }
    if (!seen && g_distinct_ip_count < MAX_DISTINCT_IPS) {
        g_distinct_ips[g_distinct_ip_count++] = addr;
    }
    pthread_mutex_unlock(&g_ips_mu);
}

static void conn_close(worker_t *w, bool notify) {
    if (!w->conn.open) return;
    if (P.scheme == SCHEME_HTTPS && notify && w->conn.tls != NULL) lm_tls_shutdown(w->conn.tls);
    if (w->conn.fd >= 0) close(w->conn.fd);
    w->conn.fd = -1;
    if (w->conn.tls != NULL) {
        lm_tls_free(w->conn.tls);
        w->conn.tls = NULL;
    }
    w->conn.open = false;
}

static void set_rcvtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_RCVTIMEO: %s", strerror(errno));
    w->rcvtimeo_ms = ms;
}

static void set_sndtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_SNDTIMEO: %s", strerror(errno));
    w->sndtimeo_ms = ms;
}

static uint64_t min_deadline(uint64_t a, uint64_t b) {
    if (a == 0) return b;
    if (b == 0) return a;
    return a < b ? a : b;
}

static uint64_t deadline_after_ms(uint64_t now_ns, uint64_t ms, uint64_t cap_ns) {
    uint64_t d = now_ns + ms * 1000000ULL;
    return min_deadline(d, cap_ns);
}

static uint64_t ms_before_deadline(uint64_t deadline_ns) {
    if (deadline_ns == 0) return P.timeout_ms;
    uint64_t now = lm_s3_monotonic_ns();
    if (now >= deadline_ns) return 0;
    uint64_t left_ms = (deadline_ns - now + 999999ULL) / 1000000ULL;
    return left_ms > MAX_OP_TIMEOUT_MS ? MAX_OP_TIMEOUT_MS : left_ms;
}

static void ensure_nofile_limit(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) != 0) lm_die("getrlimit(RLIMIT_NOFILE): %s", strerror(errno));
    rlim_t need_fds = (rlim_t)P.concurrency + 64;
    if (rl.rlim_cur != RLIM_INFINITY && rl.rlim_cur < need_fds) {
        if (rl.rlim_max == RLIM_INFINITY || rl.rlim_max >= need_fds) {
            struct rlimit raised = rl;
            raised.rlim_cur = need_fds;
            if (setrlimit(RLIMIT_NOFILE, &raised) != 0) {
                lm_die("RLIMIT_NOFILE soft limit (%llu) is below required minimum %llu (concurrency %u + 64) and could not be raised: %s",
                       (unsigned long long)rl.rlim_cur, (unsigned long long)need_fds, P.concurrency, strerror(errno));
            }
        } else {
            lm_die("RLIMIT_NOFILE hard limit (%llu) is below required minimum %llu (concurrency %u + 64); raise ulimit -n",
                   (unsigned long long)rl.rlim_max, (unsigned long long)need_fds, P.concurrency);
        }
    }
}

static bool conn_check_idle(worker_t *w) {
    if (!w->conn.open) return false;
    if (P.scheme == SCHEME_HTTPS) {
        return lm_tls_check_idle(w->conn.tls, w->conn.fd) == LM_TLS_IDLE;
    }
    unsigned char byte = 0;
    ssize_t n = recv(w->conn.fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return true;
    return false;
}

/* Resolves DNS A records, selects (worker_id + conn_seq) % addr_count for VIP
 * spread (falling back across remaining A records on connect refused/unreach),
 * and performs TLS handshake when scheme == https. */
static bool conn_open(worker_t *w, int *out_fail_kind, uint64_t deadline_ns) {
    uint64_t timeout_ms = ms_before_deadline(deadline_ns);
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
    size_t reply_read = (size_t)got < sizeof(dns_buf) ? (size_t)got : sizeof(dns_buf);
    lm_dns_reply reply;
    const char *why = lm_dns_parse(dns_buf, reply_read, &reply);
    if (why == NULL) {
        if (reply.id != q.id) why = "id mismatch";
        else if (!reply.qr) why = "not a response";
        else if (!reply.has_question || !lm_dns_name_is(dns_buf, reply_read, reply.qname_at, S.host) || reply.qtype != LM_DNS_TYPE_A) {
            why = "question mismatch";
        } else if (reply.tc) why = "truncated";
        else if (reply.rcode != 0) why = "rcode != NOERROR";
        else if (!reply.has_address) why = "no A record";
    }
    if (why != NULL) {
        if (out_fail_kind != NULL) *out_fail_kind = LM_S3_F_DNS;
        return false;
    }

    /* Collect every distinct A record owned by the CNAME chain's target. */
    char canon_name[LM_DNS_NAME_MAX];
    lm_dns_name_text(dns_buf, reply_read, reply.canonical_at, canon_name);
    uint32_t addrs[LM_DNS_MAX_RECORDS];
    unsigned addr_count = 0;
    for (unsigned i = 0; i < reply.answers && addr_count < LM_DNS_MAX_RECORDS; i++) {
        const lm_dns_record *rec = &reply.answer[i];
        if (rec->type != LM_DNS_TYPE_A || rec->class_ != 1 || rec->rdlength != 4) continue;
        if (!lm_dns_name_is(dns_buf, reply_read, rec->owner_at, canon_name)) continue;
        bool dup = false;
        for (unsigned k = 0; k < addr_count; k++) {
            if (addrs[k] == rec->a) { dup = true; break; }
        }
        if (!dup) addrs[addr_count++] = rec->a;
    }
    if (addr_count == 0) {
        addrs[0] = reply.address;
        addr_count = 1;
    }

    unsigned num = atomic_fetch_add_explicit(&g_conn_seq, 1, memory_order_relaxed);
    unsigned start_idx = (w->id + w->reopens++) % addr_count;
    int last_err = ECONNREFUSED;
    int fd = -1;
    uint32_t chosen_addr = addrs[start_idx];

    for (unsigned attempt = 0; attempt < addr_count; attempt++) {
        uint64_t left_ms = ms_before_deadline(deadline_ns);
        if (left_ms == 0) {
            if (out_fail_kind != NULL) *out_fail_kind = LM_S3_F_TIMEOUT;
            return false;
        }
        chosen_addr = addrs[(start_idx + attempt) % addr_count];
        fd = lm_s3_new_tcp_socket(left_ms);
        struct sockaddr_in peer;
        memset(&peer, 0, sizeof(peer));
        peer.sin_family = AF_INET;
        peer.sin_port = htons(S.port);
        peer.sin_addr.s_addr = chosen_addr;
        if (connect(fd, (const struct sockaddr *)&peer, sizeof(peer)) == 0) {
            last_err = 0;
            break;
        }
        last_err = errno;
        close(fd);
        fd = -1;
        if (last_err != ECONNREFUSED && last_err != EHOSTUNREACH && last_err != ENETUNREACH) break;
    }

    if (fd < 0) {
        if (out_fail_kind != NULL) *out_fail_kind = lm_s3_failure_of_errno(last_err);
        return false;
    }

    w->conn.fd = fd;
    w->conn.address = chosen_addr;
    w->conn.number = num;
    w->conn.requests = 0;
    w->conn.open = true;
    w->conn.tls = NULL;
    w->rcvtimeo_ms = timeout_ms;
    w->sndtimeo_ms = timeout_ms;
    w->sample_conns_opened++;

    if (P.scheme == SCHEME_HTTPS) {
        w->conn.tls = lm_tls_new(S.host);
        if (w->conn.tls == NULL) lm_die("cannot make a TLS connection object");
        int e = lm_tls_handshake(w->conn.tls, w->conn.fd);
        if (e != LM_TLS_OK) {
            int fk = lm_s3_failure_of_tls(e == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : e);
            if (out_fail_kind != NULL) *out_fail_kind = fk;
            conn_close(w, false);
            return false;
        }
    }

    record_connected_ip(chosen_addr);
    return true;
}

static bool conn_write_all(worker_t *w, const void *data, size_t len, uint64_t deadline_ns, int *fail_kind, bool *late) {
    if (len == 0) return true;
    if (deadline_ns != 0) {
        uint64_t want = ms_before_deadline(deadline_ns);
        if (want == 0) {
            *late = true;
            *fail_kind = LM_S3_F_TIMEOUT;
            return false;
        }
        if (want != w->sndtimeo_ms) set_sndtimeo(w, want);
    }
    if (P.scheme == SCHEME_HTTPS) {
        int we = lm_tls_write(w->conn.tls, data, len);
        if (we == LM_TLS_OK) return true;
        if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) {
            *late = true;
            *fail_kind = LM_S3_F_TIMEOUT;
        } else {
            *fail_kind = lm_s3_failure_of_tls(we == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : we);
        }
        return false;
    }
    const unsigned char *p = (const unsigned char *)data;
    size_t left = len;
    while (left > 0) {
        if (deadline_ns != 0) {
            uint64_t want = ms_before_deadline(deadline_ns);
            if (want == 0) {
                *late = true;
                *fail_kind = LM_S3_F_TIMEOUT;
                return false;
            }
            if (want != w->sndtimeo_ms) set_sndtimeo(w, want);
        }
        ssize_t n = send(w->conn.fd, p, left, MSG_NOSIGNAL);
        if (n > 0) {
            p += (size_t)n;
            left -= (size_t)n;
            continue;
        }
        int saved = errno;
        if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) {
            *late = true;
            *fail_kind = LM_S3_F_TIMEOUT;
        } else {
            *fail_kind = lm_s3_failure_of_errno(saved);
        }
        return false;
    }
    return true;
}

static long conn_read(worker_t *w, void *buf, size_t cap, uint64_t deadline_ns, bool *late, int *http_errno) {
    if (deadline_ns != 0) {
        uint64_t want = ms_before_deadline(deadline_ns);
        if (want == 0) {
            *late = true;
            return -1;
        }
        if (want != w->rcvtimeo_ms) set_rcvtimeo(w, want);
    }
    if (P.scheme == SCHEME_HTTPS) {
        long n = lm_tls_read(w->conn.tls, buf, cap);
        if (n < 0 && deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) *late = true;
        return n;
    }
    ssize_t n = recv(w->conn.fd, buf, cap, 0);
    if (n < 0) {
        *http_errno = errno;
        if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) *late = true;
        return -1;
    }
    return (long)n;
}

static int classify_read_failure(const worker_t *w, long n, bool late, int http_errno) {
    if (late) return LM_S3_F_TIMEOUT;
    if (P.scheme == SCHEME_HTTPS) {
        int e = (int)-n;
        return lm_s3_failure_of_tls(e == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : e);
    }
    return lm_s3_failure_of_errno(http_errno);
}

static size_t conn_pending(const worker_t *w) {
    return P.scheme == SCHEME_HTTPS ? lm_tls_pending(w->conn.tls) : 0;
}

/* ---- HTTP request builder (thread-safe, zero global mutable state) ---- */

static size_t build_http_request(char *out, size_t cap,
                                 const char *method,
                                 const char *canonical_uri,
                                 const char *http_query,      /* "" or "uploads" or "partNumber=1&uploadId=..." */
                                 const char *canonical_query, /* "" or "uploads=" or "partNumber=1&uploadId=..." */
                                 uint64_t content_length,
                                 bool send_content_length,
                                 const char *payload_sha256,  /* hex or "UNSIGNED-PAYLOAD" or LM_S3_EMPTY_SHA256 */
                                 const char *extra_hdr_name,  /* optional checksum/algorithm header */
                                 const char *extra_hdr_val) {
    char cl_str[32];
    snprintf(cl_str, sizeof(cl_str), "%" PRIu64, content_length);
    const char *q_sep = (http_query[0] != '\0') ? "?" : "";

    if (P.auth == LM_S3_AUTH_NONE) {
        int n = snprintf(out, cap,
                         "%s %s%s%s HTTP/1.1\r\n"
                         "Host: %s\r\n"
                         "User-Agent: " USER_AGENT "\r\n"
                         "%s%s%s"
                         "x-amz-content-sha256: %s\r\n"
                         "%s%s%s%s"
                         "\r\n",
                         method, canonical_uri, q_sep, http_query,
                         S.host_header,
                         send_content_length ? "Content-Length: " : "",
                         send_content_length ? cl_str : "",
                         send_content_length ? "\r\n" : "",
                         payload_sha256,
                         extra_hdr_name ? extra_hdr_name : "",
                         extra_hdr_name ? ": " : "",
                         extra_hdr_name ? extra_hdr_val : "",
                         extra_hdr_name ? "\r\n" : "");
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

    lm_sigv4_header headers[8];
    size_t hc = 0;
    headers[hc++] = (lm_sigv4_header){ "host", S.host_header };
    if (send_content_length) headers[hc++] = (lm_sigv4_header){ "content-length", cl_str };
    headers[hc++] = (lm_sigv4_header){ "x-amz-content-sha256", payload_sha256 };
    headers[hc++] = (lm_sigv4_header){ "x-amz-date", amz_date };
    if (extra_hdr_name != NULL && extra_hdr_val != NULL) {
        headers[hc++] = (lm_sigv4_header){ extra_hdr_name, extra_hdr_val };
    }
    if (S.token != NULL) {
        headers[hc++] = (lm_sigv4_header){ token_hdr, S.token };
    }

    lm_sigv4_request sr = {
        .method = method,
        .canonical_uri = canonical_uri,
        .canonical_query = canonical_query,
        .headers = headers,
        .header_count = hc,
        .payload_sha256 = payload_sha256,
        .amz_date = amz_date,
        .region = S.region,
        .service = service,
        .access_key_id = S.key_id,
        .secret_access_key = S.secret,
    };
    lm_sigv4_result signed_;
    const char *why = lm_sigv4_sign(&sr, &signed_);
    if (why != NULL) lm_die("cannot sign request: %s", why);

    int n = snprintf(out, cap,
                     "%s %s%s%s HTTP/1.1\r\n"
                     "Host: %s\r\n"
                     "User-Agent: " USER_AGENT "\r\n"
                     "%s%s%s"
                     "x-amz-content-sha256: %s\r\n"
                     "x-amz-date: %s\r\n"
                     "%s%s%s%s"
                     "%s%s%s%s"
                     "Authorization: %s\r\n"
                     "\r\n",
                     method, canonical_uri, q_sep, http_query,
                     S.host_header,
                     send_content_length ? "Content-Length: " : "",
                     send_content_length ? cl_str : "",
                     send_content_length ? "\r\n" : "",
                     payload_sha256,
                     amz_date,
                     extra_hdr_name ? extra_hdr_name : "",
                     extra_hdr_name ? ": " : "",
                     extra_hdr_name ? extra_hdr_val : "",
                     extra_hdr_name ? "\r\n" : "",
                     S.token ? token_hdr : "", S.token ? ": " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                     signed_.authorization);
    OPENSSL_cleanse(&signed_, sizeof(signed_));
    if (n < 0 || (size_t)n >= cap) lm_die("request too long");
    return (size_t)n;
}

/* Reads a complete HTTP response (headers + body into body_buf) over w->conn. */
static bool read_http_response(worker_t *w, lm_http_response *resp,
                               unsigned char *body_buf, size_t body_cap,
                               uint64_t deadline_ns, int *fail_kind, bool *late) {
    lm_http_init(resp, body_buf, body_cap, LM_S3_MAX_HEAD);
    *fail_kind = -1;
    *late = false;
    unsigned char scratch[8192];

    for (;;) {
        int http_err = 0;
        long n = conn_read(w, scratch, sizeof(scratch), deadline_ns, late, &http_err);
        if (n > 0) {
            size_t off = 0;
            while (off < (size_t)n && resp->state != LM_HTTP_DONE && resp->state != LM_HTTP_ERROR) {
                size_t used = lm_http_feed(resp, scratch + off, (size_t)n - off);
                off += used;
                if (used == 0) break;
            }
            if (resp->state == LM_HTTP_ERROR) {
                *fail_kind = LM_S3_F_PROTOCOL;
                return false;
            }
            if (resp->state == LM_HTTP_DONE) {
                if (off < (size_t)n || conn_pending(w) > 0) {
                    *fail_kind = LM_S3_F_PROTOCOL;
                    return false;
                }
                return true;
            }
            continue;
        }
        if (n == 0) {
            lm_http_eof(resp);
            if (resp->state == LM_HTTP_DONE) return true;
            *fail_kind = LM_S3_F_EOF;
            return false;
        }
        *fail_kind = classify_read_failure(w, n, *late, http_err);
        return false;
    }
}

/* ---- key formatting ---- */

static void format_put_target(unsigned sample, unsigned worker_id, uint64_t seq, char *target, size_t cap) {
    char raw[768];
    int n;
    if (P.key_mode == KEY_SPREAD_PREFIX) {
        unsigned shard = (unsigned)(((uint64_t)sample * 131ULL + (uint64_t)worker_id * 17ULL + seq) & 0xffULL);
        n = snprintf(raw, sizeof(raw), "%s/%02x/%s/s%u/w%u/%" PRIu64,
                     P.key_prefix, shard, g_run_nonce, sample, worker_id, seq);
    } else {
        n = snprintf(raw, sizeof(raw), "%s/%s/s%u/w%u/%" PRIu64,
                     P.key_prefix, g_run_nonce, sample, worker_id, seq);
    }
    if (n < 0 || (size_t)n >= sizeof(raw)) lm_die("PUT key too long");
    if (cap < 2 || lm_sigv4_encode_path(raw, target + 1, cap - 1) == 0) lm_die("encoded PUT target too long");
    target[0] = '/';
}

static void format_mpu_target(unsigned sample, char *target, size_t cap) {
    char raw[768];
    int n;
    if (P.key_mode == KEY_SPREAD_PREFIX) {
        unsigned shard = (unsigned)((sample * 37U + (unsigned)g_run_nonce[0]) & 0xffU);
        n = snprintf(raw, sizeof(raw), "%s/%02x/%s/mpu/s%u", P.key_prefix, shard, g_run_nonce, sample);
    } else {
        n = snprintf(raw, sizeof(raw), "%s/%s/mpu/s%u", P.key_prefix, g_run_nonce, sample);
    }
    if (n < 0 || (size_t)n >= sizeof(raw)) lm_die("MPU key too long");
    if (cap < 2 || lm_sigv4_encode_path(raw, target + 1, cap - 1) == 0) lm_die("encoded MPU target too long");
    target[0] = '/';
}

static void record_sec_bytes(worker_t *w, uint64_t now_ns, uint64_t bytes) {
    uint64_t elapsed = now_ns >= g_sample_start_ns ? (now_ns - g_sample_start_ns) : 0;
    uint64_t sec = elapsed / 1000000000ULL;
    if (sec >= MAX_SAMPLE_SECS) sec = MAX_SAMPLE_SECS - 1;
    w->sample_sec_bytes[sec] += bytes;
}

/* ---- streaming PUT / UploadPart execution ---- */

static void select_payload_headers(const payload_digest *dig,
                                   const char **out_sha_hdr,
                                   const char **out_extra_name,
                                   const char **out_extra_val) {
    if (P.payload_hash == HASH_SHA256) {
        *out_sha_hdr = dig->sha256_hex;
        *out_extra_name = "x-amz-checksum-sha256";
        *out_extra_val = dig->sha256_b64;
    } else if (P.payload_hash == HASH_CRC32C) {
        *out_sha_hdr = "UNSIGNED-PAYLOAD";
        *out_extra_name = "x-amz-checksum-crc32c";
        *out_extra_val = dig->crc32c_b64;
    } else {
        *out_sha_hdr = "UNSIGNED-PAYLOAD";
        *out_extra_name = NULL;
        *out_extra_val = NULL;
    }
}

/* Executes one PUT (single object or MPU part) with deterministic streaming
 * mix64 payload from w->buf (64 KiB). Returns true if HTTP response was read
 * (check out_status for 2xx). */
static bool worker_do_put(worker_t *w,
                          const char *canonical_uri,
                          const char *query,
                          uint64_t body_bytes,
                          const payload_digest *dig,
                          uint64_t deadline_ns,
                          unsigned *out_status,
                          char *out_etag, size_t out_etag_cap,
                          uint64_t *out_t0, uint64_t *out_t1,
                          int *out_fail_kind, bool *out_late) {
    *out_status = 0;
    if (out_etag != NULL && out_etag_cap > 0) out_etag[0] = '\0';
    *out_fail_kind = -1;
    *out_late = false;

    if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) {
        *out_fail_kind = LM_S3_F_TIMEOUT;
        *out_late = true;
        return false;
    }

    if (w->conn.open && !conn_check_idle(w)) conn_close(w, false);
    if (!w->conn.open) {
        int fk = LM_S3_F_SYSTEM;
        if (!conn_open(w, &fk, deadline_ns)) {
            if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) {
                fk = LM_S3_F_TIMEOUT;
                *out_late = true;
            }
            *out_fail_kind = fk;
            return false;
        }
    }

    const char *sha_hdr = NULL, *extra_name = NULL, *extra_val = NULL;
    select_payload_headers(dig, &sha_hdr, &extra_name, &extra_val);

    char req_hdr[16384];
    size_t hdr_len = build_http_request(req_hdr, sizeof(req_hdr), "PUT",
                                        canonical_uri, query, query,
                                        body_bytes, true, sha_hdr,
                                        extra_name, extra_val);

    uint64_t t0 = lm_now_ns();
    *out_t0 = t0;

    int fk = -1;
    bool late = false;

    /* Fast path for small objects (<= 64 KiB): coalesce headers + body into a
     * single write so 4 KiB PUTs fit in one TLS record / TCP burst. */
    if (body_bytes <= STREAM_BUF_BYTES && hdr_len + (size_t)body_bytes <= sizeof(req_hdr)) {
        fill_payload_chunk((unsigned char *)w->buf, 0, (size_t)body_bytes);
        memcpy(req_hdr + hdr_len, w->buf, (size_t)body_bytes);
        bool wok = conn_write_all(w, req_hdr, hdr_len + (size_t)body_bytes, deadline_ns, &fk, &late);
        OPENSSL_cleanse(req_hdr, hdr_len);
        if (!wok) {
            conn_close(w, false);
            *out_fail_kind = fk;
            *out_late = late;
            return false;
        }
    } else {
        bool wok = conn_write_all(w, req_hdr, hdr_len, deadline_ns, &fk, &late);
        OPENSSL_cleanse(req_hdr, hdr_len);
        if (!wok) {
            conn_close(w, false);
            *out_fail_kind = fk;
            *out_late = late;
            return false;
        }
        uint64_t sent = 0;
        while (sent < body_bytes) {
            size_t chunk = (body_bytes - sent) < sizeof(w->buf) ? (size_t)(body_bytes - sent) : sizeof(w->buf);
            fill_payload_chunk(w->buf, sent, chunk);
            if (!conn_write_all(w, w->buf, chunk, deadline_ns, &fk, &late)) {
                conn_close(w, false);
                *out_fail_kind = fk;
                *out_late = late;
                return false;
            }
            sent += chunk;
        }
    }

    lm_http_response resp;
    if (!read_http_response(w, &resp, w->resp_body, sizeof(w->resp_body), deadline_ns, &fk, &late)) {
        conn_close(w, false);
        lm_http_free(&resp);
        *out_fail_kind = fk;
        *out_late = late;
        return false;
    }

    uint64_t t1 = lm_now_ns();
    *out_t1 = t1;
    w->conn.requests++;
    *out_status = resp.status;

    size_t etag_len = 0;
    const unsigned char *etag = lm_http_get(&resp, "etag", &etag_len);
    if (etag != NULL && etag_len > 0) {
        SHA256_Update(&w->digest_acc, etag, etag_len);
        if (out_etag != NULL && etag_len < out_etag_cap) {
            memcpy(out_etag, etag, etag_len);
            out_etag[etag_len] = '\0';
        }
    } else if (resp.status >= 200 && resp.status < 300) {
        char fb[32];
        int fn = snprintf(fb, sizeof(fb), "%u|", resp.status);
        SHA256_Update(&w->digest_acc, fb, (size_t)fn);
    }

    if (!resp.keep_alive) conn_close(w, true);
    lm_http_free(&resp);
    return true;
}

/* Executes one DELETE (cleanup object or abort MPU) on w->conn, retrying once
 * on a fresh connection if a reused keep-alive socket was closed by the server. */
static bool worker_do_delete(worker_t *w, const char *canonical_uri, const char *query, uint64_t deadline_ns, unsigned *out_status) {
    *out_status = 0;
    for (int attempt = 0; attempt < 2; attempt++) {
        if (deadline_ns != 0 && lm_s3_monotonic_ns() >= deadline_ns) return false;
        if (w->conn.open && !conn_check_idle(w)) conn_close(w, false);
        bool was_reused = w->conn.open && w->conn.requests > 0;
        if (!w->conn.open) {
            int fk = LM_S3_F_SYSTEM;
            if (!conn_open(w, &fk, deadline_ns)) return false;
        }
        char req_hdr[16384];
        size_t hdr_len = build_http_request(req_hdr, sizeof(req_hdr), "DELETE",
                                            canonical_uri, query, query,
                                            0, false, LM_S3_EMPTY_SHA256, NULL, NULL);
        int fk = -1;
        bool late = false;
        bool wok = conn_write_all(w, req_hdr, hdr_len, deadline_ns, &fk, &late);
        OPENSSL_cleanse(req_hdr, hdr_len);
        if (!wok) {
            conn_close(w, false);
            if (was_reused && !late && attempt == 0) continue;
            return false;
        }
        lm_http_response resp;
        if (!read_http_response(w, &resp, w->resp_body, sizeof(w->resp_body), deadline_ns, &fk, &late)) {
            conn_close(w, false);
            lm_http_free(&resp);
            if (was_reused && !late && attempt == 0) continue;
            return false;
        }
        w->conn.requests++;
        *out_status = resp.status;
        if (!resp.keep_alive) conn_close(w, true);
        lm_http_free(&resp);
        return (resp.status >= 200 && resp.status < 300) || resp.status == 404;
    }
    return false;
}

/* ---- per-thread deadline timer (shared by worker threads and MPU ctrl) ---- */

static void on_deadline_signal(int sig) { (void)sig; }

static void worker_init_timer(worker_t *w) {
    struct sigevent ev;
    memset(&ev, 0, sizeof(ev));
    ev.sigev_notify = SIGEV_THREAD_ID;
    ev.sigev_signo = SIGRTMIN;
    ev.sigev_notify_thread_id = (pid_t)syscall(SYS_gettid);
    if (timer_create(CLOCK_MONOTONIC, &ev, &w->deadline_timer) != 0) lm_die("timer_create: %s", strerror(errno));
}

static void worker_destroy_timer(worker_t *w) {
    timer_delete(w->deadline_timer);
}

static void arm_deadline_timer(worker_t *w, uint64_t at_ns) {
    struct itimerspec when;
    memset(&when, 0, sizeof(when));
    if (at_ns != 0) {
        when.it_value.tv_sec = (time_t)(at_ns / 1000000000ULL);
        when.it_value.tv_nsec = (long)(at_ns % 1000000000ULL);
        when.it_interval.tv_nsec = DEADLINE_REPEAT_MS * 1000000L;
    }
    if (timer_settime(w->deadline_timer, at_ns != 0 ? TIMER_ABSTIME : 0, &when, NULL) != 0) {
        lm_die("timer_settime: %s", strerror(errno));
    }
}

/* ---- exponential jittered backoff on HTTP 503 SlowDown ---- */

static uint64_t worker_next_rand(worker_t *w) {
    uint64_t x = w->backoff_rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    w->backoff_rng = x;
    return x * 2685821657736338717ULL;
}

/* Exponential jittered backoff on HTTP 503 SlowDown, clamped strictly to
 * stop_deadline_ns so backoff never overruns the sample window or cleanup reserve. */
static void worker_backoff_503(worker_t *w, uint64_t stop_deadline_ns) {
    uint64_t cap_us = w->backoff_us == 0 ? BACKOFF_INITIAL_US : w->backoff_us * 2ULL;
    if (cap_us > BACKOFF_MAX_US) cap_us = BACKOFF_MAX_US;
    w->backoff_us = cap_us;

    uint64_t half_us = cap_us / 2ULL;
    uint64_t jitter_us = half_us + (worker_next_rand(w) % (cap_us - half_us + 1ULL));
    uint64_t sleep_ns = jitter_us * 1000ULL;

    uint64_t now = lm_s3_monotonic_ns();
    if (stop_deadline_ns != 0) {
        if (now >= stop_deadline_ns) return;
        uint64_t rem_ns = stop_deadline_ns - now;
        if (sleep_ns > rem_ns) sleep_ns = rem_ns;
    }

    uint64_t target_ns = now + sleep_ns;
    struct timespec ts = {
        .tv_sec = (time_t)(target_ns / 1000000000ULL),
        .tv_nsec = (long)(target_ns % 1000000000ULL),
    };
    while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL) == EINTR) {
        if (stop_deadline_ns != 0 && lm_s3_monotonic_ns() >= stop_deadline_ns) break;
    }
}

/* ---- worker main loop ---- */

static void worker_run_put_sample(worker_t *w) {
    w->sample_bytes = 0;
    w->sample_ok = 0;
    w->sample_failed = 0;
    w->sample_cut = 0;
    w->sample_conns_opened = 0;
    w->sample_seq_count = 0;
    memset(w->sample_sec_bytes, 0, sizeof(w->sample_sec_bytes));
    memset(w->sample_statuses, 0, sizeof(w->sample_statuses));
    memset(w->sample_failures, 0, sizeof(w->sample_failures));

    arm_deadline_timer(w, g_sample_hard_deadline_ns);
    unsigned consec_fail = 0;
    w->backoff_us = 0;
    uint64_t my_done = 0;
    char target[3 * 1024 + 32];

    for (;;) {
        uint64_t now = lm_s3_monotonic_ns();
        if (now >= g_sample_hard_deadline_ns) break;
        if (my_done > 0 && now >= g_sample_deadline_ns) break;
        if (consec_fail >= LM_S3_UNREACHABLE_LIMIT) break;

        uint64_t seq = w->sample_seq_count++;
        format_put_target(g_sample_index, w->id, seq, target, sizeof(target));

        unsigned status = 0;
        uint64_t t0 = 0, t1 = 0;
        int fk = -1;
        bool late = false;
        bool answered = worker_do_put(w, target, "", P.object_bytes, &g_main_digest,
                                      g_sample_hard_deadline_ns, &status, NULL, 0,
                                      &t0, &t1, &fk, &late);
        if (answered) {
            consec_fail = 0;
            if (status < 1000) w->sample_statuses[status]++;
            if (status >= 200 && status < 300) {
                w->backoff_us = 0;
                w->sample_ok++;
                w->sample_bytes += P.object_bytes;
                record_sec_bytes(w, t1, P.object_bytes);
                if (g_sample_counted) lm_hist_add(&w->lat, t1 >= t0 ? (t1 - t0) : 0);
            } else {
                w->sample_failed++;
                if (status == 503) {
                    worker_backoff_503(w, min_deadline(g_sample_deadline_ns, g_sample_hard_deadline_ns));
                }
            }
        } else if (late) {
            w->sample_cut++;
        } else {
            consec_fail++;
            w->sample_failed++;
            if (fk >= 0 && fk < LM_S3_F_COUNT) w->sample_failures[fk]++;
        }
        my_done++;
    }
    arm_deadline_timer(w, 0);
}

static void worker_run_put_cleanup(worker_t *w) {
    char target[3 * 1024 + 32];
    arm_deadline_timer(w, g_sample_hard_deadline_ns);
    for (uint64_t seq = 0; seq < w->sample_seq_count; seq++) {
        if (lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) {
            w->cleanup_failed += (w->sample_seq_count - seq);
            break;
        }
        format_put_target(g_sample_index, w->id, seq, target, sizeof(target));
        unsigned status = 0;
        if (worker_do_delete(w, target, "", g_sample_hard_deadline_ns, &status)) {
            w->cleanup_deleted++;
        } else {
            w->cleanup_failed++;
        }
    }
    arm_deadline_timer(w, 0);
}

static void worker_run_mpu_parts(worker_t *w) {
    w->sample_bytes = 0;
    w->sample_ok = 0;
    w->sample_failed = 0;
    w->sample_cut = 0;
    w->sample_conns_opened = 0;
    memset(w->sample_sec_bytes, 0, sizeof(w->sample_sec_bytes));
    memset(w->sample_statuses, 0, sizeof(w->sample_statuses));
    memset(w->sample_failures, 0, sizeof(w->sample_failures));
    w->backoff_us = 0;

    char query[3200];
    for (;;) {
        if (atomic_load_explicit(&g_mpu_abort, memory_order_acquire)) break;
        if (g_mpu_work_deadline_ns != 0 && lm_s3_monotonic_ns() >= g_mpu_work_deadline_ns) {
            atomic_store_explicit(&g_mpu_abort, true, memory_order_release);
            break;
        }
        uint32_t part_num = atomic_fetch_add_explicit(&g_mpu_next_part, 1, memory_order_relaxed);
        if (part_num > P.num_parts) break;

        uint64_t part_len = (part_num == P.num_parts) ? P.last_part_bytes : P.part_bytes;
        const payload_digest *dig = (part_num == P.num_parts) ? &g_last_digest : &g_main_digest;
        int qn = snprintf(query, sizeof(query), "partNumber=%u&uploadId=%s", part_num, g_mpu_upload_id_enc);
        if (qn < 0 || (size_t)qn >= sizeof(query)) lm_die("UploadPart query too long");

        uint64_t part_deadline = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, g_mpu_work_deadline_ns);
        arm_deadline_timer(w, part_deadline);

        unsigned status = 0;
        uint64_t t0 = 0, t1 = 0;
        int fk = -1;
        bool late = false;
        mpu_part_result *res = &g_mpu_parts[part_num - 1];
        bool answered = worker_do_put(w, g_mpu_target_key, query, part_len, dig,
                                      part_deadline, &status, res->etag, sizeof(res->etag),
                                      &t0, &t1, &fk, &late);
        arm_deadline_timer(w, 0);

        if (answered) {
            if (status < 1000) w->sample_statuses[status]++;
            if (status >= 200 && status < 300 && res->etag[0] != '\0') {
                w->backoff_us = 0;
                uint64_t lat = t1 >= t0 ? (t1 - t0) : 0;
                res->ok = true;
                res->done_ns = t1;
                res->lat_ns = lat;
                res->bytes = part_len;
                w->sample_ok++;
                w->sample_bytes += part_len;
                record_sec_bytes(w, t1, part_len);
                if (g_sample_counted) lm_hist_add(&w->lat, lat);
            } else {
                w->sample_failed++;
                if (status == 503) {
                    worker_backoff_503(w, g_mpu_work_deadline_ns);
                }
                atomic_store_explicit(&g_mpu_abort, true, memory_order_release);
            }
        } else {
            w->sample_failed++;
            if (late) w->sample_cut++;
            if (fk >= 0 && fk < LM_S3_F_COUNT) w->sample_failures[fk]++;
            atomic_store_explicit(&g_mpu_abort, true, memory_order_release);
        }
    }
}

static void *worker_main(void *arg) {
    worker_t *w = (worker_t *)arg;
    worker_init_timer(w);

    /* Pre-open initial connection before the readiness barrier so setup
     * handshakes never pollute sample 0's warmup clock. */
    uint64_t preopen_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, g_run_work_deadline_ns);
    arm_deadline_timer(w, preopen_dl);
    (void)conn_open(w, NULL, preopen_dl);
    arm_deadline_timer(w, 0);

    pthread_barrier_wait(&g_ready_barrier);

    for (;;) {
        if (w->conn.open) {
            if (w->rcvtimeo_ms != P.timeout_ms) set_rcvtimeo(w, P.timeout_ms);
            if (w->sndtimeo_ms != P.timeout_ms) set_sndtimeo(w, P.timeout_ms);
        }
        pthread_barrier_wait(&g_start_barrier);
        worker_task task = g_task;
        if (task == TASK_SHUTDOWN) break;
        if (task == TASK_PUT_SAMPLE) worker_run_put_sample(w);
        else if (task == TASK_PUT_CLEANUP) worker_run_put_cleanup(w);
        else if (task == TASK_MPU_PARTS) worker_run_mpu_parts(w);
        pthread_barrier_wait(&g_end_barrier);
    }

    conn_close(w, true);
    worker_destroy_timer(w);
    return NULL;
}

/* ---- XML parsing, entity decoding, and escaping ---- */

static bool xml_is_ws(unsigned char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static bool xml_is_name_start(unsigned char c) {
    return isalpha(c) || c == '_' || c == ':';
}

static bool xml_is_name_char(unsigned char c) {
    return isalnum(c) || c == '_' || c == ':' || c == '-' || c == '.';
}

static bool xml_local_name_eq(const unsigned char *name, size_t len, const char *target) {
    const unsigned char *colon = memrchr(name, ':', len);
    if (colon != NULL) {
        size_t skip = (size_t)(colon - name) + 1;
        name += skip;
        len -= skip;
    }
    return strlen(target) == len && memcmp(name, target, len) == 0;
}

static const unsigned char *xml_find_tag_end(const unsigned char *p, const unsigned char *end) {
    unsigned char quote = 0;
    while (p < end) {
        if (quote != 0) {
            if (*p == quote) quote = 0;
        } else if (*p == '"' || *p == '\'') {
            quote = *p;
        } else if (*p == '>') {
            return p;
        }
        p++;
    }
    return NULL;
}

/* Parses XML prolog (BOM, whitespace, processing instructions, comments,
 * DOCTYPE) and extracts the root element's local name. */
static bool xml_root_element_name(const unsigned char *body, size_t len, char *root_out, size_t root_cap) {
    const unsigned char *p = body;
    const unsigned char *end = body + len;
    if (len >= 3 && p[0] == 0xEF && p[1] == 0xBB && p[2] == 0xBF) p += 3;

    for (;;) {
        while (p < end && xml_is_ws(*p)) p++;
        if (p + 2 <= end && p[0] == '<' && p[1] == '?') {
            const unsigned char *close = memmem(p + 2, (size_t)(end - (p + 2)), "?>", 2);
            if (close == NULL) return false;
            p = close + 2;
            continue;
        }
        if (p + 4 <= end && memcmp(p, "<!--", 4) == 0) {
            const unsigned char *close = memmem(p + 4, (size_t)(end - (p + 4)), "-->", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p + 9 <= end && memcmp(p, "<!DOCTYPE", 9) == 0) {
            const unsigned char *gt = xml_find_tag_end(p + 9, end);
            if (gt == NULL) return false;
            p = gt + 1;
            continue;
        }
        break;
    }

    if (p >= end || *p != '<') return false;
    p++;
    if (p >= end || !xml_is_name_start(*p)) return false;
    const unsigned char *name_start = p;
    while (p < end && xml_is_name_char(*p)) p++;
    size_t name_len = (size_t)(p - name_start);
    if (p >= end || (!xml_is_ws(*p) && *p != '>' && *p != '/')) return false;
    if (xml_find_tag_end(p, end) == NULL) return false;

    const unsigned char *colon = memrchr(name_start, ':', name_len);
    const unsigned char *local = colon != NULL ? colon + 1 : name_start;
    size_t local_len = (size_t)((name_start + name_len) - local);
    if (local_len == 0 || local_len >= root_cap) return false;
    memcpy(root_out, local, local_len);
    root_out[local_len] = '\0';
    return true;
}

/* True if body contains an opening element with the given local name. */
/* True if body contains an element opening tag <[prefix:]local_name ...>,
 * skipping XML comments, CDATA sections, and processing instructions. */
static bool xml_has_element(const unsigned char *body, size_t len, const char *local_name) {
    const unsigned char *p = body;
    const unsigned char *end = body + len;
    while (p < end) {
        const unsigned char *lt = memchr(p, '<', (size_t)(end - p));
        if (lt == NULL) return false;
        p = lt + 1;
        if (p + 3 <= end && memcmp(p, "!--", 3) == 0) {
            const unsigned char *close = memmem(p + 3, (size_t)(end - (p + 3)), "-->", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p + 8 <= end && memcmp(p, "![CDATA[", 8) == 0) {
            const unsigned char *close = memmem(p + 8, (size_t)(end - (p + 8)), "]]>", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p < end && *p == '?') {
            const unsigned char *close = memmem(p + 1, (size_t)(end - (p + 1)), "?>", 2);
            if (close == NULL) return false;
            p = close + 2;
            continue;
        }
        if (p >= end || !xml_is_name_start(*p)) continue;
        const unsigned char *ns = p;
        while (p < end && xml_is_name_char(*p)) p++;
        size_t nlen = (size_t)(p - ns);
        if (p < end && (xml_is_ws(*p) || *p == '>' || *p == '/')) {
            const unsigned char *tag_end = xml_find_tag_end(p, end);
            if (tag_end == NULL) return false;
            if (xml_local_name_eq(ns, nlen, local_name)) {
                return true;
            }
            p = tag_end + 1;
        }
    }
    return false;
}

/* True if body contains a real closing tag </[prefix:]local_name>, skipping
 * XML comments, CDATA sections, processing instructions, and attribute strings. */
static bool xml_has_closing_tag(const unsigned char *body, size_t len, const char *local_name) {
    const unsigned char *p = body;
    const unsigned char *end = body + len;
    while (p < end) {
        const unsigned char *lt = memchr(p, '<', (size_t)(end - p));
        if (lt == NULL) return false;
        p = lt + 1;
        if (p + 3 <= end && memcmp(p, "!--", 3) == 0) {
            const unsigned char *close = memmem(p + 3, (size_t)(end - (p + 3)), "-->", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p + 8 <= end && memcmp(p, "![CDATA[", 8) == 0) {
            const unsigned char *close = memmem(p + 8, (size_t)(end - (p + 8)), "]]>", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p < end && *p == '?') {
            const unsigned char *close = memmem(p + 1, (size_t)(end - (p + 1)), "?>", 2);
            if (close == NULL) return false;
            p = close + 2;
            continue;
        }
        if (p < end && *p == '/') {
            p++;
            if (p >= end || !xml_is_name_start(*p)) continue;
            const unsigned char *ns = p;
            while (p < end && xml_is_name_char(*p)) p++;
            size_t nlen = (size_t)(p - ns);
            const unsigned char *after = p;
            while (after < end && xml_is_ws(*after)) after++;
            if (after < end && *after == '>') {
                if (xml_local_name_eq(ns, nlen, local_name)) return true;
                p = after + 1;
            }
            continue;
        }
        if (p < end && xml_is_name_start(*p)) {
            const unsigned char *tag_end = xml_find_tag_end(p, end);
            if (tag_end == NULL) return false;
            p = tag_end + 1;
        }
    }
    return false;
}

static size_t utf8_encode(uint32_t cp, char *dst, size_t cap) {
    if (cp == 0 || cp > 0x10FFFFU || (cp >= 0xD800U && cp <= 0xDFFFU)) return 0;
    if (cp <= 0x7FU) {
        if (cap < 1) return 0;
        dst[0] = (char)cp;
        return 1;
    }
    if (cp <= 0x7FFU) {
        if (cap < 2) return 0;
        dst[0] = (char)(0xC0U | (cp >> 6));
        dst[1] = (char)(0x80U | (cp & 0x3FU));
        return 2;
    }
    if (cp <= 0xFFFFU) {
        if (cap < 3) return 0;
        dst[0] = (char)(0xE0U | (cp >> 12));
        dst[1] = (char)(0x80U | ((cp >> 6) & 0x3FU));
        dst[2] = (char)(0x80U | (cp & 0x3FU));
        return 3;
    }
    if (cap < 4) return 0;
    dst[0] = (char)(0xF0U | (cp >> 18));
    dst[1] = (char)(0x80U | ((cp >> 12) & 0x3FU));
    dst[2] = (char)(0x80U | ((cp >> 6) & 0x3FU));
    dst[3] = (char)(0x80U | (cp & 0x3FU));
    return 4;
}

/* Decodes XML character & predefined entities (&amp;, &lt;, &gt;, &quot;,
 * &apos;, &#NNN;, &#xHHH;) into dst. Returns false on unknown/malformed
 * entity or buffer overflow. */
static bool xml_decode_entities(const unsigned char *src, size_t src_len, char *dst, size_t dst_cap) {
    size_t o = 0;
    for (size_t i = 0; i < src_len; ) {
        if (src[i] != '&') {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = (char)src[i++];
            continue;
        }
        size_t semi = i + 1;
        while (semi < src_len && semi - i <= 12 && src[semi] != ';') semi++;
        if (semi >= src_len || src[semi] != ';') return false;
        const unsigned char *ent = src + i + 1;
        size_t elen = semi - (i + 1);
        if (elen == 3 && memcmp(ent, "amp", 3) == 0) {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = '&';
        } else if (elen == 2 && memcmp(ent, "lt", 2) == 0) {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = '<';
        } else if (elen == 2 && memcmp(ent, "gt", 2) == 0) {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = '>';
        } else if (elen == 4 && memcmp(ent, "quot", 4) == 0) {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = '"';
        } else if (elen == 4 && memcmp(ent, "apos", 4) == 0) {
            if (o + 1 >= dst_cap) return false;
            dst[o++] = '\'';
        } else if (elen >= 2 && ent[0] == '#') {
            uint32_t cp = 0;
            if (ent[1] == 'x' || ent[1] == 'X') {
                if (elen < 3 || elen > 8) return false;
                for (size_t k = 2; k < elen; k++) {
                    unsigned char h = ent[k];
                    uint32_t d;
                    if (h >= '0' && h <= '9') d = (uint32_t)(h - '0');
                    else if (h >= 'a' && h <= 'f') d = (uint32_t)(h - 'a' + 10);
                    else if (h >= 'A' && h <= 'F') d = (uint32_t)(h - 'A' + 10);
                    else return false;
                    cp = (cp << 4) | d;
                }
            } else {
                if (elen > 8) return false;
                for (size_t k = 1; k < elen; k++) {
                    if (ent[k] < '0' || ent[k] > '9') return false;
                    cp = cp * 10U + (uint32_t)(ent[k] - '0');
                    if (cp > 0x10FFFFU) return false;
                }
            }
            size_t wrote = utf8_encode(cp, dst + o, dst_cap - 1 - o);
            if (wrote == 0) return false;
            o += wrote;
        } else {
            return false;
        }
        i = semi + 1;
    }
    dst[o] = '\0';
    return true;
}

static bool extract_xml_tag(const unsigned char *body, size_t len, const char *tag, char *out, size_t cap) {
    const unsigned char *p = body;
    const unsigned char *end = body + len;
    while (p < end) {
        const unsigned char *lt = memchr(p, '<', (size_t)(end - p));
        if (lt == NULL) return false;
        p = lt + 1;
        if (p + 3 <= end && memcmp(p, "!--", 3) == 0) {
            const unsigned char *close = memmem(p + 3, (size_t)(end - (p + 3)), "-->", 3);
            if (close == NULL) return false;
            p = close + 3;
            continue;
        }
        if (p >= end || !xml_is_name_start(*p)) continue;
        const unsigned char *ns = p;
        while (p < end && xml_is_name_char(*p)) p++;
        size_t nlen = (size_t)(p - ns);
        if (p >= end || (!xml_is_ws(*p) && *p != '>' && *p != '/')) continue;
        const unsigned char *gt = xml_find_tag_end(p, end);
        if (gt == NULL) return false;
        if (!xml_local_name_eq(ns, nlen, tag)) {
            p = gt + 1;
            continue;
        }
        /* Self-closing tag holds no text. */
        if (gt > lt && *(gt - 1) == '/') {
            p = gt + 1;
            continue;
        }
        const unsigned char *val_start = gt + 1;
        const unsigned char *scan = val_start;
        while (scan + 2 < end) {
            const unsigned char *cl = memmem(scan, (size_t)(end - scan), "</", 2);
            if (cl == NULL) return false;
            const unsigned char *cn = cl + 2;
            const unsigned char *cp = cn;
            while (cp < end && xml_is_name_char(*cp)) cp++;
            size_t clen = (size_t)(cp - cn);
            const unsigned char *after = cp;
            while (after < end && xml_is_ws(*after)) after++;
            if (after < end && *after == '>' && xml_local_name_eq(cn, clen, tag)) {
                size_t vlen = (size_t)(cl - val_start);
                if (vlen == 0) return false;
                if (!xml_decode_entities(val_start, vlen, out, cap)) return false;
                return out[0] != '\0';
            }
            scan = cl + 2;
        }
        return false;
    }
    return false;
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} xml_buf;

static void xml_buf_reserve(xml_buf *b, size_t extra) {
    if (b->len + extra + 1 <= b->cap) return;
    size_t ncap = b->cap == 0 ? 4096 : b->cap;
    while (b->len + extra + 1 > ncap) ncap *= 2;
    char *grown = realloc(b->data, ncap);
    if (grown == NULL) lm_die("out of memory building CompleteMultipartUpload XML");
    b->data = grown;
    b->cap = ncap;
}

static void xml_buf_append_raw(xml_buf *b, const char *s, size_t slen) {
    xml_buf_reserve(b, slen);
    memcpy(b->data + b->len, s, slen);
    b->len += slen;
    b->data[b->len] = '\0';
}

static void xml_buf_append_str(xml_buf *b, const char *s) {
    xml_buf_append_raw(b, s, strlen(s));
}

static void xml_buf_append_escaped(xml_buf *b, const char *s) {
    for (const char *p = s; *p != '\0'; p++) {
        switch (*p) {
        case '&': xml_buf_append_raw(b, "&amp;", 5); break;
        case '<': xml_buf_append_raw(b, "&lt;", 4); break;
        case '>': xml_buf_append_raw(b, "&gt;", 4); break;
        case '"': xml_buf_append_raw(b, "&quot;", 6); break;
        case '\'': xml_buf_append_raw(b, "&apos;", 6); break;
        default: xml_buf_append_raw(b, p, 1); break;
        }
    }
}

/* ---- MPU control-plane calls (main thread, dedicated control connection) ---- */

static bool ctrl_create_mpu(worker_t *ctrl, const char *canonical_uri,
                            uint64_t deadline,
                            char *upload_id_out, size_t upload_id_cap,
                            unsigned *out_status, int *out_fail_kind) {
    *out_status = 0;
    *out_fail_kind = -1;
    if (deadline != 0 && lm_s3_monotonic_ns() >= deadline) {
        *out_fail_kind = LM_S3_F_TIMEOUT;
        return false;
    }

    arm_deadline_timer(ctrl, deadline);
    bool ok = false;

    if (ctrl->conn.open && !conn_check_idle(ctrl)) conn_close(ctrl, false);
    if (!ctrl->conn.open && !conn_open(ctrl, out_fail_kind, deadline)) {
        arm_deadline_timer(ctrl, 0);
        return false;
    }

    const char *extra_name = NULL, *extra_val = NULL;
    if (P.payload_hash == HASH_CRC32C) {
        extra_name = "x-amz-checksum-algorithm";
        extra_val = "CRC32C";
    } else if (P.payload_hash == HASH_SHA256) {
        extra_name = "x-amz-checksum-algorithm";
        extra_val = "SHA256";
    }

    char req_hdr[16384];
    size_t hdr_len = build_http_request(req_hdr, sizeof(req_hdr), "POST",
                                        canonical_uri, "uploads", "uploads=",
                                        0, true, LM_S3_EMPTY_SHA256,
                                        extra_name, extra_val);
    int fk = -1;
    bool late = false;
    bool wok = conn_write_all(ctrl, req_hdr, hdr_len, deadline, &fk, &late);
    OPENSSL_cleanse(req_hdr, hdr_len);
    if (!wok) {
        conn_close(ctrl, false);
        *out_fail_kind = fk;
        arm_deadline_timer(ctrl, 0);
        return false;
    }

    unsigned char body[CTRL_BODY_CAP];
    lm_http_response resp;
    if (!read_http_response(ctrl, &resp, body, sizeof(body), deadline, &fk, &late)) {
        conn_close(ctrl, false);
        lm_http_free(&resp);
        *out_fail_kind = fk;
        arm_deadline_timer(ctrl, 0);
        return false;
    }
    arm_deadline_timer(ctrl, 0);

    ctrl->conn.requests++;
    *out_status = resp.status;
    if (resp.status == 200) {
        char root[64];
        if (xml_root_element_name(body, resp.body_len, root, sizeof(root)) &&
            strcmp(root, "InitiateMultipartUploadResult") == 0 &&
            !xml_has_element(body, resp.body_len, "Error") &&
            xml_has_closing_tag(body, resp.body_len, "InitiateMultipartUploadResult") &&
            extract_xml_tag(body, resp.body_len, "UploadId", upload_id_out, upload_id_cap)) {
            ok = true;
        } else {
            *out_fail_kind = LM_S3_F_PROTOCOL;
        }
    }
    if (!resp.keep_alive) conn_close(ctrl, true);
    lm_http_free(&resp);
    return ok;
}

static char *build_complete_mpu_xml(size_t *out_len) {
    xml_buf b = { NULL, 0, 0 };
    xml_buf_reserve(&b, 128 + (size_t)P.num_parts * 256);
    xml_buf_append_str(&b, "<CompleteMultipartUpload>");
    for (uint32_t i = 0; i < P.num_parts; i++) {
        const payload_digest *dig = (i + 1 == P.num_parts) ? &g_last_digest : &g_main_digest;
        char part_hdr[64];
        int pn = snprintf(part_hdr, sizeof(part_hdr), "<Part><PartNumber>%u</PartNumber><ETag>", i + 1);
        xml_buf_append_raw(&b, part_hdr, (size_t)pn);
        /* Preserve opaque ETag quotes as text and escape XML special chars. */
        xml_buf_append_escaped(&b, g_mpu_parts[i].etag);
        xml_buf_append_str(&b, "</ETag>");
        if (P.payload_hash == HASH_CRC32C) {
            xml_buf_append_str(&b, "<ChecksumCRC32C>");
            xml_buf_append_escaped(&b, dig->crc32c_b64);
            xml_buf_append_str(&b, "</ChecksumCRC32C>");
        } else if (P.payload_hash == HASH_SHA256) {
            xml_buf_append_str(&b, "<ChecksumSHA256>");
            xml_buf_append_escaped(&b, dig->sha256_b64);
            xml_buf_append_str(&b, "</ChecksumSHA256>");
        }
        xml_buf_append_str(&b, "</Part>");
    }
    xml_buf_append_str(&b, "</CompleteMultipartUpload>");
    *out_len = b.len;
    return b.data;
}

/* Sends CompleteMultipartUpload and verifies HTTP 200 AND XML root element is
 * CompleteMultipartUploadResult (closed, with no <Error>), guarding against
 * S3's 200-OK-with-XML-Error quirk and truncated responses. */
static bool ctrl_complete_mpu(worker_t *ctrl, const char *canonical_uri, const char *upload_id_enc,
                              uint64_t deadline,
                              unsigned *out_status, int *out_fail_kind,
                              bool *out_xml_error, bool *out_sent, bool *out_ambiguous,
                              SHA256_CTX *digest_acc) {
    *out_status = 0;
    *out_fail_kind = -1;
    *out_xml_error = false;
    *out_sent = false;
    *out_ambiguous = false;
    if (deadline != 0 && lm_s3_monotonic_ns() >= deadline) {
        *out_fail_kind = LM_S3_F_TIMEOUT;
        return false;
    }

    arm_deadline_timer(ctrl, deadline);

    if (ctrl->conn.open && !conn_check_idle(ctrl)) conn_close(ctrl, false);
    if (!ctrl->conn.open && !conn_open(ctrl, out_fail_kind, deadline)) {
        arm_deadline_timer(ctrl, 0);
        return false;
    }

    size_t xml_len = 0;
    char *xml = build_complete_mpu_xml(&xml_len);
    char xml_sha256[65];
    lm_sha256_hex(xml, xml_len, xml_sha256);

    char query[3200];
    int qn = snprintf(query, sizeof(query), "uploadId=%s", upload_id_enc);
    if (qn < 0 || (size_t)qn >= sizeof(query)) lm_die("CompleteMultipartUpload query too long");

    char req_hdr[16384];
    size_t hdr_len = build_http_request(req_hdr, sizeof(req_hdr), "POST",
                                        canonical_uri, query, query,
                                        (uint64_t)xml_len, true, xml_sha256,
                                        NULL, NULL);
    int fk = -1;
    bool late = false;
    *out_sent = true;
    bool wok = conn_write_all(ctrl, req_hdr, hdr_len, deadline, &fk, &late);
    OPENSSL_cleanse(req_hdr, hdr_len);
    if (wok) wok = conn_write_all(ctrl, xml, xml_len, deadline, &fk, &late);
    free(xml);
    if (!wok) {
        conn_close(ctrl, false);
        *out_fail_kind = fk;
        *out_ambiguous = true;
        arm_deadline_timer(ctrl, 0);
        return false;
    }

    unsigned char body[CTRL_BODY_CAP];
    lm_http_response resp;
    if (!read_http_response(ctrl, &resp, body, sizeof(body), deadline, &fk, &late)) {
        conn_close(ctrl, false);
        lm_http_free(&resp);
        *out_fail_kind = fk;
        *out_ambiguous = true;
        arm_deadline_timer(ctrl, 0);
        return false;
    }
    arm_deadline_timer(ctrl, 0);

    ctrl->conn.requests++;
    *out_status = resp.status;

    bool ok = false;
    if (resp.status == 200) {
        char root[64];
        bool has_root = xml_root_element_name(body, resp.body_len, root, sizeof(root));
        bool is_result = has_root && strcmp(root, "CompleteMultipartUploadResult") == 0;
        bool is_error_root = has_root && strcmp(root, "Error") == 0;
        bool has_error = xml_has_element(body, resp.body_len, "Error");
        bool has_close = is_result && xml_has_closing_tag(body, resp.body_len, "CompleteMultipartUploadResult");
        if (is_result && has_close && !has_error) {
            ok = true;
            char final_etag[256];
            if (extract_xml_tag(body, resp.body_len, "ETag", final_etag, sizeof(final_etag))) {
                SHA256_Update(digest_acc, final_etag, strlen(final_etag));
            } else {
                SHA256_Update(digest_acc, body, resp.body_len < 256 ? resp.body_len : 256);
            }
        } else {
            *out_xml_error = true;
            /* A definitive <Error> root means S3 failed to complete; any other
             * unexpected/truncated HTTP 200 body leaves commit state ambiguous. */
            if (!is_error_root) *out_ambiguous = true;
        }
    } else if (resp.status >= 500) {
        *out_ambiguous = true;
    }

    if (!resp.keep_alive) conn_close(ctrl, true);
    lm_http_free(&resp);
    return ok;
}

static bool ctrl_abort_mpu(worker_t *ctrl, const char *canonical_uri, const char *upload_id_enc, uint64_t deadline) {
    char query[3200];
    int qn = snprintf(query, sizeof(query), "uploadId=%s", upload_id_enc);
    if (qn < 0 || (size_t)qn >= sizeof(query)) return false;
    if (deadline != 0 && lm_s3_monotonic_ns() >= deadline) return false;
    arm_deadline_timer(ctrl, deadline);
    unsigned status = 0;
    bool ok = worker_do_delete(ctrl, canonical_uri, query, deadline, &status);
    arm_deadline_timer(ctrl, 0);
    return ok;
}

static bool ctrl_delete_object(worker_t *ctrl, const char *canonical_uri, uint64_t deadline) {
    if (deadline != 0 && lm_s3_monotonic_ns() >= deadline) return false;
    arm_deadline_timer(ctrl, deadline);
    unsigned status = 0;
    bool ok = worker_do_delete(ctrl, canonical_uri, "", deadline, &status);
    arm_deadline_timer(ctrl, 0);
    return ok;
}

/* ---- helpers for per_second_bps and tail_drag_ns ---- */

static int cmp_u64(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

static void emit_per_second_bps(const worker_t *workers, unsigned n_workers, uint64_t duration_ns) {
    uint64_t num_secs = (duration_ns + 999999999ULL) / 1000000000ULL;
    if (num_secs == 0) num_secs = 1;
    if (num_secs > MAX_SAMPLE_SECS) num_secs = MAX_SAMPLE_SECS;

    uint64_t totals[MAX_SAMPLE_SECS];
    for (uint64_t k = 0; k < num_secs; k++) {
        uint64_t sum = 0;
        for (unsigned i = 0; i < n_workers; i++) sum += workers[i].sample_sec_bytes[k];
        totals[k] = sum;
    }

    uint64_t last_ns = duration_ns - (num_secs - 1) * 1000000000ULL;
    if (last_ns == 0) last_ns = 1;
    /* Fold a tiny trailing sliver (< 100 ms) into the preceding full second. */
    if (num_secs > 1 && last_ns < 100000000ULL) {
        totals[num_secs - 2] += totals[num_secs - 1];
        num_secs--;
        last_ns += 1000000000ULL;
    }

    lm_lines_array(&g_out, "per_second_bps");
    for (uint64_t k = 0; k < num_secs; k++) {
        uint64_t bucket_ns = (k + 1 == num_secs) ? last_ns : 1000000000ULL;
        uint64_t bps = (uint64_t)(((__uint128_t)totals[k] * 1000000000ULL) / bucket_ns);
        lm_lines_u64(&g_out, NULL, bps);
    }
    lm_lines_close(&g_out);
}

static uint64_t compute_tail_drag_ns(void) {
    if (P.num_parts <= 1) return 0;
    uint64_t *done = malloc(P.num_parts * sizeof(uint64_t));
    if (done == NULL) lm_die("out of memory sorting part completion times");
    for (uint32_t i = 0; i < P.num_parts; i++) done[i] = g_mpu_parts[i].done_ns;
    qsort(done, P.num_parts, sizeof(uint64_t), cmp_u64);
    /* Time spent waiting on the final 5% of parts (at least the last 1 part). */
    uint32_t tail_count = (P.num_parts + 19U) / 20U;
    uint32_t mark_idx = P.num_parts > tail_count ? (P.num_parts - 1U - tail_count) : 0U;
    uint64_t last = done[P.num_parts - 1U];
    uint64_t mark = done[mark_idx];
    free(done);
    return last >= mark ? (last - mark) : 0;
}

/* ---- main ---- */

int main(int argc, char **argv) {
    lm_s3_protect_memory();
    signal(SIGPIPE, SIG_IGN);
    struct sigaction deadline_action;
    memset(&deadline_action, 0, sizeof(deadline_action));
    deadline_action.sa_handler = on_deadline_signal;
    sigemptyset(&deadline_action.sa_mask);
    if (sigaction(SIGRTMIN, &deadline_action, NULL) != 0) lm_die("sigaction: %s", strerror(errno));

    lm_start(argc, argv);
    g_process_start_mono_ns = lm_s3_monotonic_ns();
    read_params();
    ensure_nofile_limit();
    if (P.run_deadline_ms > 0) {
        /* Reserve an exit/emit margin before the runner's SIGKILL alarm fires
         * so cleanup always yields in time to emit stdout events and exit. */
        uint64_t exit_margin_ms = P.run_deadline_ms / 10ULL;
        if (exit_margin_ms > 3000ULL) exit_margin_ms = 3000ULL;
        if (exit_margin_ms < 500ULL && P.run_deadline_ms >= 2000ULL) exit_margin_ms = 500ULL;
        uint64_t effective_hard_ms = P.run_deadline_ms > exit_margin_ms ? (P.run_deadline_ms - exit_margin_ms) : 0;
        g_run_hard_deadline_ns = g_process_start_mono_ns + effective_hard_ms * 1000000ULL;
        uint64_t reserve_ns = P.cleanup_reserve_ms * 1000000ULL;
        g_run_work_deadline_ns = g_run_hard_deadline_ns > g_process_start_mono_ns + reserve_ns
                                     ? (g_run_hard_deadline_ns - reserve_ns)
                                     : g_process_start_mono_ns;
    }
    read_service_with_scheme(&S, P.auth, P.scheme);
    init_run_nonce();
    crc32c_init_tables();

    unsigned counted = counted_samples();
    unsigned total_samples = counted + 1; /* sample 0 = warmup */

    lm_s3_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text));

    unsigned char ca_sha256[32];
    char err[512];
    if (P.scheme == SCHEME_HTTPS) {
        lm_s3_sha256_file(P.ca_file, ca_sha256);
        if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    }

    if (P.mode == MODE_PUT) {
        compute_payload_digest(P.object_bytes, &g_main_digest);
    } else {
        compute_payload_digest(P.part_bytes, &g_main_digest);
        if (P.last_part_bytes == P.part_bytes) g_last_digest = g_main_digest;
        else compute_payload_digest(P.last_part_bytes, &g_last_digest);
        g_mpu_parts = calloc(P.num_parts, sizeof(mpu_part_result));
        if (g_mpu_parts == NULL) lm_die("cannot allocate %u MPU part slots", P.num_parts);
    }

    lm_lines_init(&g_out);
    lm_lines_set_filter(lm_s3_may_print);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "bytes_per_repetition", P.object_bytes);
    lm_lines_str(&g_out, "mode", mode_name(P.mode));
    lm_lines_u64(&g_out, "object_bytes", P.object_bytes);
    if (P.mode == MODE_MPU) {
        lm_lines_u64(&g_out, "part_bytes", P.part_bytes);
        lm_lines_u64(&g_out, "num_parts", P.num_parts);
        lm_lines_u64(&g_out, "complete_timeout_ms", P.complete_timeout_ms);
    } else {
        lm_lines_u64(&g_out, "duration_ms", P.duration_ms);
    }
    lm_lines_u64(&g_out, "concurrency", P.concurrency);
    lm_lines_u64(&g_out, "drain_limit_ms", P.timeout_ms);
    lm_lines_u64(&g_out, "cleanup_reserve_ms", P.cleanup_reserve_ms);
    if (P.run_deadline_ms > 0) {
        lm_lines_u64(&g_out, "run_deadline_ms", P.run_deadline_ms);
    }
    lm_lines_str(&g_out, "key_mode", key_mode_name(P.key_mode));
    lm_lines_str(&g_out, "key_prefix", P.key_prefix);
    lm_lines_str(&g_out, "run_nonce", g_run_nonce);
    lm_lines_str(&g_out, "scheme", scheme_name(P.scheme));
    lm_lines_str(&g_out, "auth", P.auth == LM_S3_AUTH_S3EXPRESS ? "s3express" : P.auth == LM_S3_AUTH_SIGV4 ? "sigv4" : "none");
    lm_lines_str(&g_out, "payload_hash", payload_hash_name(P.payload_hash));
    lm_lines_bool(&g_out, "cleanup", P.mode == MODE_MPU ? true : P.cleanup);
    lm_lines_u64(&g_out, "stream_buffer_bytes", STREAM_BUF_BYTES);
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    if (P.scheme == SCHEME_HTTPS) {
        lm_lines_str(&g_out, "tls_library", lm_tls_library());
        lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
        if (!lm_tls_describe_offer(&g_out, S.host, err, sizeof(err))) lm_die("%s", err);
        lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
        lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
        lm_lines_u64(&g_out, "ca_certificates_rejected", lm_tls_ca_rejected());
    }
    if (P.payload_hash == HASH_SHA256) {
        lm_lines_str(&g_out, "payload_sha256", g_main_digest.sha256_hex);
    } else if (P.payload_hash == HASH_CRC32C) {
        lm_lines_str(&g_out, "payload_crc32c", g_main_digest.crc32c_b64);
    }
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    worker_t *workers = calloc(P.concurrency, sizeof(worker_t));
    if (workers == NULL) lm_die("cannot allocate %u workers", P.concurrency);

    if (pthread_barrier_init(&g_ready_barrier, NULL, P.concurrency + 1) != 0 ||
        pthread_barrier_init(&g_start_barrier, NULL, P.concurrency + 1) != 0 ||
        pthread_barrier_init(&g_end_barrier, NULL, P.concurrency + 1) != 0) {
        lm_die("pthread_barrier_init failed");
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

    /* Dedicated control-plane connection for MPU Create/Complete/Delete/Abort,
     * using the same per-thread SIGRTMIN deadline timer mechanism as workers. */
    worker_t *ctrl = NULL;
    if (P.mode == MODE_MPU) {
        ctrl = calloc(1, sizeof(worker_t));
        if (ctrl == NULL) lm_die("cannot allocate MPU control state");
        ctrl->id = P.concurrency;
        ctrl->conn.fd = -1;
        SHA256_Init(&ctrl->digest_acc);
        worker_init_timer(ctrl);
        uint64_t ctrl_preopen_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, g_run_work_deadline_ns);
        arm_deadline_timer(ctrl, ctrl_preopen_dl);
        (void)conn_open(ctrl, NULL, ctrl_preopen_dl);
        arm_deadline_timer(ctrl, 0);
    }

    /* Wait until every worker has pre-opened its socket before sample 0 starts. */
    pthread_barrier_wait(&g_ready_barrier);

    uint64_t total_ok = 0, total_failed = 0, total_cut = 0, total_bytes = 0, total_conns = 0;
    uint64_t total_cleanup_deleted = 0, total_cleanup_aborted = 0, total_cleanup_failed = 0;
    uint64_t total_complete_xml_errors = 0;
    bool any_error = false;
    unsigned statuses[1000] = { 0 };
    unsigned failures[LM_S3_F_COUNT] = { 0 };

    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0);
        g_sample_index = s;
        g_sample_counted = !warmup;

        if (P.mode == MODE_PUT) {
            g_task = TASK_PUT_SAMPLE;
            uint64_t now_mono = lm_s3_monotonic_ns();
            g_sample_deadline_ns = deadline_after_ms(now_mono, P.duration_ms, g_run_work_deadline_ns);
            g_sample_hard_deadline_ns = deadline_after_ms(g_sample_deadline_ns, P.timeout_ms, g_run_work_deadline_ns);

            struct rusage ru_before, ru_after;
            getrusage(RUSAGE_SELF, &ru_before);
            uint64_t t_start = lm_now_ns();
            g_sample_start_ns = t_start;
            pthread_barrier_wait(&g_start_barrier);
            pthread_barrier_wait(&g_end_barrier);
            uint64_t t_end = lm_now_ns();
            getrusage(RUSAGE_SELF, &ru_after);

            uint64_t cpu_user_ns = rusage_user_ns(&ru_after) - rusage_user_ns(&ru_before);
            uint64_t cpu_sys_ns = rusage_sys_ns(&ru_after) - rusage_sys_ns(&ru_before);

            uint64_t s_bytes = 0, s_ok = 0, s_failed = 0, s_cut = 0, s_conns = 0;
            for (unsigned i = 0; i < P.concurrency; i++) {
                s_bytes += workers[i].sample_bytes;
                s_ok += workers[i].sample_ok;
                s_failed += workers[i].sample_failed;
                s_cut += workers[i].sample_cut;
                s_conns += workers[i].sample_conns_opened;
                for (unsigned c = 0; c < 1000; c++) statuses[c] += workers[i].sample_statuses[c];
                for (int f = 0; f < LM_S3_F_COUNT; f++) failures[f] += workers[i].sample_failures[f];
            }
            total_ok += s_ok;
            total_failed += s_failed;
            total_cut += s_cut;
            total_bytes += s_bytes;
            total_conns += s_conns;
            if (s_failed > 0 || s_ok == 0) any_error = true;

            uint64_t duration_ns = t_end > t_start ? (t_end - t_start) : 1;
            uint64_t throughput_bps = (uint64_t)(((__uint128_t)s_bytes * 1000000000ULL) / duration_ns);
            uint64_t reps = s_ok > 0 ? s_ok : 1;

            lm_lines_begin(&g_out, "sample_started", t_start);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_bool(&g_out, "warmup", warmup);
            lm_lines_u64(&g_out, "repetitions", reps);
            lm_lines_end(&g_out);

            lm_lines_begin(&g_out, "throughput_sample", t_end);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_bool(&g_out, "warmup", warmup);
            lm_lines_str(&g_out, "mode", "put");
            lm_lines_u64(&g_out, "bytes", s_bytes);
            lm_lines_u64(&g_out, "requests_ok", s_ok);
            lm_lines_u64(&g_out, "requests_failed", s_failed);
            lm_lines_u64(&g_out, "requests_cut", s_cut);
            lm_lines_u64(&g_out, "duration_ns", duration_ns);
            lm_lines_u64(&g_out, "throughput_bps", throughput_bps);
            emit_per_second_bps(workers, P.concurrency, duration_ns);
            lm_lines_u64(&g_out, "cpu_user_ns", cpu_user_ns);
            lm_lines_u64(&g_out, "cpu_sys_ns", cpu_sys_ns);
            lm_lines_end(&g_out);

            lm_lines_begin(&g_out, "sample_ended", t_end);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_end(&g_out);
            lm_lines_flush(&g_out);

            /* Cleanup uploaded objects OUTSIDE the timed sample window. */
            if (P.cleanup) {
                g_task = TASK_PUT_CLEANUP;
                uint64_t budget_ms = P.timeout_ms > PUT_CLEANUP_BUDGET_MS ? P.timeout_ms : PUT_CLEANUP_BUDGET_MS;
                g_sample_hard_deadline_ns = deadline_after_ms(lm_s3_monotonic_ns(), budget_ms, g_run_hard_deadline_ns);
                for (unsigned i = 0; i < P.concurrency; i++) {
                    workers[i].cleanup_deleted = 0;
                    workers[i].cleanup_failed = 0;
                }
                pthread_barrier_wait(&g_start_barrier);
                pthread_barrier_wait(&g_end_barrier);
                for (unsigned i = 0; i < P.concurrency; i++) {
                    total_cleanup_deleted += workers[i].cleanup_deleted;
                    total_cleanup_failed += workers[i].cleanup_failed;
                }
            }
        } else {
            /* MODE_MPU: CreateMultipartUpload -> Parallel UploadPart -> CompleteMultipartUpload,
             * followed outside the timed window by DELETE /<key> (or AbortMultipartUpload). */
            format_mpu_target(s, g_mpu_target_key, sizeof(g_mpu_target_key));
            memset(g_mpu_parts, 0, P.num_parts * sizeof(mpu_part_result));

            char upload_id[1024];
            upload_id[0] = '\0';
            g_mpu_upload_id_enc[0] = '\0';

            uint64_t create_ns = 0, upload_parts_ns = 0, complete_ns = 0, tail_drag_ns = 0;
            uint64_t parts_ok = 0, parts_failed = 0, parts_cut = 0, s_conns = 0;
            bool create_ok = false, all_parts_ok = false, complete_ok = false;
            bool complete_sent = false, complete_ambiguous = false;

            /* Absolute deadline for this MPU sample's work phases, preserving
             * cleanup_reserve_ms before the overall Run deadline / Express session. */
            uint64_t sample_mono_start = lm_s3_monotonic_ns();
            uint64_t default_sample_ms = P.timeout_ms * 4ULL;
            if (default_sample_ms < P.complete_timeout_ms + P.timeout_ms) {
                default_sample_ms = P.complete_timeout_ms + P.timeout_ms;
            }
            g_mpu_work_deadline_ns = deadline_after_ms(sample_mono_start, default_sample_ms, g_run_work_deadline_ns);

            struct rusage ru_before, ru_after;
            getrusage(RUSAGE_SELF, &ru_before);
            uint64_t t_start = lm_now_ns();
            g_sample_start_ns = t_start;

            /* 1. CreateMultipartUpload */
            unsigned create_status = 0;
            int create_fk = -1;
            uint64_t create_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, g_mpu_work_deadline_ns);
            create_ok = ctrl_create_mpu(ctrl, g_mpu_target_key, create_dl,
                                        upload_id, sizeof(upload_id),
                                        &create_status, &create_fk);
            uint64_t t_create_end = lm_now_ns();
            create_ns = t_create_end >= t_start ? (t_create_end - t_start) : 0;
            if (create_status > 0 && create_status < 1000) statuses[create_status]++;
            if (!create_ok && create_fk >= 0 && create_fk < LM_S3_F_COUNT) failures[create_fk]++;

            if (create_ok) {
                if (uri_encode_component(upload_id, g_mpu_upload_id_enc, sizeof(g_mpu_upload_id_enc)) == 0) {
                    lm_die("encoded UploadId too long");
                }
                /* 2. Parallel UploadPart */
                atomic_store_explicit(&g_mpu_next_part, 1, memory_order_relaxed);
                atomic_store_explicit(&g_mpu_abort, false, memory_order_relaxed);
                g_task = TASK_MPU_PARTS;

                uint64_t t_parts_start = lm_now_ns();
                pthread_barrier_wait(&g_start_barrier);
                pthread_barrier_wait(&g_end_barrier);
                uint64_t t_parts_end = lm_now_ns();
                upload_parts_ns = t_parts_end >= t_parts_start ? (t_parts_end - t_parts_start) : 0;

                for (unsigned i = 0; i < P.concurrency; i++) {
                    parts_ok += workers[i].sample_ok;
                    parts_failed += workers[i].sample_failed;
                    parts_cut += workers[i].sample_cut;
                    s_conns += workers[i].sample_conns_opened;
                    for (unsigned c = 0; c < 1000; c++) statuses[c] += workers[i].sample_statuses[c];
                    for (int f = 0; f < LM_S3_F_COUNT; f++) failures[f] += workers[i].sample_failures[f];
                }

                all_parts_ok = (parts_ok == P.num_parts && parts_failed == 0);
                if (all_parts_ok) {
                    for (uint32_t p = 0; p < P.num_parts; p++) {
                        if (!g_mpu_parts[p].ok) { all_parts_ok = false; break; }
                    }
                }
                if (!all_parts_ok && parts_failed == 0) {
                    /* Workers stopped dispatching parts at the absolute work deadline. */
                    parts_cut++;
                    failures[LM_S3_F_TIMEOUT]++;
                }
                if (all_parts_ok) {
                    tail_drag_ns = compute_tail_drag_ns();

                    /* 3. CompleteMultipartUpload (dedicated longer complete_timeout_ms,
                     * bounded by the absolute sample/Run work deadline). */
                    unsigned comp_status = 0;
                    int comp_fk = -1;
                    bool xml_err = false;
                    uint64_t comp_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.complete_timeout_ms, g_mpu_work_deadline_ns);
                    uint64_t t_comp_start = lm_now_ns();
                    complete_ok = ctrl_complete_mpu(ctrl, g_mpu_target_key, g_mpu_upload_id_enc,
                                                    comp_dl, &comp_status, &comp_fk,
                                                    &xml_err, &complete_sent, &complete_ambiguous,
                                                    &ctrl->digest_acc);
                    uint64_t t_comp_end = lm_now_ns();
                    complete_ns = t_comp_end >= t_comp_start ? (t_comp_end - t_comp_start) : 0;
                    if (comp_status > 0 && comp_status < 1000) statuses[comp_status]++;
                    if (!complete_ok && comp_fk >= 0 && comp_fk < LM_S3_F_COUNT) failures[comp_fk]++;
                    if (xml_err) total_complete_xml_errors++;
                }
            } else {
                /* Clear worker per-second arrays when CreateMultipartUpload failed before barrier. */
                for (unsigned i = 0; i < P.concurrency; i++) {
                    memset(workers[i].sample_sec_bytes, 0, sizeof(workers[i].sample_sec_bytes));
                }
            }

            uint64_t t_end = lm_now_ns();
            getrusage(RUSAGE_SELF, &ru_after);
            uint64_t cpu_user_ns = rusage_user_ns(&ru_after) - rusage_user_ns(&ru_before);
            uint64_t cpu_sys_ns = rusage_sys_ns(&ru_after) - rusage_sys_ns(&ru_before);

            /* 4. Cleanup OUTSIDE the timed window within the reserved cleanup budget.
             * After an ambiguous CompleteMultipartUpload failure (timeout/reset/5xx
             * after sending the request), S3 may have committed the object OR left
             * the upload open, so attempt BOTH AbortMultipartUpload and DeleteObject. */
            uint64_t cleanup_now = lm_s3_monotonic_ns();
            uint64_t cleanup_budget_ms = P.timeout_ms > P.cleanup_reserve_ms ? P.timeout_ms : P.cleanup_reserve_ms;
            uint64_t cleanup_deadline = (g_run_hard_deadline_ns != 0)
                                            ? g_run_hard_deadline_ns
                                            : (cleanup_now + cleanup_budget_ms * 1000000ULL);
            if (complete_ok) {
                uint64_t del_dl = deadline_after_ms(cleanup_now, P.timeout_ms, cleanup_deadline);
                if (ctrl_delete_object(ctrl, g_mpu_target_key, del_dl)) total_cleanup_deleted++;
                else total_cleanup_failed++;
            } else if (create_ok && complete_sent && complete_ambiguous) {
                uint64_t rem_ns = cleanup_deadline > cleanup_now ? (cleanup_deadline - cleanup_now) : 0;
                uint64_t abort_cap = cleanup_now + rem_ns / 2ULL;
                if (abort_cap == cleanup_now && rem_ns > 0) abort_cap = cleanup_deadline;
                uint64_t abort_dl = deadline_after_ms(cleanup_now, P.timeout_ms, abort_cap);
                bool aborted = ctrl_abort_mpu(ctrl, g_mpu_target_key, g_mpu_upload_id_enc, abort_dl);
                uint64_t del_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, cleanup_deadline);
                bool deleted = ctrl_delete_object(ctrl, g_mpu_target_key, del_dl);
                if (aborted) total_cleanup_aborted++;
                else total_cleanup_failed++;
                if (deleted) total_cleanup_deleted++;
                else total_cleanup_failed++;
            } else if (create_ok) {
                uint64_t abort_dl = deadline_after_ms(cleanup_now, P.timeout_ms, cleanup_deadline);
                if (ctrl_abort_mpu(ctrl, g_mpu_target_key, g_mpu_upload_id_enc, abort_dl)) total_cleanup_aborted++;
                else total_cleanup_failed++;
            }

            uint64_t s_bytes = complete_ok ? P.object_bytes : 0;
            uint64_t s_ok = complete_ok ? 1 : 0;
            uint64_t s_failed = complete_ok ? 0 : 1;
            total_ok += s_ok;
            total_failed += s_failed;
            total_cut += parts_cut;
            total_bytes += s_bytes;
            total_conns += s_conns;
            if (!complete_ok) any_error = true;

            uint64_t duration_ns = t_end > t_start ? (t_end - t_start) : 1;
            uint64_t throughput_bps = (uint64_t)(((__uint128_t)s_bytes * 1000000000ULL) / duration_ns);

            lm_lines_begin(&g_out, "sample_started", t_start);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_bool(&g_out, "warmup", warmup);
            lm_lines_u64(&g_out, "repetitions", 1);
            lm_lines_end(&g_out);

            lm_lines_begin(&g_out, "throughput_sample", t_end);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_bool(&g_out, "warmup", warmup);
            lm_lines_str(&g_out, "mode", "mpu");
            lm_lines_u64(&g_out, "bytes", s_bytes);
            lm_lines_u64(&g_out, "requests_ok", s_ok);
            lm_lines_u64(&g_out, "requests_failed", s_failed);
            lm_lines_u64(&g_out, "requests_cut", parts_cut);
            lm_lines_u64(&g_out, "parts_ok", parts_ok);
            lm_lines_u64(&g_out, "parts_failed", parts_failed);
            lm_lines_bool(&g_out, "complete_ok", complete_ok);
            lm_lines_u64(&g_out, "create_ns", create_ns);
            lm_lines_u64(&g_out, "upload_parts_ns", upload_parts_ns);
            lm_lines_u64(&g_out, "complete_ns", complete_ns);
            lm_lines_u64(&g_out, "tail_drag_ns", tail_drag_ns);
            lm_lines_u64(&g_out, "duration_ns", duration_ns);
            lm_lines_u64(&g_out, "throughput_bps", throughput_bps);
            emit_per_second_bps(workers, P.concurrency, duration_ns);
            lm_lines_u64(&g_out, "cpu_user_ns", cpu_user_ns);
            lm_lines_u64(&g_out, "cpu_sys_ns", cpu_sys_ns);
            lm_lines_end(&g_out);

            lm_lines_begin(&g_out, "sample_ended", t_end);
            lm_lines_u64(&g_out, "sample", s);
            lm_lines_end(&g_out);
            lm_lines_flush(&g_out);
        }
    }

    /* Shut down workers cleanly. */
    g_task = TASK_SHUTDOWN;
    pthread_barrier_wait(&g_start_barrier);
    for (unsigned i = 0; i < P.concurrency; i++) {
        pthread_join(workers[i].thread, NULL);
    }
    if (ctrl != NULL) {
        conn_close(ctrl, true);
        worker_destroy_timer(ctrl);
    }

    uint64_t opened_seq = atomic_load_explicit(&g_conn_seq, memory_order_relaxed);
    if (opened_seq > total_conns) total_conns = opened_seq;

    /* Merge per-worker latency histograms for counted samples and emit op_histogram. */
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
    if (ctrl != NULL) {
        unsigned char cd[32];
        SHA256_Final(cd, &ctrl->digest_acc);
        SHA256_Update(&final_guard, cd, 32);
    }

    lm_lines_flush(&g_out);
    lm_hist_emit_any(P.mode == MODE_MPU ? "part_latency" : "put_latency", &merged);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "requests_ok", total_ok);
    lm_lines_u64(&g_out, "requests_failed", total_failed);
    lm_lines_u64(&g_out, "requests_cut_at_deadline", total_cut);
    lm_lines_u64(&g_out, "total_bytes", total_bytes);
    lm_lines_u64(&g_out, "connections_opened", total_conns);
    lm_lines_u64(&g_out, "distinct_ips_connected", g_distinct_ip_count);
    lm_lines_u64(&g_out, "cleanup_deleted", total_cleanup_deleted);
    lm_lines_u64(&g_out, "cleanup_aborted", total_cleanup_aborted);
    lm_lines_u64(&g_out, "cleanup_failed", total_cleanup_failed);
    if (P.mode == MODE_MPU) {
        lm_lines_u64(&g_out, "complete_xml_errors", total_complete_xml_errors);
    }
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

    pthread_barrier_destroy(&g_ready_barrier);
    pthread_barrier_destroy(&g_start_barrier);
    pthread_barrier_destroy(&g_end_barrier);
    free(ctrl);
    free(g_mpu_parts);
    free(workers);
    lm_lines_free(&g_out);
    lm_finish();

    if (any_error) return 4;
    return 0;
}
