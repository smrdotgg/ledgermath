// The measured code a drawer's Code & config shows: for each benchmark (and, where its code
// differs, each row's params or the machine's architecture), lines copied verbatim from its C
// source, with gaps where lines are left out. src/home/excerpts.test.ts holds every line to the
// file, and every row of the timetable and of /regions to an excerpt. The pages ship none of
// this text: scripts/excerpts.ts colours each excerpt at build time, and they read that.

export type ExcerptLine = { line: number; text: string } | { gap: true };

export type Excerpt = {
	/** The file, from the repository's root. */
	path: string;
	/** The first and last line of the range the excerpt is taken from (and links to). */
	from: number;
	to: number;
	lines: readonly ExcerptLine[];
	/** Shiki's name for the language; default "c". */
	lang?: string;
};

const REPOSITORY = "https://github.com/smrdotgg/ledgermath/blob/main";

export const githubUrl = (e: Excerpt) => `${REPOSITORY}/${e.path}#L${e.from}-L${e.to}`;

const GAP = { gap: true } as const;

/** hash's SHA-256 of 64 B on x86_64: the July 2026 function, two compressions with the SHA-NI instructions, chosen when the CPU has them; lm_measure times each call. */
const HASH_SHA256_64_X86: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 406,
	to: 874,
	lines: [
		{ line: 406, text: "static void sha256_finish_64(void (*compress)(uint32_t state[8], const uint8_t block[64])," },
		{ line: 407, text: "                             const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 408, text: "    uint32_t state[8];" },
		{ line: 409, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 410, text: "    compress(state, data);" },
		GAP,
		{ line: 416, text: "    compress(state, pad);" },
		GAP,
		{ line: 533, text: "static void sha256_ni_digest_64(const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 534, text: "    sha256_finish_64(sha256_compress_ni, data, digest);" },
		{ line: 535, text: "}" },
		GAP,
		{ line: 585, text: "static uint64_t sha256_ni_64_run(void *arg) {" },
		{ line: 586, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 587, text: "    return sha256_ni_64(ctx->input);" },
		{ line: 588, text: "}" },
		GAP,
		{ line: 807, text: "        if (__builtin_cpu_supports(\"sha\")) {" },
		{ line: 808, text: "            p = (hash_path_t){ \"sha-ni\", sha256_ni_low64, sha256_ni_run, sha256_ni_64, sha256_ni_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** hash's SHA-256 of 64 B on arm64 (Graviton): the July 2026 function, two compressions with the SHA2 crypto extension; lm_measure times each call. */
const HASH_SHA256_64_ARM: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 406,
	to: 874,
	lines: [
		{ line: 406, text: "static void sha256_finish_64(void (*compress)(uint32_t state[8], const uint8_t block[64])," },
		{ line: 407, text: "                             const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 408, text: "    uint32_t state[8];" },
		{ line: 409, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 410, text: "    compress(state, data);" },
		GAP,
		{ line: 416, text: "    compress(state, pad);" },
		GAP,
		{ line: 663, text: "static void sha256_ce_digest_64(const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 664, text: "    sha256_finish_64(sha256_compress_ce, data, digest);" },
		{ line: 665, text: "}" },
		GAP,
		{ line: 686, text: "static uint64_t sha256_ce_64_run(void *arg) {" },
		{ line: 687, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 688, text: "    return sha256_ce_64(ctx->input);" },
		{ line: 689, text: "}" },
		GAP,
		{ line: 839, text: "        if (hwcap & HWCAP_SHA2) {" },
		{ line: 840, text: "            p = (hash_path_t){ \"sha2-ce\", sha256_ce_low64, sha256_ce_run, sha256_ce_64, sha256_ce_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** hash's SHA-256 of any other size on x86_64: every whole block, then the padded tail on the stack, with the SHA-NI instructions; lm_measure times each call. */
const HASH_SHA256_X86: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 386,
	to: 874,
	lines: [
		{ line: 386, text: "void sha256_digest(sha256_compress_fn compress, const uint8_t *data, size_t len, uint8_t digest[32]) {" },
		{ line: 387, text: "    uint32_t state[8];" },
		{ line: 388, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 389, text: "    size_t whole = len & ~(size_t)63;" },
		{ line: 390, text: "    for (size_t i = 0; i < whole; i += 64) compress(state, data + i);" },
		GAP,
		{ line: 392, text: "    size_t rest = len - whole;" },
		{ line: 393, text: "    size_t tail_bytes = rest < 56 ? 64 : 128;" },
		{ line: 394, text: "    uint8_t tail[128];" },
		{ line: 395, text: "    memcpy(tail, data + whole, rest);" },
		{ line: 396, text: "    tail[rest] = 0x80;" },
		{ line: 397, text: "    memset(tail + rest + 1, 0, tail_bytes - 8 - (rest + 1));" },
		{ line: 398, text: "    store_be64(tail + tail_bytes - 8, (uint64_t)len * 8);" },
		{ line: 399, text: "    compress(state, tail);" },
		{ line: 400, text: "    if (tail_bytes == 128) compress(state, tail + 64);" },
		GAP,
		{ line: 555, text: "static uint64_t sha256_ni_low64(const uint8_t *data, size_t len) {" },
		{ line: 556, text: "    uint8_t digest[32];" },
		{ line: 557, text: "    sha256_digest(sha256_compress_ni, data, len, digest);" },
		{ line: 558, text: "    return load_be64(digest + 24);" },
		{ line: 559, text: "}" },
		GAP,
		{ line: 580, text: "static uint64_t sha256_ni_run(void *arg) {" },
		{ line: 581, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 582, text: "    return sha256_ni_low64(ctx->input, ctx->len);" },
		{ line: 583, text: "}" },
		GAP,
		{ line: 807, text: "        if (__builtin_cpu_supports(\"sha\")) {" },
		{ line: 808, text: "            p = (hash_path_t){ \"sha-ni\", sha256_ni_low64, sha256_ni_run, sha256_ni_64, sha256_ni_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** hash's SHA-256 of any other size on arm64 (Graviton): every whole block, then the padded tail on the stack, with the SHA2 crypto extension; lm_measure times each call. */
const HASH_SHA256_ARM: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 386,
	to: 874,
	lines: [
		{ line: 386, text: "void sha256_digest(sha256_compress_fn compress, const uint8_t *data, size_t len, uint8_t digest[32]) {" },
		{ line: 387, text: "    uint32_t state[8];" },
		{ line: 388, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 389, text: "    size_t whole = len & ~(size_t)63;" },
		{ line: 390, text: "    for (size_t i = 0; i < whole; i += 64) compress(state, data + i);" },
		GAP,
		{ line: 392, text: "    size_t rest = len - whole;" },
		{ line: 393, text: "    size_t tail_bytes = rest < 56 ? 64 : 128;" },
		{ line: 394, text: "    uint8_t tail[128];" },
		{ line: 395, text: "    memcpy(tail, data + whole, rest);" },
		{ line: 396, text: "    tail[rest] = 0x80;" },
		{ line: 397, text: "    memset(tail + rest + 1, 0, tail_bytes - 8 - (rest + 1));" },
		{ line: 398, text: "    store_be64(tail + tail_bytes - 8, (uint64_t)len * 8);" },
		{ line: 399, text: "    compress(state, tail);" },
		{ line: 400, text: "    if (tail_bytes == 128) compress(state, tail + 64);" },
		GAP,
		{ line: 668, text: "static uint64_t sha256_ce_low64(const uint8_t *data, size_t len) {" },
		{ line: 669, text: "    uint8_t digest[32];" },
		{ line: 670, text: "    sha256_digest(sha256_compress_ce, data, len, digest);" },
		{ line: 671, text: "    return load_be64(digest + 24);" },
		{ line: 672, text: "}" },
		GAP,
		{ line: 681, text: "static uint64_t sha256_ce_run(void *arg) {" },
		{ line: 682, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 683, text: "    return sha256_ce_low64(ctx->input, ctx->len);" },
		{ line: 684, text: "}" },
		GAP,
		{ line: 839, text: "        if (hwcap & HWCAP_SHA2) {" },
		{ line: 840, text: "            p = (hash_path_t){ \"sha2-ce\", sha256_ce_low64, sha256_ce_run, sha256_ce_64, sha256_ce_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** hash's SHA-256 of 64 B on an x86_64 CPU without SHA-NI (m5.large's Skylake): the July 2026 function, two compressions by the scalar loop of FIPS 180-4's 64 rounds; lm_measure times each call. */
const HASH_SHA256_64_X86_SCALAR: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 337,
	to: 874,
	lines: [
		{ line: 337, text: "static void sha256_compress_scalar(uint32_t state[8], const uint8_t block[64]) {" },
		{ line: 338, text: "    uint32_t w[64];" },
		{ line: 339, text: "    sha256_schedule(w, block);" },
		GAP,
		{ line: 350, text: "    for (int i = 0; i < 64; i++) {" },
		{ line: 351, text: "        uint32_t s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);" },
		{ line: 352, text: "        uint32_t ch = (e & f) ^ (~e & g);" },
		{ line: 353, text: "        uint32_t t1 = h + s1 + ch + sha256_k[i] + w[i];" },
		{ line: 354, text: "        uint32_t s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);" },
		{ line: 355, text: "        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);" },
		{ line: 356, text: "        uint32_t t2 = s0 + maj;" },
		{ line: 357, text: "        h = g;" },
		{ line: 358, text: "        g = f;" },
		{ line: 359, text: "        f = e;" },
		{ line: 360, text: "        e = d + t1;" },
		{ line: 361, text: "        d = c;" },
		{ line: 362, text: "        c = b;" },
		{ line: 363, text: "        b = a;" },
		{ line: 364, text: "        a = t1 + t2;" },
		{ line: 365, text: "    }" },
		GAP,
		{ line: 406, text: "static void sha256_finish_64(void (*compress)(uint32_t state[8], const uint8_t block[64])," },
		{ line: 407, text: "                             const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 408, text: "    uint32_t state[8];" },
		{ line: 409, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 410, text: "    compress(state, data);" },
		GAP,
		{ line: 416, text: "    compress(state, pad);" },
		GAP,
		{ line: 421, text: "static void sha256_scalar_digest_64(const uint8_t *data, uint8_t digest[32]) {" },
		{ line: 422, text: "    sha256_finish_64(sha256_compress_scalar, data, digest);" },
		{ line: 423, text: "}" },
		GAP,
		{ line: 546, text: "__attribute__((noinline))" },
		{ line: 547, text: "static uint64_t sha256_scalar_64(const uint8_t *data) {" },
		{ line: 548, text: "    uint8_t digest[32];" },
		{ line: 549, text: "    sha256_scalar_digest_64(data, digest);" },
		{ line: 550, text: "    return load_be64(digest + 24);" },
		{ line: 551, text: "}" },
		GAP,
		{ line: 574, text: "static uint64_t sha256_scalar_64_run(void *arg) {" },
		{ line: 575, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 576, text: "    return sha256_scalar_64(ctx->input);" },
		{ line: 577, text: "}" },
		GAP,
		{ line: 811, text: "        } else {" },
		{ line: 812, text: "            p = (hash_path_t){ \"scalar\", sha256_scalar_low64, sha256_scalar_run, sha256_scalar_64, sha256_scalar_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** hash's SHA-256 of any other size on an x86_64 CPU without SHA-NI (m5.large's Skylake): every whole block, then the padded tail on the stack, each by the scalar loop of 64 rounds; lm_measure times each call. */
const HASH_SHA256_X86_SCALAR: Excerpt = {
	path: "benchmarks/hash/hash.c",
	from: 337,
	to: 874,
	lines: [
		{ line: 337, text: "static void sha256_compress_scalar(uint32_t state[8], const uint8_t block[64]) {" },
		{ line: 338, text: "    uint32_t w[64];" },
		{ line: 339, text: "    sha256_schedule(w, block);" },
		GAP,
		{ line: 350, text: "    for (int i = 0; i < 64; i++) {" },
		{ line: 351, text: "        uint32_t s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);" },
		{ line: 352, text: "        uint32_t ch = (e & f) ^ (~e & g);" },
		{ line: 353, text: "        uint32_t t1 = h + s1 + ch + sha256_k[i] + w[i];" },
		{ line: 354, text: "        uint32_t s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);" },
		{ line: 355, text: "        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);" },
		{ line: 356, text: "        uint32_t t2 = s0 + maj;" },
		{ line: 357, text: "        h = g;" },
		{ line: 358, text: "        g = f;" },
		{ line: 359, text: "        f = e;" },
		{ line: 360, text: "        e = d + t1;" },
		{ line: 361, text: "        d = c;" },
		{ line: 362, text: "        c = b;" },
		{ line: 363, text: "        b = a;" },
		{ line: 364, text: "        a = t1 + t2;" },
		{ line: 365, text: "    }" },
		GAP,
		{ line: 386, text: "void sha256_digest(sha256_compress_fn compress, const uint8_t *data, size_t len, uint8_t digest[32]) {" },
		{ line: 387, text: "    uint32_t state[8];" },
		{ line: 388, text: "    memcpy(state, sha256_initial, sizeof(state));" },
		{ line: 389, text: "    size_t whole = len & ~(size_t)63;" },
		{ line: 390, text: "    for (size_t i = 0; i < whole; i += 64) compress(state, data + i);" },
		GAP,
		{ line: 392, text: "    size_t rest = len - whole;" },
		{ line: 393, text: "    size_t tail_bytes = rest < 56 ? 64 : 128;" },
		{ line: 394, text: "    uint8_t tail[128];" },
		{ line: 395, text: "    memcpy(tail, data + whole, rest);" },
		{ line: 396, text: "    tail[rest] = 0x80;" },
		{ line: 397, text: "    memset(tail + rest + 1, 0, tail_bytes - 8 - (rest + 1));" },
		{ line: 398, text: "    store_be64(tail + tail_bytes - 8, (uint64_t)len * 8);" },
		{ line: 399, text: "    compress(state, tail);" },
		{ line: 400, text: "    if (tail_bytes == 128) compress(state, tail + 64);" },
		GAP,
		{ line: 539, text: "__attribute__((noinline))" },
		{ line: 540, text: "static uint64_t sha256_scalar_low64(const uint8_t *data, size_t len) {" },
		{ line: 541, text: "    uint8_t digest[32];" },
		{ line: 542, text: "    sha256_digest(sha256_compress_scalar, data, len, digest);" },
		{ line: 543, text: "    return load_be64(digest + 24);" },
		{ line: 544, text: "}" },
		GAP,
		{ line: 569, text: "static uint64_t sha256_scalar_run(void *arg) {" },
		{ line: 570, text: "    hash_ctx_t *ctx = (hash_ctx_t *)arg;" },
		{ line: 571, text: "    return sha256_scalar_low64(ctx->input, ctx->len);" },
		{ line: 572, text: "}" },
		GAP,
		{ line: 811, text: "        } else {" },
		{ line: 812, text: "            p = (hash_path_t){ \"scalar\", sha256_scalar_low64, sha256_scalar_run, sha256_scalar_64, sha256_scalar_64_run };" },
		GAP,
		{ line: 863, text: "    /* 64 bytes: the July 2026 function, whose Series go back to it. */" },
		{ line: 864, text: "    bool fixed = size_bytes == HASH64_BYTES;" },
		{ line: 865, text: "    lm_fn run = fixed ? p.run64 : p.run;" },
		GAP,
		{ line: 874, text: "    lm_measure(run, &ctx);" },
	],
};

/** memory_read_random's pass: one read of every 64-byte line, in a shuffled order. */
const MEMORY_READ_RANDOM: Excerpt = {
	path: "benchmarks/memory_read_random/memory_read_random.c",
	from: 82,
	to: 141,
	lines: [
		{ line: 82, text: "__attribute__((noinline))" },
		{ line: 83, text: "static uint64_t memory_read_random_run(void *arg) {" },
		{ line: 84, text: "    const random_read_ctx_t *ctx = (const random_read_ctx_t *)arg;" },
		{ line: 85, text: "    uint64_t sum = 0;" },
		{ line: 86, text: "    for (size_t i = 0; i < ctx->elements; i++) {" },
		{ line: 87, text: "        sum += ctx->data[ctx->order[i]].words[0];" },
		{ line: 88, text: "    }" },
		{ line: 89, text: "    return sum;" },
		{ line: 90, text: "}" },
		GAP,
		{ line: 141, text: "    lm_measure(memory_read_random_run, &ctx);" },
	],
};

/** memory_read on one thread, x86_64: four AVX2 accumulators over the whole buffer. */
const MEMORY_READ_1T_AVX2: Excerpt = {
	path: "benchmarks/memory_read/memory_read.c",
	from: 60,
	to: 291,
	lines: [
		{ line: 60, text: "__attribute__((noinline, target(\"avx2\")))" },
		{ line: 61, text: "static uint64_t memory_read_avx2(const uint64_t *vec, size_t len) {" },
		GAP,
		{ line: 66, text: "    size_t i = 0;" },
		{ line: 67, text: "    for (; i + 16 <= len; i += 16) {" },
		{ line: 68, text: "        acc0 = _mm256_add_epi64(acc0, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i)));" },
		{ line: 69, text: "        acc1 = _mm256_add_epi64(acc1, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 4)));" },
		{ line: 70, text: "        acc2 = _mm256_add_epi64(acc2, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 8)));" },
		{ line: 71, text: "        acc3 = _mm256_add_epi64(acc3, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 12)));" },
		{ line: 72, text: "    }" },
		GAP,
		{ line: 141, text: "static uint64_t single_run(void *arg) {" },
		{ line: 142, text: "    single_t *s = (single_t *)arg;" },
		{ line: 143, text: "    return s->read(s->data, s->len);" },
		{ line: 144, text: "}" },
		GAP,
		{ line: 291, text: "        lm_measure(single_run, &single);" },
	],
};

/** memory_read on one thread, arm64: four NEON accumulators over the whole buffer. */
const MEMORY_READ_1T_NEON: Excerpt = {
	path: "benchmarks/memory_read/memory_read.c",
	from: 104,
	to: 291,
	lines: [
		{ line: 104, text: "__attribute__((noinline))" },
		{ line: 105, text: "static uint64_t memory_read_neon(const uint64_t *vec, size_t len) {" },
		GAP,
		{ line: 110, text: "    size_t i = 0;" },
		{ line: 111, text: "    for (; i + 8 <= len; i += 8) {" },
		{ line: 112, text: "        acc0 = vaddq_u64(acc0, vld1q_u64(vec + i));" },
		{ line: 113, text: "        acc1 = vaddq_u64(acc1, vld1q_u64(vec + i + 2));" },
		{ line: 114, text: "        acc2 = vaddq_u64(acc2, vld1q_u64(vec + i + 4));" },
		{ line: 115, text: "        acc3 = vaddq_u64(acc3, vld1q_u64(vec + i + 6));" },
		{ line: 116, text: "    }" },
		GAP,
		{ line: 141, text: "static uint64_t single_run(void *arg) {" },
		{ line: 142, text: "    single_t *s = (single_t *)arg;" },
		{ line: 143, text: "    return s->read(s->data, s->len);" },
		{ line: 144, text: "}" },
		GAP,
		{ line: 291, text: "        lm_measure(single_run, &single);" },
	],
};

/** memory_read on every CPU, x86_64: each pinned worker sums its own slice with AVX2, between two barriers. */
const MEMORY_READ_ALL_AVX2: Excerpt = {
	path: "benchmarks/memory_read/memory_read.c",
	from: 60,
	to: 310,
	lines: [
		{ line: 60, text: "__attribute__((noinline, target(\"avx2\")))" },
		{ line: 61, text: "static uint64_t memory_read_avx2(const uint64_t *vec, size_t len) {" },
		GAP,
		{ line: 66, text: "    size_t i = 0;" },
		{ line: 67, text: "    for (; i + 16 <= len; i += 16) {" },
		{ line: 68, text: "        acc0 = _mm256_add_epi64(acc0, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i)));" },
		{ line: 69, text: "        acc1 = _mm256_add_epi64(acc1, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 4)));" },
		{ line: 70, text: "        acc2 = _mm256_add_epi64(acc2, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 8)));" },
		{ line: 71, text: "        acc3 = _mm256_add_epi64(acc3, _mm256_loadu_si256((const __m256i *)(const void *)(vec + i + 12)));" },
		{ line: 72, text: "    }" },
		GAP,
		{ line: 182, text: "    for (;;) {" },
		{ line: 183, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 184, text: "        if (pool->stop) break;" },
		{ line: 185, text: "        w->checksum = pool->read(w->data, len);" },
		{ line: 186, text: "        pthread_barrier_wait(&pool->done);" },
		{ line: 187, text: "    }" },
		GAP,
		{ line: 194, text: "static uint64_t pool_run(void *arg) {" },
		{ line: 195, text: "    pool_t *pool = (pool_t *)arg;" },
		{ line: 196, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 197, text: "    pthread_barrier_wait(&pool->done);" },
		GAP,
		{ line: 310, text: "        lm_measure(pool_run, &pool);" },
	],
};

/** memory_read on every CPU, arm64: each pinned worker sums its own slice with NEON, between two barriers. */
const MEMORY_READ_ALL_NEON: Excerpt = {
	path: "benchmarks/memory_read/memory_read.c",
	from: 104,
	to: 310,
	lines: [
		{ line: 104, text: "__attribute__((noinline))" },
		{ line: 105, text: "static uint64_t memory_read_neon(const uint64_t *vec, size_t len) {" },
		GAP,
		{ line: 110, text: "    size_t i = 0;" },
		{ line: 111, text: "    for (; i + 8 <= len; i += 8) {" },
		{ line: 112, text: "        acc0 = vaddq_u64(acc0, vld1q_u64(vec + i));" },
		{ line: 113, text: "        acc1 = vaddq_u64(acc1, vld1q_u64(vec + i + 2));" },
		{ line: 114, text: "        acc2 = vaddq_u64(acc2, vld1q_u64(vec + i + 4));" },
		{ line: 115, text: "        acc3 = vaddq_u64(acc3, vld1q_u64(vec + i + 6));" },
		{ line: 116, text: "    }" },
		GAP,
		{ line: 182, text: "    for (;;) {" },
		{ line: 183, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 184, text: "        if (pool->stop) break;" },
		{ line: 185, text: "        w->checksum = pool->read(w->data, len);" },
		{ line: 186, text: "        pthread_barrier_wait(&pool->done);" },
		{ line: 187, text: "    }" },
		GAP,
		{ line: 194, text: "static uint64_t pool_run(void *arg) {" },
		{ line: 195, text: "    pool_t *pool = (pool_t *)arg;" },
		{ line: 196, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 197, text: "    pthread_barrier_wait(&pool->done);" },
		GAP,
		{ line: 310, text: "        lm_measure(pool_run, &pool);" },
	],
};

/** memory_write in order on every CPU, x86_64: each pinned worker writes its own slice with AVX2 stores, between two barriers. */
const MEMORY_WRITE_ALL_AVX2: Excerpt = {
	path: "benchmarks/memory_write/memory_write.c",
	from: 81,
	to: 347,
	lines: [
		{ line: 81, text: "__attribute__((target(\"avx2\")))" },
		{ line: 82, text: "static void fill_element(memory_element_t *element, uint64_t v) {" },
		{ line: 83, text: "    __m256i value = _mm256_set1_epi64x((long long)v);" },
		{ line: 84, text: "    _mm256_store_si256((__m256i *)(void *)&element->w[0], value);" },
		{ line: 85, text: "    _mm256_store_si256((__m256i *)(void *)&element->w[4], value);" },
		{ line: 86, text: "}" },
		GAP,
		{ line: 94, text: "__attribute__((noinline, target(\"avx2\")))" },
		{ line: 95, text: "static uint64_t memory_write_sequential(void *arg) {" },
		{ line: 96, text: "    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;" },
		{ line: 97, text: "    uint64_t checksum = 0;" },
		{ line: 98, text: "    for (size_t i = 0; i < ctx->elements; i++) {" },
		{ line: 99, text: "        fill_element(&ctx->data[i], (uint64_t)i);" },
		{ line: 100, text: "        checksum += *(const volatile uint64_t *)&ctx->data[i].w[7];" },
		{ line: 101, text: "    }" },
		{ line: 102, text: "    return checksum;" },
		{ line: 103, text: "}" },
		GAP,
		{ line: 231, text: "    for (;;) {" },
		{ line: 232, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 233, text: "        if (pool->stop) break;" },
		{ line: 234, text: "        w->checksum = pool->write(&w->ctx);" },
		{ line: 235, text: "        pthread_barrier_wait(&pool->done);" },
		{ line: 236, text: "    }" },
		GAP,
		{ line: 245, text: "static uint64_t pool_run(void *arg) {" },
		{ line: 246, text: "    pool_t *pool = (pool_t *)arg;" },
		{ line: 247, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 248, text: "    pthread_barrier_wait(&pool->done);" },
		GAP,
		{ line: 347, text: "        lm_measure(pool_run, &pool);" },
	],
};

/** memory_write in order on every CPU, arm64: each pinned worker writes its own slice with NEON stores, between two barriers. */
const MEMORY_WRITE_ALL_NEON: Excerpt = {
	path: "benchmarks/memory_write/memory_write.c",
	from: 118,
	to: 347,
	lines: [
		{ line: 118, text: "static void fill_element(memory_element_t *element, uint64_t v) {" },
		{ line: 119, text: "    uint64x2_t value = vdupq_n_u64(v);" },
		{ line: 120, text: "    vst1q_u64(&element->w[0], value);" },
		{ line: 121, text: "    vst1q_u64(&element->w[2], value);" },
		{ line: 122, text: "    vst1q_u64(&element->w[4], value);" },
		{ line: 123, text: "    vst1q_u64(&element->w[6], value);" },
		{ line: 124, text: "}" },
		GAP,
		{ line: 131, text: "__attribute__((noinline))" },
		{ line: 132, text: "static uint64_t memory_write_sequential(void *arg) {" },
		{ line: 133, text: "    memory_write_ctx_t *ctx = (memory_write_ctx_t *)arg;" },
		{ line: 134, text: "    uint64_t checksum = 0;" },
		{ line: 135, text: "    for (size_t i = 0; i < ctx->elements; i++) {" },
		{ line: 136, text: "        fill_element(&ctx->data[i], (uint64_t)i);" },
		{ line: 137, text: "        checksum += *(const volatile uint64_t *)&ctx->data[i].w[7];" },
		{ line: 138, text: "    }" },
		{ line: 139, text: "    return checksum;" },
		{ line: 140, text: "}" },
		GAP,
		{ line: 231, text: "    for (;;) {" },
		{ line: 232, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 233, text: "        if (pool->stop) break;" },
		{ line: 234, text: "        w->checksum = pool->write(&w->ctx);" },
		{ line: 235, text: "        pthread_barrier_wait(&pool->done);" },
		{ line: 236, text: "    }" },
		GAP,
		{ line: 245, text: "static uint64_t pool_run(void *arg) {" },
		{ line: 246, text: "    pool_t *pool = (pool_t *)arg;" },
		{ line: 247, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 248, text: "    pthread_barrier_wait(&pool->done);" },
		GAP,
		{ line: 347, text: "        lm_measure(pool_run, &pool);" },
	],
};

/** memory_stream's single-thread repetition: McCalpin STREAM Triad on one pinned CPU. */
const MEMORY_STREAM_SINGLE: Excerpt = {
	path: "benchmarks/memory_stream/memory_stream.c",
	from: 219,
	to: 652,
	lines: [
		{ line: 219, text: "__attribute__((noinline))" },
		{ line: 220, text: "static uint64_t stream_triad_slice(double * restrict a, const double * restrict b," },
		{ line: 221, text: "                                   const double * restrict c, size_t n, double scalar) {" },
		{ line: 222, text: "    for (size_t i = 0; i < n; i++) {" },
		{ line: 223, text: "        a[i] = b[i] + scalar * c[i];" },
		{ line: 224, text: "    }" },
		{ line: 225, text: "    __asm__ volatile(\"\" : : \"r\"(a), \"r\"(b), \"r\"(c) : \"memory\");" },
		{ line: 226, text: "    return probe_doubles(a, n);" },
		{ line: 227, text: "}" },
		GAP,
		{ line: 324, text: "static uint64_t single_run(void *arg) {" },
		{ line: 325, text: "    single_ctx_t *s = (single_ctx_t *)arg;" },
		{ line: 326, text: "    if (s->kernel == KERNEL_COPY) return stream_copy_slice(s->a, s->c, s->elements);" },
		{ line: 327, text: "    return stream_triad_slice(s->a, s->b, s->c, s->elements, STREAM_SCALAR);" },
		{ line: 328, text: "}" },
		GAP,
		{ line: 652, text: "        lm_measure(single_run, &ctx);" },
	],
};

/** memory_stream's repetition: McCalpin STREAM Triad across pinned per-CPU slices between two barriers. */
const MEMORY_STREAM: Excerpt = {
	path: "benchmarks/memory_stream/memory_stream.c",
	from: 219,
	to: 683,
	lines: [
		{ line: 219, text: "__attribute__((noinline))" },
		{ line: 220, text: "static uint64_t stream_triad_slice(double * restrict a, const double * restrict b," },
		{ line: 221, text: "                                   const double * restrict c, size_t n, double scalar) {" },
		{ line: 222, text: "    for (size_t i = 0; i < n; i++) {" },
		{ line: 223, text: "        a[i] = b[i] + scalar * c[i];" },
		{ line: 224, text: "    }" },
		{ line: 225, text: "    __asm__ volatile(\"\" : : \"r\"(a), \"r\"(b), \"r\"(c) : \"memory\");" },
		{ line: 226, text: "    return probe_doubles(a, n);" },
		{ line: 227, text: "}" },
		GAP,
		{ line: 408, text: "    for (;;) {" },
		{ line: 409, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 410, text: "        if (pool->stop) break;" },
		{ line: 411, text: "        if (pool->kernel == KERNEL_COPY) {" },
		{ line: 412, text: "            w->checksum = stream_copy_slice(w->a, w->c, w->elements);" },
		{ line: 413, text: "        } else {" },
		{ line: 414, text: "            w->checksum = stream_triad_slice(w->a, w->b, w->c, w->elements, STREAM_SCALAR);" },
		{ line: 415, text: "        }" },
		{ line: 416, text: "        pthread_barrier_wait(&pool->done);" },
		{ line: 417, text: "    }" },
		GAP,
		{ line: 428, text: "static uint64_t pool_run(void *arg) {" },
		{ line: 429, text: "    pool_t *pool = (pool_t *)arg;" },
		{ line: 430, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 431, text: "    pthread_barrier_wait(&pool->done);" },
		GAP,
		{ line: 683, text: "        lm_measure(pool_run, &pool);" },
	],
};

/** compressed_memory_read's repetition: unpack the next 256-value block of 8-bit integers. */
const COMPRESSED_MEMORY_READ: Excerpt = {
	path: "benchmarks/compressed_memory_read/compressed_memory_read.c",
	from: 41,
	to: 117,
	lines: [
		{ line: 41, text: "__attribute__((noinline))" },
		{ line: 42, text: "static uint64_t decompress_one_block(compressed_ctx_t *ctx) {" },
		{ line: 43, text: "    uint8_t *in = ctx->compressed + ctx->index * COMPRESSED_BYTES_PER_BLOCK;" },
		{ line: 44, text: "    uint64_t checksum = 0;" },
		{ line: 45, text: "    for (uint32_t i = 0; i < BLOCK_LEN; i++) {" },
		{ line: 46, text: "        uint32_t v = (uint32_t)in[i];" },
		{ line: 47, text: "        ctx->out[i] = v;" },
		{ line: 48, text: "        checksum += v;" },
		{ line: 49, text: "    }" },
		{ line: 50, text: "    ctx->index++;" },
		{ line: 51, text: "    if (ctx->index == ctx->blocks) ctx->index = 0;" },
		{ line: 52, text: "    return checksum;" },
		GAP,
		{ line: 55, text: "static uint64_t compressed_run(void *arg) {" },
		{ line: 56, text: "    return decompress_one_block((compressed_ctx_t *)arg);" },
		{ line: 57, text: "}" },
		GAP,
		{ line: 117, text: "    lm_measure(compressed_run, &ctx);" },
	],
};

/** sort's single-thread repetition: copy the unsorted input, then an 8-pass LSD radix sort of 64-bit keys. */
const SORT: Excerpt = {
	path: "benchmarks/sort/sort.c",
	from: 59,
	to: 364,
	lines: [
		{ line: 59, text: "static void radix_sort_u64(uint64_t *values, uint64_t *tmp, size_t len) {" },
		GAP,
		{ line: 65, text: "    for (unsigned shift = 0; shift < 64; shift += 8) {" },
		{ line: 66, text: "        memset(counts, 0, sizeof(counts));" },
		{ line: 67, text: "        for (size_t i = 0; i < len; i++) {" },
		{ line: 68, text: "            counts[(in[i] >> shift) & 0xffU]++;" },
		{ line: 69, text: "        }" },
		GAP,
		{ line: 77, text: "        for (size_t i = 0; i < len; i++) {" },
		{ line: 78, text: "            unsigned bucket = (unsigned)((in[i] >> shift) & 0xffU);" },
		{ line: 79, text: "            out[offsets[bucket]++] = in[i];" },
		{ line: 80, text: "        }" },
		GAP,
		{ line: 140, text: "__attribute__((noinline))" },
		{ line: 141, text: "static uint64_t sort_run(void *arg) {" },
		{ line: 142, text: "    sort_ctx_t *ctx = (sort_ctx_t *)arg;" },
		{ line: 143, text: "    memcpy(ctx->scratch, ctx->input, ctx->len * sizeof(uint64_t));" },
		{ line: 144, text: "    radix_sort_u64(ctx->scratch, ctx->tmp, ctx->len);" },
		{ line: 145, text: "    return checksum_u64(ctx->scratch, ctx->len);" },
		{ line: 146, text: "}" },
		GAP,
		{ line: 364, text: "        lm_measure(sort_run, &ctx);" },
	],
};

/** sort's all-thread repetition: parallel 8-pass LSD radix sort across pinned workers. */
const SORT_ALL: Excerpt = {
	path: "benchmarks/sort/sort.c",
	from: 214,
	to: 396,
	lines: [
		{ line: 214, text: "    for (;;) {" },
		{ line: 215, text: "        pthread_barrier_wait(&pool->go);" },
		{ line: 216, text: "        if (pool->stop) break;" },
		GAP,
		{ line: 218, text: "        memcpy(pool->scratch + w->start, pool->input + w->start, count * sizeof(uint64_t));" },
		GAP,
		{ line: 224, text: "        for (unsigned shift = 0; shift < 64; shift += 8) {" },
		{ line: 225, text: "            memset(my_hist, 0, RADIX_BUCKETS * sizeof(size_t));" },
		{ line: 226, text: "            for (size_t i = w->start; i < w->end; i++) {" },
		{ line: 227, text: "                my_hist[(in[i] >> shift) & 0xffU]++;" },
		{ line: 228, text: "            }" },
		{ line: 229, text: "            pthread_barrier_wait(&pool->phase);" },
		GAP,
		{ line: 244, text: "            for (size_t i = w->start; i < w->end; i++) {" },
		{ line: 245, text: "                uint64_t key = in[i];" },
		{ line: 246, text: "                unsigned bucket = (unsigned)((key >> shift) & 0xffU);" },
		{ line: 247, text: "                out[offsets[bucket]++] = key;" },
		{ line: 248, text: "            }" },
		{ line: 249, text: "            pthread_barrier_wait(&pool->phase);" },
		GAP,
		{ line: 263, text: "__attribute__((noinline))" },
		{ line: 264, text: "static uint64_t sort_pool_run(void *arg) {" },
		{ line: 265, text: "    sort_pool_t *pool = (sort_pool_t *)arg;" },
		{ line: 266, text: "    pthread_barrier_wait(&pool->go);" },
		{ line: 267, text: "    pthread_barrier_wait(&pool->done);" },
		{ line: 268, text: "    return checksum_u64(pool->scratch, pool->len);" },
		{ line: 269, text: "}" },
		GAP,
		{ line: 396, text: "        lm_measure(sort_pool_run, &pool);" },
	],
};

/** mutex's repetition: 10,000 critical sections, each one lock, one increment, one unlock. */
const MUTEX: Excerpt = {
	path: "benchmarks/mutex/mutex.c",
	from: 148,
	to: 671,
	lines: [
		{ line: 148, text: "__attribute__((noinline))" },
		{ line: 149, text: "static uint64_t critical_sections(shared_t *s, uint64_t target, int lines) {" },
		{ line: 150, text: "    pthread_mutex_t *mutex = &s->lock.mutex;" },
		{ line: 151, text: "    uint64_t mine = 0;" },
		{ line: 152, text: "    for (;;) {" },
		{ line: 153, text: "        int rc = pthread_mutex_lock(mutex);" },
		GAP,
		{ line: 161, text: "        s->lines[0].value = counter + 1;" },
		{ line: 162, text: "        for (int i = 1; i < lines; i++) s->lines[i].value++;" },
		{ line: 163, text: "        rc = pthread_mutex_unlock(mutex);" },
		{ line: 164, text: "        if (__builtin_expect(rc != 0, 0)) lm_die(\"pthread_mutex_unlock: %s\", strerror(rc));" },
		{ line: 165, text: "        mine++;" },
		GAP,
		{ line: 189, text: "static uint64_t mutex_run(void *arg) {" },
		{ line: 190, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 191, text: "    uint64_t target = c->base + K;" },
		{ line: 192, text: "    c->control->target = target;" },
		{ line: 193, text: "    uint64_t generation = publish(c, CMD_RUN);" },
		{ line: 194, text: "    count(&c->threads[0], critical_sections(c->shared, target, c->lines));" },
		GAP,
		{ line: 671, text: "    lm_measure(mutex_run, &c);" },
	],
};

/** syscall's getpid: the raw system call, not glibc's cached getpid(). */
const SYSCALL_GETPID: Excerpt = {
	path: "benchmarks/syscall/syscall.c",
	from: 44,
	to: 119,
	lines: [
		{ line: 44, text: "__attribute__((noinline))" },
		{ line: 45, text: "static uint64_t syscall_getpid_run(void *arg) {" },
		{ line: 46, text: "    syscall_ctx_t *ctx = (syscall_ctx_t *)arg;" },
		{ line: 47, text: "    long pid = syscall(SYS_getpid);" },
		{ line: 48, text: "    if (pid < 0) lm_die(\"syscall(SYS_getpid): %s\", strerror(errno));" },
		{ line: 49, text: "    ctx->checksum += (uint64_t)pid;" },
		{ line: 50, text: "    return ctx->checksum;" },
		{ line: 51, text: "}" },
		GAP,
		{ line: 119, text: "    lm_measure(run, &ctx);" },
	],
};

/** tcp_echo's repetition: send the whole buffer over loopback and read the echo back. */
const TCP_ECHO: Excerpt = {
	path: "benchmarks/tcp_echo/tcp_echo.c",
	from: 66,
	to: 233,
	lines: [
		{ line: 66, text: "static void send_all(int fd, const uint8_t *buf, size_t len) {" },
		{ line: 67, text: "    size_t off = 0;" },
		{ line: 68, text: "    while (off < len) {" },
		{ line: 69, text: "        ssize_t n = send(fd, buf + off, len - off, MSG_NOSIGNAL);" },
		GAP,
		{ line: 79, text: "static void recv_exact(int fd, uint8_t *buf, size_t len) {" },
		{ line: 80, text: "    size_t off = 0;" },
		{ line: 81, text: "    while (off < len) {" },
		{ line: 82, text: "        ssize_t n = recv(fd, buf + off, len - off, 0);" },
		GAP,
		{ line: 103, text: "/* One repetition: one round trip of the whole buffer. */" },
		{ line: 104, text: "static uint64_t tcp_echo_run(void *arg) {" },
		{ line: 105, text: "    tcp_echo_ctx_t *ctx = (tcp_echo_ctx_t *)arg;" },
		{ line: 106, text: "    send_all(ctx->client_fd, ctx->send_buf, ctx->bytes);" },
		{ line: 107, text: "    recv_exact(ctx->client_fd, ctx->recv_buf, ctx->bytes);" },
		{ line: 108, text: "    return checksum_echo(ctx->recv_buf, ctx->bytes);" },
		{ line: 109, text: "}" },
		GAP,
		{ line: 233, text: "    lm_measure(tcp_echo_run, &tcp);" },
	],
};

/** disk_read_latency's operation: one O_DIRECT pread at the next offset of a shuffled order, timed one by one. */
const DISK_READ_LATENCY: Excerpt = {
	path: "benchmarks/disk_read_latency/disk_read_latency.c",
	from: 57,
	to: 137,
	lines: [
		{ line: 57, text: "__attribute__((noinline))" },
		{ line: 58, text: "static uint64_t read_next(void *arg) {" },
		{ line: 59, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 60, text: "    uint64_t offset = (uint64_t)c->order[c->next] * c->request;" },
		{ line: 61, text: "    ssize_t n = pread(c->fd, c->buf, c->request, (off_t)offset);" },
		GAP,
		{ line: 66, text: "    c->sum += c->buf[0];" },
		{ line: 67, text: "    c->reads++;" },
		{ line: 68, text: "    if (++c->next == c->blocks) {" },
		{ line: 69, text: "        c->next = 0;" },
		{ line: 70, text: "        c->passes++;" },
		{ line: 71, text: "    }" },
		{ line: 72, text: "    return c->sum;" },
		{ line: 73, text: "}" },
		GAP,
		{ line: 137, text: "    lm_hist_measure(read_next, &c, WARMUP_READS, QUICK_SAMPLES, &g_latency);" },
	],
};

/** disk_write_latency's operation: one pwrite, then fdatasync, timed together. */
const DISK_WRITE_LATENCY: Excerpt = {
	path: "benchmarks/disk_write_latency/disk_write_latency.c",
	from: 107,
	to: 220,
	lines: [
		{ line: 107, text: "__attribute__((noinline))" },
		{ line: 108, text: "static uint64_t write_next(void *arg) {" },
		{ line: 109, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 110, text: "    uint64_t t = tag(c->offset);" },
		{ line: 111, text: "    c->buf[0] = t;" },
		{ line: 112, text: "    ssize_t n = pwrite(c->fd, c->buf, c->request, (off_t)c->offset);" },
		GAP,
		{ line: 117, text: "    if (c->sync) {" },
		{ line: 118, text: "        if (__builtin_expect(fdatasync(c->fd) != 0, 0)) lm_die(\"fdatasync: %s\", strerror(errno));" },
		{ line: 119, text: "        c->syncs++;" },
		{ line: 120, text: "    }" },
		{ line: 121, text: "    c->sum += t;" },
		{ line: 122, text: "    c->writes++;" },
		{ line: 123, text: "    c->offset += c->request;" },
		GAP,
		{ line: 128, text: "    return c->sum;" },
		{ line: 129, text: "}" },
		GAP,
		{ line: 220, text: "    lm_hist_measure(write_next, &c, WARMUP_WRITES, QUICK_SAMPLES, &latency);" },
	],
};

/** disk_read_io_uring's operation: from submission to the completion seen, with QD reads kept in flight. */
const DISK_READ_IO_URING: Excerpt = {
	path: "benchmarks/disk_read_io_uring/disk_read_io_uring.c",
	from: 255,
	to: 620,
	lines: [
		{ line: 255, text: "    if (c->pending) {" },
		{ line: 256, text: "        uint64_t now = lm_now_ns();" },
		{ line: 257, text: "        for (unsigned i = 0; i < c->pending; i++) c->submit_ns[c->pending_slots[i]] = now;" },
		GAP,
		{ line: 278, text: "static inline unsigned reap(ctx_t *c) {" },
		{ line: 279, text: "    ring_t *r = &c->ring;" },
		{ line: 280, text: "    unsigned head = atomic_load_explicit(r->cq_head, memory_order_relaxed);" },
		{ line: 281, text: "    while (head == atomic_load_explicit(r->cq_tail, memory_order_acquire)) enter(c, true);" },
		{ line: 282, text: "    uint64_t now = c->timing ? lm_now_ns() : 0;" },
		GAP,
		{ line: 286, text: "    atomic_store_explicit(r->cq_head, head + 1, memory_order_release);" },
		{ line: 287, text: "    if (c->timing) {" },
		{ line: 288, text: "        c->last_reap_ns = now;" },
		{ line: 289, text: "        lm_hist_add(c->times[c->counted], now - c->submit_ns[slot]);" },
		{ line: 290, text: "    }" },
		GAP,
		{ line: 304, text: "__attribute__((noinline))" },
		{ line: 305, text: "static uint64_t complete_one(void *arg) {" },
		{ line: 306, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 307, text: "    unsigned slot = reap(c);" },
		{ line: 308, text: "    prepare(c, slot);" },
		{ line: 309, text: "    return c->sum;" },
		{ line: 310, text: "}" },
		GAP,
		{ line: 620, text: "        lm_deferred_measure(&samples, complete_one, &c, on_phase);" },
	],
};

/** disk_write_io_uring's operation: an RWF_DSYNC write, from submission to the completion seen, with QD writes kept in flight. */
const DISK_WRITE_IO_URING: Excerpt = {
	path: "benchmarks/disk_write_io_uring/disk_write_io_uring.c",
	from: 416,
	to: 1052,
	lines: [
		{ line: 416, text: "    sqe->rw_flags = (is_write && c->dsync) ? RWF_DSYNC : 0;" },
		GAP,
		{ line: 429, text: "    if (c->pending) {" },
		{ line: 430, text: "        uint64_t now = lm_now_ns();" },
		{ line: 431, text: "        for (unsigned i = 0; i < c->pending; i++) c->submit_ns[c->pending_slots[i]] = now;" },
		GAP,
		{ line: 452, text: "static inline unsigned reap(ctx_t *c) {" },
		{ line: 453, text: "    ring_t *r = &c->ring;" },
		{ line: 454, text: "    unsigned head = atomic_load_explicit(r->cq_head, memory_order_relaxed);" },
		{ line: 455, text: "    while (head == atomic_load_explicit(r->cq_tail, memory_order_acquire)) enter(c, true);" },
		{ line: 456, text: "    uint64_t now = c->timing ? lm_now_ns() : 0;" },
		GAP,
		{ line: 460, text: "    atomic_store_explicit(r->cq_head, head + 1, memory_order_release);" },
		{ line: 461, text: "    bool was_write = c->slot_is_write[slot];" },
		{ line: 462, text: "    if (c->timing) {" },
		{ line: 463, text: "        c->last_reap_ns = now;" },
		{ line: 464, text: "        lm_hist *h = was_write ? c->times[c->counted] : c->read_times[c->counted];" },
		{ line: 465, text: "        lm_hist_add(h, now - c->submit_ns[slot]);" },
		{ line: 466, text: "    }" },
		GAP,
		{ line: 489, text: "__attribute__((noinline))" },
		{ line: 490, text: "static uint64_t complete_one(void *arg) {" },
		{ line: 491, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 492, text: "    unsigned slot = reap(c);" },
		{ line: 493, text: "    prepare(c, slot);" },
		{ line: 494, text: "    return c->sum ^ c->read_sum;" },
		{ line: 495, text: "}" },
		GAP,
		{ line: 1052, text: "        lm_deferred_measure(&samples, complete_one, &c, on_phase);" },
	],
};

/** disk_read_sequential's read: buffered preads in order through a region made cold before each sample. */
const DISK_READ_SEQUENTIAL: Excerpt = {
	path: "benchmarks/disk_read_sequential/disk_read_sequential.c",
	from: 71,
	to: 153,
	lines: [
		{ line: 71, text: "__attribute__((noinline))" },
		{ line: 72, text: "static uint64_t read_next(void *arg) {" },
		{ line: 73, text: "    ctx_t *c = (ctx_t *)arg;" },
		{ line: 74, text: "    ssize_t n = pread(c->fd, c->buf, c->request, (off_t)c->offset);" },
		{ line: 75, text: "    if (__builtin_expect((uint64_t)n != c->request, 0)) {" },
		{ line: 76, text: "        if (n < 0) lm_die(\"pread of %\" PRIu64 \" bytes at %\" PRIu64 \": %s\", c->request, c->offset, strerror(errno));" },
		{ line: 77, text: "        lm_die(\"pread of %\" PRIu64 \" bytes at %\" PRIu64 \" returned %zd\", c->request, c->offset, n);" },
		{ line: 78, text: "    }" },
		{ line: 79, text: "    c->sum += c->buf[0];" },
		{ line: 80, text: "    c->offset += c->request;" },
		{ line: 81, text: "    c->reads++;" },
		{ line: 82, text: "    return c->sum;" },
		{ line: 83, text: "}" },
		GAP,
		{ line: 153, text: "    lm_measure_fixed(read_next, make_cold, &c, per_sample / request, WARMUP_SAMPLES);" },
	],
};

/** net_rtt's sample: send a frame to the peer and read its echo, timed around both. */
const NET_RTT_ECHO: Excerpt = {
	path: "benchmarks/net_rtt/net_rtt.c",
	from: 223,
	to: 251,
	lines: [
		{ line: 223, text: "    for (unsigned sample = 0; sample < total; sample++) {" },
		{ line: 224, text: "        bool is_warmup = sample < warmup;" },
		{ line: 225, text: "        uint64_t t0, t1;" },
		{ line: 226, text: "        if (P.proto == PROTO_ECHO) {" },
		{ line: 227, text: "            fill_frame(sample);" },
		{ line: 228, text: "            t0 = lm_now_ns();" },
		{ line: 229, text: "            bool sent = lm_net_send_all(fd, g_send, g_frame);" },
		{ line: 230, text: "            bool read = sent && lm_net_recv_exact(fd, g_recv, g_frame);" },
		{ line: 231, text: "            t1 = lm_now_ns();" },
		GAP,
		{ line: 236, text: "            if (memcmp(g_send, g_recv, g_frame) != 0) lm_die(\"sample %u: the echo is not the frame sent\", sample);" },
		{ line: 237, text: "            checksum = lm_fnv1a64(checksum, g_recv, g_frame);" },
		GAP,
		{ line: 250, text: "        lm_net_sample(sample, is_warmup, 1, t0, t1);" },
		{ line: 251, text: "        if (!is_warmup) lm_hist_add(&hist, t1 - t0);" },
	],
};

/** net_throughput's sustained timed sample: every stream sends chunks continuously while the main thread snapshots 1-second buckets and CPU time. */
const NET_THROUGHPUT: Excerpt = {
	path: "benchmarks/net_throughput/net_throughput.c",
	from: 1354,
	to: 1748,
	lines: [
		{ line: 1354, text: "static void transfer_timed(stream *s) {" },
		GAP,
		{ line: 1386, text: "        while (!atomic_load_explicit(&g_stop_streaming, memory_order_acquire)) {" },
		{ line: 1387, text: "            size_t take = budget_take_up_to((uint64_t)P.chunk);" },
		{ line: 1388, text: "            if (take == 0) break;" },
		{ line: 1389, text: "            put_u32(s->tx_frame, (uint32_t)take);" },
		{ line: 1390, text: "            if (!io_send_all(&io, s->tx_frame, 4 + take)) {" },
		{ line: 1391, text: "                s->error = errno;" },
		{ line: 1392, text: "                atomic_store_explicit(&g_abort, true, memory_order_release);" },
		{ line: 1393, text: "                return;" },
		{ line: 1394, text: "            }" },
		{ line: 1395, text: "            tx_bytes += (uint64_t)take;" },
		{ line: 1396, text: "            atomic_store_explicit(&s->live_tx_bytes, tx_bytes, memory_order_relaxed);" },
		{ line: 1397, text: "        }" },
		GAP,
		{ line: 1698, text: "                getrusage(RUSAGE_SELF, &ru0);" },
		{ line: 1699, text: "                t0 = lm_now_ns();" },
		{ line: 1700, text: "                snapshot_live_bytes(&base_tx, &base_rx);" },
		GAP,
		{ line: 1746, text: "            getrusage(RUSAGE_SELF, &ru1);" },
		{ line: 1747, text: "            atomic_store_explicit(&g_stop_streaming, true, memory_order_release);" },
		{ line: 1748, text: "            pthread_barrier_wait(&g_end);" },
	],
};

/** net_region_mesh's probe: DNS, then the TCP handshake (the figure), then TLS, each timed apart. */
const NET_REGION_MESH: Excerpt = {
	path: "benchmarks/net_region_mesh/net_region_mesh.c",
	from: 226,
	to: 433,
	lines: [
		{ line: 226, text: "    p->t0 = lm_now_ns();" },
		{ line: 227, text: "    const char *why = lm_net_resolve_a(&g_resolver, P.host, P.timeout_ms, &p->address);" },
		{ line: 228, text: "    p->t_dns = lm_now_ns();" },
		GAP,
		{ line: 237, text: "    struct sockaddr_in peer = { .sin_family = AF_INET, .sin_port = htons(P.port) };" },
		{ line: 238, text: "    peer.sin_addr.s_addr = p->address;" },
		{ line: 239, text: "    int r = connect(fd, (struct sockaddr *)&peer, sizeof(peer));" },
		{ line: 240, text: "    p->t_tcp = lm_now_ns();" },
		GAP,
		{ line: 250, text: "    int e = lm_tls_handshake(tls, fd);" },
		{ line: 251, text: "    p->t_tls = lm_now_ns();" },
		GAP,
		{ line: 432, text: "            lm_hist_add(&tcp_hist, p.t_tcp - p.t_dns);" },
		{ line: 433, text: "            lm_hist_add(&tls_hist, p.t_tls - p.t_tcp);" },
	],
};

/** http_head's request on a reused connection: write the HEAD, read until the header block ends. */
const HTTP_HEAD: Excerpt = {
	path: "benchmarks/http_head/http_head.c",
	from: 217,
	to: 253,
	lines: [
		{ line: 217, text: "static outcome do_head_exchange(lm_s3_conn *c, const head_request *rq, head_exchange *x) {" },
		{ line: 218, text: "    lm_s3_failure_none(&x->f);" },
		{ line: 219, text: "    int e = lm_tls_write(c->tls, rq->text, rq->len);" },
		GAP,
		{ line: 225, text: "    x->sent = lm_s3_now_mark();" },
		{ line: 226, text: "    x->wrote = true;" },
		{ line: 227, text: "    lm_http_response *resp = &x->resp;" },
		{ line: 228, text: "    for (;;) {" },
		{ line: 229, text: "        long n = lm_tls_read(c->tls, g_scratch, sizeof(g_scratch));" },
		{ line: 230, text: "        if (n > 0) {" },
		{ line: 231, text: "            if (!x->got_first) {" },
		{ line: 232, text: "                x->first = lm_s3_now_mark();" },
		{ line: 233, text: "                x->got_first = true;" },
		{ line: 234, text: "            }" },
		{ line: 235, text: "            size_t used = lm_http_feed(resp, g_scratch, (size_t)n);" },
		GAP,
		{ line: 239, text: "            if (resp->state != LM_HTTP_HEAD) {" },
		{ line: 240, text: "                /* HEAD response ends right after the header block: never read a body. */" },
		{ line: 241, text: "                x->head = lm_s3_now_mark();" },
		{ line: 242, text: "                x->got_head = true;" },
		GAP,
		{ line: 252, text: "                x->end = lm_s3_now_mark();" },
		{ line: 253, text: "                return DONE_RESPONSE;" },
	],
};

/** http_get's request on a reused connection: write the GET, read the headers and the whole body. */
const HTTP_GET_REUSED: Excerpt = {
	path: "benchmarks/http_get/http_get.c",
	from: 984,
	to: 1036,
	lines: [
		{ line: 984, text: "static outcome do_exchange(connection *c, const request *rq, exchange *x) {" },
		{ line: 985, text: "    failure_none(&x->f);" },
		{ line: 986, text: "    int e = lm_tls_write(c->tls, rq->text, rq->len);" },
		GAP,
		{ line: 992, text: "    x->sent = now_mark();" },
		{ line: 993, text: "    x->wrote = true;" },
		GAP,
		{ line: 1000, text: "        long n = direct ? lm_tls_read(c->tls, where, room) : lm_tls_read(c->tls, g_scratch, sizeof(g_scratch));" },
		{ line: 1001, text: "        if (n > 0) {" },
		{ line: 1002, text: "            if (!x->got_first) {" },
		{ line: 1003, text: "                x->first = now_mark();" },
		{ line: 1004, text: "                x->got_first = true;" },
		{ line: 1005, text: "            }" },
		GAP,
		{ line: 1014, text: "                    if (resp->state != LM_HTTP_HEAD) {" },
		{ line: 1015, text: "                        x->head = now_mark();" },
		{ line: 1016, text: "                        x->got_head = true;" },
		{ line: 1017, text: "                    }" },
		GAP,
		{ line: 1033, text: "            if (resp->state == LM_HTTP_DONE) {" },
		{ line: 1034, text: "                if (surplus_found(c, x, unread)) return DONE_FAILED;" },
		{ line: 1035, text: "                x->end = now_mark();" },
		{ line: 1036, text: "                return DONE_RESPONSE;" },
	],
};

/** http_get's request on a new connection: DNS, TCP and TLS first, then the GET, all inside the sample. */
const HTTP_GET_NEW: Excerpt = {
	path: "benchmarks/http_get/http_get.c",
	from: 984,
	to: 1277,
	lines: [
		{ line: 984, text: "static outcome do_exchange(connection *c, const request *rq, exchange *x) {" },
		{ line: 985, text: "    failure_none(&x->f);" },
		{ line: 986, text: "    int e = lm_tls_write(c->tls, rq->text, rq->len);" },
		GAP,
		{ line: 992, text: "    x->sent = now_mark();" },
		GAP,
		{ line: 1033, text: "            if (resp->state == LM_HTTP_DONE) {" },
		{ line: 1034, text: "                if (surplus_found(c, x, unread)) return DONE_FAILED;" },
		{ line: 1035, text: "                x->end = now_mark();" },
		{ line: 1036, text: "                return DONE_RESPONSE;" },
		GAP,
		{ line: 1271, text: "    s.start = now_mark();" },
		{ line: 1272, text: "    bool ok = open_connection(conn, &q, &s);" },
		{ line: 1273, text: "    outcome o = DONE_FAILED;" },
		{ line: 1274, text: "    if (ok) {" },
		{ line: 1275, text: "        o = do_exchange(conn, rq, x);" },
		{ line: 1276, text: "        conn->requests++;" },
		{ line: 1277, text: "    }" },
	],
};

/** http_put's request: write the headers and the body, read the response to its end. */
const HTTP_PUT: Excerpt = {
	path: "benchmarks/http_put/http_put.c",
	from: 472,
	to: 516,
	lines: [
		{ line: 472, text: "static outcome put_exchange_io(lm_s3_conn *c, const put_request *rq, put_exchange *x) {" },
		{ line: 473, text: "    lm_s3_failure_none(&x->f);" },
		{ line: 474, text: "    int e = write_put_request(c, rq, x);" },
		GAP,
		{ line: 480, text: "    x->sent = lm_s3_now_mark();" },
		{ line: 481, text: "    x->wrote = true;" },
		GAP,
		{ line: 488, text: "        long n = direct ? lm_tls_read(c->tls, where, room) : lm_tls_read(c->tls, g_scratch, sizeof(g_scratch));" },
		{ line: 489, text: "        if (n > 0) {" },
		{ line: 490, text: "            if (!x->got_first) {" },
		{ line: 491, text: "                x->first = lm_s3_now_mark();" },
		{ line: 492, text: "                x->got_first = true;" },
		{ line: 493, text: "            }" },
		GAP,
		{ line: 513, text: "            if (resp->state == LM_HTTP_DONE) {" },
		{ line: 514, text: "                if (surplus_found(c, x, unread)) return DONE_FAILED;" },
		{ line: 515, text: "                x->end = lm_s3_now_mark();" },
		{ line: 516, text: "                return DONE_RESPONSE;" },
	],
};

/** s3_throughput's timed request: from t0 to t1, reading 64 KiB at a time into the incremental checksum, then the verification and the histogram. */
const S3_THROUGHPUT: Excerpt = {
	path: "benchmarks/s3_throughput/s3_throughput.c",
	from: 1242,
	to: 1487,
	lines: [
		{ line: 1242, text: "        uint64_t t0 = lm_now_ns();" },
		{ line: 1243, text: "        int wfk = conn_write_all(w, req_buf, req_len);" },
		GAP,
		{ line: 1269, text: "        while (resp.state == LM_HTTP_HEAD) {" },
		{ line: 1270, text: "            long n = bounded_read(w, w->buf, sizeof(w->buf), &late);" },
		{ line: 1271, text: "            if (n > 0) {" },
		{ line: 1272, text: "                resp_bytes_received += (size_t)n;" },
		{ line: 1273, text: "                size_t used = lm_http_feed(&resp, w->buf, (size_t)n);" },
		GAP,
		{ line: 1349, text: "            while (fail_kind < 0 && remaining > 0) {" },
		{ line: 1350, text: "                size_t want = remaining < sizeof(w->buf) ? (size_t)remaining : sizeof(w->buf);" },
		{ line: 1351, text: "                long n = bounded_read(w, w->buf, want, &late);" },
		{ line: 1352, text: "                if (n > 0) {" },
		{ line: 1353, text: "                    body_hash_update(&bh, w->buf, (size_t)n);" },
		GAP,
		{ line: 1420, text: "        uint64_t t1 = lm_now_ns();" },
		GAP,
		{ line: 1456, text: "                SHA256_Final(digest, &bh.sha);" },
		{ line: 1457, text: "                const unsigned char *expected_dig = has_range ? g_slice_sha256[slice_idx] : g_fixture_sha256;" },
		{ line: 1458, text: "                fixture_ok = (body_len == expected_bytes && memcmp(digest, expected_dig, 32) == 0);" },
		GAP,
		{ line: 1482, text: "                uint64_t dur = t1 >= t0 ? t1 - t0 : 0;" },
		GAP,
		{ line: 1487, text: "                if (g_sample_counted) lm_hist_add(&w->lat, dur);" },
	],
};

/**
 * s3_put_throughput's timed PUT: from t0, the request to t1 after the response; a 2xx goes into the
 * histogram. An object of at most 64 KiB (a 4 KiB PUT) goes in one write with its headers; a
 * larger one sends its headers, then its body streamed 64 KiB at a time from the Fixture pattern.
 */
const S3_PUT_THROUGHPUT: Excerpt = {
	path: "benchmarks/s3_put_throughput/s3_put_throughput.c",
	from: 1129,
	to: 1357,
	lines: [
		{ line: 1129, text: "    uint64_t t0 = lm_now_ns();" },
		{ line: 1130, text: "    *out_t0 = t0;" },
		GAP,
		{ line: 1135, text: "    /* Fast path for small objects (<= 64 KiB): coalesce headers + body into a" },
		{ line: 1136, text: "     * single write so 4 KiB PUTs fit in one TLS record / TCP burst. */" },
		{ line: 1137, text: "    if (body_bytes <= STREAM_BUF_BYTES && hdr_len + (size_t)body_bytes <= sizeof(req_hdr)) {" },
		{ line: 1138, text: "        fill_payload_chunk((unsigned char *)w->buf, 0, (size_t)body_bytes);" },
		{ line: 1139, text: "        memcpy(req_hdr + hdr_len, w->buf, (size_t)body_bytes);" },
		{ line: 1140, text: "        bool wok = conn_write_all(w, req_hdr, hdr_len + (size_t)body_bytes, deadline_ns, &fk, &late);" },
		GAP,
		{ line: 1148, text: "    } else {" },
		{ line: 1149, text: "        bool wok = conn_write_all(w, req_hdr, hdr_len, deadline_ns, &fk, &late);" },
		GAP,
		{ line: 1157, text: "        uint64_t sent = 0;" },
		{ line: 1158, text: "        while (sent < body_bytes) {" },
		{ line: 1159, text: "            size_t chunk = (body_bytes - sent) < sizeof(w->buf) ? (size_t)(body_bytes - sent) : sizeof(w->buf);" },
		{ line: 1160, text: "            fill_payload_chunk(w->buf, sent, chunk);" },
		{ line: 1161, text: "            if (!conn_write_all(w, w->buf, chunk, deadline_ns, &fk, &late)) {" },
		GAP,
		{ line: 1172, text: "    if (!read_http_response(w, &resp, w->resp_body, sizeof(w->resp_body), deadline_ns, &fk, &late)) {" },
		GAP,
		{ line: 1180, text: "    uint64_t t1 = lm_now_ns();" },
		{ line: 1181, text: "    *out_t1 = t1;" },
		GAP,
		{ line: 1346, text: "        bool answered = worker_do_put(w, target, \"\", P.object_bytes, &g_main_digest," },
		{ line: 1347, text: "                                      g_sample_hard_deadline_ns, &status, NULL, 0," },
		{ line: 1348, text: "                                      &t0, &t1, &fk, &late);" },
		GAP,
		{ line: 1352, text: "            if (status >= 200 && status < 300) {" },
		{ line: 1353, text: "                w->backoff_us = 0;" },
		{ line: 1354, text: "                w->sample_ok++;" },
		{ line: 1355, text: "                w->sample_bytes += P.object_bytes;" },
		{ line: 1356, text: "                record_sec_bytes(w, t1, P.object_bytes);" },
		{ line: 1357, text: "                if (g_sample_counted) lm_hist_add(&w->lat, t1 >= t0 ? (t1 - t0) : 0);" },
	],
};

/** s3_put_throughput's timed Multipart Upload: one sample from t_start to t_end, CreateMultipartUpload, the workers' parallel UploadParts between two barriers, then CompleteMultipartUpload. */
const S3_PUT_THROUGHPUT_MPU: Excerpt = {
	path: "benchmarks/s3_put_throughput/s3_put_throughput.c",
	from: 2399,
	to: 2476,
	lines: [
		{ line: 2399, text: "            uint64_t t_start = lm_now_ns();" },
		GAP,
		{ line: 2402, text: "            /* 1. CreateMultipartUpload */" },
		{ line: 2403, text: "            unsigned create_status = 0;" },
		{ line: 2404, text: "            int create_fk = -1;" },
		{ line: 2405, text: "            uint64_t create_dl = deadline_after_ms(lm_s3_monotonic_ns(), P.timeout_ms, g_mpu_work_deadline_ns);" },
		{ line: 2406, text: "            create_ok = ctrl_create_mpu(ctrl, g_mpu_target_key, create_dl," },
		{ line: 2407, text: "                                        upload_id, sizeof(upload_id)," },
		{ line: 2408, text: "                                        &create_status, &create_fk);" },
		{ line: 2409, text: "            uint64_t t_create_end = lm_now_ns();" },
		GAP,
		{ line: 2418, text: "                /* 2. Parallel UploadPart */" },
		{ line: 2419, text: "                atomic_store_explicit(&g_mpu_next_part, 1, memory_order_relaxed);" },
		{ line: 2420, text: "                atomic_store_explicit(&g_mpu_abort, false, memory_order_relaxed);" },
		{ line: 2421, text: "                g_task = TASK_MPU_PARTS;" },
		{ line: 2422, text: "" },
		{ line: 2423, text: "                uint64_t t_parts_start = lm_now_ns();" },
		{ line: 2424, text: "                pthread_barrier_wait(&g_start_barrier);" },
		{ line: 2425, text: "                pthread_barrier_wait(&g_end_barrier);" },
		{ line: 2426, text: "                uint64_t t_parts_end = lm_now_ns();" },
		GAP,
		{ line: 2458, text: "                    uint64_t t_comp_start = lm_now_ns();" },
		{ line: 2459, text: "                    complete_ok = ctrl_complete_mpu(ctrl, g_mpu_target_key, g_mpu_upload_id_enc," },
		{ line: 2460, text: "                                                    comp_dl, &comp_status, &comp_fk," },
		{ line: 2461, text: "                                                    &xml_err, &complete_sent, &complete_ambiguous," },
		{ line: 2462, text: "                                                    &ctrl->digest_acc);" },
		{ line: 2463, text: "                    uint64_t t_comp_end = lm_now_ns();" },
		GAP,
		{ line: 2476, text: "            uint64_t t_end = lm_now_ns();" },
	],
};

/** Every excerpt, by id. */
export const EXCERPTS: Readonly<Record<string, Excerpt>> = {
	"hash-sha256-64-x86": HASH_SHA256_64_X86,
	"hash-sha256-64-arm": HASH_SHA256_64_ARM,
	"hash-sha256-x86": HASH_SHA256_X86,
	"hash-sha256-arm": HASH_SHA256_ARM,
	"hash-sha256-64-x86-scalar": HASH_SHA256_64_X86_SCALAR,
	"hash-sha256-x86-scalar": HASH_SHA256_X86_SCALAR,
	"memory-read-random": MEMORY_READ_RANDOM,
	"memory-read-1t-avx2": MEMORY_READ_1T_AVX2,
	"memory-read-1t-neon": MEMORY_READ_1T_NEON,
	"memory-read-all-avx2": MEMORY_READ_ALL_AVX2,
	"memory-read-all-neon": MEMORY_READ_ALL_NEON,
	"memory-write-all-avx2": MEMORY_WRITE_ALL_AVX2,
	"memory-write-all-neon": MEMORY_WRITE_ALL_NEON,
	"memory-stream": MEMORY_STREAM,
	"memory-stream-1t": MEMORY_STREAM_SINGLE,
	"compressed-memory-read": COMPRESSED_MEMORY_READ,
	"sort": SORT,
	"sort-all": SORT_ALL,
	"mutex": MUTEX,
	"syscall-getpid": SYSCALL_GETPID,
	"tcp-echo": TCP_ECHO,
	"disk-read-latency": DISK_READ_LATENCY,
	"disk-write-latency": DISK_WRITE_LATENCY,
	"disk-read-io-uring": DISK_READ_IO_URING,
	"disk-write-io-uring": DISK_WRITE_IO_URING,
	"disk-read-sequential": DISK_READ_SEQUENTIAL,
	"net-rtt-echo": NET_RTT_ECHO,
	"net-throughput": NET_THROUGHPUT,
	"net-region-mesh": NET_REGION_MESH,
	"http-head": HTTP_HEAD,
	"http-get-reused": HTTP_GET_REUSED,
	"http-get-new": HTTP_GET_NEW,
	"http-put": HTTP_PUT,
	"s3-throughput": S3_THROUGHPUT,
	"s3-put-throughput": S3_PUT_THROUGHPUT,
	"s3-put-throughput-mpu": S3_PUT_THROUGHPUT_MPU,
};

/** Whether an instance type is a Graviton (arm64) one: c8g, i4g, m6gd, c7gn. */
export const isArm = (instanceType: string) => /^[a-z]+\d+[a-z]*g[a-z]*\./.test(instanceType);

/**
 * Whether an instance type's Intel CPU (Skylake or Cascade Lake: c5, m5, r5 and their d, n, dn
 * and zn kin, not the AMD a ones) lacks the SHA extensions, so that hash's SHA-256 takes its
 * scalar path there: m5.large.
 */
export const lacksShaNi = (instanceType: string) => /^[cmr]5(?:d|n|dn|zn)?\./.test(instanceType);

/**
 * The path a Series' Runs took where its code has more than one on an architecture: the Run's
 * own path_taken where the Series file gives it, and otherwise the one its machine forces
 * ("scalar" for SHA-256 on a CPU without SHA-NI); undefined for the CPU's best.
 */
export function pathTaken(instanceType: string, recorded: unknown): string | undefined {
	if (typeof recorded === "string" && recorded !== "") return recorded;
	return lacksShaNi(instanceType) ? "scalar" : undefined;
}

/**
 * The excerpt of the code a Series measured, by its benchmark and params (a list, as a row's
 * may hold, is "one of"), and, where the code differs by architecture, whether it ran on arm64
 * and the path it took there (pathTaken):
 * undefined for params no row measures, and otherwise an id EXCERPTS may lack (the benchmark's
 * name, dashed). It reads no excerpt, so that the pages ship none of their text.
 */
export function excerptId(benchmark: string, params: Readonly<Record<string, unknown>>, arm: boolean, path?: string): string | undefined {
	const p = (key: string) => params[key];
	switch (benchmark) {
		case "hash": {
			if (p("algorithm") !== "sha256") return undefined;
			// 64 B runs the July 2026 function; every other size, the streaming one. An x86_64 CPU
			// without SHA-NI (path "scalar") runs each by the scalar loop.
			const machine = arm ? "arm" : path === "scalar" ? "x86-scalar" : "x86";
			return `hash-sha256-${Number(p("size_bytes")) === 64 ? "64-" : ""}${machine}`;
		}
		case "memory_write":
			return String(p("threads")) === "all" && p("order") === "sequential" ? `memory-write-all-${arm ? "neon" : "avx2"}` : undefined;
		case "memory_read": {
			const threads = String(p("threads"));
			const path = p("path");
			const simd = typeof path === "string" ? ({ avx2: "avx2", neon: "neon" } as Record<string, string>)[path] : arm ? "neon" : "avx2";
			return simd && (threads === "1" || threads === "all") ? `memory-read-${threads === "1" ? "1t" : "all"}-${simd}` : undefined;
		}
		case "memory_stream":
			return String(p("threads")) === "1" ? "memory-stream-1t" : "memory-stream";
		case "sort":
			return String(p("threads")) === "all" ? "sort-all" : "sort";
		case "syscall":
			return p("call") === "getpid" ? "syscall-getpid" : undefined;
		case "net_rtt":
			return p("protocol") === "tcp_echo" ? "net-rtt-echo" : undefined;
		case "http_head":
			return p("connection") === "new" ? undefined : "http-head";
		case "http_get":
			return p("connection") === "new" ? "http-get-new" : "http-get-reused";
		case "s3_put_throughput":
			return p("mode") === "mpu" ? "s3-put-throughput-mpu" : "s3-put-throughput";
		default:
			return benchmark.replace(/_/g, "-");
	}
}
