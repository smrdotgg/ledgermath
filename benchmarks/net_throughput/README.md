# net_throughput

TCP throughput between this box and a peer over up to 64 parallel connections. Supports sustained timed windows, full-duplex bidirectional streaming, and TLS 1.3 via AWS-LC.

## What a figure means

In sustained mode (`duration_ms > 0`), all `streams` connect and warm up for `warmup_ms` to clear TCP slow start before timing starts. Each sample streams continuously for `duration_ms` and records exact payload bytes over exact wall time.

In `send` mode, the figure is client-to-peer bytes per second. In `bidi` mode, every stream sends and receives simultaneously, reporting aggregate bidirectional throughput plus `send_bps` and `recv_bps`.

In legacy fixed-byte mode (`duration_ms` `0`), each sample sends `bytes_per_sample` per direction across `streams` new connections, slow start included. Method `runs` v1 derives `bytes_per_second` from `bytes_per_repetition` and `repetitions` divided by elapsed nanoseconds.

## What a figure does not show

- Latency: see `net_rtt`.
- Setup cost: sockets connect and finish TLS 1.3 handshakes before each sample starts.
- Cluster Placement Group single-flow rates: `net_peer_same_az` uses standard same-AZ placement without a Cluster Placement Group. AWS ENA caps standard same-AZ and cross-AZ single flows at 5 Gbps instead of 10 Gbps in a Cluster Placement Group. Use `4`, `16`, `32`, or `64` streams to saturate instance bandwidth.
- Sustained baseline on burstable instances: short 3 to 5-second windows and 6-minute soaks on burstable types (`c8g.2xlarge`, `c8i.2xlarge`, `m6id.2xlarge`) measure burst capacity, not indefinite sustained baseline. Those types carry 3.125 to 3.75 Gbps baseline bandwidth and 12.5 to 15 Gbps burst. AWS documents typical burst periods of 5 to 60 minutes, and the daily 6-minute (`duration_ms: 360000`) soak checks for a burst-credit drop in `per_second_bps`.

## Parameters

Find the Series and figures for this benchmark at
[https://api.ledgermath.com/v1/benchmarks/net_throughput.json](https://api.ledgermath.com/v1/benchmarks/net_throughput.json).

| Variable | `--quick` default | Meaning |
|---|---|---|
| `LM_PARAM_SCOPE` | `loopback` | Peer scope (`same_az`, `cross_az`, `loopback`) |
| `LM_PARAM_STREAMS` | `1` | Parallel connections per sample (`1` to `64`) |
| `LM_PARAM_DURATION_MS` | `0` (optional) | `0` for fixed-byte mode, or `100` to `400000` ms timed window (capped at `200` under `--quick`) |
| `LM_PARAM_WARMUP_MS` | `500` (optional) | Slow-start ramp before timed samples, `0` to `10000` ms (capped at `50` under `--quick`) |
| `LM_PARAM_DIRECTION` | `send` (optional) | `send` (client to peer) or `bidi` (full-duplex on every stream) |
| `LM_PARAM_TLS` | `off` (optional) | `off` (plaintext TCP) or `on` (TLS 1.3 via AWS-LC) |
| `LM_PARAM_BYTES_PER_SAMPLE` | `4194304` | Legacy mode bytes per direction (capped at 4 MiB under `--quick`) |
| `LM_PARAM_MAX_TOTAL_BYTES` | `268435456` | Hard cap on Run bytes, warmup included (`16 GiB` under `--quick` when `duration_ms > 0`) |
| `LM_PARAM_CHUNK_BYTES` | `131072` | Payload bytes per send or frame (`4096` to `1048576`) |
| `LM_PARAM_TIMEOUT_MS` | `10000` | Socket timeout for connect, TLS handshake, send, and read |

In legacy mode, a plan over `max_total_bytes` exits `2` before connecting. In sustained mode, `max_total_bytes` enforces a live cap so cross-AZ transfer ($0.02/GB) stays bounded.

Service inputs are `LM_SERVICE_PEER_HOST` and `LM_SERVICE_PEER_PORT`. The peer runs `net_throughput --serve <port> [<bind address>]` and serves both plaintext and TLS 1.3 on one port. Under `--quick` with no peer, it serves itself on `127.0.0.1`.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | `1` in sustained mode (`repetitions` holds sample bytes), or `bytes_per_sample` (doubled for `bidi`) in legacy mode |
| `streams`, `direction`, `tls` | Stream count, direction, and TLS 1.3 flag |
| `duration_ms`, `warmup_ms`, `warmup_samples` | Timed window, slow-start ramp, and warmup sample count |
| `max_total_bytes`, `chunk_bytes`, `planned_total_bytes` | Byte cap, chunk size, and legacy planned bytes |
| `peer_address`, `peer_port`, `local_address` | Connected addresses |
| `tls_library`, `tls_library_source_sha256` | Linked AWS-LC version and archive SHA-256 (`tls: on`) |
| `tls_version`, `tls_cipher`, `peer_cert_sha256` | Negotiated TLS 1.3 suite and peer cert fingerprint (`tls: on`) |

Each sample emits `throughput_sample` with `duration_ns`, `bytes`, `send_bytes`, `recv_bytes`, `throughput_bps`, `send_bps`, `recv_bps`, `cpu_user_ns`, and `cpu_sys_ns` from `getrusage(RUSAGE_SELF)`. Sustained samples also emit `per_second_bps` (1-second buckets, at most 400 entries).

A `tcp_info` event records per-stream retransmissions, congestion window, path MTU, and RTT. The `work` event reports `total_bytes_sent`, `total_bytes_received`, and `streams_completed`. Legacy unidirectional streams of 1 MiB or more also emit `transfer_progress`.

## Findings

No findings yet.

## How it works

Each stream runs on its own thread on both client and peer. On accept, the peer peeks one byte to multiplex plaintext (`0x00`) and TLS 1.3 (`0x16`) on one port. On the first TLS connection, the peer generates an ephemeral self-signed ECDSA P-256 certificate in memory. The client checks TLS 1.3, the `ledgermath-peer` subject, and one consistent certificate SHA-256 across all streams.

Legacy unidirectional plaintext runs use protocol v1 (`[u64 magic][u64 bytes]`). Sustained and bidirectional runs use protocol v2 with 4-byte length-prefixed frames and a zero-length EOF marker so TCP and TLS 1.3 close cleanly.

In `bidi` mode, each stream thread uses non-blocking `poll()` over `POLLIN` and `POLLOUT` so neither direction stalls or shares an `SSL` object across threads. Both sides hash every received byte with `lm_net_shash` and verify receipts before folding into `verified`.

## Building and testing

```sh
make BUILD=static AWS_LC_ARCHIVE=/path/to/aws-lc.tar.gz
./build/static/net_throughput --quick | python3 ../../scripts/check-events.py --quick
bun test tests/net-and-ec2-benchmarks.test.ts
```
