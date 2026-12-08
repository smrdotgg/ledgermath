# memory_write

Measures how fast a buffer is written, front to back or in random order, one 64-byte element at a time. Each element takes SIMD stores followed by a read of its last word, on one thread or one pinned thread per allowed CPU.

## What a figure means

How fast a large buffer is written, front to back or in random order. The schedule runs 1 GiB on every target, 8 GiB sequential on 2xlarge through 8xlarge targets, and 16 GiB sequential on `c8gn.16xlarge`, `c8i.24xlarge`, and `c8a.24xlarge`. The buffer divides into 64-byte elements, one cache line each. One repetition writes every element once with SIMD stores of the element's index, then performs a volatile read of its last word. `sequential` writes elements in order, and `random` writes them in an order shuffled once at startup from a fixed seed.

With `threads` set to `1`, one unpinned thread writes the whole buffer. With `threads` set to `all`, the buffer splits into one slice per allowed CPU. Each worker pins to its CPU, allocates its own slice, and first-touches every element locally so pages land on its local NUMA node. For `random`, each worker builds a shuffled order for its own slice from the same seed. A repetition runs between two barriers and sums every worker's readback, so the measured time includes synchronization and summing.

Each Run that Method `runs` v1 counts gives one figure: the time of one repetition in nanoseconds (`time_per_repetition_ns`). That figure is the median across counted samples of sample time divided by repetitions. The harness reads the clock at the edges of each sample, never inside the loop. Before counted samples, it runs warmup samples, doubling repetitions until a sample lasts at least one second. Each of the 10 counted samples then runs that repetition count. Bytes per second (`bytes_per_second`) equals `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`. A Series gives the 5th, 50th, and 95th percentiles of its counted Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one thread, or all allowed CPUs together, takes to write every element of `size_bytes` once in one order on one instance type.

## What a figure does not show

- Each element's last 8-byte word is read back right after the element is written, so a repetition is not stores alone.
- The stores are ordinary SIMD stores, not non-temporal ones, so each line written is first read into the cache (read for ownership) unless the processor avoids it.
- `random` also reads the shuffled order front to back, 8 bytes per element, during each repetition. With `threads` `all`, each thread's order covers only its own slice, so writes are random within a slice rather than across the whole buffer.
- Bytes per second counts the bytes of the elements the loop writes. Nothing measures memory bus traffic, and nothing forces a write to miss cache. A small buffer and order array can be served from cache. Check `lscpu` and `sys_cpu` in the Run record for cache sizes.
- `threads` `1` is one unpinned thread, not what the whole box can write. `all` runs one thread per allowed CPU, including SMT siblings, so on SMT machines two threads share each core.

## Parameters

Each parameter set runs on its scheduled instance types. Each parameter set and instance type forms a separate Series.

The benchmark's Series and figures are listed at [https://api.ledgermath.com/v1/benchmarks/memory_write.json](https://api.ledgermath.com/v1/benchmarks/memory_write.json), which says in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `1073741824` (all), `8589934592` (`2xlarge`–`8xlarge`), `17179869184` (`c8gn.16xlarge`, `c8i.24xlarge`, `c8a.24xlarge`) | Bytes written per repetition (multiple of 64, at least 128, and with `all`, at least two elements per thread) |
| `LM_PARAM_THREADS` | `1` (`sequential`, `random`), `all` (`sequential`) | `1` writes on the main thread, unpinned. `all` writes on one pinned thread per allowed CPU, each on its own slice. Any other value exits 2 |
| `LM_PARAM_ORDER` | `sequential`, `random` | The order the elements are written in |

`--quick` uses 64 MiB, one thread, and `sequential` when variables are unset. The write loops use AVX2 on `x86_64` and NEON on `aarch64`. On an `x86_64` processor without AVX2, the program exits 1 and says so.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes the write loops cover in one repetition, by all threads together |
| `threads_used` | Threads that wrote: 1, or one per allowed CPU |
| `order_taken` | The write loop that was dispatched: `sequential` or `random` |

`random` also holds the shuffled order: 8 bytes per element (128 MiB per 1 GiB), read front to back during each repetition. Peak memory is about `1.0 * size_bytes` for `sequential` and `1.13 * size_bytes` for `random`, with one thread or all of them.

## Findings

No findings yet.

## How it works

### Elision guard

Each element's last word is read back through a volatile load right after it is written. One repetition returns the sum of those words: 0 + 1 + … + (*n* − 1) over the buffer or summed across slices. Before measuring, the program checks that sum and exits 1 if it is wrong. For `random`, it also exits 1 if a shuffled order came out unshuffled.

## Building and testing

```bash
make -C benchmarks/memory_write                    # build/static/memory_write
LM_PARAM_SIZE_BYTES=1073741824 LM_PARAM_THREADS=all LM_PARAM_ORDER=sequential LM_SAMPLES=10 \
  ./benchmarks/memory_write/build/static/memory_write
```
