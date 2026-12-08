#ifndef LEDGERMATH_HASH_MODERN_H
#define LEDGERMATH_HASH_MODERN_H

/* Modern hashing algorithms for benchmarks/hash:
 *   - blake3:  official BLAKE3 1.8.9 with runtime SIMD dispatch
 *              (AVX-512 / AVX2 / SSE4.1 / SSE2 / portable on x86_64; NEON on aarch64)
 *   - xxh3_64: official xxHash v0.8.4 XXH3_64bits (SIMD auto-vectorized)
 *   - xxh64:   official xxHash v0.8.4 XXH64 (seed 0)
 *   - crc32c:  standard RFC 3720 / iSCSI Castagnoli CRC32C (init ~0, final ^~0)
 *              with hardware SSE4.2 / ARMv8 CRC32 and software table fallback
 *
 * Included from hash.c after the July 2026 crc32/siphash/sha256 definitions so
 * those functions and their line numbers stay untouched.
 */

#include "lm_fixed.h"
#include "blake3.h"

#define XXH_INLINE_ALL
#if defined(__aarch64__) && !defined(__ARM_NEON)
#define XXH_VECTOR XXH_SCALAR
#endif
#include "xxhash.h"

#define HASH_MODERN_TARGET_NS 150000000ULL
#define HASH_MODERN_QUICK_NS   20000000ULL

/* ---- Standard Castagnoli CRC32C (RFC 3720 / iSCSI: init ~0, final ^~0) ---- */

static uint32_t crc32c_iscsi_table[256];
static bool crc32c_iscsi_table_ready = false;

static void crc32c_iscsi_table_init(void) {
    if (crc32c_iscsi_table_ready) return;
    for (uint32_t i = 0; i < 256U; i++) {
        uint32_t crc = i;
        for (int bit = 0; bit < 8; bit++) {
            uint32_t mask = 0U - (crc & 1U);
            crc = (crc >> 1) ^ (0x82f63b78U & mask);
        }
        crc32c_iscsi_table[i] = crc;
    }
    crc32c_iscsi_table_ready = true;
}

__attribute__((noinline))
static uint64_t crc32c_iscsi_sw(const uint8_t *data, size_t len) {
    uint32_t crc = 0xffffffffU;
    for (size_t i = 0; i < len; i++) {
        crc = (crc >> 8) ^ crc32c_iscsi_table[(crc ^ data[i]) & 0xffU];
    }
    return (uint64_t)(crc ^ 0xffffffffU);
}

static uint64_t crc32c_iscsi_ref(const uint8_t *data, size_t len) {
    uint32_t crc = 0xffffffffU;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; bit++) {
            uint32_t mask = 0U - (crc & 1U);
            crc = (crc >> 1) ^ (0x82f63b78U & mask);
        }
    }
    return (uint64_t)(crc ^ 0xffffffffU);
}

#if defined(__x86_64__)
__attribute__((noinline, target("sse4.2")))
static uint64_t crc32c_iscsi_hw(const uint8_t *data, size_t len) {
    uint64_t crc = 0xffffffffULL;
    size_t i = 0;
    for (; i + 64 <= len; i += 64) {
        for (int j = 0; j < 8; j++) {
            crc = _mm_crc32_u64(crc, load_le64(data + i + (size_t)j * 8));
        }
    }
    for (; i + 8 <= len; i += 8) {
        crc = _mm_crc32_u64(crc, load_le64(data + i));
    }
    uint32_t crc32 = (uint32_t)crc;
    for (; i < len; i++) {
        crc32 = _mm_crc32_u8(crc32, data[i]);
    }
    return (uint64_t)(crc32 ^ 0xffffffffU);
}
#elif defined(__aarch64__)
__attribute__((noinline, target("+crc")))
static uint64_t crc32c_iscsi_hw(const uint8_t *data, size_t len) {
    uint32_t crc = 0xffffffffU;
    size_t i = 0;
    for (; i + 64 <= len; i += 64) {
        for (int j = 0; j < 8; j++) {
            crc = __crc32cd(crc, load_le64(data + i + (size_t)j * 8));
        }
    }
    for (; i + 8 <= len; i += 8) {
        crc = __crc32cd(crc, load_le64(data + i));
    }
    for (; i < len; i++) {
        crc = __crc32cb(crc, data[i]);
    }
    return (uint64_t)(crc ^ 0xffffffffU);
}
#endif

