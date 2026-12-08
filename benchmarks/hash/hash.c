/* hash: hash an input of size_bytes with a hardware CRC32C, SipHash-1-3 or SHA-256.
 *
 * Parameters:
 *   LM_PARAM_ALGORITHM   "crc32"    CRC32C (Castagnoli) with the SSE4.2 crc32 instruction
 *                        "siphash"  SipHash-1-3, the shape Rust's DefaultHasher uses
 *                        "sha256"   SHA-256 with the SHA extensions when the CPU has
 *                                   them, otherwise a scalar implementation
 *   LM_PARAM_SIZE_BYTES  bytes hashed per repetition; 1 to 1073741824
 *
 * Observed:
 *   bytes_per_repetition  bytes one repetition hashes
 *   algorithm_run         the function the measured loop calls: "crc32c",
 *                         "siphash-1-3" or "sha256"
 *   path_taken            how it computes: "sse4.2" (crc32c), "scalar"
 *                         (siphash-1-3, or sha256 without the SHA extensions),
 *                         or "sha-ni" (sha256 with them)
 *   input_handling        "fixed_64" (64 bytes: the July 2026 function) or
 *                         "streaming" (any other size)
 *   pinned_cpu            Linux CPU number the main thread pinned itself to
 *
 * The input is size_bytes bytes, byte i holding i mod 256, allocated and
 * written once before measuring. Each repetition hashes the whole input,
 * front to back, with nothing allocated, and returns 64 bits of the result,
 * so no hash can be dropped. For 64 bytes it calls the July 2026 proof of
 * concept's functions, unchanged, so those Series go on measuring the same
 * code; for any other size, the streaming functions, which give the same
 * answers (the program checks both before measuring).
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "hash requires Linux x86_64 or aarch64"
#endif

#include "lm.h"

#if defined(__x86_64__)
#include <immintrin.h>
#elif defined(__aarch64__)
#include <arm_acle.h>
#include <arm_neon.h>
#include <asm/hwcap.h>
#include <sys/auxv.h>
#ifndef HWCAP_SHA2
#define HWCAP_SHA2 (1UL << 6)
#endif
#ifndef HWCAP_CRC32
#define HWCAP_CRC32 (1UL << 7)
#endif
#endif
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define MAX_SIZE_BYTES (1ULL << 30)
/* The size the July 2026 functions hash, and the one they still hash. */
#define HASH64_BYTES 64U
/* The self-check hashes every length from 0 to this on each path it can take. */
#define CHECK_MAX_BYTES 256U

typedef struct {
    const uint8_t *input;
    size_t len;
} hash_ctx_t;

static uint32_t load_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) |
           ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) |
           (uint32_t)p[3];
}

static uint64_t load_be64(const uint8_t *p) {
    return ((uint64_t)load_be32(p) << 32) | (uint64_t)load_be32(p + 4);
}

static uint64_t load_le64(const uint8_t *p) {
    uint64_t v;
    memcpy(&v, p, sizeof(v));
    return v;
}

static void store_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static void store_be64(uint8_t *p, uint64_t v) {
    store_be32(p, (uint32_t)(v >> 32));
    store_be32(p + 4, (uint32_t)v);
}

/* ---- CRC32C: the crc32 instruction's polynomial, from 0, no final inversion ---- */

#if defined(__x86_64__)
/* One chain of crc32 instructions: eight of 8 bytes for each whole 64 bytes,
 * then one of 8 bytes for each whole 8 left, then one byte at a time. */
__attribute__((noinline, target("sse4.2")))
static uint64_t crc32c_hw(const uint8_t *data, size_t len) {
    uint64_t crc = 0;
    size_t i = 0;
    for (; i + 64 <= len; i += 64) {
        for (int j = 0; j < 8; j++) crc = _mm_crc32_u64(crc, load_le64(data + i + (size_t)j * 8));
    }
    for (; i + 8 <= len; i += 8) crc = _mm_crc32_u64(crc, load_le64(data + i));
    uint32_t crc32 = (uint32_t)crc;
    for (; i < len; i++) crc32 = _mm_crc32_u8(crc32, data[i]);
    return (uint64_t)crc32;
}

