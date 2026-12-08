/* compress: single-thread compression and decompression throughput on a
 * deterministic structured JSON telemetry corpus using zstd or lz4.
 *
 * Parameters:
 *   LM_PARAM_ALGORITHM   "zstd" or "lz4"
 *   LM_PARAM_DIRECTION   "compress" or "decompress"
 *   LM_PARAM_LEVEL       compression level (1..19 for zstd; 1 for lz4)
 *   LM_PARAM_SIZE_BYTES  uncompressed payload bytes per repetition (1024 to 67108864)
 *
 * Observed:
 *   bytes_per_repetition  uncompressed bytes processed per repetition (size_bytes)
 *   uncompressed_bytes    uncompressed corpus length in bytes (size_bytes)
 *   compressed_bytes      compressed payload length in bytes
 *   compression_ratio     uncompressed_bytes / compressed_bytes (JSON number)
 *   algorithm_run         "zstd" or "lz4"
 *   direction             "compress" or "decompress"
 *   level                 compression level used
 *   corpus                "structured_json_v1"
 *   library_version       upstream library version string (e.g. "zstd-1.6.0")
 *   pinned_cpu            Linux CPU number the main thread pinned itself to
 *
 * Every run generates the exact same deterministic structured JSON log corpus
 * in memory (no external files), compresses it once, decompresses it back and
 * verifies byte-for-byte identity before measuring. The measured hot path uses
 * pre-allocated contexts and buffers so zero heap allocations occur inside any
 * timed repetition.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "compress requires Linux x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_fixed.h"

#include "lz4.h"
#include "zstd.h"

#include <errno.h>
#include <inttypes.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MIN_SIZE_BYTES 1024ULL
#define MAX_SIZE_BYTES (64ULL << 20) /* 64 MiB */

/* Target wall-clock duration per sample: 150 ms gives >7e6x clock-read
 * resolution while keeping a 5-sample Run around 1.1 s on EC2. */
#define TARGET_SAMPLE_NS 150000000ULL
#define TARGET_QUICK_NS   20000000ULL

/* ---- deterministic SplitMix64 PRNG ---- */

typedef struct {
    uint64_t state;
} prng_t;

