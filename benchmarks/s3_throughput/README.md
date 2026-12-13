# s3_throughput

Sustained aggregate HTTPS and HTTP `GET` streaming throughput from S3 across `concurrency` parallel worker threads (1 to 512). Each thread holds a kept TLS 1.2/1.3 or plaintext TCP connection and spreads across resolved DNS A records. Each thread streams bodies through a fixed 64 KiB buffer, verifying every byte against the deterministic `mix64` Fixture pattern (`lm_fixture.h`) with SHA-256 or hardware CRC32C.

## What a figure means

`s3_throughput` runs in two measurement modes controlled by `range_bytes`.

In **whole-object timed loop mode** (`range_bytes` unset or `0`, the default), every sample runs all `concurrency` worker threads for at least `duration_ms`. Sample 0 warmup uses `warmup_ms`, defaulting to `duration_ms`. Workers repeatedly issue `GET` requests and verify every 2xx body against `object_bytes` of the Fixture pattern. No worker starts a new request after the window ends. Any request still in flight has until the hard deadline (`window_ms` + `timeout_ms`) to finish before the per-worker timer interrupts it, closes its connection, and records a `timeout` failure (`requests_cut`). Because `observed.bytes_per_repetition` is `object_bytes` and `sample_started.repetitions` is the verified GET count, Method `runs` v1 derives aggregate throughput (`bytes_per_second`) directly.

In **parallel full-object Range GET mode** (`range_bytes > 0`), each sample downloads the entire `object_bytes` object (up to 16 GiB) once. Workers pull disjoint `Range: bytes=<start>-<end>` slices from an atomic cursor across all `concurrency` threads. Each slice verifies `206 Partial Content`, exact `Content-Range`, slice length, and its deterministic Fixture checksum. `sample_started.repetitions` is `1` and `bytes_per_repetition` is `object_bytes`, so Method `runs` v1 derives end-to-end wall-clock full-object throughput (TTLB). Each `throughput_sample` reports `slowest_range_ns` (longest verified slice latency). When the full object completes and verifies (`bytes == object_bytes` with zero failed or mismatched slices), the sample also reports tail-straggler drag. `p95_bytes_done_ns` records wall time until cumulative live received payload bytes across all slices reach `ceil(0.95 * object_bytes)`. `tail_drag_ns` records `duration_ns - p95_bytes_done_ns`. Incomplete transfers omit `p95_bytes_done_ns` and `tail_drag_ns`.

Every `throughput_sample` records `bytes`, `requests_ok`, `requests_failed`, `requests_cut`, `duration_ns`, `throughput_bps`, `cpu_user_ns`, and `cpu_sys_ns` (from `getrusage(RUSAGE_SELF)`). Samples lasting 2 seconds or longer also include `per_second_bps`, an array of 1-second byte rates capped at 400 entries. Once the run records 400 buckets, the main thread stops timed polling and waits until workers finish. The main thread samples `per_second_bps` from live received payload bytes on `2xx`/`206` responses as chunks arrive, tracking instantaneous wire rate across second boundaries. If at least 50 ms elapses after the last 1-second tick before sample completion, the run appends a final normalized partial interval. The Run emits one `op_histogram` (`metric` `get_latency` in whole-object mode, or `range_latency` in Range GET mode) covering every verified request in counted samples.

## What a figure does not show

- Initial DNS, TCP, and TLS setup finishes before sample 0, so figures reflect kept connections rather than per-request handshakes. Server-closed connections reopen inside the window.
- Client CPU work depends on `scheme` and `checksum`. Comparing `https` vs `http` and `sha256` vs `crc32c` alongside `cpu_user_ns` and `cpu_sys_ns` separates TLS and hashing overhead from network or S3 limits.
- Burst vs sustained bandwidth: short 1.5 to 5-second windows and 6-minute soaks on burstable instances (`c8g.2xlarge`, `c8i.2xlarge`, `m6id.2xlarge`) measure burst capacity, not indefinite sustained baseline. Those types carry 3.125 to 3.75 Gbps baseline bandwidth and 12.5 to 15 Gbps burst.
- S3 Express directory layout: S3 Express One Zone favors dense reusable directories. Spreading keys across random prefixes can increase metadata overhead compared to `single_prefix`, matching AWS guidance.
- Use `http_get` for single-request phase breakdowns (`dns`, `connect`, `tls`, `first_byte`).

## Parameters

Find the benchmark's Series and figures at [https://api.ledgermath.com/v1/benchmarks/s3_throughput.json](https://api.ledgermath.com/v1/benchmarks/s3_throughput.json).

In `us-east-2c`, `schedule.json` covers:

- Core 16 MiB sweeps (`concurrency` `1` to `256`) and a matched `c8gn.24xlarge` `spread_prefix` + `crc32c` HTTPS scaling curve (`c = 16, 64, 128, 256, 512`, `duration_ms: 3000`) against `s3_fixtures` and `s3_express`.
- Single-stream size curves (`c = 1`, `16 MiB`, `64 MiB`, `1 GiB`) on `c8i.24xlarge` and `c8i.2xlarge`.
- Parallel full-object `Range:` GET sweeps (`1 GiB` and `10 GiB`, `range_bytes` `8 MiB`, `16 MiB`, `64 MiB`, with `concurrency` never exceeding the object's slice count) on `c8gn.24xlarge`, `c8i.24xlarge`, and `c6i.8xlarge` against `s3_fixtures` and `s3_express`.
- Key-topology comparisons (`single` hot key vs `single_prefix` vs `spread_prefix`, 256-key `64 MiB` pools) and small-object RPS (`4 KiB`, `single_prefix` vs `spread_prefix`, `c = 64, 128, 256`).
- Protocol and checksum factorials (`https` vs `http`, `crc32c` vs `sha256`) on `c8gn.24xlarge`, `c8i.24xlarge`, and `c8i.2xlarge`.
- Sustained 10-second windows on flagship instances and a weekly 6-minute (`360000 ms`, `warmup_ms: 3000`, 1 counted sample) burst-cliff soak on `m6id.2xlarge`.
- A **7 x 7 cross-region S3 mesh** (`16 MiB`, `duration_ms: 2000`, `c = 1, 4, 16, 64`) across all seven AWS Regions.

| Variable | Default | Meaning |
|---|---|---|
| `LM_PARAM_OBJECT_BYTES` | `65536` | Fixture object size in bytes (`1` to `17,179,869,184`, 16 GiB) |
| `LM_PARAM_KEY` | `http_get/v1/65536` | Object key or pool base key (`1` to `1024` bytes, no leading `/`) |
| `LM_PARAM_CONCURRENCY` | `2` | Parallel worker threads and kept connections (`1` to `512`) |
| `LM_PARAM_DURATION_MS` | `200` | Sample window in ms (`10` to `600000`, capped to `200` under `--quick`) |
| `LM_PARAM_WARMUP_MS` | optional (`duration_ms`) | Warmup sample window in ms (`10` to `600000`) |
| `LM_PARAM_TIMEOUT_MS` | `5000` | Socket read/write/connect timeout and drain limit in ms (`1` to `600000`) |
| `LM_PARAM_CA_FILE` | `/etc/pki/tls/certs/ca-bundle.crt` | PEM CA bundle for TLS verification (optional when `scheme=http`) |
| `LM_PARAM_RESOLV_CONF` | `/etc/resolv.conf` | Resolver file (first IPv4 `nameserver`, optional `:port`) |
| `LM_PARAM_AUTH` | `sigv4` | `sigv4` (service `s3`), `s3express` (`x-amz-s3session-token`), or `none` |
| `LM_PARAM_RANGE_BYTES` | optional (`0`) | When `> 0`, download the full object via parallel `Range:` slices of this size (at most 65,536 slices) |
| `LM_PARAM_KEY_MODE` | optional (`single`) | `single` (verbatim `key`), `single_prefix` (`<key>/%03llu`), or `spread_prefix` (`%02x/<key>` across `00..ff`) |
| `LM_PARAM_KEY_POOL_SIZE` | optional (`0` or `256`) | Pool size for `single_prefix` (`1..4096`) or `spread_prefix` (`1..256`). Defaults to `256` when `key_mode != single`. |
| `LM_PARAM_CHECKSUM` | optional (`sha256`) | `sha256` (AWS-LC incremental SHA-256) or `crc32c` (SSE4.2 / ARMv8 hardware Castagnoli CRC32C with table fallback) |
| `LM_PARAM_SCHEME` | optional (`https`) | `https` (AWS-LC TLS 1.2/1.3) or `http` (plaintext TCP on port 80 or explicit endpoint port, still SigV4-signed) |

Under `--quick`, `LM_SAMPLES` defaults to `2` counted samples (after 1 warmup sample), and `--quick` caps `duration_ms` and `warmup_ms` at `200` ms. Service inputs are `LM_SERVICE_ENDPOINT`, and for signed modes `LM_SERVICE_REGION`, `LM_SERVICE_AWS_ACCESS_KEY_ID`, `LM_SERVICE_AWS_SECRET_ACCESS_KEY`, and optional `LM_SERVICE_AWS_SESSION_TOKEN`.

### Key-pool format

- `single`: `/<key>` (for example `/http_get/v1/67108864`).
- `single_prefix`: `/<key>/000` through `/<key>/255` (for example `/s3_throughput/v1/pool/single/67108864/000`).
- `spread_prefix`: `/00/<key>` through `/ff/<key>` (for example `/00/s3_throughput/v1/pool/67108864`).

## Observed values

Opening `observed`: `bytes_per_repetition`, `concurrency`, `duration_ms`, optional `warmup_ms`, `drain_limit_ms`, `scheme`, `checksum`, optional `crc32c_hardware`, `key_mode`, optional `key_pool_size`, optional `range_bytes` and `slices_total`, `resolver`, `fixture_sha256` (whole-object SHA-256) or `fixture_crc32c` (CRC32C mode), `stream_buffer_bytes`, and (for `scheme=https`) `tls_library`, `tls_library_source_sha256`, `tls_offer`, `client_hello`, `ca_file_sha256`, `ca_certificates_loaded`, and `ca_certificates_rejected`.

Per-sample `throughput_sample`: `sample`, `warmup`, `bytes`, `requests_ok`, `requests_failed`, `requests_cut`, `duration_ns`, `throughput_bps`, `cpu_user_ns`, `cpu_sys_ns`, optional `p95_bytes_done_ns`, `tail_drag_ns`, `slowest_range_ns` (Range GET mode), and optional `per_second_bps` (samples >= 2 s).

Closing `observed`: `requests_ok`, `requests_failed`, `requests_cut_at_deadline`, `total_bytes`, `body_mismatch`, `connections_opened`, `distinct_peer_ips`, `statuses`, `failures`, `fields_withheld`, and `lines_withheld`.

## Findings

Streaming directly into a 64 KiB buffer per thread keeps peak buffer memory constant (~32 MiB at 512 workers) regardless of `object_bytes`. This supports 10 GiB parallel Range GET downloads while verifying every byte received.

Switching `checksum` from `sha256` to hardware `crc32c` removes client hashing bottlenecks at 50–200 Gbps. Using `scheme=http` inside the AWS VPC S3 Gateway Endpoint isolates TLS 1.3 decryption cost directly.

On high-RTT intercontinental links at high concurrency, individual streams can hit the sample's hard deadline or server EOF, causing the binary to exit `4`. Method `runs` v1 requires exit `0`. Method `ops` v1 accepts exit `4` when the stream is valid and its `op_histogram` counts at least one request, using median `bytes_per_second`.

## How it works

1. The main thread disables core dumps (`RLIMIT_CORE = 0`, `PR_SET_DUMPABLE = 0`), raises `RLIMIT_NOFILE` for `concurrency`, and registers credentials with `lm_lines` before spawning workers.
2. Before sample 0, the binary precomputes expected Fixture checksums (full-object SHA-256 or CRC32C, or per-slice checksums in Range mode) in parallel from `lm_fixture_word(o)`.
3. Each worker resolves DNS independently, collects all A records, and spreads connections across them. Workers fall back to remaining A records on `ECONNREFUSED` or `EHOSTUNREACH`.
4. Workers synchronize on start and end `pthread_barrier_t` barriers for sample 0 (warmup) and samples `1..LM_SAMPLES`. While workers run, the main thread wakes once per second on a `CLOCK_MONOTONIC` condition variable to sample `per_second_bps` with zero worker-side lock contention, and measures `cpu_user_ns` and `cpu_sys_ns` via `getrusage(RUSAGE_SELF)`.
5. Each worker signs requests locally (including `range` in SigV4 when `range_bytes > 0`) and parses response headers with `lm_http_feed`. In Range mode it verifies `206` and `Content-Range`, streams bodies through its 64 KiB buffer into SHA-256 or CRC32C, and checks the expected digest.
6. After all samples complete, per-worker histograms merge into `op_histogram` (`get_latency` or `range_latency`), and per-worker digest accumulators hash into `verified`.
7. Exit codes: `0` means every request verified (and Range mode received full `object_bytes`), `1` means mismatch or fatal error, `2` usage, `3` stdout, `4` failed request.
8. When transfer size (`range_bytes` in Range mode, else `object_bytes`) is 1 MiB or more, up to 16 requests per sample emit `transfer_progress` events (`lm_progress.h`) in start order.

## Building and testing

```bash
make -C benchmarks/s3_throughput AWS_LC_ARCHIVE=/path/to/aws-lc.tar.gz
```

Produces `benchmarks/s3_throughput/build/static/s3_throughput`. `tests/s3-benchmarks.test.ts` verifies the binary end-to-end against a local HTTPS, HTTP, and multi-VIP DNS stand-in. Tests cover whole-object and parallel `Range:` GET downloads (`206`, `Content-Range`, straggler metrics, mismatch detection), `single_prefix` and `spread_prefix` key pools, and hardware `crc32c`. They also cover plaintext `http` with SigV4, multi-VIP DNS fan-out, `per_second_bps`, CPU telemetry, hard-deadline cutoffs, and secret-guard checks.