/* The July 2026 function, for 64 bytes. */
__attribute__((noinline, target("sse4.2")))
static uint64_t crc32c_hw64(const uint8_t *data) {
    uint64_t crc = 0;
    for (int i = 0; i < 8; i++) crc = _mm_crc32_u64(crc, load_le64(data + (size_t)i * 8));
    return crc & 0xffffffffULL;
}
#elif defined(__aarch64__)
__attribute__((noinline, target("+crc")))
static uint64_t crc32c_hw(const uint8_t *data, size_t len) {
    uint32_t crc = 0;
    size_t i = 0;
    for (; i + 64 <= len; i += 64) {
        for (int j = 0; j < 8; j++) crc = __crc32cd(crc, load_le64(data + i + (size_t)j * 8));
    }
    for (; i + 8 <= len; i += 8) crc = __crc32cd(crc, load_le64(data + i));
    for (; i < len; i++) crc = __crc32cb(crc, data[i]);
    return (uint64_t)crc;
}

/* The July 2026 function, for 64 bytes. */
__attribute__((noinline, target("+crc")))
static uint64_t crc32c_hw64(const uint8_t *data) {
    uint32_t crc = 0;
    size_t i = 0;
    for (; i + 8 <= HASH64_BYTES; i += 8) crc = __crc32cd(crc, load_le64(data + i));
    for (; i < HASH64_BYTES; i++) crc = __crc32cb(crc, data[i]);
    return (uint64_t)crc;
}

static uint32_t crc32c_table[256];

static void crc32c_table_init(void) {
    for (uint32_t i = 0; i < 256U; i++) {
        uint32_t crc = i;
        for (int bit = 0; bit < 8; bit++) {
            uint32_t mask = 0U - (crc & 1U);
            crc = (crc >> 1) ^ (0x82f63b78U & mask);
        }
        crc32c_table[i] = crc;
    }
}

__attribute__((noinline))
static uint64_t crc32c_sw(const uint8_t *data, size_t len) {
    uint32_t crc = 0;
    for (size_t i = 0; i < len; i++) {
        crc = (crc >> 8) ^ crc32c_table[(crc ^ data[i]) & 0xffU];
    }
    return (uint64_t)crc;
}

/* The July 2026 function, for 64 bytes. */
__attribute__((noinline))
static uint64_t crc32c_sw64(const uint8_t *data) {
    uint32_t crc = 0;
    for (size_t i = 0; i < HASH64_BYTES; i++) {
        crc = (crc >> 8) ^ crc32c_table[(crc ^ data[i]) & 0xffU];
    }
    return (uint64_t)crc;
}
#endif

/* The reference the paths are checked against: one bit at a time. */
static uint32_t crc32c_scalar(const uint8_t *data, size_t len) {
    uint32_t crc = 0;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; bit++) {
            uint32_t mask = 0U - (crc & 1U);
            crc = (crc >> 1) ^ (0x82f63b78U & mask);
        }
    }
    return crc;
}

static uint64_t crc32_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_hw(ctx->input, ctx->len);
}

static uint64_t crc32_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_hw64(ctx->input);
}

#if defined(__aarch64__)
static uint64_t crc32_sw_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_sw(ctx->input, ctx->len);
}

static uint64_t crc32_sw_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return crc32c_sw64(ctx->input);
}
#endif

/* ---- SipHash-1-3 ---- */

static inline uint64_t rotl64(uint64_t x, int b) {
    return (x << b) | (x >> (64 - b));
}

#define SIPROUND() do { \
    v0 += v1; v1 = rotl64(v1, 13); v1 ^= v0; v0 = rotl64(v0, 32); \
    v2 += v3; v3 = rotl64(v3, 16); v3 ^= v2; \
    v0 += v3; v3 = rotl64(v3, 21); v3 ^= v0; \
    v2 += v1; v1 = rotl64(v1, 17); v1 ^= v2; v2 = rotl64(v2, 32); \
} while (0)

/* Public-domain SipHash-1-3 shape: c=1 compression round per 8-byte word,
 * then the last 0 to 7 bytes and the length's low byte in one final word,
 * d=3 final rounds. This is the DefaultHasher-family variant the Rust source
 * was benchmarking, with the key 00 01 .. 0f. */
__attribute__((noinline))
static uint64_t siphash13(const uint8_t *data, size_t len) {
    const uint64_t k0 = 0x0706050403020100ULL;
    const uint64_t k1 = 0x0f0e0d0c0b0a0908ULL;
    uint64_t v0 = 0x736f6d6570736575ULL ^ k0;
    uint64_t v1 = 0x646f72616e646f6dULL ^ k1;
    uint64_t v2 = 0x6c7967656e657261ULL ^ k0;
    uint64_t v3 = 0x7465646279746573ULL ^ k1;

    size_t whole = len & ~(size_t)7;
    for (size_t i = 0; i < whole; i += 8) {
        uint64_t m = load_le64(data + i);
        v3 ^= m;
        SIPROUND();
        v0 ^= m;
    }

    uint64_t b = (uint64_t)len << 56;
    for (size_t i = whole; i < len; i++) b |= (uint64_t)data[i] << (8 * (i - whole));
    v3 ^= b;
    SIPROUND();
    v0 ^= b;
    v2 ^= 0xff;
    SIPROUND();
    SIPROUND();
    SIPROUND();
    return v0 ^ v1 ^ v2 ^ v3;
}

