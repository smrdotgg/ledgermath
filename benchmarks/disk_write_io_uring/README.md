# disk_write_io_uring

Measures how many writes or mixed 70/30 random reads and writes a disk completes through `io_uring`. One or more worker threads each keep `queue_depth` `O_DIRECT` requests submitted, with per-operation latency histograms and optional `RWF_DSYNC` durability.

## What a figure means

This benchmark is the write counterpart to `disk_read_io_uring`. The binary keeps `queue_depth` requests of `request_bytes` submitted to a dedicated scratch file. One repetition reaps one completed request and prepares one in its place. Dividing a sample's elapsed time by its repetitions gives the time per completion. Dividing 10^9 by Method `runs` v1's figure gives operations per second, and multiplying by `bytes_per_repetition` (`request_bytes`) gives bytes per second. With `sync` set to `dsync`, every write carries `RWF_DSYNC` and completes only once the device holds it durably.

The `op_histogram` records every operation reaped during the counted samples. Each time spans from just before the submitting `io_uring_enter` to just after the thread reaps the completion, using the bins of Method `requests` v1. Write-only workloads (`write` and `seq_write`) emit `io_uring_write_latency`. The mixed workload (`mixed_70_30`: 70% random reads and 30% random writes) emits separate `read_latency` and `write_latency` histograms. That captures P99 read latency under concurrent durable writes alongside aggregate IOPS and throughput.

## What a figure does not show

- `queue_depth` counts requests submitted and not yet reaped, not requests held inside the device at any instant (as in `disk_read_io_uring`).
- A histogram duration runs from submission to reap and includes any time a completion waited in the ring while the thread handled another. It is not the device's internal service time.
- Timing each request costs two clock reads per repetition inside the measured loop (`clock_read_ns` in `started` each).
- With `sync` set to `none`, a write completes once the device accepts it, including in a volatile cache if present.
- EBS instance burst vs sustained volume ceiling: `m6id.2xlarge` carries 12,000 baseline EBS IOPS and 40,000 burst IOPS. Provisioned 16k and 32k volumes stay volume-limited while burst credits last, then drop to the instance baseline. Use `c8gn.24xlarge` for sustained headroom without EBS burst credits.
- Fresh NVMe vs steady state: NVMe instance-store runs use 1 GiB to 8 GiB scratch files on a fresh filesystem (8 GiB is 0.23% of the 3,750 GB drives on `i7i.4xlarge` and `i8g.4xlarge`). That measures fresh-SSD performance rather than an 80%-full steady-state drive.

## Parameters

Find the benchmark's Series and figures at
[https://api.ledgermath.com/v1/benchmarks/disk_write_io_uring.json](https://api.ledgermath.com/v1/benchmarks/disk_write_io_uring.json).

| Variable | Meaning |
|---|---|
| `LM_PARAM_DISK` | `root_volume`, `instance_store`, or a target's EBS volume (`gp3_16k`, `io2_16k`, `io2_32k` at `/mnt/lm/<name>`). Names the disk for the Series and is never read by the binary. |
| `LM_PARAM_DIR` | Directory where the binary creates the scratch file. |
| `LM_PARAM_ACCESS` | `sequential` steps through consecutive blocks from the file's start and wraps. `random` walks a seeded permutation of the blocks (`disk_read_random`'s seed). |
| `LM_PARAM_REQUEST_BYTES` | Bytes per request. Must be a multiple of 512, at most 16 MiB. |
| `LM_PARAM_QUEUE_DEPTH` | Requests kept submitted and not yet reaped per worker (1 to 4096). |
| `LM_PARAM_FILE_BYTES` | Scratch file size. Must be at least `threads * queue_depth` requests, a whole number of 4 KiB blocks, and within available filesystem space (fallback `LM_PARAM_SPAN_BYTES`). |
| `LM_PARAM_SYNC` | `dsync` (`RWF_DSYNC` on every write) or `none` (`O_DIRECT` alone). |
| `LM_PARAM_THREADS` | Optional (default `1`). Worker threads, each pinned to a CPU with its own `io_uring` ring and disjoint block slice (1 to 64, alias `LM_PARAM_WORKERS`). |
| `LM_PARAM_WORKLOAD` | Optional (default `write`). Choose `write`, `seq_write` (requires `access` `sequential`), or `mixed_70_30` (70% random reads and 30% random writes, requires `access` `random`). |
| `LM_PARAM_PRECONDITION_MIB` | Optional (default `0`). Writes `precondition_mib` MiB to the scratch file through `io_uring` before measuring, outside the timed samples (0 to 65536). |
| `LM_PARAM_WARMUP_MS` | Optional (default `0`). Unmeasured timed warmup in milliseconds before sampling starts (0 to 60000). |

