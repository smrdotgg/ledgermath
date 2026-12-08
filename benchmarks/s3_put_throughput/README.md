# s3_put_throughput

Sustained aggregate S3 write throughput across parallel workers, supporting single-object `PUT` sweeps and full Multipart Uploads (`MPU`) on S3 Standard and S3 Express One Zone.

## What a figure means

In `put` mode, all `concurrency` worker threads (1 to 512) run in parallel for at least `duration_ms`. Each worker sends unique-key HTTP/1.1 `PUT` requests of `object_bytes` over kept TLS or plaintext TCP connections. For example, a `c = 64` sweep at `16 MiB` reports aggregate ingest throughput in bytes per second alongside per-request `put_latency` percentiles.

In `mpu` mode, each sample executes one complete Multipart Upload of `object_bytes` end-to-end. The main thread calls `CreateMultipartUpload`, workers upload parts `1..num_parts` of `part_bytes` in parallel via `UploadPart`, and the main thread calls `CompleteMultipartUpload`. The binary checks HTTP 200 and confirms the XML body holds `<CompleteMultipartUploadResult>` without `<Error>`.

Because the opening `observed` event sets `bytes_per_repetition` to `object_bytes`, Method `runs` v1 derives aggregate write `bytes_per_second` directly. In `put` mode, `repetitions` equals verified `PUT` count per sample. In `mpu` mode, `repetitions` is `1` and the sample wall clock covers create, parallel part uploads, and finalization.

Each sample also emits a `throughput_sample` event with `bytes`, `requests_ok`, `requests_failed`, `requests_cut`, `duration_ns`, `throughput_bps`, `per_second_bps`, `cpu_user_ns`, and `cpu_sys_ns`. In `mpu` mode, `throughput_sample` adds `parts_ok`, `parts_failed`, `complete_ok`, `create_ns`, `upload_parts_ns`, `complete_ns`, and `tail_drag_ns`.

Every Run emits one `op_histogram` covering counted samples: `put_latency` in `put` mode and `part_latency` in `mpu` mode. Method `ops` v1 derives latency percentiles and median `bytes_per_second` from those events.

## What a figure does not show

- Initial DNS lookup, TCP connect, and TLS handshakes happen before sample 0. Figures reflect kept connections rather than per-request handshakes.
- Cleanup calls (`DELETE /<key>` after completion, or `AbortMultipartUpload` on failure) run outside the timed sample window. Cleanup latency never enters `throughput_bps` or `complete_ns`.
- Use `http_put` for single-request phase breakdowns (`dns`, `connect`, `tls`, `first_byte`) and conditional CAS writes (`If-Match`, `If-None-Match`).
- With `payload_hash` set to `unsigned`, the client skips per-byte SHA-256 hashing and sends `UNSIGNED-PAYLOAD`, matching high-throughput AWS CRT clients.

## Parameters