/* The July 2026 function, for 64 bytes. */
__attribute__((noinline))
static uint64_t siphash13_64(const uint8_t *data) {
    const uint64_t k0 = 0x0706050403020100ULL;
    const uint64_t k1 = 0x0f0e0d0c0b0a0908ULL;
    uint64_t v0 = 0x736f6d6570736575ULL ^ k0;
    uint64_t v1 = 0x646f72616e646f6dULL ^ k1;
    uint64_t v2 = 0x6c7967656e657261ULL ^ k0;
    uint64_t v3 = 0x7465646279746573ULL ^ k1;

    for (int i = 0; i < 8; i++) {
        uint64_t m = load_le64(data + (size_t)i * 8);
        v3 ^= m;
        SIPROUND();
        v0 ^= m;
    }

    uint64_t b = (uint64_t)HASH64_BYTES << 56;
    v3 ^= b;
    SIPROUND();
    v0 ^= b;
    v2 ^= 0xff;
    SIPROUND();
    SIPROUND();
    SIPROUND();
    return v0 ^ v1 ^ v2 ^ v3;
}

#undef SIPROUND

static uint64_t siphash_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return siphash13(ctx->input, ctx->len);
}

static uint64_t siphash_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return siphash13_64(ctx->input);
}

/* ---- SHA-256 ---- */

static const uint32_t sha256_initial[8] = {
    0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU,
    0x510e527fU, 0x9b05688cU, 0x1f83d9abU, 0x5be0cd19U,
};

static const uint32_t sha256_k[64] = {
    0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U,
    0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
    0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U,
    0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
    0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU,
    0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
    0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U,
    0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
    0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U,
    0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
    0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U,
    0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
    0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U,
    0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
    0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U,
    0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U,
};

static inline uint32_t rotr32(uint32_t x, int b) {
    return (x >> b) | (x << (32 - b));
}

static void sha256_schedule(uint32_t w[64], const uint8_t block[64]) {
    for (int i = 0; i < 16; i++) w[i] = load_be32(block + (size_t)i * 4);
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
}

static void sha256_compress_scalar(uint32_t state[8], const uint8_t block[64]) {
    uint32_t w[64];
    sha256_schedule(w, block);

    uint32_t a = state[0];
    uint32_t b = state[1];
    uint32_t c = state[2];
    uint32_t d = state[3];
    uint32_t e = state[4];
    uint32_t f = state[5];
    uint32_t g = state[6];
    uint32_t h = state[7];

    for (int i = 0; i < 64; i++) {
        uint32_t s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = h + s1 + ch + sha256_k[i] + w[i];
        uint32_t s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t t2 = s0 + maj;
        h = g;
        g = f;
        f = e;
        e = d + t1;
        d = c;
        c = b;
        b = a;
        a = t1 + t2;
    }

    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
}

typedef void (*sha256_compress_fn)(uint32_t state[8], const uint8_t block[64]);

/* SHA-256 (FIPS 180-4) of len bytes: each whole 64-byte block of the input in
 * place, then the padding: the last len mod 64 bytes, 0x80, zeros, and the
 * message's length in bits as 8 big-endian bytes, which end one block, or a
 * second when fewer than 9 bytes of the first are left (len mod 64 >= 56).
 * Inlined into each path's function, so the compression it names is a direct
 * call; the padding blocks are on the stack. */
static inline __attribute__((always_inline))
void sha256_digest(sha256_compress_fn compress, const uint8_t *data, size_t len, uint8_t digest[32]) {
    uint32_t state[8];
    memcpy(state, sha256_initial, sizeof(state));
    size_t whole = len & ~(size_t)63;
    for (size_t i = 0; i < whole; i += 64) compress(state, data + i);

    size_t rest = len - whole;
    size_t tail_bytes = rest < 56 ? 64 : 128;
    uint8_t tail[128];
    memcpy(tail, data + whole, rest);
    tail[rest] = 0x80;
    memset(tail + rest + 1, 0, tail_bytes - 8 - (rest + 1));
    store_be64(tail + tail_bytes - 8, (uint64_t)len * 8);
    compress(state, tail);
    if (tail_bytes == 128) compress(state, tail + 64);

    for (int i = 0; i < 8; i++) store_be32(digest + (size_t)i * 4, state[i]);
}

