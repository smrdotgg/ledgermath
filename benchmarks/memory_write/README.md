# memory_write

How fast a buffer is written, front to back or in random order, one 64-byte element at a
time (two 32-byte AVX2 stores, then a read of the element's last word), by one thread or by
one pinned thread per allowed CPU.

## What a figure means

How fast a large buffer is written, front to back or in random order. The buffer, 1 GiB in
the schedule, is divided into 64-byte elements, one cache line each. One repetition
writes every element once: two 32-byte AVX2 stores of the element's index, then a
volatile read of its last word. `sequential` writes the elements in order; `random`
writes them in an order shuffled once at startup from a fixed seed.

With `threads` `1`, one unpinned thread writes the whole buffer. With `threads` `all`, the
buffer is split into one slice per allowed CPU, and a thread pinned to that CPU writes its
slice with the same loop: it allocated the slice and wrote it once itself before anything
was measured, so the slice's pages are on its own NUMA node, and for `random` it holds an
order of its own slice, shuffled from the same seed. A repetition ends once every thread
has written its slice and the main thread has added up what they read back: the main
thread releases the threads at one barrier, waits at another until all of them are done,
and adds up their sums. The measured time includes that synchronisation and that sum.

Each Run that Method `runs` v1 counts gives one figure, the time of one repetition in
nanoseconds (`time_per_repetition_ns`): the median, over the Run's counted samples, of a
sample's time divided by its repetitions. A Run it does not count gives none. The harness
reads the clock once at each edge of a sample, around the whole loop of its repetitions,
and never inside that loop. Before the counted samples it runs warmup samples, doubling the
repetitions until a sample lasts at least a second; each of the 10 counted samples the
schedule asks for then runs that many repetitions. Bytes per second (`bytes_per_second`)
is `bytes_per_repetition` × 10^9 divided by the time per repetition, where
`bytes_per_repetition` is the bytes of the elements the loops write in one repetition, by
all threads together. A Series gives the 5th, 50th and 95th percentiles of its counted
Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one thread, or all of them together, takes to write every element
of `size_bytes` once, in one order, on one instance type.

## What a figure does not show

- Each element's last 8-byte word is read back right after the element is written, so a
  repetition is not stores alone.
- The stores are ordinary AVX2 stores, not non-temporal ones, so each line written is
  first read into the cache (a read for ownership) unless the processor avoids it.
- `random` also reads the shuffled order front to back, 8 bytes per element, during each
  repetition. With `threads` `all`, each thread's order covers only its own slice: the
  writes are random within a slice, not across the buffer.
- Bytes per second counts the bytes of the elements the loop writes. Nothing measures the
  traffic to memory, and nothing requires a write to miss the cache: a buffer, and with
  `random` its order array, small enough for a cache can be served from it. The Run's dump
  sections `lscpu` and `sys_cpu` record the cache sizes.
- `threads` `1` is one unpinned thread: it is not what the whole box can write. `all` is
  one thread per allowed CPU, SMT siblings included, so on a box with SMT two threads
  share each core.

## Parameters

Each parameter set runs on every instance type in the schedule. Each parameter set and
instance type is a Series of its own.

The benchmark's Series and their figures are listed at
[https://api.ledgermath.com/v1/benchmarks/memory_write.json](https://api.ledgermath.com/v1/benchmarks/memory_write.json),
which says in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `1073741824` | Bytes written per repetition; a multiple of 64, at least 128, and with `all`, at least two elements per thread |
| `LM_PARAM_THREADS` | `1` (`sequential`, `random`), `all` (`sequential`) | `1` writes on the main thread, unpinned; `all` writes on one pinned thread per allowed CPU, each its own slice. Any other value exits 2 |
| `LM_PARAM_ORDER` | `sequential`, `random` | The order the elements are written in |

`--quick` uses 64 MiB, one thread, `sequential`, when the variables are unset. The write
loops use AVX2 on x86_64; on a processor without it the program exits 1 and says so.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes the write loops cover in one repetition, by all threads together |
| `threads_used` | Threads that wrote: 1, or one per allowed CPU |
| `order_taken` | The write loop that was dispatched: `sequential` or `random` |

`random` also holds the shuffled order, 8 bytes per element (128 MiB for 1 GiB), read
front to back during each repetition. Peak memory is about 1.0 GiB for `sequential` and
1.13 GiB for `random`, with one thread or all of them.

## Findings

No finding of its own so far.

## How it works

### Elision guard

Each element's last word is read back through a volatile load right after it is
written, and one repetition returns the sum of those words: 0 + 1 + … + (*n* − 1) over the
elements of the buffer, or of each slice, added up over the slices. The program checks
that sum before measuring and exits 1 if it is wrong; `random` also exits 1 if a shuffled
order came out unshuffled.

## Building and testing

```bash
make -C benchmarks/memory_write                    # build/static/memory_write
LM_PARAM_SIZE_BYTES=1073741824 LM_PARAM_THREADS=all LM_PARAM_ORDER=sequential LM_SAMPLES=10 \
  ./benchmarks/memory_write/build/static/memory_write
```