Find the benchmark's Series and figures at
[https://api.ledgermath.com/v1/benchmarks/s3_put_throughput.json](https://api.ledgermath.com/v1/benchmarks/s3_put_throughput.json).

In `us-east-2`, the schedule runs `s3_put_throughput` on `c8gn.24xlarge`, `c8i.24xlarge`, `c6i.8xlarge`, and `c8i.2xlarge` against `s3_scratch` (S3 Standard) and `s3_express` (S3 Express One Zone). The matrix covers parallel single-`PUT` sweeps (`16 MiB` and `64 MiB`, `c = 1` to `256`, `single_prefix` vs `spread_prefix`), `4 KiB` small-object write RPS (`c = 64` and `128`), full `1 GiB` and `10 GiB` Multipart Uploads (`16 MiB` and `64 MiB` parts, `c = 64` to `256`), and an `https` vs `http` comparison on `c8gn.24xlarge`.

| Variable | Quick default | Meaning |
|---|---|---|
| `LM_PARAM_MODE` | `put` | Write mode: `put` (parallel single-object `PUT` sweep) or `mpu` (end-to-end Multipart Upload) |
| `LM_PARAM_OBJECT_BYTES` | `65536` (`262144` in `mpu`) | Object size in bytes (`1..5368709120` in `put`, `1..107374182400` in `mpu`) |
| `LM_PARAM_PART_BYTES` | `65536` (`16777216` normal) | Part size in bytes for `mpu` mode (`1024..5368709120`, at most 10,000 parts) |
| `LM_PARAM_KEY_PREFIX` | `scratch/s3_put_throughput/v1` | Prefix under `scratch/` (1 to 512 bytes, no leading `/`) |
| `LM_PARAM_KEY_MODE` | `single_prefix` | `single_prefix` (`<prefix>/<nonce>/...`) or `spread_prefix` (`<prefix>/<00..ff>/<nonce>/...`) |
| `LM_PARAM_CONCURRENCY` | `2` | Parallel worker threads and connections (`1..512`) |
| `LM_PARAM_DURATION_MS` | `200` | Minimum duration per `put` sample in ms (capped to `200` ms under `--quick`) |
| `LM_PARAM_TIMEOUT_MS` | `5000` | Socket and per-operation timeout in milliseconds |
| `LM_PARAM_SCHEME` | `https` | `https` (AWS-LC TLS 1.2/1.3) or `http` (plaintext TCP, port 80 by default) |
| `LM_PARAM_PAYLOAD_HASH` | `unsigned` | `unsigned` (`UNSIGNED-PAYLOAD`), `crc32c` (`x-amz-checksum-crc32c`), or `sha256` |
| `LM_PARAM_CLEANUP` | `true` | Delete uploaded objects outside timed windows (`mpu` always cleans up or aborts) |
| `LM_PARAM_CA_FILE` | `/etc/pki/tls/certs/ca-bundle.crt` | PEM CA bundle for TLS certificate verification in `https` mode |
| `LM_PARAM_RESOLV_CONF` | `/etc/resolv.conf` | Resolver file (first IPv4 `nameserver`, optional `:port`) |
| `LM_PARAM_AUTH` | `sigv4` | `sigv4` (service `s3`), `s3express` (`x-amz-s3session-token`), or `none` |

Under `--quick`, `LM_SAMPLES` defaults to `2` counted samples after 1 warmup sample, and the binary caps `duration_ms` at `200` ms. Service inputs are `LM_SERVICE_ENDPOINT`, and for signed modes `LM_SERVICE_REGION`, `LM_SERVICE_AWS_ACCESS_KEY_ID`, `LM_SERVICE_AWS_SECRET_ACCESS_KEY`, and optional `LM_SERVICE_AWS_SESSION_TOKEN`.

## Observed values

Opening `observed`: `bytes_per_repetition`, `mode`, `object_bytes`, `part_bytes` (`mpu`), `num_parts` (`mpu`), `duration_ms` (`put`), `concurrency`, `drain_limit_ms`, `key_mode`, `key_prefix`, `run_nonce`, `scheme`, `auth`, `payload_hash`, `cleanup`, `stream_buffer_bytes`, `resolver`, optional TLS offer fields (`https`), and optional `payload_sha256` or `payload_crc32c`.

Closing `observed`: `requests_ok`, `requests_failed`, `requests_cut_at_deadline`, `total_bytes`, `connections_opened`, `distinct_ips_connected`, `cleanup_deleted`, `cleanup_aborted`, `cleanup_failed`, `complete_xml_errors` (`mpu`), `statuses`, `failures`, `fields_withheld`, and `lines_withheld`.

## Findings

Streaming deterministic `mix64` bytes from a fixed 64 KiB buffer per worker keeps memory constant (~16 MiB of stream buffers at `concurrency = 256`) even during `10 GiB` Multipart Uploads. Each worker spreads its TCP connection across all resolved S3 DNS A records so traffic fans out across multiple S3 front-end VIPs.

Separating `create_ns`, `upload_parts_ns`, `tail_drag_ns`, and `complete_ns` isolates three bottlenecks in large uploads. These include straggler parts (`tail_drag_ns`), `CompleteMultipartUpload` finalization (`complete_ns`), and TLS encryption (`https` vs `http` with `cpu_user_ns` and `cpu_sys_ns`).

## How it works

1. The main thread disables core dumps, reads parameters, registers credentials with `lm_lines`, and precomputes optional `CRC32C` or `SHA-256` digests before spawning workers.
2. Each worker resolves the endpoint host via `lm_dns`, picks an IPv4 address using `(worker_id + conn_seq) % addr_count`, and pre-opens a kept HTTPS or HTTP connection.
3. For each sample (sample 0 warmup, then `1..LM_SAMPLES`), workers synchronize on start and end `pthread_barrier_t` barriers while the main thread records wall time and process `getrusage` CPU time.
4. In `put` mode, workers stream unique-key `PUT` requests until `duration_ms`, bounded by a per-worker `SIGRTMIN` timer at `duration_ms + timeout_ms`. After the sample ends, workers delete the uploaded keys in parallel.
5. In `mpu` mode, the main thread runs `CreateMultipartUpload` and workers pull part numbers atomically for parallel `UploadPart`. The main thread then runs `CompleteMultipartUpload` and checks for HTTP 200 responses carrying `<Error>`. Outside the timed window, it deletes the completed object or calls `AbortMultipartUpload` on failure.
6. Exit codes: `0` all samples succeeded, `1` fatal setup error, `2` usage error, `3` stdout error, `4` any failed request, failed MPU, or empty sample.

## Building and testing

```bash
make -C benchmarks/s3_put_throughput AWS_LC_ARCHIVE=/path/to/aws-lc.tar.gz
```

Produces `benchmarks/s3_put_throughput/build/static/s3_put_throughput`. End-to-end tests in `tests/s3-put-throughput.test.ts` run both `put` and `mpu` modes over HTTPS and HTTP against a local stand-in. The suite verifies `SigV4`, `s3express`, `UNSIGNED-PAYLOAD`, `CRC32C`, `SHA-256`, DNS VIP spread, S3 HTTP 200 XML `<Error>` handling, `DELETE` cleanup, and `AbortMultipartUpload` cleanup.