/* The July 2026 function, for 64 bytes: the block, then its padding block. */
static void sha256_finish_64(void (*compress)(uint32_t state[8], const uint8_t block[64]),
                             const uint8_t *data, uint8_t digest[32]) {
    uint32_t state[8];
    memcpy(state, sha256_initial, sizeof(state));
    compress(state, data);

    uint8_t pad[64] = {0};
    pad[0] = 0x80;
    pad[62] = 0x02;
    pad[63] = 0x00;
    compress(state, pad);

    for (int i = 0; i < 8; i++) store_be32(digest + (size_t)i * 4, state[i]);
}

static void sha256_scalar_digest_64(const uint8_t *data, uint8_t digest[32]) {
    sha256_finish_64(sha256_compress_scalar, data, digest);
}

#if defined(__x86_64__)
__attribute__((target("sha,sse4.1,ssse3")))
static void sha256_compress_ni(uint32_t state[8], const uint8_t block[64]) {
    __m128i tmp = _mm_loadu_si128((const __m128i *)(const void *)(state + 0));
    __m128i state1 = _mm_loadu_si128((const __m128i *)(const void *)(state + 4));
    tmp = _mm_shuffle_epi32(tmp, 0xb1);
    state1 = _mm_shuffle_epi32(state1, 0x1b);
    __m128i state0 = _mm_alignr_epi8(tmp, state1, 8);
    state1 = _mm_blend_epi16(state1, tmp, 0xf0);

    __m128i state0_save = state0;
    __m128i state1_save = state1;

    const __m128i mask = _mm_set_epi64x(0x0c0d0e0f08090a0bULL, 0x0405060700010203ULL);
    __m128i msg0 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(const void *)(block + 0)), mask);
    __m128i msg1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(const void *)(block + 16)), mask);
    __m128i msg2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(const void *)(block + 32)), mask);
    __m128i msg3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(const void *)(block + 48)), mask);

#define K4(i) _mm_set_epi32((int)sha256_k[(i) + 3], (int)sha256_k[(i) + 2], (int)sha256_k[(i) + 1], (int)sha256_k[(i)])
#define ROUNDS4(i, msg) do { \
    __m128i msg_k = _mm_add_epi32((msg), K4(i)); \
    state1 = _mm_sha256rnds2_epu32(state1, state0, msg_k); \
    msg_k = _mm_shuffle_epi32(msg_k, 0x0e); \
    state0 = _mm_sha256rnds2_epu32(state0, state1, msg_k); \
} while (0)

    ROUNDS4(0, msg0);
    ROUNDS4(4, msg1);
    msg0 = _mm_sha256msg1_epu32(msg0, msg1);
    ROUNDS4(8, msg2);
    msg1 = _mm_sha256msg1_epu32(msg1, msg2);
    ROUNDS4(12, msg3);

    msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
    msg0 = _mm_sha256msg2_epu32(msg0, msg3);
    msg2 = _mm_sha256msg1_epu32(msg2, msg3);

    ROUNDS4(16, msg0);
    msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8(msg0, msg3, 4));
    msg1 = _mm_sha256msg2_epu32(msg1, msg0);
    msg3 = _mm_sha256msg1_epu32(msg3, msg0);

    ROUNDS4(20, msg1);
    msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8(msg1, msg0, 4));
    msg2 = _mm_sha256msg2_epu32(msg2, msg1);
    msg0 = _mm_sha256msg1_epu32(msg0, msg1);

    ROUNDS4(24, msg2);
    msg3 = _mm_add_epi32(msg3, _mm_alignr_epi8(msg2, msg1, 4));
    msg3 = _mm_sha256msg2_epu32(msg3, msg2);
    msg1 = _mm_sha256msg1_epu32(msg1, msg2);

    ROUNDS4(28, msg3);
    msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
    msg0 = _mm_sha256msg2_epu32(msg0, msg3);
    msg2 = _mm_sha256msg1_epu32(msg2, msg3);

    ROUNDS4(32, msg0);
    msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8(msg0, msg3, 4));
    msg1 = _mm_sha256msg2_epu32(msg1, msg0);
    msg3 = _mm_sha256msg1_epu32(msg3, msg0);

    ROUNDS4(36, msg1);
    msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8(msg1, msg0, 4));
    msg2 = _mm_sha256msg2_epu32(msg2, msg1);
    msg0 = _mm_sha256msg1_epu32(msg0, msg1);

    ROUNDS4(40, msg2);
    msg3 = _mm_add_epi32(msg3, _mm_alignr_epi8(msg2, msg1, 4));
    msg3 = _mm_sha256msg2_epu32(msg3, msg2);
    msg1 = _mm_sha256msg1_epu32(msg1, msg2);

    ROUNDS4(44, msg3);
    msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
    msg0 = _mm_sha256msg2_epu32(msg0, msg3);
    msg2 = _mm_sha256msg1_epu32(msg2, msg3);

    ROUNDS4(48, msg0);
    msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8(msg0, msg3, 4));
    msg1 = _mm_sha256msg2_epu32(msg1, msg0);
    msg3 = _mm_sha256msg1_epu32(msg3, msg0);

    ROUNDS4(52, msg1);
    msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8(msg1, msg0, 4));
    msg2 = _mm_sha256msg2_epu32(msg2, msg1);

    ROUNDS4(56, msg2);
    msg3 = _mm_add_epi32(msg3, _mm_alignr_epi8(msg2, msg1, 4));
    msg3 = _mm_sha256msg2_epu32(msg3, msg2);

    ROUNDS4(60, msg3);

