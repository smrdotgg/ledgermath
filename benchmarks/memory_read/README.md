# memory_read

Measures how fast a buffer of 64-bit words is read front to back and summed. Runs on one unpinned thread or one pinned thread per allowed CPU, using a hand-written assembly loop, AVX2 loads, or NEON loads. Whether the buffer comes from DRAM or cache depends on its size and the machine.

## What a figure means

How fast a buffer is read front to back. The schedule runs 1 GiB on every target, 8 GiB on 2xlarge through 8xlarge targets, and 16 GiB on 16xlarge and 24xlarge targets. Each buffer holds 64-bit words. One repetition reads every word once and adds it to a sum. It reads on one unpinned thread, or on one pinned thread per allowed CPU, each reading its own slice. The read loop is a hand-written assembly loop (`scalar`), AVX2 loads (`avx2`), or NEON loads (`neon`). The source is `memory_read.c`, and its top comment lists the same parameters.

With `threads` set to `all`, each worker pins itself to its assigned CPU before allocating and first-touching its own slice. On multi-socket machines, this NUMA-local first-touch places each worker's pages on its local NUMA node instead of node 0. A repetition ends once every thread reads its slice and the main thread adds up their sums between two barriers. The measured time includes that synchronization and sum.

Each Run that Method `runs` v1 counts gives one figure: the time of one repetition in nanoseconds (`time_per_repetition_ns`). That figure is the median across counted samples of sample time divided by repetitions. The harness reads the clock at the edges of each sample, never inside the loop. Before counted samples, it runs warmup samples, doubling repetitions until a sample lasts at least one second. Each of the 10 counted samples then runs that repetition count. Bytes per second (`bytes_per_second`) equals `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`, where `bytes_per_repetition` covers all threads together. A Series gives the 5th, 50th, and 95th percentiles of its counted Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one build of this binary takes to read `size_bytes` once, with one read loop, on one thread or all allowed CPUs, on one instance type.

## What a figure does not show

- Whether the buffer is read from memory or from cache depends on `size_bytes` and on the machine's caches. A size that fits in a cache gives a cache figure, not a memory figure. The Run's dump sections `lscpu` and `sys_cpu` record the cache sizes.
- `threads` `1` is one unpinned thread: it is not what the whole box can read.
- The figure is of these loops. A program that reads memory with other code is not measured here.
- The two builds have given different figures on the `scalar` path on some Intel instance types. The investigation found the cause in where the loop lands in each binary, not in how they are linked. A difference between them does not show that dynamic linking is faster. See "The two builds, and why their numbers differ" below.

## Parameters

Each parameter set runs on its scheduled instance types and builds (`static` and `dynamic` for 1 GiB, `static` for 8 GiB and 16 GiB). Each parameter set, build, and instance type forms a separate Series.

The benchmark's Series and figures are listed at [https://api.ledgermath.com/v1/benchmarks/memory_read.json](https://api.ledgermath.com/v1/benchmarks/memory_read.json), which says in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `1073741824` (all), `8589934592` (`2xlarge`–`8xlarge`), `17179869184` (`16xlarge`–`24xlarge`) | Bytes read per repetition (positive multiple of 8) |
| `LM_PARAM_THREADS` | `1`, `all` | `1` reads on the main thread, unpinned. `all` reads on one pinned thread per allowed CPU |
| `LM_PARAM_PATH` | `scalar`, `avx2` (x86_64), `neon` (aarch64) | The read loop: `scalar` (assembly loop), `avx2` (four 32-byte loads per step on x86_64), or `neon` (four 16-byte loads per step on aarch64) |

Unset, the variables default to 64 MiB, `1`, and `avx2` on `x86_64` (`neon` on `aarch64`). Any positive multiple of 8 is accepted, with at least one 8-byte word per allowed CPU when `threads` is `all`. `threads` accepts only `1` or `all`. `path` accepts `scalar` or `avx2` on `x86_64`, and `scalar` or `neon` on `aarch64`. Any other value (including `avx2` on `aarch64` or `neon` on `x86_64`) exits 2. `avx2` on an `x86_64` processor without AVX2 exits 1 and says so.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes the read loops cover in one repetition |
| `threads_used` | Threads that read |
| `path_taken` | The read loop that was dispatched: `scalar`, `avx2`, or `neon` |

## Findings

### The two builds, and why their numbers differ

`memory_read` is the one benchmark built two ways in every boot: `static` (the default) and `dynamic`, which loads the C library at run time. Each build has separate Series. Both builds run the same read loops: the source is the same, and the `scalar` loop is the same five instructions in both binaries.