static uint64_t crc32c_iscsi_hw_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_iscsi_hw(ctx->input, ctx->len);
}

static uint64_t crc32c_iscsi_sw_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_iscsi_sw(ctx->input, ctx->len);
}

static void check_crc32c_iscsi_vectors(uint64_t (*fn)(const uint8_t *, size_t),
                                       const hash_ctx_t *ctx, const char *what) {
    if (fn((const uint8_t *)"", 0) != 0x00000000ULL) {
        lm_die("%s of empty input is wrong", what);
    }
    if (fn((const uint8_t *)"123456789", 9) != 0xe3069283ULL) {
        lm_die("%s of \"123456789\" is wrong (expected 0xe3069283)", what);
    }
    uint8_t pattern[CHECK_MAX_BYTES];
    for (uint32_t i = 0; i < CHECK_MAX_BYTES; i++) pattern[i] = (uint8_t)i;
    for (size_t len = 0; len <= CHECK_MAX_BYTES; len++) {
        if (fn(pattern, len) != crc32c_iscsi_ref(pattern, len)) {
            lm_die("%s of %zu bytes differs from bitwise reference", what, len);
        }
    }
    if (fn(ctx->input, ctx->len) != crc32c_iscsi_ref(ctx->input, ctx->len)) {
        lm_die("%s of input differs from bitwise reference", what);
    }
}

/* ---- BLAKE3 (official BLAKE3 1.8.9, first 8 bytes big-endian) ---- */

__attribute__((noinline))
static uint64_t blake3_first64(const uint8_t *data, size_t len) {
    blake3_hasher hasher;
    uint8_t out[BLAKE3_OUT_LEN];
    blake3_hasher_init(&hasher);
    blake3_hasher_update(&hasher, data, len);
    blake3_hasher_finalize(&hasher, out, BLAKE3_OUT_LEN);
    return load_be64(out);
}

static uint64_t blake3_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return blake3_first64(ctx->input, ctx->len);
}

static const char *blake3_path_name(size_t len) {
#if defined(__x86_64__)
    /* Match upstream blake3_dispatch.c:
     *   - Single-chunk inputs (<= 1024 B) use blake3_compress_{in_place,xof},
     *     which dispatches avx512 -> sse4.1 -> sse2 -> portable (no avx2 path).
     *   - Multi-chunk inputs use blake3_hash_many, where blake3_hash8_avx2
     *     only runs for >= 8 chunks (>= 8192 B); shorter inputs delegate to
     *     blake3_hash_many_sse41. */
#if !defined(BLAKE3_NO_AVX512)
    if (__builtin_cpu_supports("avx512f") && __builtin_cpu_supports("avx512vl")) return "avx512";
#endif
#if !defined(BLAKE3_NO_AVX2)
    if (__builtin_cpu_supports("avx2") && len >= 8 * BLAKE3_CHUNK_LEN) return "avx2";
#endif
#if !defined(BLAKE3_NO_SSE41)
    if (__builtin_cpu_supports("sse4.1")) return "sse4.1";
#endif
#if !defined(BLAKE3_NO_SSE2)
    if (__builtin_cpu_supports("sse2")) return "sse2";
#endif
    (void)len;
    return "portable";
#elif defined(__aarch64__)
    /* Upstream blake3_dispatch.c has no single-chunk NEON compress, and
     * blake3_hash_many_neon only vectorizes 4-chunk batches (blake3_hash4_neon);
     * inputs shorter than 4 chunks (< 4096 B) run portable compression. */
    return len >= 4 * BLAKE3_CHUNK_LEN ? "neon" : "portable";
#else
    (void)len;
    return "portable";
#endif
}