#undef ROUNDS4
#undef K4

    state0 = _mm_add_epi32(state0, state0_save);
    state1 = _mm_add_epi32(state1, state1_save);

    tmp = _mm_shuffle_epi32(state0, 0x1b);
    state1 = _mm_shuffle_epi32(state1, 0xb1);
    state0 = _mm_blend_epi16(tmp, state1, 0xf0);
    state1 = _mm_alignr_epi8(state1, tmp, 8);
    _mm_storeu_si128((__m128i *)(void *)(state + 0), state0);
    _mm_storeu_si128((__m128i *)(void *)(state + 4), state1);
}

__attribute__((target("sha,sse4.1,ssse3")))
static void sha256_ni_digest_64(const uint8_t *data, uint8_t digest[32]) {
    sha256_finish_64(sha256_compress_ni, data, digest);
}
#endif

/* Each path returns the digest's last 8 bytes, big-endian. */
__attribute__((noinline))
static uint64_t sha256_scalar_low64(const uint8_t *data, size_t len) {
    uint8_t digest[32];
    sha256_digest(sha256_compress_scalar, data, len, digest);
    return load_be64(digest + 24);
}

__attribute__((noinline))
static uint64_t sha256_scalar_64(const uint8_t *data) {
    uint8_t digest[32];
    sha256_scalar_digest_64(data, digest);
    return load_be64(digest + 24);
}

#if defined(__x86_64__)
__attribute__((noinline, target("sha,sse4.1,ssse3")))
static uint64_t sha256_ni_low64(const uint8_t *data, size_t len) {
    uint8_t digest[32];
    sha256_digest(sha256_compress_ni, data, len, digest);
    return load_be64(digest + 24);
}

__attribute__((noinline, target("sha,sse4.1,ssse3")))
static uint64_t sha256_ni_64(const uint8_t *data) {
    uint8_t digest[32];
    sha256_ni_digest_64(data, digest);
    return load_be64(digest + 24);
}
#endif

static uint64_t sha256_scalar_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_scalar_low64(ctx->input, ctx->len);
}

static uint64_t sha256_scalar_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_scalar_64(ctx->input);
}

#if defined(__x86_64__)
static uint64_t sha256_ni_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_ni_low64(ctx->input, ctx->len);
}

static uint64_t sha256_ni_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_ni_64(ctx->input);
}
#elif defined(__aarch64__)
__attribute__((target("+sha2")))
static void sha256_compress_ce(uint32_t state[8], const uint8_t block[64]) {
    uint32x4_t state0 = vld1q_u32(state + 0);
    uint32x4_t state1 = vld1q_u32(state + 4);
    uint32x4_t state0_save = state0;
    uint32x4_t state1_save = state1;

#if defined(__AARCH64EB__)
    uint32x4_t msg0 = vreinterpretq_u32_u8(vld1q_u8(block + 0));
    uint32x4_t msg1 = vreinterpretq_u32_u8(vld1q_u8(block + 16));
    uint32x4_t msg2 = vreinterpretq_u32_u8(vld1q_u8(block + 32));
    uint32x4_t msg3 = vreinterpretq_u32_u8(vld1q_u8(block + 48));
#else
    uint32x4_t msg0 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(block + 0)));
    uint32x4_t msg1 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(block + 16)));
    uint32x4_t msg2 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(block + 32)));
    uint32x4_t msg3 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(block + 48)));
#endif

#define ROUNDS4_CE(i, msg) do { \
    uint32x4_t wk = vaddq_u32((msg), vld1q_u32(sha256_k + (i))); \
    uint32x4_t tmp = state0; \
    state0 = vsha256hq_u32(state0, state1, wk); \
    state1 = vsha256h2q_u32(state1, tmp, wk); \
} while (0)

