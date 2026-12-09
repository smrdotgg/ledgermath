# sort

Measures how fast one thread or all allowed CPUs sort 64-bit integer keys. Each repetition copies `size_bytes` of unsorted keys and sorts the copy with an 8-pass LSD radix sort.

## What a figure means

Each repetition copies `size_bytes` of unsorted 64-bit keys into a scratch buffer and sorts the copy with an 8-pass LSD radix sort. The scheduled sizes are 1 MiB (131,072 keys), 64 MiB (8,388,608 keys), and 512 MiB (67,108,864 keys). The copy is part of the measured work so every repetition sorts unsorted keys.

With `threads` omitted or set to `1`, the main thread pins itself to the first allowed CPU, then copies and sorts the keys. With `threads` set to `all`, one pinned worker thread per allowed CPU runs a parallel 8-pass LSD radix sort. Each pass computes per-thread histograms, derives exact global prefix offsets, and scatters keys in parallel. Before timing starts, each worker first-touches its slices of the scratch and temporary buffers on its local CPU.

Method `runs` v1 reports `time_per_repetition_ns` as the median across counted samples. The harness reads the clock at sample edges, warms up to at least one second, and runs 10 counted samples. Method `runs` v1 derives `bytes_per_second` from `bytes_per_repetition` and publishes the 5th, 50th, and 95th percentiles per Series ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one thread or all allowed CPUs take to copy and sort `size_bytes` of keys on one instance type.

## What a figure does not show

- The radix sort makes eight passes regardless of key distribution. This benchmark does not measure comparison sorts.
- The keys are bare 64-bit integers with no attached records.
- Each repetition copies the input and reads a sample of sorted keys for its checksum, so the figure is not the sort alone.
- Every repetition sorts the same pseudo-random keys from a fixed seed. Total memory across the input, scratch copy, and temporary buffer is `3 * size_bytes`. Check `lscpu` and `sys_cpu` in the Run record for cache sizes.
- The schedule runs 1 MiB, 64 MiB, and 512 MiB of keys. At 64 MiB (192 MiB total), keys fit inside 320 to 480 MiB L3 caches on `i7i`, `c8a.24xlarge`, and `c8i`. At 512 MiB (1.5 GiB total), the working set exceeds every scheduled L3 cache so every pass streams through DRAM.
- With `threads` set to `all`, each repetition's measured time includes barrier synchronization and prefix sums.

## Parameters

Each parameter set runs on its scheduled instance types. Each parameter set and instance type forms a separate Series.

Find the benchmark's Series and figures at [https://api.ledgermath.com/v1/benchmarks/sort.json](https://api.ledgermath.com/v1/benchmarks/sort.json), which reports omitted rows in `left_out`.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `1048576`, `67108864` (all), `536870912` (flagship and `i7i.4xlarge` targets) | Bytes of keys copied and sorted per repetition (positive multiple of 8) |
| `LM_PARAM_THREADS` | omitted (1 MiB, 64 MiB), `1`, `all` (512 MiB) | Optional thread count: `1` (default when unset) runs on one thread, and `all` runs one pinned thread per allowed CPU |

`--quick` uses 1 MiB when `LM_PARAM_SIZE_BYTES` is unset. The keys are the first *n* outputs of `xorshift64*` from a fixed seed, so every size is a prefix of the same sequence.

1 MiB of keys (3 MiB total) fits the last-level cache of most scheduled targets. 64 MiB (192 MiB total) exceeds smaller caches, but stays inside 320 to 480 MiB L3 caches on `i7i.4xlarge`, `c8a.24xlarge`, and `c8i`. 512 MiB (1.5 GiB total) exceeds every scheduled L3 cache so every pass hits DRAM.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes of keys one repetition copies and sorts |
| `threads_used` | Threads that sorted (`1`, or one per allowed CPU) |
| `pinned_cpu` | With `threads` omitted or `1`: Linux CPU number the main thread pinned itself to |

The program holds the input, the scratch copy, and the radix sort's second buffer: three times `size_bytes`.

## Findings

No findings yet.

## How it works

### Elision guard

One repetition returns a sum over the sorted copy: its first, middle, and last keys XORed together, plus every 512th key. Outside the timed window, before measuring and after the final measured repetition, the program checks the output order. It also verifies the input's multiset fingerprint (wrapping sum, XOR, and mixed `mix64` sum across every key) and exits 1 on failure.

## Building and testing

```bash
make -C benchmarks/sort                            # build/static/sort
LM_PARAM_SIZE_BYTES=1048576 LM_SAMPLES=10 ./benchmarks/sort/build/static/sort
LM_PARAM_SIZE_BYTES=536870912 LM_PARAM_THREADS=all LM_SAMPLES=10 ./benchmarks/sort/build/static/sort
```
