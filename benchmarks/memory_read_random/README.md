# memory_read_random

Measures how fast one thread reads a buffer in random order. It reads the first word of every 64-byte element in a shuffled order, with independent loads so many cache misses can stay in flight. This measures random-read throughput, not single-read latency.

## What a figure means

How fast one core reads a large buffer in random order. The schedule runs 1 GiB on every target, 4 GiB on 4xlarge and 8xlarge targets, and 8 GiB on 16xlarge and 24xlarge targets. Larger buffers keep 384 MiB L3 caches from absorbing a large fraction of reads. The buffer divides into 64-byte elements, one cache line each. One repetition reads the first 8 bytes of every element once in a shuffled order and sums them.

The reads do not depend on one another, so the core can keep many cache misses in flight at once. This measures random-read throughput, not single-read latency. Divide a repetition's time by `reads_per_repetition` to get the average time per read at that throughput.

Each Run that Method `runs` v1 counts gives one figure: the time of one repetition in nanoseconds (`time_per_repetition_ns`). That figure is the median across counted samples of sample time divided by repetitions. The harness reads the clock at the edges of each sample, never inside the loop. Before counted samples, it runs warmup samples, doubling repetitions until a sample lasts at least one second. Each of the 10 counted samples then runs that repetition count. Bytes per second (`bytes_per_second`) equals `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`. Here `bytes_per_repetition` counts 64 bytes per cache line touched, not just the 8 bytes used. A Series gives the 5th, 50th, and 95th percentiles of its counted Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one thread takes to read every element of `size_bytes` once, in random order, on one instance type.

## What a figure does not show

- It is not the latency of one read. Each read's address comes from the shuffled order, not from the read before it, so reads can overlap. Nothing records how many overlapped.
- Each repetition also reads the shuffled order front to back, 8 bytes per element.
- Bytes per second counts all 64 bytes of every element the loop reads from, although the thread uses only 8. Nothing measures memory bus traffic, and a small buffer and order array can be served from cache. Check `lscpu` and `sys_cpu` in the Run record for cache sizes.

## Parameters

Each parameter set runs on its scheduled instance types. Each parameter set and instance type forms a separate Series.

The benchmark's Series and figures are listed at [https://api.ledgermath.com/v1/benchmarks/memory_read_random.json](https://api.ledgermath.com/v1/benchmarks/memory_read_random.json), which says in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `1073741824` (all), `4294967296` (`4xlarge`, `8xlarge`), `8589934592` (`16xlarge`, `24xlarge`) | Bytes of the buffer (multiple of 64, at least 128) |
| `LM_PARAM_THREADS` | `1` | `1` reads on the main thread, pinned to the first allowed CPU. This is the only value implemented, and any other exits 2 |

`--quick` uses 64 MiB when `LM_PARAM_SIZE_BYTES` is unset, which may fit in a large processor cache.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes of the elements one repetition reads from: 64 per read, the cache line the read lands in |
| `reads_per_repetition` | Elements one repetition reads, each exactly once |
| `threads_used` | Threads that read: 1 |
| `pinned_cpu` | Linux CPU number the main thread pinned itself to |

The program also holds the shuffled order: 8 bytes per element (128 MiB per 1 GiB of buffer), read front to back during each repetition. Peak memory is about `1.13 * size_bytes`.

## Findings

No findings yet.

## How it works

### Elision guard

One repetition returns the sum of the words it read. Element *i*'s first word is *i*, so one pass sums to 0 + 1 + … + (*n* − 1). The program checks that sum before measuring and exits 1 if it is wrong.

## Building and testing

```bash
make -C benchmarks/memory_read_random              # build/static/memory_read_random
LM_PARAM_SIZE_BYTES=1073741824 LM_PARAM_THREADS=1 LM_SAMPLES=10 \
  ./benchmarks/memory_read_random/build/static/memory_read_random
```