#define SCHEDULE4_CE(w0, w1, w2, w3) do { \
    (w0) = vsha256su0q_u32((w0), (w1)); \
    (w0) = vsha256su1q_u32((w0), (w2), (w3)); \
} while (0)

    ROUNDS4_CE(0, msg0);
    SCHEDULE4_CE(msg0, msg1, msg2, msg3);
    ROUNDS4_CE(4, msg1);
    SCHEDULE4_CE(msg1, msg2, msg3, msg0);
    ROUNDS4_CE(8, msg2);
    SCHEDULE4_CE(msg2, msg3, msg0, msg1);
    ROUNDS4_CE(12, msg3);
    SCHEDULE4_CE(msg3, msg0, msg1, msg2);

    ROUNDS4_CE(16, msg0);
    SCHEDULE4_CE(msg0, msg1, msg2, msg3);
    ROUNDS4_CE(20, msg1);
    SCHEDULE4_CE(msg1, msg2, msg3, msg0);
    ROUNDS4_CE(24, msg2);
    SCHEDULE4_CE(msg2, msg3, msg0, msg1);
    ROUNDS4_CE(28, msg3);
    SCHEDULE4_CE(msg3, msg0, msg1, msg2);

    ROUNDS4_CE(32, msg0);
    SCHEDULE4_CE(msg0, msg1, msg2, msg3);
    ROUNDS4_CE(36, msg1);
    SCHEDULE4_CE(msg1, msg2, msg3, msg0);
    ROUNDS4_CE(40, msg2);
    SCHEDULE4_CE(msg2, msg3, msg0, msg1);
    ROUNDS4_CE(44, msg3);
    SCHEDULE4_CE(msg3, msg0, msg1, msg2);

    ROUNDS4_CE(48, msg0);
    ROUNDS4_CE(52, msg1);
    ROUNDS4_CE(56, msg2);
    ROUNDS4_CE(60, msg3);

#undef SCHEDULE4_CE
#undef ROUNDS4_CE

    state0 = vaddq_u32(state0, state0_save);
    state1 = vaddq_u32(state1, state1_save);
    vst1q_u32(state + 0, state0);
    vst1q_u32(state + 4, state1);
}

__attribute__((target("+sha2")))
static void sha256_ce_digest_64(const uint8_t *data, uint8_t digest[32]) {
    sha256_finish_64(sha256_compress_ce, data, digest);
}

__attribute__((noinline, target("+sha2")))
static uint64_t sha256_ce_low64(const uint8_t *data, size_t len) {
    uint8_t digest[32];
    sha256_digest(sha256_compress_ce, data, len, digest);
    return load_be64(digest + 24);
}

__attribute__((noinline, target("+sha2")))
static uint64_t sha256_ce_64(const uint8_t *data) {
    uint8_t digest[32];
    sha256_ce_digest_64(data, digest);
    return load_be64(digest + 24);
}

static uint64_t sha256_ce_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_ce_low64(ctx->input, ctx->len);
}

static uint64_t sha256_ce_64_run(void *arg) {
    hash_ctx_t *ctx = (hash_ctx_t *)arg;
    return sha256_ce_64(ctx->input);
}
#endif
#include "hash_modern.h"
/* ---- the self-check, before measuring ---- */

typedef uint64_t (*hash_fn)(const uint8_t *data, size_t len);
typedef uint64_t (*hash64_fn)(const uint8_t *data);

/* One way of computing an algorithm: its function for any length, the July
 * 2026 function for 64 bytes, and the loop lm_measure calls for each. */
typedef struct {
    const char *path;
    hash_fn hash;
    lm_fn run;
    hash64_fn hash64;
    lm_fn run64;
} hash_path_t;

static uint64_t crc32c_reference(const uint8_t *data, size_t len) {
    return (uint64_t)crc32c_scalar(data, len);
}

