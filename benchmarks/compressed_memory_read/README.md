# compressed_memory_read

Measures how fast one thread unpacks `bits`-wide integers into 32-bit integers, cycling through a pool of `blocks` compressed blocks. Whether the pool comes from DRAM or CPU cache depends on `blocks` and the machine.

## What a figure means

This benchmark measures how fast one core unpacks 8-bit integers into 32-bit integers. One repetition unpacks one block: 256 bytes in and 256 `u32` values (1024 bytes) out. Successive repetitions cycle through a pool of compressed blocks.

The default pool holds 1,000,000 blocks (244 MiB). That exceeds smaller caches, but fits inside 320 to 480 MiB L3 caches on `i7i` and `c8i`. On large-LLC targets, the schedule also runs 8,388,608 blocks (2 GiB) so every repetition streams from DRAM. Check `lscpu` and `sys_cpu` in the Run dump for cache sizes. The workload models the decode step of a compressed column or posting list, matching `compressed_memory_read` in Napkin Math (`bitpacking` BitPacker8x).

Each Run that Method `runs` v1 counts yields one figure: `time_per_repetition_ns`. That figure is the median across counted samples of sample time divided by repetitions. Uncounted Runs yield no figure. The harness reads the clock at sample edges, never inside the loop. Warmup samples double repetitions until one sample lasts at least a second. Each of the 10 counted samples then runs that repetition count.

Bytes per second (`bytes_per_second`) equals `bytes_per_repetition` × 10^9 divided by `time_per_repetition_ns`, where `bytes_per_repetition` is the 1024 unpacked output bytes. That output is four times the 256-byte packed input (`compressed_bytes_per_repetition`), so throughput counts unpacked bytes. A Series publishes the 5th, 50th, and 95th percentiles across counted Runs ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time one thread takes to unpack one 256-value block on one instance type.

## What a figure does not show

- The program implements only 8 bits per value. At that width, unpacking widens one byte to a 32-bit integer, so it says nothing about other widths.
- Every repetition writes its 256 values to the same 1024-byte output array. Only the packed input moves through the pool.
- Whether the pool comes from memory or cache depends on `blocks` and the machine's L3 cache (see `lscpu` and `sys_cpu`). On `c8i` (480 MiB L3) and `i7i` (320 MiB L3), 1,000,000 blocks (244 MiB) can stay L3-resident. Use the 8,388,608-block (2 GiB) Series for DRAM-bound decoding on large-LLC instances.

## Parameters

The 1,000,000-block set runs on every scheduled instance type. The 8,388,608-block (2 GiB) set runs on large-LLC targets (`c8i.24xlarge`, `c8a.24xlarge`, `c8gn.24xlarge`, `i7i.4xlarge`, and `c8i.2xlarge`). Each parameter set and instance type forms a separate Series.

Find the benchmark's Series and figures at
[https://api.ledgermath.com/v1/benchmarks/compressed_memory_read.json](https://api.ledgermath.com/v1/benchmarks/compressed_memory_read.json),
which reports omitted rows in `left_out`.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_BLOCKS` | `1000000` (all), `8388608` (large-LLC targets) | Blocks in the pool the repetitions cycle through |
| `LM_PARAM_BITS` | `8` | Bits per packed value. Only 8 works, and any other value exits 2 |

`--quick` uses 100,000 blocks when `LM_PARAM_BLOCKS` is unset.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes one repetition writes out: 1024 (256 `u32`s) |
| `compressed_bytes_per_repetition` | Bytes one repetition reads: 256 |
| `blocks_verified` | Blocks in the pool, each unpacked and compared value by value with the source block at startup |
| `bits_per_value` | The bits the largest unpacked value needs, computed from the unpacked data the way `bitpacking`'s `num_bits` does |
| `pinned_cpu` | Linux CPU number the main thread pinned itself to |

## Findings

No findings yet.

## How it works

### Elision guard

One repetition returns the sum of the 256 values it unpacked (32640 for every block),
and writes them to an output array that outlives it. At startup, the binary unpacks and verifies every block, exiting 1 on any mismatch.

## Building and testing

```bash
make -C benchmarks/compressed_memory_read          # build/static/compressed_memory_read
LM_PARAM_BLOCKS=1000000 LM_PARAM_BITS=8 LM_SAMPLES=10 \
  ./benchmarks/compressed_memory_read/build/static/compressed_memory_read
```
