# memory_stream

Measures sustained DRAM bandwidth with McCalpin STREAM Triad (`a[i] = b[i] + scalar * c[i]`) and Copy (`a[i] = c[i]`). Runs on one pinned CPU or all allowed CPUs, with local NUMA first-touch or cross-socket remote NUMA placement.

## What a figure means

Each repetition executes one full pass of the selected STREAM kernel across `double` arrays sized to exceed the last-level cache. For `triad`, the kernel reads `b[i]` and `c[i]` and writes `a[i]` for every element in `array_bytes`. For `copy`, the kernel reads `c[i]` and writes `a[i]`.

With `threads` set to `1` and `numa` set to `local`, the main thread pins itself to the first allowed CPU on NUMA node 0. It allocates the arrays with anonymous `mmap`, attempts `SYS_mbind` to node 0, and first-touches every page locally before timing starts.

With `threads` set to `all` and `numa` set to `local`, one worker thread pins itself to each allowed CPU. Each worker allocates its own slice with anonymous `mmap`, attempts `SYS_mbind` to its local NUMA node, and first-touches every page so pages fault locally. Each repetition runs between two `pthread_barrier_wait` barriers and adds every worker's verification probe.

With `numa` set to `remote`, a helper thread pins itself to NUMA node 1, allocates the arrays, attempts `SYS_mbind` to node 1, and first-touches every page there. The measurement threads then pin to NUMA node 0 (`1` thread or `all` allowed CPUs on node 0) to measure cross-socket memory bandwidth. On single-NUMA machines, the binary reports `numa_nodes: 1` and exits with status 2 so local bandwidth is never recorded as remote. When `SYS_mbind` fails or falls back to best-effort first-touch, `numa_bound` is `false` and `mem_numa_node` is omitted.

Method `runs` v1 reports `time_per_repetition_ns` as the median across counted samples and derives `bytes_per_second` from `bytes_per_repetition`. Standard McCalpin STREAM accounting counts `3 * array_bytes` for `triad` (two loads plus one store, 24 bytes per `double`) and `2 * array_bytes` for `copy` (one load plus one store, 16 bytes per `double`). See [Methods](https://ledgermath.com/docs/methods) for how a Series aggregates counted Runs.

## What a figure does not show

- Standard SIMD stores incur read-for-ownership (RFO) cache-line fills on architectures without write-allocate bypass. Actual DRAM bus traffic for `triad` can therefore be `4 * array_bytes` rather than the `3 * array_bytes` STREAM accounting figure.
- Non-temporal streaming stores are not forced. The compiler auto-vectorizes the C11 loop for the host architecture (`AVX2` or `AVX-512` on `x86_64`, `NEON` or `SVE` on `aarch64`).
- `threads` set to `1` measures one pinned CPU on NUMA node 0, not full-socket bandwidth. `threads` set to `all` runs one thread per allowed CPU, including SMT siblings on machines with SMT.
- A small `array_bytes` value that fits inside the processor caches measures cache bandwidth, not DRAM bandwidth. Check `lscpu` and `sys_cpu` in the Run record for cache sizes.

## Parameters

The schedule runs `triad` with `numa` set to `local` on every primary target using `array_bytes` sized above that target's last-level cache. Total working set is `3 * array_bytes` for `triad` and `2 * array_bytes` for `copy`.

The benchmark's Series and figures are listed at [https://api.ledgermath.com/v1/benchmarks/memory_stream.json](https://api.ledgermath.com/v1/benchmarks/memory_stream.json), which records how many rows are excluded in `left_out`.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_ARRAY_BYTES` | `536870912` (`m5.large`), `1073741824` (`2xlarge`), `2147483648` (`4xlarge`, `8xlarge`), `4294967296` (`16xlarge`, `24xlarge`) | Size of one `double` array in bytes (multiple of 64, at least 64 bytes per worker thread) |
| `LM_PARAM_KERNEL` | `triad` | Kernel to run: `triad` (`a[i] = b[i] + 3.0 * c[i]`) or `copy` (`a[i] = c[i]`) |
| `LM_PARAM_THREADS` | `1`, `all` | `1` runs on one pinned CPU of NUMA node 0, or `all` runs one pinned thread per allowed CPU |
| `LM_PARAM_NUMA` | `local` | `local` for per-thread local first-touch, or `remote` for node-1 memory read from node-0 CPUs |

Under `--quick`, unset variables default to `8388608` (8 MiB per array), `triad`, `all`, and `local`. Invalid values exit with status 2 after emitting `started`.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | McCalpin STREAM bytes per repetition (`3 * array_bytes` for `triad`, `2 * array_bytes` for `copy`) |
| `array_bytes` | Size of one array in bytes |
| `kernel_taken` | Kernel executed: `triad` or `copy` |
| `threads_used` | Number of threads that ran the kernel |
| `numa_mode` | Placement mode: `local` or `remote` |
| `numa_nodes` | Number of NUMA nodes with at least one allowed CPU |
| `exec_numa_node` | NUMA node ID where threads ran, or `all` across multiple nodes |
| `requested_mem_numa_node` | Requested NUMA node ID for arrays, or `local` when each worker requests its local node |
| `numa_bound` | `true` when `SYS_mbind` pinned every array and `SYS_get_mempolicy` (where permitted) confirmed residency, otherwise `false` |
| `mem_numa_node` | Verified NUMA node ID where arrays live, or `local` (omitted unless `numa_bound` is `true`) |

## Findings

No findings yet.

## How it works

### Exact dyadic verification

The benchmark initializes `b[i]` and `c[i]` with exact binary fractions (multiples of `1 / 1024`) and uses `scalar = 3.0`. Every output element `b[i] + 3.0 * c[i]` is bit-for-bit exact across FMA, SIMD, and scalar paths on both `x86_64` and `aarch64`.

Before measuring, the binary runs one full pass and checks every element of `a` against the exact formula. During timed repetitions, each slice returns a volatile probe checksum over the first, middle, last, and every 4096th `double` so the compiler cannot drop stores.

## Building and testing

```bash
make -C benchmarks/memory_stream                    # build/static/memory_stream
make -C benchmarks/memory_stream BUILD=dynamic      # build/dynamic/memory_stream
LM_PARAM_ARRAY_BYTES=1073741824 LM_PARAM_KERNEL=triad LM_PARAM_THREADS=all LM_PARAM_NUMA=local LM_SAMPLES=10 \
  ./benchmarks/memory_stream/build/static/memory_stream
```