/* SipHash-1-3 again, one byte at a time: what siphash13 is checked against. */
static uint64_t siphash13_reference(const uint8_t *data, size_t len) {
    uint64_t v0 = 0x736f6d6570736575ULL ^ 0x0706050403020100ULL;
    uint64_t v1 = 0x646f72616e646f6dULL ^ 0x0f0e0d0c0b0a0908ULL;
    uint64_t v2 = 0x6c7967656e657261ULL ^ 0x0706050403020100ULL;
    uint64_t v3 = 0x7465646279746573ULL ^ 0x0f0e0d0c0b0a0908ULL;
    uint64_t m = 0;
    for (size_t i = 0; i <= len; i++) {
        if (i < len) m |= (uint64_t)data[i] << (8 * (i % 8));
        else m |= (uint64_t)(len & 0xff) << 56;
        if (i % 8 != 7 && i < len) continue;
        int rounds = i < len ? 1 : 4;
        v3 ^= m;
        for (int r = 0; r < rounds; r++) {
            if (r == 1) {
                v0 ^= m;
                v2 ^= 0xff;
            }
            v0 += v1; v1 = rotl64(v1, 13); v1 ^= v0; v0 = rotl64(v0, 32);
            v2 += v3; v3 = rotl64(v3, 16); v3 ^= v2;
            v0 += v3; v3 = rotl64(v3, 21); v3 ^= v0;
            v2 += v1; v1 = rotl64(v1, 17); v1 ^= v2; v2 = rotl64(v2, 32);
        }
        if (i < len) v0 ^= m;
        m = 0;
    }
    return v0 ^ v1 ^ v2 ^ v3;
}

/* Exits 1 unless `path` gives what `reference` gives for every length from 0
 * to CHECK_MAX_BYTES of the pattern, and for the whole input. */
static void check_against(hash_fn path, hash_fn reference, const hash_ctx_t *ctx, const char *what) {
    static uint8_t pattern[CHECK_MAX_BYTES];
    for (uint32_t i = 0; i < CHECK_MAX_BYTES; i++) pattern[i] = (uint8_t)i;
    for (size_t len = 0; len <= CHECK_MAX_BYTES; len++) {
        if (path(pattern, len) != reference(pattern, len)) lm_die("%s of %zu bytes differs from the reference", what, len);
    }
    if (path(ctx->input, ctx->len) != reference(ctx->input, ctx->len)) lm_die("%s of the input differs from the reference", what);
}

/* Exits 1 unless `sha256` gives FIPS 180-2's answers for "abc", "" and the
 * 56-byte message (whose padding takes a second block), and the proof of
 * concept's for the 64-byte pattern. */
static void check_sha256_answers(hash_fn sha256, const char *what) {
    static const char two_blocks[] = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    uint8_t pattern[64];
    for (uint32_t i = 0; i < 64; i++) pattern[i] = (uint8_t)i;
    if (sha256((const uint8_t *)"abc", 3) != 0xb410ff61f20015adULL ||
        sha256((const uint8_t *)"", 0) != 0xa495991b7852b855ULL ||
        sha256((const uint8_t *)two_blocks, sizeof(two_blocks) - 1) != 0xf6ecedd419db06c1ULL ||
        sha256(pattern, 64) != 0x8c447cd1d9151108ULL) {
        lm_die("%s gives a wrong answer for a known message", what);
    }
}

