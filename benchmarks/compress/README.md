# compress

How fast one thread compresses and decompresses a deterministic structured JSON telemetry corpus with Zstandard (`zstd`) or LZ4 (`lz4`), reporting uncompressed throughput and compression ratio.

## What a figure means

How long one core takes to compress or decompress a deterministic structured JSON log buffer of `size_bytes`. One repetition processes the full uncompressed payload once, using pre-allocated library contexts and buffers:

| `algorithm` | `direction` | What runs |
|---|---|---|
| `zstd` | `compress` | `ZSTD_compressCCtx` (Zstandard 1.6.0) at `level` (1 or 3 in the schedule) into a pre-allocated buffer |
| `zstd` | `decompress` | `ZSTD_decompressDCtx` (Zstandard 1.6.0) unpacking the pre-compressed `level` payload back to `size_bytes` |
| `lz4` | `compress` | `LZ4_compress_fast` (LZ4 1.11.1) at default `level` 1 (acceleration 1) into a pre-allocated buffer |
| `lz4` | `decompress` | `LZ4_decompress_safe` (LZ4 1.11.1) unpacking the pre-compressed payload back to `size_bytes` |

Each Run that Method `runs` v1 counts gives two headline figures. `time_per_repetition_ns` is the median time of one repetition across the counted samples. `bytes_per_second` is `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`, where `bytes_per_repetition` is always the uncompressed payload size (`size_bytes`). Reporting uncompressed throughput for both compression and decompression matches standard tools such as `lzbench` and `zstd -b`, and lets you compare compress and decompress speeds on the same scale.

Before measuring, the program calibrates repetitions so each sample lasts about 150 ms (20 ms under `--quick`). It then runs one warmup sample and `LM_SAMPLES` counted samples using `lm_measure_fixed`. A Series reports the 5th, 50th, and 95th percentiles across its counted Runs ([Methods](https://ledgermath.com/docs/methods)).

## What a figure does not show

- Every repetition processes the same deterministic in-memory buffer. A 64 KiB buffer stays inside L2 cache, and a 1 MiB buffer stays inside L2 or L3 cache on modern cloud CPUs. These figures isolate CPU compression work rather than DRAM streaming bandwidth.
- Compression ratio depends strongly on the input data. This benchmark uses `structured_json_v1`, a deterministic stream of JSON telemetry logs with repeated keys, enums, timestamps, numeric metrics, and random hex IDs. Production payloads with higher entropy (encrypted blobs, already-compressed media) compress less and run at different speeds.
- Every Series runs on one thread with a reused compression context (`ZSTD_CCtx` or `ZSTD_DCtx`). It does not include per-request context allocation, multi-threaded frame splitting (`zstdmt`), or trained dictionary compression (`ZSTD_CDict`).
- Zstandard builds with pure C (`ZSTD_DISABLE_ASM`) for identical portable behavior across `x86_64` and `arm64`. Assembly Huffman loops on `x86_64` can make decompression slightly faster in some builds.

## Parameters

The benchmark runs on five flagship instance types across `x86_64` and `arm64`: `c8gn.24xlarge`, `c8i.24xlarge`, `c8a.24xlarge`, `c8i.2xlarge`, and `c8g.2xlarge`. Each parameter set and instance type forms one Series.

The benchmark's Series and their figures are listed at [https://api.ledgermath.com/v1/benchmarks/compress.json](https://api.ledgermath.com/v1/benchmarks/compress.json), which records in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_ALGORITHM` | `zstd`, `lz4` | Compression library to run |
| `LM_PARAM_DIRECTION` | `compress`, `decompress` | Whether to compress the corpus or decompress the pre-compressed buffer |
| `LM_PARAM_LEVEL` | `1` or `3` for `zstd`, `1` for `lz4` | Compression level (`1` to `19` for `zstd`, `1` for `lz4`) |
| `LM_PARAM_SIZE_BYTES` | `65536`, `1048576` | Uncompressed payload size in bytes (`1024` to `67108864`) |

Under `--quick`, unset variables default to `zstd`, `compress`, level `1`, and `65536` bytes. Any invalid value exits with status 2 after emitting `started`.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Uncompressed bytes processed per repetition (`size_bytes`) |
| `uncompressed_bytes` | Uncompressed corpus length in bytes (`size_bytes`) |
| `compressed_bytes` | Exact compressed output length in bytes for this corpus and level |
| `compression_ratio` | Ratio `uncompressed_bytes / compressed_bytes` as a JSON number |
| `algorithm_run` | Library executed: `zstd` or `lz4` |
| `direction` | Operation timed: `compress` or `decompress` |
| `level` | Compression level used |
| `corpus` | Deterministic corpus identifier: `structured_json_v1` |
| `library_version` | Exact vendored library version (for example `zstd-1.6.0` or `lz4-1.11.1`) |
| `pinned_cpu` | Linux CPU number the main thread pinned itself to |

All buffers and contexts are allocated once before measuring. Peak memory is roughly three times `size_bytes` plus the library context.

## Findings

Scheduled Runs populate cross-architecture comparisons across Intel Granite Rapids (`c8i`), AMD Turin (`c8a`), and AWS Graviton4 (`c8g`, `c8gn`). On `structured_json_v1`, `lz4` reaches around 3.0x to 3.2x compression at multi-GB/s speeds. `zstd` at levels 1 and 3 reaches around 5.0x to 5.6x compression, and decompresses faster than it compresses.

## How it works

### Deterministic structured corpus

`generate_structured_json_corpus` fills `size_bytes` using a fixed-seed SplitMix64 generator (`0x4c4d5f434f4d5052`). It emits newline-delimited JSON telemetry events containing advancing ISO-8601 timestamps, service and region enums, HTTP paths and status codes, latency floats, and high-entropy UUID and trace hex strings. This mix avoids both trivial all-zero inputs and incompressible random noise.

### Round-trip verification and elision guard

Before timing begins, the program runs a fixed-string round-trip check and then compresses the entire `size_bytes` corpus. It decompresses that buffer back into a separate buffer and verifies exact length and byte-for-byte equality with `memcmp`. Any mismatch exits with status 1.

Each timed repetition returns a 64-bit digest mixing the output byte count with words read from the start, middle, and end of the output buffer. The harness emits the final repetition's digest in the `verified` event so the compiler cannot drop the work.

## Building and testing

```bash
make -C benchmarks/compress                          # build/static/compress
LM_PARAM_ALGORITHM=zstd LM_PARAM_DIRECTION=compress LM_PARAM_LEVEL=3 LM_PARAM_SIZE_BYTES=65536 LM_SAMPLES=5 ./benchmarks/compress/build/static/compress
bun test tests/compress.test.ts                      # round-trip identity, ratio bounds, event stream
```