static uint64_t prng_next(prng_t *rng) {
    uint64_t z = (rng->state += 0x9e3779b97f4a7c15ULL);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

/* ---- realistic structured JSON telemetry corpus (structured_json_v1) ---- */

static const char *const LOG_LEVELS[] = {
    "INFO", "INFO", "INFO", "INFO", "INFO", "WARN", "DEBUG", "ERROR",
};

static const char *const SERVICES[] = {
    "checkout-api", "inventory-svc", "payment-router", "search-ranker",
    "session-edge", "ledger-writer", "shipping-calc",  "catalog-cache",
    "fraud-scorer", "webhook-relay", "billing-worker", "auth-verifier",
};

static const char *const REGIONS[] = {
    "us-east-2", "us-east-1", "us-west-2", "eu-west-1",
    "eu-central-1", "ap-northeast-1", "ap-southeast-1",
};

static const char *const AZ_IDS[] = {
    "use2-az1", "use2-az2", "use2-az3", "use1-az4",
    "usw2-az2", "euw1-az1", "euc1-az3", "apne1-az1",
};

static const char *const METHODS[] = {
    "GET", "GET", "GET", "POST", "POST", "PUT", "PATCH", "DELETE",
};

static const char *const PATHS[] = {
    "/v2/orders/confirm",
    "/v2/inventory/reserve",
    "/v2/catalog/items",
    "/v2/payments/authorize",
    "/v2/sessions/refresh",
    "/v2/search/query",
    "/v2/shipments/quote",
    "/v2/webhooks/dispatch",
};

static const int STATUSES[] = {
    200, 200, 200, 200, 200, 201, 204, 304, 400, 404, 429, 500, 503,
};

static const char *const CURRENCIES[] = {
    "USD", "USD", "USD", "EUR", "GBP", "JPY", "CAD", "AUD",
};

static const char *const MESSAGES[] = {
    "request completed cleanly",
    "cache miss fell back to primary store",
    "retrying transient upstream timeout",
    "batch flushed to append log",
    "rate budget check passed",
    "idempotency key matched prior commit",
    "connection pool slot reused",
    "signature verified against active key",
};

/* Generates `size` bytes of deterministic newline-delimited structured JSON
 * telemetry records. Mixes repeated keys, low-cardinality enums, advancing
 * timestamps, varied numeric metrics, and high-entropy hex/UUID tokens so
 * realistic compressors achieve production JSON ratios (~3x-5x). */
static void generate_structured_json_corpus(uint8_t *buf, size_t size) {
    prng_t rng = { 0x4c4d5f434f4d5052ULL };
    size_t pos = 0;
    uint64_t ts_ms = 1796702400000ULL; /* 2026-12-08T04:00:00.000Z */
    char rec[768];

    while (pos < size) {
        uint64_t r0 = prng_next(&rng);
        uint64_t r1 = prng_next(&rng);
        uint64_t r2 = prng_next(&rng);
        uint64_t r3 = prng_next(&rng);
        uint64_t r4 = prng_next(&rng);

        ts_ms += 1 + (r0 & 63U);
        uint64_t sec_total = ts_ms / 1000ULL;
        unsigned ms = (unsigned)(ts_ms % 1000ULL);
        unsigned sec = (unsigned)(sec_total % 60ULL);
        unsigned min = (unsigned)((sec_total / 60ULL) % 60ULL);
        unsigned hour = (unsigned)((sec_total / 3600ULL) % 24ULL);

        const char *lvl = LOG_LEVELS[r0 % (sizeof(LOG_LEVELS) / sizeof(LOG_LEVELS[0]))];
        const char *svc = SERVICES[(r0 >> 8) % (sizeof(SERVICES) / sizeof(SERVICES[0]))];
        const char *reg = REGIONS[(r0 >> 16) % (sizeof(REGIONS) / sizeof(REGIONS[0]))];
        const char *az = AZ_IDS[(r0 >> 24) % (sizeof(AZ_IDS) / sizeof(AZ_IDS[0]))];
        const char *meth = METHODS[(r0 >> 32) % (sizeof(METHODS) / sizeof(METHODS[0]))];
        const char *path = PATHS[(r0 >> 40) % (sizeof(PATHS) / sizeof(PATHS[0]))];
        int status = STATUSES[(r0 >> 48) % (sizeof(STATUSES) / sizeof(STATUSES[0]))];
        const char *curr = CURRENCIES[(r0 >> 56) % (sizeof(CURRENCIES) / sizeof(CURRENCIES[0]))];
        const char *msg = MESSAGES[r1 % (sizeof(MESSAGES) / sizeof(MESSAGES[0]))];

        unsigned ip_b = (unsigned)((r1 >> 8) & 0xffU);
        unsigned ip_c = (unsigned)((r1 >> 16) & 0xffU);
        unsigned ip_d = (unsigned)(1 + ((r1 >> 24) % 250U));
        unsigned latency_int = (unsigned)((r1 >> 32) % 420U);
        unsigned latency_frac = (unsigned)((r1 >> 44) % 100U);
        unsigned bytes_in = (unsigned)(64U + ((r1 >> 52) & 0xfffU));
        unsigned bytes_out = (unsigned)(128U + (r2 & 0x3fffU));
        unsigned amount = (unsigned)(99U + ((r2 >> 16) % 250000U));
        unsigned items = (unsigned)(1U + ((r2 >> 36) % 12U));
        unsigned shard = (unsigned)((r2 >> 40) % 64U);
        unsigned retry = (unsigned)(((r2 >> 48) & 7U) == 0 ? 1U : 0U);
        const char *cache_hit = ((r2 >> 52) & 1U) ? "true" : "false";
        uint64_t user_id = 1000000ULL + (r3 % 9000000ULL);
        uint32_t u_a = (uint32_t)(r3 >> 32);
        uint16_t u_b = (uint16_t)(r4 & 0xffffU);
        uint16_t u_c = (uint16_t)(0x4000U | ((r4 >> 16) & 0x0fffU));
        uint16_t u_d = (uint16_t)(0x8000U | ((r4 >> 28) & 0x3fffU));
        uint64_t u_e = (r4 >> 16) & 0xffffffffffffULL;
        uint64_t trace_hi = prng_next(&rng);
        uint64_t sig = prng_next(&rng);

        unsigned kind = (unsigned)((r4 >> 4) & 3U);
        int n = 0;
        if (kind == 0U) {
            n = snprintf(
                rec, sizeof(rec),
                "{\"ts\":\"2026-12-08T%02u:%02u:%02u.%03uZ\",\"event\":\"http_request\",\"level\":\"%s\","
                "\"service\":\"%s\",\"region\":\"%s\",\"az\":\"%s\",\"host\":\"ip-10-%u-%u-%u\","
                "\"req_id\":\"%08x-%04x-%04x-%04x-%012" PRIx64 "\","
                "\"trace_id\":\"%016" PRIx64 "\",\"method\":\"%s\",\"path\":\"%s/%u\","
                "\"status\":%d,\"latency_ms\":%u.%02u,\"bytes_in\":%u,\"bytes_out\":%u,"
                "\"user_id\":\"usr_%" PRIu64 "\",\"cache_hit\":%s,\"msg\":\"%s\"}\n",
                hour, min, sec, ms, lvl, svc, reg, az, ip_b, ip_c, ip_d,
                u_a, u_b, u_c, u_d, u_e, trace_hi, meth, path, (unsigned)(sig % 99999U),
                status, latency_int, latency_frac, bytes_in, bytes_out,
                user_id, cache_hit, msg);
        } else if (kind == 1U) {
            n = snprintf(
                rec, sizeof(rec),
                "{\"ts\":\"2026-12-08T%02u:%02u:%02u.%03uZ\",\"event\":\"order_settled\",\"level\":\"%s\","
                "\"service\":\"%s\",\"region\":\"%s\",\"host\":\"ip-10-%u-%u-%u\","
                "\"order_id\":\"ord_%08x%04x\",\"trace_id\":\"%016" PRIx64 "\","
                "\"user_id\":\"usr_%" PRIu64 "\",\"items\":%u,\"currency\":\"%s\","
                "\"amount_cents\":%u,\"tax_cents\":%u,\"shard\":%u,\"retry\":%u,"
                "\"sig\":\"%016" PRIx64 "\",\"msg\":\"%s\"}\n",
                hour, min, sec, ms, lvl, svc, reg, ip_b, ip_c, ip_d,
                u_a, u_b, trace_hi, user_id, items, curr, amount, amount / 12U,
                shard, retry, sig, msg);
        } else if (kind == 2U) {
            n = snprintf(
                rec, sizeof(rec),
                "{\"ts\":\"2026-12-08T%02u:%02u:%02u.%03uZ\",\"event\":\"db_query\",\"level\":\"%s\","
                "\"service\":\"%s\",\"region\":\"%s\",\"az\":\"%s\","
                "\"query_hash\":\"%016" PRIx64 "\",\"shard\":%u,\"rows_read\":%u,\"rows_written\":%u,"
                "\"latency_ms\":%u.%02u,\"cache_hit\":%s,\"plan\":\"index_scan_%u\","
                "\"sql\":\"SELECT id,status,amount FROM ledger_entries WHERE tenant=%u AND shard=%u LIMIT %u\"}\n",
                hour, min, sec, ms, lvl, svc, reg, az,
                sig, shard, bytes_in % 512U, items, latency_int, latency_frac, cache_hit,
                (unsigned)(r2 & 15U), (unsigned)(user_id % 4096U), shard, 10U + (items * 5U));
        } else {
            n = snprintf(
                rec, sizeof(rec),
                "{\"ts\":\"2026-12-08T%02u:%02u:%02u.%03uZ\",\"event\":\"cache_probe\",\"level\":\"%s\","
                "\"service\":\"%s\",\"region\":\"%s\",\"host\":\"ip-10-%u-%u-%u\","
                "\"key\":\"%s:v2:%u:%08x\",\"ttl_s\":%u,\"bytes\":%u,\"hit\":%s,"
                "\"latency_ms\":%u.%02u,\"evictions\":%u,\"msg\":\"%s\"}\n",
                hour, min, sec, ms, lvl, svc, reg, ip_b, ip_c, ip_d,
                svc, (unsigned)(user_id % 10000U), u_a, 60U + (bytes_out % 3600U),
                bytes_out, cache_hit, latency_int / 10U, latency_frac, retry, msg);
        }
        if (n <= 0 || (size_t)n >= sizeof(rec)) lm_die("corpus record formatting failed");

        size_t take = (size_t)n;
        if (take > size - pos) take = size - pos;
        memcpy(buf + pos, rec, take);
        pos += take;
    }
}

/* ---- checksum helper (elision guard) ---- */

static inline uint64_t load_le64(const uint8_t *p) {
    uint64_t v;
    memcpy(&v, p, sizeof(v));
    return v;
}

static uint64_t digest_buffer(const uint8_t *buf, size_t len) {
    uint64_t h = (uint64_t)len * 0x9e3779b97f4a7c15ULL;
    if (len >= 8) {
        h ^= load_le64(buf);
        h = (h * 0xbf58476d1ce4e5b9ULL) ^ load_le64(buf + (len / 2) - 4);
        h = (h * 0x94d049bb133111ebULL) ^ load_le64(buf + len - 8);
    } else {
        for (size_t i = 0; i < len; i++) h = (h * 131ULL) ^ buf[i];
    }
    return h ^ (h >> 31);
}

/* ---- compression / decompression context and hot paths ---- */

typedef struct {
    const uint8_t *src;
    size_t src_len;
    uint8_t *dst;
    size_t dst_cap;
    size_t expected_out_len;
    int level;
    ZSTD_CCtx *zstd_cctx;
    ZSTD_DCtx *zstd_dctx;
} compress_ctx_t;

__attribute__((noinline))
static uint64_t zstd_compress_run(void *arg) {
    compress_ctx_t *ctx = (compress_ctx_t *)arg;
    size_t written = ZSTD_compressCCtx(ctx->zstd_cctx, ctx->dst, ctx->dst_cap,
                                       ctx->src, ctx->src_len, ctx->level);
    if (ZSTD_isError(written)) lm_die("ZSTD_compressCCtx failed: %s", ZSTD_getErrorName(written));
    return digest_buffer(ctx->dst, written);
}

__attribute__((noinline))
static uint64_t zstd_decompress_run(void *arg) {
    compress_ctx_t *ctx = (compress_ctx_t *)arg;
    size_t written = ZSTD_decompressDCtx(ctx->zstd_dctx, ctx->dst, ctx->dst_cap,
                                         ctx->src, ctx->src_len);
    if (ZSTD_isError(written) || written != ctx->expected_out_len) {
        lm_die("ZSTD_decompressDCtx failed: %s", ZSTD_isError(written) ? ZSTD_getErrorName(written) : "length mismatch");
    }
    return digest_buffer(ctx->dst, written);
}

__attribute__((noinline))
static uint64_t lz4_compress_run(void *arg) {
    compress_ctx_t *ctx = (compress_ctx_t *)arg;
    int written = LZ4_compress_fast((const char *)ctx->src, (char *)ctx->dst,
                                    (int)ctx->src_len, (int)ctx->dst_cap, ctx->level);
    if (written <= 0) lm_die("LZ4_compress_fast failed");
    return digest_buffer(ctx->dst, (size_t)written);
}

__attribute__((noinline))
static uint64_t lz4_decompress_run(void *arg) {
    compress_ctx_t *ctx = (compress_ctx_t *)arg;
    int written = LZ4_decompress_safe((const char *)ctx->src, (char *)ctx->dst,
                                      (int)ctx->src_len, (int)ctx->dst_cap);
    if (written < 0 || (size_t)written != ctx->expected_out_len) {
        lm_die("LZ4_decompress_safe failed: got %d, expected %zu", written, ctx->expected_out_len);
    }
    return digest_buffer(ctx->dst, (size_t)written);
}

/* ---- emit a JSON number in a further `observed` event ---- */

static void emit_observed_ratio(double ratio) {
    char line[256];
    int n = snprintf(line, sizeof(line),
                     "{\"event\":\"observed\",\"t\":%" PRIu64 ",\"values\":{\"compression_ratio\":%.4f}}\n",
                     lm_now_ns(), ratio);
    if (n <= 0 || (size_t)n >= sizeof(line)) lm_die("failed to format compression_ratio event");
    const char *p = line;
    size_t left = (size_t)n;
    while (left > 0) {
        ssize_t w = write(STDOUT_FILENO, p, left);
        if (w < 0) {
            if (errno == EINTR) continue;
            lm_die("write to stdout: %s", strerror(errno));
        }
        p += w;
        left -= (size_t)w;
    }
}

/* ---- repetition calibration for ~200 ms samples (~20 ms under --quick) ---- */

static uint64_t calibrate_repetitions(lm_fn fn, void *ctx, uint64_t target_ns) {
    uint64_t reps = 1;
    uint64_t half_target = target_ns / 2;
    volatile uint64_t sink = 0;

    for (;;) {
        uint64_t t0 = lm_now_ns();
        for (uint64_t i = 0; i < reps; i++) sink ^= fn(ctx);
        uint64_t elapsed = lm_now_ns() - t0;
        if (elapsed >= half_target || reps >= (1ULL << 24)) {
            if (elapsed == 0) return reps;
            uint64_t scaled = (reps * target_ns) / elapsed;
            if (scaled < 1) scaled = 1;
            if (scaled > (1ULL << 24)) scaled = (1ULL << 24);
            (void)sink;
            return scaled;
        }
        reps *= 2;
    }
}

/* ---- self-check on a fixed vector + full corpus round-trip ---- */

static void check_fixed_roundtrip(bool is_zstd, int level, ZSTD_CCtx *cctx, ZSTD_DCtx *dctx) {
    static const char sample[] =
        "The quick brown fox jumps over the lazy dog. "
        "The quick brown fox jumps over the lazy dog. "
        "LedgerMath compression self-check vector v1. "
        "LedgerMath compression self-check vector v1.";
    size_t len = sizeof(sample) - 1;
    uint8_t comp[1024];
    uint8_t dec[1024];

    if (is_zstd) {
        size_t csz = ZSTD_compressCCtx(cctx, comp, sizeof(comp), sample, len, level);
        if (ZSTD_isError(csz)) lm_die("zstd self-check compress failed: %s", ZSTD_getErrorName(csz));
        size_t dsz = ZSTD_decompressDCtx(dctx, dec, sizeof(dec), comp, csz);
        if (ZSTD_isError(dsz) || dsz != len || memcmp(dec, sample, len) != 0) {
            lm_die("zstd self-check round-trip mismatch");
        }
    } else {
        int csz = LZ4_compress_fast(sample, (char *)comp, (int)len, (int)sizeof(comp), level);
        if (csz <= 0) lm_die("lz4 self-check compress failed");
        int dsz = LZ4_decompress_safe((const char *)comp, (char *)dec, csz, (int)sizeof(dec));
        if (dsz < 0 || (size_t)dsz != len || memcmp(dec, sample, len) != 0) {
            lm_die("lz4 self-check round-trip mismatch");
        }
    }
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *algorithm = lm_param("algorithm", "zstd");
    const char *direction = lm_param("direction", "compress");
    uint64_t level = lm_param_u64("level", "1");
    uint64_t size_bytes = lm_param_u64("size_bytes", "65536");

    bool is_zstd = false;
    if (strcmp(algorithm, "zstd") == 0) {
        is_zstd = true;
    } else if (strcmp(algorithm, "lz4") == 0) {
        is_zstd = false;
    } else {
        lm_usage("parameter algorithm must be \"zstd\" or \"lz4\", got \"%s\"", algorithm);
    }

    bool is_compress = false;
    if (strcmp(direction, "compress") == 0) {
        is_compress = true;
    } else if (strcmp(direction, "decompress") == 0) {
        is_compress = false;
    } else {
        lm_usage("parameter direction must be \"compress\" or \"decompress\", got \"%s\"", direction);
    }

    if (is_zstd) {
        if (level < 1 || level > 19) {
            lm_usage("parameter level for zstd must be 1 to 19, got %llu", (unsigned long long)level);
        }
    } else {
        if (level != 1) {
            lm_usage("parameter level for lz4 must be 1 (default fast mode), got %llu", (unsigned long long)level);
        }
    }

    if (size_bytes < MIN_SIZE_BYTES || size_bytes > MAX_SIZE_BYTES) {
        lm_usage("parameter size_bytes must be %llu to %llu, got %llu",
                 (unsigned long long)MIN_SIZE_BYTES, (unsigned long long)MAX_SIZE_BYTES,
                 (unsigned long long)size_bytes);
    }

    int cpus[CPU_SETSIZE];
    int ncpus = lm_allowed_cpus(cpus, CPU_SETSIZE);
    int pinned_cpu = -1;
    if (ncpus > 0) {
        lm_pin_to_cpu(cpus[0]);
        pinned_cpu = cpus[0];
    }

    size_t raw_len = (size_t)size_bytes;
    uint8_t *corpus = (uint8_t *)lm_alloc(64, raw_len);
    generate_structured_json_corpus(corpus, raw_len);

    size_t comp_bound = is_zstd ? ZSTD_compressBound(raw_len) : (size_t)LZ4_compressBound((int)raw_len);
    if (comp_bound == 0) lm_die("invalid compress bound for size %zu", raw_len);
    uint8_t *comp_buf = (uint8_t *)lm_alloc(64, comp_bound);
    uint8_t *verify_buf = (uint8_t *)lm_alloc(64, raw_len);

    ZSTD_CCtx *cctx = NULL;
    ZSTD_DCtx *dctx = NULL;
    if (is_zstd) {
        cctx = ZSTD_createCCtx();
        dctx = ZSTD_createDCtx();
        if (cctx == NULL || dctx == NULL) lm_die("ZSTD context allocation failed");
    }

    check_fixed_roundtrip(is_zstd, (int)level, cctx, dctx);

    /* Compress corpus once and verify lossless byte-for-byte round-trip. */
    size_t comp_len = 0;
    if (is_zstd) {
        comp_len = ZSTD_compressCCtx(cctx, comp_buf, comp_bound, corpus, raw_len, (int)level);
        if (ZSTD_isError(comp_len)) lm_die("zstd corpus compress failed: %s", ZSTD_getErrorName(comp_len));
        size_t dsz = ZSTD_decompressDCtx(dctx, verify_buf, raw_len, comp_buf, comp_len);
        if (ZSTD_isError(dsz) || dsz != raw_len || memcmp(verify_buf, corpus, raw_len) != 0) {
            lm_die("zstd corpus round-trip verification failed");
        }
    } else {
        int csz = LZ4_compress_fast((const char *)corpus, (char *)comp_buf,
                                    (int)raw_len, (int)comp_bound, (int)level);
        if (csz <= 0) lm_die("lz4 corpus compress failed");
        comp_len = (size_t)csz;
        int dsz = LZ4_decompress_safe((const char *)comp_buf, (char *)verify_buf,
                                      csz, (int)raw_len);
        if (dsz < 0 || (size_t)dsz != raw_len || memcmp(verify_buf, corpus, raw_len) != 0) {
            lm_die("lz4 corpus round-trip verification failed");
        }
    }

    double ratio = (double)raw_len / (double)comp_len;
    char lib_ver[64];
    if (is_zstd) {
        snprintf(lib_ver, sizeof(lib_ver), "zstd-%s", ZSTD_versionString());
    } else {
        snprintf(lib_ver, sizeof(lib_ver), "lz4-%s", LZ4_versionString());
    }

    compress_ctx_t ctx = {0};
    ctx.level = (int)level;
    ctx.zstd_cctx = cctx;
    ctx.zstd_dctx = dctx;

    lm_fn run_fn = NULL;
    if (is_compress) {
        ctx.src = corpus;
        ctx.src_len = raw_len;
        ctx.dst = comp_buf;
        ctx.dst_cap = comp_bound;
        ctx.expected_out_len = comp_len;
        run_fn = is_zstd ? zstd_compress_run : lz4_compress_run;
    } else {
        ctx.src = comp_buf;
        ctx.src_len = comp_len;
        ctx.dst = verify_buf;
        ctx.dst_cap = raw_len;
        ctx.expected_out_len = raw_len;
        run_fn = is_zstd ? zstd_decompress_run : lz4_decompress_run;
    }

    uint64_t target_ns = lm_quick() ? TARGET_QUICK_NS : TARGET_SAMPLE_NS;
    uint64_t reps = calibrate_repetitions(run_fn, &ctx, target_ns);

    lm_observe_u64("bytes_per_repetition", raw_len);
    lm_observe_u64("uncompressed_bytes", raw_len);
    lm_observe_u64("compressed_bytes", comp_len);
    lm_observe_str("algorithm_run", algorithm);
    lm_observe_str("direction", direction);
    lm_observe_u64("level", level);
    lm_observe_str("corpus", "structured_json_v1");
    lm_observe_str("library_version", lib_ver);
    if (pinned_cpu >= 0) lm_observe_u64("pinned_cpu", (uint64_t)pinned_cpu);
    lm_observed();
    emit_observed_ratio(ratio);

    lm_measure_fixed(run_fn, NULL, &ctx, reps, 1);

    if (cctx != NULL) ZSTD_freeCCtx(cctx);
    if (dctx != NULL) ZSTD_freeDCtx(dctx);
    free(verify_buf);
    free(comp_buf);
    free(corpus);
    lm_finish();
    return 0;
}