/* Official BLAKE3 spec test vectors: input[i] = i % 251. */
static void check_blake3_vectors(void) {
    static const struct {
        size_t len;
        uint64_t first64;
    } vectors[] = {
        {    0, 0xaf1349b9f5f9a1a6ULL },
        {    1, 0x2d3adedff11b61f1ULL },
        {    3, 0xe1be4d7a8ab5560aULL },
        {   64, 0x4eed7141ea4a5cd4ULL },
        {   65, 0xde1e5fa0be70df6dULL },
        { 1024, 0x42214739f095a406ULL },
        { 1025, 0xd00278ae47eb27b3ULL },
        { 2048, 0xe776b6028c7cd22aULL },
        { 4096, 0x015094013f57a527ULL },
    };
    uint8_t buf[4096];
    for (size_t i = 0; i < sizeof(buf); i++) buf[i] = (uint8_t)(i % 251U);
    for (size_t k = 0; k < sizeof(vectors) / sizeof(vectors[0]); k++) {
        uint64_t got = blake3_first64(buf, vectors[k].len);
        if (got != vectors[k].first64) {
            lm_die("blake3 test vector failed at len=%zu", vectors[k].len);
        }
    }
    if (blake3_first64((const uint8_t *)"abc", 3) != 0x6437b3ac38465133ULL) {
        lm_die("blake3 of \"abc\" is wrong");
    }
}

/* ---- XXH3_64bits and XXH64 (official xxHash v0.8.4) ---- */

__attribute__((noinline))
static uint64_t xxh3_64_hash(const uint8_t *data, size_t len) {
    return (uint64_t)XXH3_64bits(data, len);
}

static uint64_t xxh3_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return xxh3_64_hash(ctx->input, ctx->len);
}

__attribute__((noinline))
static uint64_t xxh64_hash(const uint8_t *data, size_t len) {
    return (uint64_t)XXH64(data, len, 0);
}

static uint64_t xxh64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return xxh64_hash(ctx->input, ctx->len);
}

static const char *xxh3_path_name(size_t len) {
    /* XXH3_64bits_internal handles inputs <= XXH3_MIDSIZE_MAX (240 B) via the
     * scalar short/midsize paths; SIMD accumulators only run for len > 240 B. */
    if (len <= XXH3_MIDSIZE_MAX) return "scalar";
#if XXH_VECTOR == XXH_AVX512
    return "avx512";
#elif XXH_VECTOR == XXH_AVX2
    return "avx2";
#elif XXH_VECTOR == XXH_SSE2
    return "sse2";
#elif XXH_VECTOR == XXH_NEON
    return "neon";
#else
    return "scalar";
#endif
}

/* Official xxHash sanity buffer: PRIME32/PRIME64 byte generator. */
static void fill_xxh_sanity_buf(uint8_t *buf, size_t len) {
    uint64_t byte_gen = 2654435761ULL;
    for (size_t i = 0; i < len; i++) {
        buf[i] = (uint8_t)(byte_gen >> 56);
        byte_gen *= 11400714785074694797ULL;
    }
}

static void check_xxh3_64_vectors(void) {
    static const struct {
        size_t len;
        uint64_t expected;
    } vectors[] = {
        {    0, 0x2d06800538d394c2ULL },
        {    1, 0xc44bdff4074eecdbULL },
        {    3, 0x54247382a8d6b94dULL },
        {   16, 0x981b17d36c7498c9ULL },
        {   64, 0x9cb48487720ec49dULL },
        {  240, 0x81c3c2b67f568ccfULL },
        {  241, 0xc5a639ecd2030e5eULL },
        { 1024, 0xdd85c9b5c1109c5cULL },
    };
    uint8_t buf[1024];
    fill_xxh_sanity_buf(buf, sizeof(buf));
    for (size_t k = 0; k < sizeof(vectors) / sizeof(vectors[0]); k++) {
        if (xxh3_64_hash(buf, vectors[k].len) != vectors[k].expected) {
            lm_die("xxh3_64 test vector failed at len=%zu", vectors[k].len);
        }
    }
}

static void check_xxh64_vectors(void) {
    static const struct {
        size_t len;
        uint64_t expected;
    } vectors[] = {
        {    0, 0xef46db3751d8e999ULL },
        {    1, 0xe934a84adb052768ULL },
        {    3, 0xff7e1959cb50794aULL },
        {   16, 0x98c90b57fdfcb55cULL },
        {   64, 0xef558f8acac2b5cdULL },
        {  240, 0xb81838d483baee53ULL },
        {  241, 0x95d76c8b4d8fc4d6ULL },
        { 1024, 0x4775bf7cace4d177ULL },
    };
    uint8_t buf[1024];
    fill_xxh_sanity_buf(buf, sizeof(buf));
    for (size_t k = 0; k < sizeof(vectors) / sizeof(vectors[0]); k++) {
        if (xxh64_hash(buf, vectors[k].len) != vectors[k].expected) {
            lm_die("xxh64 test vector failed at len=%zu", vectors[k].len);
        }
    }
}

