# disk_read_io_uring

Measures how many reads a disk completes when one or more worker threads each keep `queue_depth` requests submitted with `O_DIRECT` through `io_uring`. Single-thread sets show per-queue scaling. Multi-worker sets (`threads` 4 or 8) drive multiple NVMe submission queues in parallel to saturate modern Nitro SSD IOPS and multi-GB/s sequential bandwidth.

## What a figure means

This benchmark measures how many reads a disk completes when the binary keeps 64 of them submitted. It issues `O_DIRECT` reads through `io_uring` from the Fixture created at boot. A sample's elapsed time divided by its repetitions gives the time per completion, which yields IOPS and bytes per second. On EC2, both disks hit their provider limits during the Runs examined. Where the dumps recorded them, the device counters show the time spent over each limit.

"Submitted" is what the binary controls and all it sees: a read it has submitted and not yet reaped. The binary cannot see how many of those requests the device holds at a given instant. A completed read waiting to be reaped still counts as submitted, so the device may hold fewer than 64. A probe found moments with 64 completions waiting in the ring and none in the device. The `device_counters` event reports the device's own in-flight count at the start and end of measurement (`in_flight_before` and `in_flight_after`).

One repetition takes one completed read, waiting only when none has arrived, and prepares a replacement read. Each Run counted by Method `runs` v1 produces one figure: the time per repetition in nanoseconds (`time_per_repetition_ns`). That figure is the median across the Run's counted samples of each sample's time divided by its repetitions. Dividing 10^9 by it gives the completion rate in reads per second. Uncounted Runs produce no figure.

The harness reads the clock once at each edge of a sample, around the whole repetition loop. Inside the loop, the binary reads the clock twice per repetition to time each read for the `op_histogram`. Before the counted samples, it runs warmup samples, doubling repetitions until a sample lasts at least one second. Each of the 10 counted samples then runs that repetition count. Throughput (`bytes_per_second`) equals `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`, where `bytes_per_repetition` equals `request_bytes`. A Series reports the 5th, 50th, and 95th percentiles of its counted Runs ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time per completed read with `queue_depth` reads kept submitted from one disk on one instance type. It is the inverse of the completion rate.

## What a figure does not show

- In the Runs examined, the counted samples sat on the provider's limit for the disk, not the device's own limit (see "Findings"). The binary does not require a limit to bind, nor does it check that any initial burst ended before the counted samples. Where dumps capture them, the device counters show the time spent over each limit.
- Each sample gives its elapsed time divided by the completions it reaped, and the Run figure is the median of those values. Neither value is the time between two completions (a completion may already be waiting when a repetition starts), nor the latency of one read. The `op_histogram` records each read's time from submission to reap, including ring wait time, not the device's internal service time.
- `queue_depth` counts reads submitted and not yet reaped, not reads held inside the device at any instant.
- With `disk` set to `root_volume`, the benchmark reads the root EBS volume rather than local instance storage. AWS records the volume type, size, provisioned IOPS, and throughput in the `ec2_volumes` dump section of each boot.

## Parameters

Each parameter set forms a separate Series on every instance type where it runs. The root volume sets run on every scheduled instance type, while instance-store sets run on types that include NVMe instance storage.

