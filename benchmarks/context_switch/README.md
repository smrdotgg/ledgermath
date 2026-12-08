# context_switch

One-way Linux thread handoff and context-switch latency between two pinned threads using blocking pipes or private futexes.

## What a figure means

Each figure measures the one-way latency in nanoseconds to pass execution from one pinned thread to its peer. Two threads pass a token back and forth with zero user-space busy spinning. Each round trip passes the token from thread 0 to thread 1 and back, performing two one-way handoffs. On `same_cpu`, every handoff forces a kernel context switch because both threads share one logical CPU. On `distinct_cores`, a peer running on another core may observe the token before blocking, so the figure reflects cross-core handoff and wakeup latency. Actual voluntary scheduler switches are recorded separately in `context_switch_threads`.

| `mechanism` | `placement` | What runs |
|---|---|---|
| `pipe` | `same_cpu` | 1-byte blocking `write`/`read` ping-pong with both threads pinned to one logical CPU |
| `pipe` | `distinct_cores` | 1-byte blocking `write`/`read` ping-pong across two physical cores on one socket |
| `futex` | `same_cpu` | `FUTEX_WAKE_PRIVATE`/`FUTEX_WAIT_PRIVATE` turn handoff on one logical CPU |
| `futex` | `distinct_cores` | `FUTEX_WAKE_PRIVATE`/`FUTEX_WAIT_PRIVATE` turn handoff across two physical cores on one socket |

Each Run that Method `runs` v1 counts gives one figure: the one-way handoff latency in nanoseconds (`time_per_repetition_ns`). Every sample sets `repetitions` to `2 * round_trips`, so sample duration divided by `repetitions` gives one-way handoff latency directly. Before measuring, the binary calibrates `round_trips` so each sample lasts about 100 ms (20 ms under `--quick`). It runs one warmup sample and then `LM_SAMPLES` counted samples. The binary observes no `bytes_per_repetition`, so Method `runs` v1 derives no bytes per second. A Series reports the 5th, 50th, and 95th percentiles across its counted Runs ([Methods](https://ledgermath.com/docs/methods)).

## What a figure does not show

- It measures thread switching within one process (shared virtual address space), not full process switching with TLB invalidation across address spaces.
- On `distinct_cores`, the two threads run on separate physical cores. The figure reflects cross-core inter-processor interrupt (IPI) and scheduler wakeup latency rather than forced preemption on one core.
- Pipe ping-pong includes VFS pipe buffer locking and two system calls per switch (`write` and `read`). Futex ping-pong reflects direct kernel wait-queue wakeups without pipe buffer copies.
- Neither mode accounts for cache pollution from large working sets between switches. Both threads touch only a small token and control state.

## Parameters

The `same_cpu` parameter sets run on six instance types: `c8i.24xlarge`, `c8a.24xlarge`, `c8gn.24xlarge`, `c8i.2xlarge`, `c8g.2xlarge`, and `m5.large`. The `distinct_cores` sets run on the five multi-core types (`m5.large` has one physical core with two hardware threads). Each parameter set and instance type forms a separate Series.

Browse all Series and figures for this benchmark at [https://api.ledgermath.com/v1/benchmarks/context_switch.json](https://api.ledgermath.com/v1/benchmarks/context_switch.json), which records in `left_out` how many it omits.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_MECHANISM` | `pipe`, `futex` | Blocking synchronization mechanism used to wake the peer thread |
| `LM_PARAM_PLACEMENT` | `same_cpu`, `distinct_cores` | Thread affinity: both threads on one logical CPU, or on two distinct physical cores |

Under `--quick`, unset variables default to `pipe` and `same_cpu`. Invalid values exit with status 2 after emitting `started`. When the allowed CPUs lack two distinct physical cores, `distinct_cores` exits with status 2 and prints `error: placement distinct_cores is impossible here: ...` on stderr.

## Observed values

| Key | What it is |
|---|---|
| `mechanism` | Synchronization mechanism executed: `pipe` or `futex` |
| `placement` | Pinning placement used: `same_cpu` or `distinct_cores` |
| `threads_used` | Threads participating in the ping-pong: `2` |
| `cpus` | Each thread's CPU ID read back from `sched_getcpu()`, in thread order (for example `"0,1"`) |
| `core_ids` | The `topology/core_id` value from sysfs for each thread |
| `package_ids` | The `topology/physical_package_id` value from sysfs for each thread |
| `same_package` | `true` when both threads sit on the same physical socket |
| `handoffs_per_round_trip` | One-way thread handoffs counted per round trip: `2` |
| `round_trips_per_sample` | Calibrated round trips timed in each sample |
| `repetitions_per_sample` | One-way handoffs timed in each sample (`2 * round_trips_per_sample`) |

## Findings

No findings yet.

## How it works

### Topology deduplication and pinning

The binary reads allowed CPUs from `sched_getaffinity` and queries `topology/physical_package_id` and `topology/core_id` in sysfs for each CPU. It deduplicates physical cores by `(package_id, core_id)` so hardware sibling threads on one core never count as two physical cores. For `distinct_cores`, it selects two distinct cores on the same socket first. Both threads pin themselves and verify both `sched_getaffinity` and `sched_getcpu()` before exchanging tokens.

### Blocking protocols and custom events

In `pipe` mode, thread 0 writes a 1-byte token to pipe A and blocks reading pipe B while thread 1 echoes the transformed byte back. In `futex` mode, both threads alternate a cache-line-aligned atomic turn word using `SYS_futex` with `FUTEX_WAIT_PRIVATE` and `FUTEX_WAKE_PRIVATE`. Neither thread busy-spins. After measuring, the binary emits a `context_switch_threads` event recording each thread's round trips, `ru_nvcsw`, `ru_nivcsw`, user time, system time, and ending CPU.

### Elision guard

Every round trip checks the transformed reply token from the peer thread and folds it into a 64-bit checksum. After joining thread 1, thread 0 confirms that both threads executed the exact same round-trip count and emits the final checksum in `verified`.

## Building and testing

```bash
make -C benchmarks/context_switch                     # build/static/context_switch
LM_PARAM_MECHANISM=futex LM_PARAM_PLACEMENT=same_cpu LM_SAMPLES=5 \
  ./benchmarks/context_switch/build/static/context_switch
bun test tests/context-switch.test.ts                 # pipe, futex, placement, refusal, schema
```
