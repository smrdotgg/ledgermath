# memory_latency

Single-read dependent pointer-chasing latency across L1 cache, L2 cache, L3 cache, and DRAM, with explicit Transparent Huge Page advisory control.

## What a figure means

Each figure measures the latency in nanoseconds of one dependent memory load (`p = *(void **)p`) on one pinned CPU. The working set divides into 64-byte cache-line nodes linked into a single random Sattolo cycle. Because every load address depends on the previous load result, only one read is in flight at a time. Hardware stream and stride prefetchers cannot predict the next cache line.

| `size_bytes` | `hugepage` | Target hierarchy level |
|---|---|---|
| `16384` (16 KiB) | `default` | L1 data cache |
| `524288` (512 KiB) | `default` | L2 cache |
| `16777216` (16 MiB) | `default` | L3 cache |
| `1073741824` (1 GiB) | `always` | Local DRAM with 2 MiB Transparent Huge Pages |
| `1073741824` (1 GiB) | `never` | Local DRAM with 4 KiB pages (exposes TLB page-walk cost) |

Each Run that Method `runs` v1 counts gives one figure: the latency of one dependent load in nanoseconds (`time_per_repetition_ns`). That figure is the median across counted samples of sample duration divided by `repetitions`. Before measuring, the binary calibrates `repetitions` so each sample lasts about 100 ms (20 ms under `--quick`). It runs one warmup sample and then `LM_SAMPLES` counted samples. The binary observes no `bytes_per_repetition`, so Method `runs` v1 derives no bytes per second. A Series reports the 5th, 50th, and 95th percentiles across its counted Runs ([Methods](https://ledgermath.com/docs/methods)).

## What a figure does not show

- It does not measure memory bandwidth or overlapping random reads. For overlapping random-read throughput, see [`memory_read_random`](/docs/benchmarks/memory_read_random). For sustained streaming bandwidth, see [`memory_stream`](/docs/benchmarks/memory_stream).
- It does not measure remote-NUMA latency. The binary pins its thread to the first allowed CPU before touching memory so first-touch allocates pages on the local NUMA node.
- Comparing `1073741824` bytes with `always` and `never` isolates TLB page-walk overhead only when the host kernel grants Transparent Huge Pages. Check `anon_huge_pages_bytes` in the `observed` event of the Run to confirm whether huge pages actually backed the region.
- Cache sizes vary across processors. A 512 KiB working set fits in L2 on processors with 1 MiB or 2 MiB private L2 caches. Smaller L2 caches spill into L3. Check `lscpu` and `sys_cpu` in the Run dump.

## Parameters

The benchmark runs on six instance types spanning Intel Granite Rapids, AMD Turin, AWS Graviton4, and Intel Cascade Lake: `c8i.24xlarge`, `c8a.24xlarge`, `c8gn.24xlarge`, `c8i.2xlarge`, `c8g.2xlarge`, and `m5.large`. Each parameter set and instance type forms a separate Series.

Browse all Series and figures for this benchmark at [https://api.ledgermath.com/v1/benchmarks/memory_latency.json](https://api.ledgermath.com/v1/benchmarks/memory_latency.json), which records in `left_out` how many it omits.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_SIZE_BYTES` | `16384`, `524288`, `16777216`, `1073741824` | Working-set bytes (multiple of 64, from 4096 to 16 GiB) |
| `LM_PARAM_HUGEPAGE` | `default`, `always`, `never` | Hugepage advisory passed to `madvise` before first-touch (`MADV_HUGEPAGE`, `MADV_NOHUGEPAGE`, or none) |

Under `--quick`, unset variables default to `65536` bytes and `default`. Invalid values exit with status 2 after emitting `started`.

## Observed values

| Key | What it is |
|---|---|
| `working_set_bytes` | Allocated working-set size in bytes |
| `stride_bytes` | Node stride in bytes (`64`, one cache line) |
| `nodes` | Total 64-byte nodes in the cycle (`working_set_bytes / 64`) |
| `cycle_verified` | Always `true` when the startup walk visits all nodes and returns to node 0 |
| `hugepage_mode` | Requested advisory mode: `always`, `never`, or `default` |
| `madvise_status` | Result of `madvise`: `applied`, `skipped`, or `failed` |
| `smaps_readable` | Whether the binary read `/proc/self/smaps` for the mapped region |
| `anon_huge_pages_bytes` | Bytes backed by Transparent Huge Pages (`AnonHugePages` in `/proc/self/smaps`), present when `smaps_readable` is `true` |
| `smaps_vm_flag` | `hg`, `nh`, or `none` from `VmFlags` in `/proc/self/smaps`, present when `smaps_readable` is `true` |
| `cpu` | Logical CPU ID read back from `sched_getcpu()` after pinning |
| `core_id` | Physical core ID from sysfs, when readable |
| `package_id` | Physical socket ID from sysfs, when readable |
| `repetitions_per_sample` | Calibrated dependent loads executed per sample |

## Findings

No findings yet.

## How it works

### Pinning, alignment, and hugepage advisory

The binary pins its thread to the first allowed CPU before mapping memory. When `hugepage` is `always` and the mapping is at least 2 MiB, it aligns the virtual address to a 2 MiB boundary before calling `madvise(MADV_HUGEPAGE)`. It calls `madvise` before touching any page so first-touch allocates local pages with the requested hugepage policy.

### Single-cycle Sattolo permutation

Each 64-byte node starts pointing to itself, which first-touches every page on the pinned CPU's local NUMA node. The binary then runs Sattolo's algorithm with a fixed xorshift64 seed (`0x9e3779b97f4a7c15`) to construct a single cycle visiting every cache line once. Before timing begins, it walks all `nodes` pointers from node 0 to confirm no premature return and exact return at step `nodes`.

### Elision guard

The hot loop executes `p = *(void **)p` in a `noinline` function bracketed by compiler barriers. After the last counted sample, the binary mixes the startup cycle digest with the final pointer offset from the base address. It emits that 64-bit checksum in `verified`.

## Building and testing

```bash
make -C benchmarks/memory_latency                     # build/static/memory_latency
LM_PARAM_SIZE_BYTES=1073741824 LM_PARAM_HUGEPAGE=always LM_SAMPLES=5 \
  ./benchmarks/memory_latency/build/static/memory_latency
bun test tests/memory-latency.test.ts                 # cycle check, ordering, schema, aarch64
```
