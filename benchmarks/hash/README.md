# hash

How long one thread takes to hash inputs from 64 bytes to 100 MiB with CRC32C, SipHash-1-3, SHA-256, BLAKE3, XXH3, or XXH64. The program uses hardware CRC, SHA, and SIMD instructions when the processor supports them.

## What a figure means

How long one core takes to hash an input of `size_bytes`, spanning hardware checksums, non-cryptographic hash functions, and cryptographic hashes. One repetition hashes the whole input once, front to back:

| `algorithm` | What runs |
|---|---|
| `crc32` | Legacy CRC32C (Castagnoli, zero-initialized, no final inversion): one chain of SSE4.2 or ARMv8 `crc32` instructions, 8 bytes at a time, then trailing bytes |
| `crc32c` | Standard RFC 3720 / iSCSI Castagnoli CRC32C (initialized to `0xffffffff`, final XOR `0xffffffff`, `"123456789"` = `0xe3069283`), using SSE4.2 or ARMv8 CRC32 with a table-driven software fallback |
| `siphash` | SipHash-1-3 with a fixed key, matching the `DefaultHasher` algorithm in Rust: one round per 8-byte word, then the trailing bytes and length in a final word |
| `xxh64` | xxHash 64-bit (`XXH64`, seed 0) from vendored xxHash 0.8.4 |
| `xxh3_64` | XXH3 64-bit (`XXH3_64bits`) from vendored xxHash 0.8.4, auto-vectorized with AVX-512, AVX2, SSE2, or NEON |
| `sha256` | SHA-256 (FIPS 180-4) with SHA-NI (`sha256rnds2`) or ARMv8 SHA2 instructions when the processor has them, otherwise scalar C |
| `blake3` | BLAKE3 (vendored 1.8.9) with runtime SIMD dispatch: AVX-512, AVX2, SSE4.1, SSE2, or portable on `x86_64`, and NEON or portable on `arm64` |

Each Run that Method `runs` v1 counts gives one headline figure: `time_per_repetition_ns`. That figure is the median across counted samples of each sample's time divided by its repetitions. A Run it does not count gives none. The harness reads the clock once at each edge of a sample, around the repetition loop, never inside it.

For `crc32`, `siphash`, and `sha256`, the program uses `lm_measure`: warmup samples double repetitions until a sample lasts at least one second, followed by `LM_SAMPLES` counted samples. For `blake3`, `xxh3_64`, `xxh64`, and `crc32c`, the program calibrates repetitions to about 150 ms per sample (20 ms under `--quick`) and runs one warmup sample plus `LM_SAMPLES` counted samples via `lm_measure_fixed`. Bytes per second (`bytes_per_second`) is `bytes_per_repetition` × 10^9 divided by the time per repetition, where `bytes_per_repetition` is `size_bytes`. A Series gives the 5th, 50th, and 95th percentiles of its counted Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time of one hash of `size_bytes`, computed again and again by one thread, on one instance type.

## What a figure does not show

- Every repetition hashes the same input buffer, filled before timing (byte *i* holds *i* mod 256). Inputs of 64 bytes, 4 KiB, 64 KiB, and 1 MiB stay inside CPU caches between repetitions, so they exclude DRAM bandwidth. On large-LLC Intel machines (`c8i.24xlarge` and `c8i.2xlarge` with 480 MiB shared L3, and `i7i.4xlarge` with 320 MiB L3), a 100 MiB input can also stay L3-resident. A 100 MiB input exceeds L3 and hits DRAM on smaller-cache targets (`c8g`, `c8gn`, `c8a.2xlarge`, and `m5.large`). The Run's dump sections `lscpu` and `sys_cpu` record the cache sizes.
- At 64 bytes, each repetition is independent of the previous result. The figure measures back-to-back throughput that the processor can overlap, not isolated single-hash latency. For long inputs, only the repetition edges can overlap.
- `crc32` and `crc32c` both run one dependent chain of `crc32` instructions. They do not use the 3-way carry-less-multiply forms that libraries like zlib-ng, ISA-L, or Linux use on long inputs. `crc32` starts from 0 with no final inversion (preserved for July 2026 Series continuity). `crc32c` implements standard RFC 3720 / iSCSI Castagnoli CRC32C with `0xffffffff` initial value and final XOR.
- At 64 bytes, `sha256` `bytes_per_second` measures 64-byte messages hashed whole. Each message takes two SHA-256 blocks: one for data and one for padding. At 1 MiB and 100 MiB, that extra padding block becomes negligible.
- `sha256`, `crc32c`, `blake3`, and `xxh3_64` select hardware acceleration according to the processor, so their code path can differ between instance types. `path_taken` records which path ran (see "Findings").
- For 64 bytes of `crc32`, `siphash`, and `sha256`, the program calls the July 2026 unrolled 64-byte functions (`input_handling: "fixed_64"`). For any other size, and for all sizes of `blake3`, `xxh3_64`, `xxh64`, and `crc32c`, it calls the streaming functions (`input_handling: "streaming"`).

## Parameters

The legacy algorithms (`crc32`, `siphash`, `sha256`) run on every instance type in the schedule. The modern algorithms (`blake3`, `xxh3_64`, `crc32c`) run on the five flagship instance types (`c8gn.24xlarge`, `c8i.24xlarge`, `c8a.24xlarge`, `c8i.2xlarge`, and `c8g.2xlarge`). Each parameter set and instance type forms a separate Series.