**What the Runs recorded up to the check of 2026-11-18 show.** That check (issue #38, check 5) paired every counted `memory_read` Run with the other build's Run in the same boot. That produced 604 pairs from 151 boots between 2026-11-10 and 2026-11-18. Most boots were started by the schedule, while some of the first ones were started by hand. The table gives, for the `scalar` path, the median over boots of how much faster the dynamic build was than the static one in the same boot:

| Instance type | Processor | One thread | All threads |
|---|---|---|---|
| `m5.large` | Intel Cascade Lake | 15.1% | 13.7% |
| `i4i.2xlarge` | Intel Ice Lake | 4.6% | 13.7% |
| `c6i.8xlarge` | Intel Ice Lake | 8.5% | 1.3% |
| `c8i.2xlarge` | Intel Granite Rapids | −0.5% | 0.0% |
| `c8a.2xlarge` | AMD Zen 5 | 0.0% | 0.0% |

On `m5.large`, `i4i.2xlarge`, and `c6i.8xlarge` the dynamic build was faster in nearly every boot. On `c8i.2xlarge` and `c8a.2xlarge` neither build had a consistent advantage: the dynamic build was faster in 11 to 16 of the 29 or 30 boots. On the `avx2` path the medians were between −0.07% and +0.23% on every type and thread count: no difference.

**What the difference is.** It is not static against dynamic linking. It is where the `scalar` loop lands in the binary. The loop is 15 bytes long, and code, like data, sits in memory in 64-byte lines. `m5.large`, `i4i.2xlarge`, and `c6i.8xlarge` build the same bytes. In their static binary the loop starts 56 bytes into a line, so it crosses into the next line. In their dynamic binary it starts 24 bytes into a line and stays inside it. On the Intel processors of these three types, this loop ran slower when it crossed a line. The two builds place the loop differently because the static binary puts about 1.3 KB of glibc and libgcc code ahead of the benchmark.

**What it is not.** It does not show that dynamic linking is faster, or that a program linked statically gives up speed. For this loop, linking only moved it. Another compiler, a change to the harness, or a longer source file can move it again and make the static build faster. What was tested is this one loop on these processors, not other loops or every change to come. Each build's number is the number of that binary, with the loop where that binary has it.

**How it was shown.** An investigation on 2026-11-23 and 2026-11-24 (issue #84) took the exact binaries that ran. In each binary, it copied the 24-byte scalar function into the body of the AVX2 function (which a `scalar` run never executes) at a chosen offset in a 64-byte line. Then it changed the 4-byte address in `main` that calls the scalar function so `main` calls the copy. The loop's instructions stayed the same, and apart from the copy and that address, every byte of the file stayed unchanged. What ran was identical, and only its alignment moved.

These were one-off measurements on boxes started by hand, not Runs of the pipeline. They ran 1 GiB `scalar` with builds alternated within one boot, taking the median of five rounds (four for all threads). Figures in GB/s:

| Box | static (loop at 56) | dynamic (24) | static, loop moved to 24 | dynamic, loop moved to 56 |
|---|---|---|---|---|
| `m5.large`, one thread | 9.88 | 11.99 | 11.98 | 10.03 |
| `m5.large`, all threads | 11.58 | 13.42 | 13.47 | 11.57 |
| `i4i.2xlarge`, one thread | 10.73 | 11.47 | 11.40 | 10.74 |
| `i4i.2xlarge`, all threads | 47.89 | 54.11 | 54.20 | 47.74 |
| `c6i.8xlarge`, all threads | 137.12 | 138.70 | 138.95 | 137.14 |

The static binary with its loop moved is as fast as the dynamic one, and the dynamic binary with its loop moved is as slow as the static one. Moving the loop to another address with the same offset in its line changed nothing. On `c6i.8xlarge` with one thread, all 15 runs with the loop at 24 were faster than all 15 with it at 56.

With a buffer small enough to stay in L1 cache (16 KiB, one thread), the loop that crosses a line lost 38% to 44% on `m5.large` and a third on `c6i.8xlarge`. From memory, less of that gap shows because the loop also waits for memory. That likely explains why the gap is small on `c6i.8xlarge` with all threads, where each thread waits most. This reading was not tested on its own.

`c8i.2xlarge` and `c8a.2xlarge` barely care. On `c8i.2xlarge` the compiler builds other bytes and neither build's loop crosses a line. On `c8a.2xlarge` the static loop crosses a line just as on the Intel types, and it makes no difference. Moved across a line on real boxes of both types with one thread, the loop lost about 1% from L1 cache and nothing measurable from memory.

Why these processors are slower when the loop crosses a line is not measured: the machines expose no performance counters.

**What would remove it, and the decision.** Aligning the loop to the start of a 64-byte line (`.p2align 6` before it) puts it in the same place in both builds. On a real `m5.large` built that way, both builds were equal and fast: 10.13 GB/s static and 10.08 dynamic (1 GiB from memory, one thread, five rounds). The unmodified builds on that same box measured 8.86 GB/s static and 10.12 dynamic. That box gave lower numbers than the first one (8.86 vs 9.88 GB/s). It also showed a smaller gap in the same direction (13.4% vs 21.0% median per-round ratio). On 2026-11-25 (issue #84), the maintainer decided to document the finding and leave the benchmark and build unchanged for now. There is no forced alignment, no new build fact, and no scheduled code-offset check. The two Series stay as they are, and so does the difference between them.

## How it works

### Sum check

The buffer holds 0, 1, 2 and so on, and one repetition returns the sum of what it read: 0 + 1 + … + (*n* − 1). The program checks that sum before measuring and exits 1 if it is wrong.

## Building and testing

```bash
make -C benchmarks/memory_read                      # build/static/memory_read
make -C benchmarks/memory_read BUILD=dynamic        # build/dynamic/memory_read
LM_PARAM_SIZE_BYTES=1073741824 LM_PARAM_THREADS=1 LM_PARAM_PATH=scalar LM_SAMPLES=10 \
  ./benchmarks/memory_read/build/static/memory_read
```