`--quick` uses `/var/tmp/ledgermath/disk`, `sequential`, 4 KiB, `queue_depth` 16, 1 GiB, `dsync`, and 1 thread when unset. It caps the scratch file at 64 MiB, `precondition_mib` at 4 MiB, and `warmup_ms` at 200 ms.

## Observed values

This benchmark emits every file and device field listed under "Observed values" in the
[`disk_read_random` README](https://ledgermath.com/docs/benchmarks/disk_read_random) for its scratch file.
It also emits `access`, `sync_flag` (`RWF_DSYNC` or `none`), `workload` (when declared), `request_bytes`, `queue_depth`, `threads`, `total_queue_depth` (`threads * queue_depth`), `file_blocks`, `bytes_per_repetition`, `precondition_mib` (when declared), `warmup_ms` (when declared), `ring_sq_entries`, `ring_cq_entries`, and `ring_features`.

## Findings

No findings yet.

## How it works

The ring matches `disk_read_io_uring`: raw `io_uring_setup` and `io_uring_enter`, zero setup flags, and no liburing. Each write uses `IORING_OP_WRITE` from a process-owned buffer. If `io_uring_setup` fails with `ENOSYS` or `EPERM`, the binary exits 2 and prints `error: io_uring is not available here: ...`.

The scratch file, `ledgermath-disk_write_io_uring.scratch` in `dir`, follows `disk_write`'s safety rules. The binary checks available space with `fstatvfs` and opens the file exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`), exiting 1 without modifying any existing entry. It writes the full file with `O_DIRECT` (using up to 4 parallel `pwrite` threads when `threads` > 1), calls `fdatasync`, and verifies allocation with FIEMAP. At exit, it removes the file only if the path still points to the same device and inode. Each worker owns a disjoint slice of blocks and tracks in-flight block indices per slot. That prevents any two in-flight requests from sharing a block within or across workers.

When `precondition_mib` is greater than 0, the binary writes `precondition_mib` MiB to the scratch file through `io_uring` and drains all writes before measuring, outside the timed samples. When `threads` is greater than 1, each pinned worker runs its own `io_uring` ring and latency histograms with zero lock contention. Workers synchronize at sample edges with pthread barriers and an atomic stop flag, keeping every queue full across sample boundaries. The coordinator records each sample's start timestamp before releasing workers at the start barrier and its end timestamp after all workers finish the sample. The binary keeps all sample events in memory and writes them after every worker drains and joins.

Benchmark-specific events include `device_counters` (over `lm_measure`) and `work`. For `mixed_70_30`, `work` adds `reads_completed`, `writes_completed`, `reads_completed_during_measuring`, `writes_completed_during_measuring`, and `bytes_read`. When preconditioning runs, `work` also includes `precondition_completed` and `precondition_bytes`. Write-only workloads emit one `op_histogram` (`io_uring_write_latency`), while `mixed_70_30` emits separate `read_latency` and `write_latency` histograms. The elision guard verifies every worker's write tag sum, every read's exact expected first word in `mixed_70_30`, and reads back recent writes from disk. Any mismatch exits 1.

## Building and testing

```bash
make -C benchmarks/disk_write_io_uring            # build/static/disk_write_io_uring
LM_PARAM_DIR=/var/tmp/ledgermath-test LM_PARAM_QUEUE_DEPTH=16 \
  ./benchmarks/disk_write_io_uring/build/static/disk_write_io_uring --quick
bun test tests/disk-latency.test.ts
```