The benchmark's Series and current figures are listed at
[https://api.ledgermath.com/v1/benchmarks/disk_read_io_uring.json](https://api.ledgermath.com/v1/benchmarks/disk_read_io_uring.json),
which reports any omitted entries in `left_out`. The figures in the table below come from Runs on 2026-11-11 examined when the benchmark was written. They are historical snapshots rather than current figures: use the API for current numbers.

| Parameter set (all `queue_depth` 64) | What the counted samples sat on | `i4i.2xlarge`, 2026-11-11 | `m5.large`, 2026-11-11 |
|---|---|---|---|
| root volume, `sequential`, 32 KiB, span 1 GiB | The root gp3 volume's provisioned throughput limit (125 MiB/s) | 125.0 MiB/s (249.9 µs per completion), `ebs_volume_performance_exceeded_tp` +23.4 s | 125.2 MiB/s |
| root volume, `random`, 4 KiB, span 1 GiB | Its provisioned IOPS limit (3000) | 3000 IOPS (333.3 µs), `ebs_volume_performance_exceeded_iops` +15.3 s | 3000 IOPS |
| instance store, `sequential`, 32 KiB, span 32 GiB (`i4i.2xlarge` only) | The instance store's sustained throughput limit | 1356.3 MiB/s (1.42 GB/s, 23.04 µs), 0.01% sample spread, throughput limit exceeded for 29.8 s | |
| instance store, `random`, 4 KiB, span 32 GiB (`i4i.2xlarge` only) | Its sustained IOPS limit (AWS specifies 200,000 random 4 KiB read IOPS) | 199,996 IOPS (5.0001 µs), 0.00% spread, IOPS limit exceeded for 22.2 s | |

The root volume sets use `"disk": "root_volume"` and `"dir": "/var/tmp/ledgermath/disk"`.
The instance-store sets use `"disk": "instance_store"` and `"dir": "/mnt/lm/instance-store"`.

Beside the 32 KiB sequential sets, each disk is also read sequentially in 256 KiB requests at `queue_depth` 64. That covers the root volume, instance storage on types that have it, and provisioned EBS volumes (`gp3_16k`, `io2_16k`, `io2_32k`, span 1 GiB).
An SSD-backed EBS volume counts one I/O of up to 256 KiB as one operation against its IOPS limit. Consecutive 32 KiB reads reach a throughput limit only if the kernel or EBS merges them into larger operations, which the binary does not control. A 256 KiB read already matches one full EBS I/O unit, so it can saturate throughput without merging. That reaches 125 MiB/s on the root gp3 volume, 1000 MiB/s on `gp3_16k`, and the provisioned IOPS limit on `io2`, capped by instance EBS bandwidth.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_DISK` | `root_volume`, `instance_store`, `gp3_16k`, `io2_16k`, `io2_32k` | The Series name for the disk (the last three are target EBS volumes). Never read by the binary. |
| `LM_PARAM_DIR` | `/var/tmp/ledgermath/disk`, `/mnt/lm/instance-store`, `/mnt/lm/<volume>` | The directory holding the Fixture. |
| `LM_PARAM_ACCESS` | `sequential`, `random` | `sequential` reads consecutive blocks from the start of the span and wraps at the end. `random` reads a seeded permutation of the span's blocks without repeats until a pass finishes. |
| `LM_PARAM_REQUEST_BYTES` | `32768` and `262144` with `sequential`, `4096` with `random` | Bytes per read. Must be a multiple of 512, at most 16 MiB. |
| `LM_PARAM_QUEUE_DEPTH` | `64` (every disk), `1`, `4`, `16`, `128`, `256` (single-thread `random`), `16`, `32` (multi-worker NVMe) | Reads each worker keeps submitted and not yet reaped (1 to 4096). |
| `LM_PARAM_SPAN_BYTES` | 1 GiB, 16 GiB, 32 GiB | Bytes of the Fixture covered by reads. Must be at least `threads * queue_depth` requests and at most the Fixture size. |
| `LM_PARAM_THREADS` | Optional (default `1`), `4` or `8` on `i8g.4xlarge` and `i7i.4xlarge` | Worker threads, each pinned to a CPU with its own `io_uring` ring and disjoint block slice (1 to 64, alias `LM_PARAM_WORKERS`). |
| `LM_PARAM_WORKLOAD` | Optional (follows `access`) | `read`, `seq_read`, or `rand_read`. |
| `LM_PARAM_WARMUP_MS` | Optional (default `0`) | Unmeasured warmup duration in milliseconds before sampling starts (0 to 60000). |

`--quick` uses `/var/tmp/ledgermath/disk`, `sequential`, 32 KiB, `queue_depth` 64, and 1 thread when unset. It caps the span at 64 MiB and `warmup_ms` at 200 ms.

## Observed values

This benchmark emits every file and device field listed under "Observed values" in the
[`disk_read_random` README](https://ledgermath.com/docs/benchmarks/disk_read_random).
It also emits `access`, `workload` (when declared), `request_bytes`, `queue_depth` (per worker), `threads`, `total_queue_depth` (`threads * queue_depth`), `span_bytes`, `span_blocks`, `bytes_per_repetition` (`request_bytes`), `warmup_ms` (when declared), `ring_sq_entries`, `ring_cq_entries`, and `ring_features` (`io_uring_params.features` in hexadecimal).

## Findings

### What will stay unstable, and what to read with care

- **These were provider limits, not device limits.** On the root volume, `ebs_volume_performance_exceeded_iops` and `ebs_volume_performance_exceeded_tp` grew throughout each Run seen. On the instance store, `ec2_instance_ebs_performance_exceeded_iops` and `ec2_instance_ebs_performance_exceeded_tp` (nvme-cli 2.13 uses EBS field names for every disk in JSON) grew as well.
- **Both disks burst first.** On the root volume, the first ~128 MiB or ~4,000 random reads ran at 0.8 to 1.9 GB/s or 77,000 to 116,000 IOPS. On the instance store, the first ~2 GiB ran at 3.2 GB/s or 265,000 IOPS before settling at the sustained limit. The burst returned for a second Run started a few seconds later. In every Run seen, the last warmup sample straddled the drop and all counted samples fell after it. A larger burst would appear in the counted sample times and exceeded counters.
- **The EBS limit of `m5.large`** (81.25 MB/s baseline, 593.75 MB/s burst for 30 minutes per day) did not bind on the fresh boxes observed. Its instance exceeded counters stayed at zero because the gp3 volume limit bound first.

## How it works

### One repetition, and the ring

The binary creates each ring with raw `io_uring_setup` and `io_uring_enter` system calls and zero setup flags. The `liburing-devel` (2.6) package on Amazon Linux 2023 ships only shared libraries (`liburing.so` and `liburing-ffi.so`), and each benchmark builds as one static binary. Every read uses `IORING_OP_READ` into a process-owned buffer.

Before measuring, each worker submits `queue_depth` reads. One repetition reaps one completion (waiting in `io_uring_enter` only when none is ready), verifies the byte count, adds the block's first word to a running sum, and prepares a replacement read. The next `io_uring_enter` submits that replacement. Each worker therefore keeps `queue_depth` reads submitted (or `queue_depth - 1` between reap and submit) across every sample and sample edge. In-flight reads never drain between samples. After measuring finishes, every remaining in-flight read is reaped.

One thread was enough on `i4i.2xlarge` (200,000 IOPS). Multi-queue Nitro SSDs on `i8g.4xlarge` and `i7i.4xlarge` need multiple worker rings (`threads` 4 or 8) to saturate random 4 KiB IOPS and sequential 256 KiB bandwidth. When `threads` is greater than 1, each worker pins to a distinct allowed CPU and runs its own `io_uring` ring over a disjoint slice of blocks with zero lock contention. Workers keep `queue_depth` reads submitted across sample edges and synchronize at sample boundaries with pthread barriers and an atomic stop flag. The coordinator records each sample's start timestamp before releasing workers at the start barrier and its end timestamp after all workers reach the end barrier. Each worker records completions in its own `op_histogram`, which the main thread merges after all workers drain and join. All sample events stay in memory until after the drain so no stdout write occurs while reads are in flight.

### Benchmark-specific events

**`device_counters`** matches `disk_read_random` and spans all of `lm_measure`, including warmup samples, gaps between samples, and any concurrent I/O on the device. Because measurement starts and ends with `queue_depth * threads` reads submitted, device read counts can differ from repetitions by up to `queue_depth * threads`. On the instance store's random set, the device recorded 6,291,475 reads of 4 KiB for 6,291,456 measured completions.

**`work`** reports `submitted`, `completed` (including fill and drain), `submitted_before_measuring`, `completed_during_measuring`, `in_flight_after_measuring`, `enters_during_measuring`, `waits_during_measuring`, `warmup_completed` (when `warmup_ms` > 0), `bytes_read`, and `span_passes`.

**`op_histogram`** (`metric` `io_uring_read_latency`) records every read reaped in the counted samples. Each duration runs from just before the submitting `io_uring_enter` to the moment the completion is seen, read before submitting the replacement. Bins match Method `requests` v1 (64 bins per doubling) as `[lower_ns, upper_ns, count]` alongside `count`, `min_ns`, `max_ns`, and `sum_ns`. Timing costs two clock reads per repetition inside the measured loop (`clock_read_ns` in `started` each), which the time per completion includes. For single-thread runs, `count` equals `LM_SAMPLES` × R.

Single-thread runs use the `lm_deferred.c` helper in the harness to take `lm_measure` samples (warmups of 1, 1, 2, 4, ... R repetitions, then `LM_SAMPLES` of R). It keeps each sample's timestamps in memory and writes nothing to stdout while reads are in flight. Every `sample_started`, `sample_ended`, and `verified` event is written after the drain in the same format `lm_measure` emits.

### Elision guard

The Fixture checks before measuring match `disk_read_random` and exit 1 on failure.
The `verified` checksum is the running sum of the first word of every block completed while measuring. After the drain, every submitted read must complete, and the sum must match the Fixture pattern at the offsets read. Any mismatch exits 1.
Like `disk_read_random`, the sum verifies only the first word of each read block, not the remaining bytes or unread blocks.
A failed or short read exits 1 immediately. If `io_uring_setup` fails with `ENOSYS` or `EPERM` (missing kernel support, `kernel.io_uring_disabled`, or a seccomp filter such as Docker's default), the binary exits 2 with an explanation.

## Building and testing

```bash
make -C benchmarks/disk_read_io_uring              # build/static/disk_read_io_uring
LM_PARAM_DIR=/var/tmp/ledgermath-test LM_PARAM_ACCESS=random LM_PARAM_REQUEST_BYTES=4096 \
  ./benchmarks/disk_read_io_uring/build/static/disk_read_io_uring --quick
```

Create a Fixture in that directory first, as shown in the [`disk_read_random` README](https://ledgermath.com/docs/benchmarks/disk_read_random) (the path above is an example). One run takes 15 to 35 seconds.