/* ---- calibration for ~200 ms samples (~20 ms under --quick) ---- */

static uint64_t hash_modern_calibrate(lm_fn fn, void *ctx, uint64_t target_ns) {
    uint64_t reps = 1;
    uint64_t half_target = target_ns / 2;
    volatile uint64_t sink = 0;

    for (;;) {
        uint64_t t0 = lm_now_ns();
        for (uint64_t i = 0; i < reps; i++) sink ^= fn(ctx);
        uint64_t elapsed = lm_now_ns() - t0;
        if (elapsed >= half_target || reps >= (1ULL << 30)) {
            if (elapsed == 0) return reps;
            uint64_t scaled = (reps * target_ns) / elapsed;
            if (scaled < 1) scaled = 1;
            if (scaled > (1ULL << 30)) scaled = (1ULL << 30);
            (void)sink;
            return scaled;
        }
        reps *= 2;
    }
}

/* Returns true and runs the full benchmark (observed + lm_measure_fixed) when
 * `algorithm` is one of the modern hashing algorithms; returns false otherwise
 * so the caller falls through to the legacy algorithms or lm_usage(). */
static bool run_modern_hash_if_matched(const char *algorithm, hash_ctx_t *ctx, int pinned_cpu) {
    const char *algorithm_run = NULL;
    const char *path_taken = NULL;
    lm_fn run = NULL;

    if (strcmp(algorithm, "blake3") == 0) {
        check_blake3_vectors();
        algorithm_run = "blake3";
        path_taken = blake3_path_name(ctx->len);
        run = blake3_run;
    } else if (strcmp(algorithm, "xxh3_64") == 0) {
        check_xxh3_64_vectors();
        algorithm_run = "xxh3-64";
        path_taken = xxh3_path_name(ctx->len);
        run = xxh3_64_run;
    } else if (strcmp(algorithm, "xxh64") == 0) {
        check_xxh64_vectors();
        algorithm_run = "xxh64";
        path_taken = "scalar";
        run = xxh64_run;
    } else if (strcmp(algorithm, "crc32c") == 0) {
        algorithm_run = "crc32c-iscsi";
#if defined(__x86_64__)
        if (__builtin_cpu_supports("sse4.2")) {
            path_taken = "sse4.2";
            check_crc32c_iscsi_vectors(crc32c_iscsi_hw, ctx, "crc32c (sse4.2)");
            run = crc32c_iscsi_hw_run;
        } else {
            crc32c_iscsi_table_init();
            path_taken = "software";
            check_crc32c_iscsi_vectors(crc32c_iscsi_sw, ctx, "crc32c (software)");
            run = crc32c_iscsi_sw_run;
        }
#elif defined(__aarch64__)
        unsigned long hwcap = getauxval(AT_HWCAP);
        if (hwcap & HWCAP_CRC32) {
            path_taken = "armv8-crc";
            check_crc32c_iscsi_vectors(crc32c_iscsi_hw, ctx, "crc32c (armv8-crc)");
            run = crc32c_iscsi_hw_run;
        } else {
            crc32c_iscsi_table_init();
            path_taken = "software";
            check_crc32c_iscsi_vectors(crc32c_iscsi_sw, ctx, "crc32c (software)");
            run = crc32c_iscsi_sw_run;
        }
#endif
    } else {
        return false;
    }

    uint64_t target_ns = lm_quick() ? HASH_MODERN_QUICK_NS : HASH_MODERN_TARGET_NS;
    uint64_t reps = hash_modern_calibrate(run, ctx, target_ns);

    lm_observe_u64("bytes_per_repetition", ctx->len);
    lm_observe_str("algorithm_run", algorithm_run);
    lm_observe_str("path_taken", path_taken);
    lm_observe_str("input_handling", "streaming");
    if (pinned_cpu >= 0) lm_observe_u64("pinned_cpu", (uint64_t)pinned_cpu);
    lm_observed();

    lm_measure_fixed(run, NULL, ctx, reps, 1);
    return true;
}

#endif /* LEDGERMATH_HASH_MODERN_H */