int main(int argc, char **argv) {
    lm_start(argc, argv);

    const char *algorithm = lm_param("algorithm", "crc32");
    uint64_t size_bytes = lm_param_u64("size_bytes", "64");
    if (size_bytes < 1 || size_bytes > MAX_SIZE_BYTES) {
        lm_usage("parameter size_bytes must be 1 to %llu, got %llu", MAX_SIZE_BYTES, (unsigned long long)size_bytes);
    }

    int cpus[CPU_SETSIZE];
    int ncpus = lm_allowed_cpus(cpus, CPU_SETSIZE);
    int pinned_cpu = -1;
    if (ncpus > 0) {
        lm_pin_to_cpu(cpus[0]);
        pinned_cpu = cpus[0];
    }

    uint8_t *input = (uint8_t *)lm_alloc(64, (size_t)size_bytes);
    for (size_t i = 0; i < (size_t)size_bytes; i++) input[i] = (uint8_t)i;
    hash_ctx_t ctx = { input, (size_t)size_bytes };

    const char *algorithm_run;
    hash_path_t p;
    hash_fn reference;  /* what p.hash is checked against at every length; NULL when there is none */
    uint64_t answer64;  /* the July 2026 answer for the 64-byte pattern */
#if defined(__x86_64__)
    __builtin_cpu_init();
    if (strcmp(algorithm, "crc32") == 0) {
        if (!__builtin_cpu_supports("sse4.2")) lm_die("this CPU does not support SSE4.2, whose crc32 instruction crc32 uses");
        algorithm_run = "crc32c";
        p = (hash_path_t){ "sse4.2", crc32c_hw, crc32_run, crc32c_hw64, crc32_64_run };
        reference = crc32c_reference;
        answer64 = 0xf8a5dd8cULL;
    } else if (strcmp(algorithm, "siphash") == 0) {
        algorithm_run = "siphash-1-3";
        p = (hash_path_t){ "scalar", siphash13, siphash_run, siphash13_64, siphash_64_run };
        reference = siphash13_reference;
        answer64 = 0xf17997ec4b4a6065ULL;
    } else if (strcmp(algorithm, "sha256") == 0) {
        algorithm_run = "sha256";
        check_sha256_answers(sha256_scalar_low64, "sha256 (scalar)");
        if (__builtin_cpu_supports("sha")) {
            p = (hash_path_t){ "sha-ni", sha256_ni_low64, sha256_ni_run, sha256_ni_64, sha256_ni_64_run };
            check_sha256_answers(p.hash, "sha256 (sha-ni)");
            reference = sha256_scalar_low64;
        } else {
            p = (hash_path_t){ "scalar", sha256_scalar_low64, sha256_scalar_run, sha256_scalar_64, sha256_scalar_64_run };
            reference = NULL;
        }
        answer64 = 0x8c447cd1d9151108ULL;
    } else if (run_modern_hash_if_matched(algorithm, &ctx, pinned_cpu)) {
        free(input); lm_finish(); return 0;
    } else { lm_usage("parameter algorithm must be \"crc32\", \"siphash\", \"sha256\", \"blake3\", \"xxh3_64\", \"xxh64\" or \"crc32c\", got \"%s\"", algorithm); }
#elif defined(__aarch64__)
    unsigned long hwcap = getauxval(AT_HWCAP);
    if (strcmp(algorithm, "crc32") == 0) {
        algorithm_run = "crc32c";
        if (hwcap & HWCAP_CRC32) {
            p = (hash_path_t){ "armv8-crc", crc32c_hw, crc32_run, crc32c_hw64, crc32_64_run };
        } else {
            crc32c_table_init();
            p = (hash_path_t){ "software", crc32c_sw, crc32_sw_run, crc32c_sw64, crc32_sw_64_run };
        }
        reference = crc32c_reference;
        answer64 = 0xf8a5dd8cULL;
    } else if (strcmp(algorithm, "siphash") == 0) {
        algorithm_run = "siphash-1-3";
        p = (hash_path_t){ "scalar", siphash13, siphash_run, siphash13_64, siphash_64_run };
        reference = siphash13_reference;
        answer64 = 0xf17997ec4b4a6065ULL;
    } else if (strcmp(algorithm, "sha256") == 0) {
        algorithm_run = "sha256";
        check_sha256_answers(sha256_scalar_low64, "sha256 (scalar)");
        if (hwcap & HWCAP_SHA2) {
            p = (hash_path_t){ "sha2-ce", sha256_ce_low64, sha256_ce_run, sha256_ce_64, sha256_ce_64_run };
            check_sha256_answers(p.hash, "sha256 (sha2-ce)");
            reference = sha256_scalar_low64;
        } else {
            p = (hash_path_t){ "software", sha256_scalar_low64, sha256_scalar_run, sha256_scalar_64, sha256_scalar_64_run };
            reference = NULL;
        }
        answer64 = 0x8c447cd1d9151108ULL;
    } else if (run_modern_hash_if_matched(algorithm, &ctx, pinned_cpu)) {
        free(input); lm_finish(); return 0;
    } else { lm_usage("parameter algorithm must be \"crc32\", \"siphash\", \"sha256\", \"blake3\", \"xxh3_64\", \"xxh64\" or \"crc32c\", got \"%s\"", algorithm); }
#endif

    /* The elision guard's known answers: both functions, for the 64-byte
     * pattern; the one for any length against its reference at every length
     * to CHECK_MAX_BYTES and for the whole input. */
    uint8_t pattern64[HASH64_BYTES];
    for (uint32_t i = 0; i < HASH64_BYTES; i++) pattern64[i] = (uint8_t)i;
    if (p.hash64(pattern64) != answer64 || p.hash(pattern64, HASH64_BYTES) != answer64) {
        lm_die("%s (%s) of the 64-byte pattern is wrong", algorithm_run, p.path);
    }
    if (reference != NULL) check_against(p.hash, reference, &ctx, algorithm_run);

    /* 64 bytes: the July 2026 function, whose Series go back to it. */
    bool fixed = size_bytes == HASH64_BYTES;
    lm_fn run = fixed ? p.run64 : p.run;

    lm_observe_u64("bytes_per_repetition", size_bytes);
    lm_observe_str("algorithm_run", algorithm_run);
    lm_observe_str("path_taken", p.path);
    lm_observe_str("input_handling", fixed ? "fixed_64" : "streaming");
    if (pinned_cpu >= 0) lm_observe_u64("pinned_cpu", (uint64_t)pinned_cpu);
    lm_observed();

    lm_measure(run, &ctx);

    free(input);
    lm_finish();
    return 0;
}