Find the benchmark's Series and figures at [https://api.ledgermath.com/v1/benchmarks/hash.json](https://api.ledgermath.com/v1/benchmarks/hash.json), which reports omitted rows in `left_out`.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_ALGORITHM` | `crc32`, `siphash`, `sha256`, `blake3`, `xxh3_64`, `crc32c` (`xxh64` also supported) | The hash one repetition computes |
| `LM_PARAM_SIZE_BYTES` | `64` and `1048576` (`crc32`, `siphash`, `sha256`), `104857600` (`crc32`, `sha256`), and `64`, `4096`, `65536`, `1048576` (`blake3`, `xxh3_64`, `crc32c`) | Bytes hashed per repetition, 1 to 1073741824. Any other value exits with status 2. |

`--quick` uses `crc32` and 64 bytes when the variables are unset. `crc32` needs SSE4.2 on `x86_64` and exits 1 if absent, while `crc32c` falls back cleanly to a software table.

The longest Run is `sha256` of 100 MiB on `m5.large`, which lacks SHA extensions. Scalar SHA-256 runs at about 220 MB/s there, finishing under 30 seconds against a 120-second timeout.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes one repetition hashes: `size_bytes` |
| `algorithm_run` | The function the measured loop calls: `crc32c` (legacy `crc32`), `crc32c-iscsi` (standard `crc32c`), `siphash-1-3`, `sha256`, `blake3`, `xxh3-64`, or `xxh64` |
| `path_taken` | Execution path for this CPU and input size: `sse4.2`, `armv8-crc`, or `software` (`crc32` / `crc32c`), `scalar` (`siphash`, `xxh64`, short `xxh3_64`, or scalar `sha256`), `sha-ni` or `sha2-ce` (`sha256`), `avx512`, `avx2`, `sse4.1`, `sse2`, `neon`, or `portable` (`blake3`), and `avx512`, `avx2`, `sse2`, `neon`, or `scalar` (`xxh3_64`) |
| `input_handling` | `fixed_64` for 64-byte runs of the July 2026 functions (`crc32`, `siphash`, `sha256`), or `streaming` for all other sizes and modern algorithms |
| `pinned_cpu` | Linux CPU number the main thread pinned itself to |

The program allocates the input once, 64-byte aligned and `size_bytes` long. A repetition allocates nothing. Peak memory is about `size_bytes`.

## Findings

The processor chooses between two `sha256` paths. Among the original five scheduled instance types, `m5.large` lacks SHA extensions and takes `scalar`, while the others take `sha-ni` (observed on 2026-11-26). For long inputs, `blake3` and `xxh3_64` select AVX-512 on `c8i` and `c8a`, NEON on Graviton (`c8g`, `c8gn`), and AVX2 or SSE4.1 on older x86 CPUs. For short inputs, `xxh3_64` runs `scalar` at 240 bytes or less, and `blake3` runs single-chunk compression (`avx512`, `sse4.1`, `sse2`, or `portable`). `path_taken` records the actual path each Run executes.

## How it works

### Padding and SIMD dispatch

SHA-256 hashes each whole 64-byte block of the input in place. The binary copies the trailing 0 to 63 bytes into a 128-byte stack buffer, then appends `0x80`, zeros, and the big-endian bit length. SipHash-1-3 reads the last 0 to 7 bytes little-endian into its final word under the length's low byte.

BLAKE3 (vendored 1.8.9) builds each x86 SIMD translation unit (`sse2`, `sse4.1`, `avx2`, `avx512`) with its own target flags. It dispatches at runtime via CPUID without risking illegal instructions on older CPUs. On `arm64` it builds with NEON enabled. XXH3 and XXH64 (vendored xxHash 0.8.4) inline directly from `xxhash.h` with target SIMD auto-vectorization. Standard `crc32c` checks SSE4.2 (`__builtin_cpu_supports`) on `x86_64` and `HWCAP_CRC32` (`getauxval`) on `arm64`, falling back to a 256-entry Castagnoli lookup table when absent.

### Elision guard

Each repetition returns 64 bits of the hash. CRC32 and CRC32C zero-extend the 32-bit digest, while SipHash, XXH3, and XXH64 return their 64-bit result. SHA-256 returns its last 8 bytes in big-endian order, and BLAKE3 returns its first 8 bytes in big-endian order. Before measuring, the program verifies golden test vectors and exits with status 1 on any mismatch:

- Legacy `crc32`, `siphash`, and `sha256`: the 64-byte pattern's known answers (`0xf8a5dd8c`, `0xf17997ec4b4a6065`, `0x8c447cd1d9151108`), FIPS 180-2 vectors for SHA-256, and reference comparisons across lengths 0 to 256 and the full input.
- `crc32c`: empty input (`0x00000000`), RFC 3720 / Castagnoli `"123456789"` (`0xe3069283`), and a bitwise Castagnoli reference across lengths 0 to 256 and the full input.
- `blake3`: official BLAKE3 spec vectors at lengths 0, 1, 3, 64, 65, 1024, 1025, 2048, and 4096 (plus `"abc"`).
- `xxh3_64` and `xxh64`: official xxHash sanity vectors at lengths 0, 1, 3, 16, 64, 240, 241, and 1024.

## Building and testing

```bash
make -C benchmarks/hash                            # build/static/hash
LM_PARAM_ALGORITHM=blake3 LM_PARAM_SIZE_BYTES=65536 LM_SAMPLES=5 ./benchmarks/hash/build/static/hash
bun test tests/hash.test.ts                        # golden vectors and boundary lengths
```
