# Methods

A Method is a versioned procedure that turns Runs into published LedgerMath numbers. This page explains which Runs each Method counts, how it computes statistics, and when a field is null.

A Series belongs to LedgerMath, not to any single Method. It groups every Run sharing a benchmark, `params`, `build`, `target`, and `service` (see the [glossary](/docs/glossary) and `series.definition` in `v1/index.json`). Eight Methods exist:

- `runs` version 1 (`runs_v1`, named `series` until 2026-11-30) derives every Series.
- `requests` version 1 (`requests_v1`) derives Series whose requests end in `response_ended` or `request_failed` (`http_get`).
- `requests` version 2 (`requests_v2`) derives Series whose requests end in `http_op_ended` or `http_op_failed` (`http_head` and `http_put`).
- `ops` version 1 (`ops_v1`) derives Series whose Runs emit `op_histogram` events.
- `probes` version 1 (`probes_v1`) derives Series whose Runs emit `ec2_probe` events (`ec2_launch_probe`).
- `economics` version 1 (`economics_v1`) prices every `runs` v1 Series from its newest group medians and the daily price files.
- `findings` version 1 (`findings_v1`) reads `runs` v1 and `economics` v1 to emit four finding kinds (`v1/findings.json`).
- `findings` version 2 (`findings_v2`) reads `runs` v1 and `economics` v1 to emit six dated full-timeline finding kinds (`v1/findings-v2.json`).

Each section below explains one Method and Layout 4 sliding windows. The [glossary](/docs/glossary) defines all API terms.

## Each Method's own words

Every Method publishes its own authoritative definitions in `https://api.ledgermath.com/v1/series.json` under `methods.<method>_v<version>`. All eight keys appear there: `runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, and `findings_v2`. Each Series file repeats every deriving Method's definitions under `derivations.<method>_v<version>`, alongside its all-time summaries, groups, and Layout 4 sliding windows (`windows`).

| Field | Contents |
|---|---|
| `definitions` | Authoritative prose explaining which Series the Method derives and how it computes each metric. |
| `split_on` | Recorded facts that split a Series into groups, with a description of each fact. |
| `left_out` | Fields stripped from a dump section before comparison, and why. |
| `not_split_on` | (`runs` v1) Recorded facts that do not split a Series into groups, and why. |
| `phases`, `percentiles`, `histogram`, `request_facts` | (`requests` v1 and `requests` v2) Request phases, percentile support counts, histogram bin precision, and per-request facts. |
| `thresholds`, `inputs` | (`findings` v1 and `findings` v2) Fixed detection thresholds and input Method versions. |

This page quotes published definitions and notes where it summarizes them. If this page and a published definition ever disagree, the published definition wins.

## Method `runs`, version 1

### Which Series

From `definitions.applies_to`:

> Every Series, as LedgerMath defines it (not this Method): every Run of it is shown, counted or not.

A Series contains every Run sharing a benchmark, `params`, `build`, `target`, and `service`. Its ID is the first 12 hex digits of the SHA-256 hash of that key (see the [glossary](/docs/glossary)).

### Which Runs count

`definitions.counted` gives the complete, authoritative rule. In summary, a Run counts when it satisfies these main conditions:

- The binary exits with code 0.
- Every line of stdout validates against the events schema (`https://api.ledgermath.com/v1/schemas/events.schema.json`).
- The event stream obeys all ordering rules. For example, `started` appears once at the start without `quick: true`, and `finished` appears once at the end. Samples start at 0 without overlapping, each `observed` key appears once, and `verified` appears once.
- The stream contains exactly as many counted samples as the Run requested in `samples`.

Any Run that fails these checks is a failed Run. The API still shows it as a point with `counted: false` and lists the reasons in `failure`. Failed Runs increment `failed_runs` and stay excluded from every percentile. Because the metric comes from the samples, a broken or incomplete stream yields no figure. Version 1 accepts exit code 0 only. For example, `runs` v1 marks an `http_get` Run with exit code 4 as failed even when `requests` v1 counts it.

### The one number a Run gives: time per repetition

From `definitions.time_per_repetition`:

> Per Run: for each counted sample (warmup samples left out), sample_ended.t minus sample_started.t, divided by the sample's repetitions; the Run's number is the median of those (the mean of the two middle values when there is an even number of samples).

- Each point reports this value in nanoseconds of the Run clock as `time_per_repetition_ns`. Under `samples`, each point also lists the `ns`, `repetitions`, and `ns_per_repetition` fields for every counted sample.
- The value is null if the Run does not count. It is also null if the calculation overflows a double (which no real clock approaches), though the Run still counts.
- Method `runs` v1 ignores all warmup samples.
- For `http_get`, each sample is one request of one repetition. Its value is therefore the median total request time from `sample_started` to `sample_ended`.

### Bytes per second

From `definitions.bytes_per_second`:

> Per Run, where the benchmark observed bytes_per_repetition: bytes_per_repetition × 10^9 / the Run's time per repetition in nanoseconds.

- `bytes_per_repetition` is the first finite positive `bytes_per_repetition` value reported in an `observed` event under `values`. A stream without one yields no throughput figure.
- A point sets `bytes_per_second` to null if the Run does not count or observed no `bytes_per_repetition`. It is also null if the quotient is not finite (for example, when time per repetition is 0).
- A counted Run with a non-finite quotient still enters the `bytes_per_second` percentile calculation, even though its point shows null.
- Series and group `bytes_per_second` percentiles are null when no counted Run observed `bytes_per_repetition`. On 2026-11-26, every Series of `http_get`, `mutex`, and `syscall` had null `bytes_per_second` (`https://api.ledgermath.com/v1/series.json`).
- LedgerMath computes these percentiles directly over per-Run `bytes_per_second` values rather than inverting time percentiles.

### Percentiles across Runs

From `definitions.percentiles`:

> 5th, 50th and 95th percentiles across the counted Runs of a Series, and of each group, by linear interpolation between closest ranks (R type 7): with n values sorted, h = (n − 1) × p / 100 and the percentile is x[⌊h⌋] + (h − ⌊h⌋) × (x[⌊h⌋+1] − x[⌊h⌋]).

- Each counted Run contributes at most one value per metric. Therefore `p5`, `p50`, and `p95` measure spread across Runs rather than individual samples or requests.
- Every counted Run enters `time_per_repetition_ns`. Only counted Runs that observed `bytes_per_repetition` enter `bytes_per_second`.
- `count` reports how many Runs entered the calculation. With one Run, all three percentiles equal that Run's value.
- A Run with an infinite value (shown as null on its point) still enters the calculation and increments `count`. Any percentile landing on or interpolating toward that infinite value becomes null.
- Example with four synthetic values (10, 20, 30, 40): `p5` is 11.5 (`h = 0.15`), `p50` is 25 (`h = 1.5`), and `p95` is 38.5 (`h = 2.85`).
- Top-level `percentiles` span every entering Run in the Series across all groups. The `groups[].percentiles` field spans only Runs in that group.
- `time_per_repetition_ns` is null when zero Runs count. `bytes_per_second` is null when no counted Run observed `bytes_per_repetition`.

### Groups and split facts

From `definitions.groups`:

> Within a Series, the Runs whose split facts are all equal make one group. Groups are lettered in the order each first appears, and may interleave in time.

- `split_on` lists all split facts: the binary, the runner, the sample count, the machine image, and dump sections `cpuid`, `lscpu`, `sys_cpu`, `kernel`, `process`, and `packages`.
- `left_out` lists three boot-specific values stripped before comparison. `not_split_on` lists recorded facts that do not split groups, such as the source commit, and explains why.
- Each group reports its `facts`, `counted_runs`, `failed_runs`, and timestamps for its oldest and newest Runs (counted or failed).
- Month files include a `differed` entry for each pair of consecutive Runs. That entry lists every changed split fact and dump section, marking each section `splits`, `left out`, or `not split on`.
- Version 1 splits strictly on recorded facts. A new binary hash starts a new group, though the hash only proves bytes changed and not why performance moved. Runs that differ in an unrecorded way stay in the same group when all split facts match.

### A Series with several groups

Multiple groups are normal: on 2026-11-26, 162 of 187 Series had more than one group (`derivations.runs_v1.groups` in `https://api.ledgermath.com/v1/series.json`). Version 1 does not designate a "current" group or claim that a split fact caused a performance shift.

- Top-level Series percentiles combine every group. To quote a single hardware and software setup, pick the group whose `facts` match it. Cite its letter, `count`, and distinguishing facts.
- Compare `facts` across two groups, or inspect the `differed` entry where the group letter changes, to see what changed.
- The last entry in `newest_points` (sorted by time) gives the `group` of the newest Run. The `newest_run_started_at` field on a group reflects its latest Run (counted or failed). Because groups can interleave in time, an older group can receive new Runs later.

Example from `https://api.ledgermath.com/v1/series/b569a3338a28.json` (read 2026-11-26, live file updates as Runs arrive): `memory_read` (`path` `scalar`, `threads` `all`, build `static`, `m5.large` in `use2-az3`) has 64 counted Runs in two groups. Group A has 2 Runs from 2026-11-11, and Group B has 62 Runs through 2026-11-26. Their facts differ in `runner` and `packages`. Both the whole Series and Group B have a `bytes_per_second` `p50` of `11113430632.35203` bytes per second.

## Method `requests`, version 1

### Which Series

From `definitions.applies_to`:

> The Series, as LedgerMath defines it (not this Method), any of whose Runs' streams holds a request (a response_ended or request_failed event carrying an integer `request`); every Run of such a Series is then shown, counted or not.

Method `requests` v1 uses the exact same LedgerMath Series key as every other Method. On 2026-11-26, it derived the 25 Series of `http_get`. Method `runs` v1 derives those same Series too.

### Which Runs count

`definitions.counted` gives the full rule. In summary, a Run counts when:

- The binary exits with code 0 or 4.
- The stream passes every `runs` v1 validation check (events schema, ordering rules, and exact requested sample count).
- Every timestamp is an integer at most `2^53 − 1`.
- The stream contains at least one request (`response_ended` or `request_failed` with an integer `request`).
- Every sample, including the warmup sample, parses as one request.
- All succeeded counted requests share the exact same phase set (either all over new connections or all over reused connections).
- Every `connection_failed` outside a sample uses a `phase` and `error` matching `[a-z][a-z0-9_]*`, regardless of exit code.
- For exit code 0, zero requests, warmup requests, or kept-connection setups failed.

Any other Run fails. The API shows it with its failure reasons and excludes it from all statistics.

Because `http_get` exits 4 only after writing its complete stream, `requests` v1 accepts both 0 and 4 when all other rules pass. From `definitions.counted`:

> the Method reads nothing into a 4 that it does not read into a 0, but for the last rule here, which holds an exit 0 alone

### A request and its phases

From `definitions.request`:

> One counted sample of the stream (warmup false)

Each phase measures the difference between two event timestamps in nanoseconds of the Run clock (published under `phases`):

| Phase | Name | Interval |
|---|---|---|
| `dns` | name lookup | `name_resolved.t − sample_started.t` (new connection only) |
| `connect` | connect (TCP) | `connection_opened.t − name_resolved.t` (new connection only) |
| `tls` | TLS handshake | `connection_secured.t − connection_opened.t` (new connection only) |
| `send` | send the request | `request_sent.t − connection_secured.t` (or `request_sent.t − sample_started.t` over a reused connection) |
| `first_byte` | wait for the first byte | `first_byte.t − request_sent.t` |
| `headers` | headers | `response_headers.t − first_byte.t` |
| `body` | body | `response_ended.t − response_headers.t` |
| `total` | whole request | `sample_ended.t − sample_started.t` |

Requests over a reused connection include only `send`, `first_byte`, `headers`, `body`, and `total`. On 2026-11-26, `http_get` parameter sets used `connection` set to `new` or `reused`.

A request succeeds when its response status is 2xx and its body matches both the Fixture and the S3 checksum (`definitions.succeeded`). Method `requests` v1 times succeeded requests only.

### A Run's own statistics, and pooled ones

- **Per-Run statistics** (`phases` on a point, `definitions.per_run`): For each phase on succeeded counted requests, LedgerMath reports `count`, exact `min` and `max`, and exact percentiles (`p50` through `p99.9`, R type 7 per-mille interpolation).
- **Pooled statistics** (`definitions.pooled`): LedgerMath sums the histograms of all counted Runs. `count`, `min`, and `max` stay exact. Each percentile comes from the summed bins, with precision within `1/128` (`0.0078125`, or 0.78%) of the exact value (`histogram.precision`).
- **Where pooled data appears:** A Series file stores the full `pool` (including `[bin, count]` histograms, failures, and breakdowns) for the whole Series and for each group. Rows in `v1/series.json` and benchmark lists include only the top-level pool summary (`runs`, `requests`, `failed`, and per-phase stats) without histograms, failures, or breakdowns.
- A pooled percentile covers every succeeded request across all counted Runs together. It is not an average of per-Run percentiles.
- Even for a Series with one Run, pooled percentiles can differ from per-Run percentiles by up to `1/128`. Do not compare them more tightly than that bound.
- Any phase that never occurred in the set does not appear in `phases`.

### The fewest requests for each percentile

From `definitions.support`:

> The q-th per-mille percentile of n requests is reported only when n × (1000 − q) ≥ 1000: at least one request is expected above it.

Here `n` is the phase's own `count` (succeeded requests that recorded that phase), which can differ across phases and from `pool.requests`. Below these minimums, both per-Run and pooled percentiles are null:

| Percentile | Fewest requests |
|---|---|
| `p50` | 2 |
| `p90` | 10 |
| `p95` | 20 |
| `p99` | 100 |
| `p99.9` | 1000 |

Beside each reported percentile, `at_or_above` states how many requests rank at or above that percentile (for a 99th percentile over 200 requests, `at_or_above` is 2). On 2026-11-26, each `http_get` Run requested 200 samples, or 40 for the 16 MiB object (`https://api.ledgermath.com/v1/series.json`). Consequently, `p99.9` on a single Run was always null, and `p99` on a 40-request Run was null. Pooling enough Runs reports both once the summed request count crosses each threshold.

### Failures

- To classify a counted request, `requests` v1 first sets aside certificate events and any withheld certificate lines. A request with only a withheld certificate line can still succeed and produce timing data.
- A request fails if the binary withheld any other line (phase `record`), emitted `request_failed` (using its `phase` and `error` kind), or returned a complete non-2xx status (phase `response`, kind `status_<code>`). See `definitions.failed` for the exact rule.
- Method `requests` v1 counts failed requests by phase and kind in `failures` and never times them. `failed` reports the total count.
- `failures` appears on each point, in `through` and non-null `group_through_as_of_run`, and in Series and group pools. List rows report `failed` only.
- On a counted Run, `counted_requests` equals `succeeded` plus `failed`. In a pool, `requests` (succeeded) plus `failed` equals total counted requests.
- Warmup failures (`warmup_failure`) and kept-connection setup failures (`setups_failed`) stay separate outside those totals.
- A failed Run contributes zero requests to any statistic, so its point reports `0` for both `succeeded` and `failed`.

### Groups, through, and breakdowns

- **Groups:** Method `requests` v1 uses the exact same groups and letters as `runs` v1 (`definitions.groups`). All multi-group guidance above applies here too.
- **Through (`through`, `definitions.through`):** Each point carries cumulative pooled statistics (without histograms) for counted Runs up to that Run, ordered by start time then Run ID. It is null before the first counted Run.
- **Late Runs and `through`:** A counted Run that arrives late with an earlier start time inserts earlier in the order and shifts `through` on later points. Because late Runs can rewrite a month file (see `months` in the table of contents), save exact values if you need an immutable check.
- **Group through (`group_through_as_of_run`):** Each point also gives cumulative pooled statistics for its own group. It stays null while the Series has only one group, and while that group has zero counted Runs, even if `through` has values. Never substitute `through` for a null `group_through_as_of_run`.
- **Breakdowns (`by`, `definitions.breakdown`):** Pools include breakdowns for every request fact with 2 to 64 distinct values among succeeded requests. `facts` lists up to 64 observed values (even single-valued facts). If a fact exceeds 64 distinct values, `by` omits that fact. Its `facts` entry sets `capped: true` and replaces the list with a single total. Both `facts` and `by` use succeeded requests only, omitting values seen solely on failed requests.
- **Recorded metadata (`recorded`):** Lists the Regions and non-secret Service inputs each Run recorded. These fields hold text metadata, not measured figures.

## Method `ops`, version 1

**Which Series:** Any Series whose Runs emit an `op_histogram` event (`definitions.applies_to`, `definitions.op_histogram`). Each `op_histogram` tallies latencies for one operation, such as a disk read or network round trip.

- **Per Run, per metric (`metrics` on a point):** Reports exact `count`, `overflow`, `min_ns`, `max_ns`, and `mean_ns`. It also reports `p50_ns` to `p99_9_ns` from the Run histogram within 0.78%. Percentiles below the `requests` v1 support threshold are null.
- **Pooled (`pool.metrics` in the Series file):** Sums the histograms of all counted Runs, derives the same figures from the sum, and publishes the summed bins. List rows include at most 8 metrics without histograms.
- **Counted Runs:** `definitions.counted` governs which Runs count. Among other checks, the binary must exit 0, or exit 4 after timing at least one operation.

## Method `requests`, version 2

**Which Series:** Any Series whose requests end in `http_op_ended` or `http_op_failed` (on 2026-12-02, `http_head` and `http_put`). Version 1 continues deriving Series ending in `response_ended`. A Series carries `requests_v1` or `requests_v2`, never both.

Version 2 shares the phases, histograms, support rules, and percentiles of version 1 with four differences:

- Responses without a body (such as `HEAD`) have no `body` phase.
- A request succeeds when its response is complete and 2xx, so a conditional write returning 412 fails in phase `response` with kind `status_412`.
- `statuses` counts complete responses by HTTP status code, and `bytes_sent` totals bytes sent by succeeded requests.
- `targets` counts distinct request targets within a Run.

## Method `probes`, version 1

**Which Series:** Any Series whose Runs emit an `ec2_probe` event carrying a string `status` (`definitions.applies_to`). On the current schedule, this covers `ec2_launch_probe` across all 25 measured Spot `(instance_type, zone)` configurations (19 in `us-east-2` and 6 in remote Regions).

- **Counted Runs (`definitions.counted`):** A Run counts when it exits 0 or 4, passes stream validation, and emits one valid `ec2_probe` event per requested sample. Exit code 4 counts when a call or launch fails (such as a capacity error) while every counted sample records its `ec2_probe` event. Warmup samples do not count.
- **Outcome counts (`counts`):** Reports `total`, `ok`, `capacity_error`, `timeout`, and `error` (which includes `ended_before_running` and `interrupted`), plus `offering_available_true` and `offering_available_false`.
- **Spot price (`spot_price`):** Summarizes `spot_price_usd` (USD per hour) from `ok` events. Reports `count`, `latest_usd`, `min_usd`, `p50_usd` (R type 7), and `max_usd`, plus `runs` and `latest_at` in pools. Returns null when no Spot price appears.
- **Launch latency (`launch_latency`):** Summarizes `launch_to_running_ns` (nanoseconds) from `ok` events. Reports `count`, `min_ns`, `p50_ns`, `p95_ns`, and `max_ns`, plus `runs` in pools. Returns null when no launch latency appears.
- **Groups:** Uses the exact same split-fact groups and letters as `runs` v1.

## Method `economics`, version 1

**Which Series:** Every `runs` v1 Series, priced from the medians of its newest group (`basis`) and the daily price files (`definitions.prices`).

- `ratios.usd_per_hour` gives the On-Demand hourly rate of the instance type in its Region. `total_usd_per_hour` adds the hourly rate of any measured EBS volume (root or attached) to cover both instance and storage. Instance store storage comes with the instance rate, so instance-store and non-disk benchmarks cost the instance rate alone.
- `volume` records the EBS volume type, size, IOPS, and throughput from the dumps of counted Runs in the newest group. Its `source` is `ec2_volumes` (from the EC2 API) when every counted Run has it, or `provision` (the spec prepared by the box).
- Every counted Run in the newest group must agree on the complete volume spec. If any Run omits it or two Runs disagree, `volume` is null and volume-dependent totals and ratios become uncovered with a `reason`, while `ratios.usd_per_hour` stays covered.
- Benchmark-specific cost ratios follow and are null when inapplicable: `usd_per_gb_s`, `usd_per_tb_transferred`, `usd_per_10k_iops`, `compute_usd_per_1m_ops`, `usd_per_1m_ops`, and `transfer_usd_per_gb`.
- Every figure reports either `covered` (with `value`, `unit`, `formula`, and `citations` naming price file, SKU, rate code, USD price, unit, and rule) or an uncovered `reason`. LedgerMath never guesses missing prices.

## Method `findings`, version 1

**Inputs:** `runs` v1 figures and `economics` v1 prices.

Method `findings` v1 emits four deterministic finding kinds using published `thresholds`:

- `code_or_kernel_shift`: The median shifted when the binary or kernel changed.
- `cloud_drift`: Within a single group with unchanged recorded facts, the newest Runs drifted away.
- `multimodal_levels`: Runs within one group cluster at distinct levels with no recorded difference.
- `best_value`: The lowest-cost instance type per unit of work across Series sharing a benchmark, `params`, `build`, and Service.

Each finding includes an `id`, `severity` (`high`, `medium`, or `info`), `summary`, and source metrics, ordered by `definitions.order`. Each Series file lists its findings under `derivations.findings_v1`, and `v1/findings.json` publishes the ranked list up to its byte budget (reporting any omitted entries in `left_out`). When `findings` v2 is present, `v1/index.json` links `v1/findings.json` under `findings.v1_url`.

## Method `findings`, version 2

**Inputs:** `runs` v1 figures (with timestamps) and `economics` v1 prices.

Method `findings` v2 emits six deterministic, dated full-timeline finding kinds. Every finding carries UTC `started_at` and `ended_at` timestamps from its underlying Runs, allowing exact overlap filtering against sliding windows.

- `code_or_kernel_shift`: Median shifted across a binary or kernel change between groups, dated to the after group's counted Runs.
- `cloud_step`: Permanent contiguous mid-group step-change with unchanged split facts that stays detected as newer Runs arrive, dated to the post-step regime's counted Runs.
- `cloud_drift`: Recent tail or newest Run moved away from baseline inside a group not explained by `cloud_step` or interleaved `multimodal_levels`, dated to the tail Runs.
- `transient_spike`: Isolated anomalous burst of 1 to 8 Runs inside a group that later recovered to normal baseline, dated to the burst's first and last Runs.
- `multimodal_levels`: Two or three truly interleaved performance levels inside one group with no recorded difference, dated to the group's counted Runs.
- `best_value`: Lowest-cost instance type per unit of work across comparable Series, dated across the compared Series' newest Runs.

Each finding includes `id`, `kind`, `severity` (`high`, `medium`, or `info`), `started_at`, `ended_at`, `summary`, and kind-specific metrics, ordered by `definitions.order`. Each Series file lists its findings under `derivations.findings_v2.findings`, and `v1/findings-v2.json` publishes the ranked list up to its byte budget (reporting any omitted entries in `left_out`, linked as `findings.url` in `v1/index.json`).

## Sliding windows (Layout 4)

Layout 4 adds four fixed sliding windows (`1d`, `7d`, `30d`, and `365d`) anchored to `generated_at` (defaulting to `newest_run_started_at`). A Run belongs to a window when its start timestamp falls between `generated_at` minus the window length and `generated_at`, inclusive.

- **Per-window catalogs:** Four compact catalog files (`v1/windows/1d.json`, `v1/windows/7d.json`, `v1/windows/30d.json`, and `v1/windows/365d.json`) list per-Method summaries for every Series in each window without histograms or `by_group` breakdowns. Each catalog row also summarizes overlapping `findings_v2` entries as counts by kind and severity. The table of contents (`v1/index.json`) links each file under `windows` with its `url`, `sha256`, and `bytes`.
- **Series-file stratification:** Each Series file includes `windows.1d`, `windows.7d`, `windows.30d`, and `windows.365d` under its six measurement and pricing derivations (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, and `economics_v1`), each with `groups` and a per-group `by_group` breakdown. Method `findings` v2 does not carry `windows` or `by_group` on a Series file. Instead, each finding in `derivations.findings_v2.findings` carries `started_at` and `ended_at` for direct window overlap filtering.
- **Month file stability:** Layout 4 changed Series files and added window catalogs without changing month file bytes (`v1/series/<id>/<yyyy-mm>.json`).

## Versions

- Each Method uses a `<name>_v<version>` key: `runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, and `findings_v2`. From `versioning` in `https://api.ledgermath.com/v1/index.json`:

> A new Method, or a new version of one, is a new key beside the old ones.

- That same versioning contract guarantees that once a field exists in a v1 file, it keeps its name, type, and meaning.
- `requests` is a separate Method, not version 2 of `runs`. Method `runs` v1 still publishes one summary number per Run for request Series.
- Stream Methods (`runs`, `requests`, `ops`, `probes`) depend strictly on Run files and their linked blobs. Identical Runs always produce identical numbers.
- `economics` v1 also reads daily price files, and `best_value` in `findings` v1 and `findings` v2 reads `economics` v1. A newer price file can change a cost ratio or the best-value instance even when Runs stay unchanged.
- Any figure can update when a Series gains a new Run. Record `newest_run_started_at` from the Series file as the moment you read the figure.

## What a quotation names

Include these details whenever you cite a LedgerMath figure:

- The Series ID and Method key (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, or `findings_v2`).
- The field path of the figure, such as `percentiles.bytes_per_second.p50`, `pool.phases.total.p99`, or `windows.7d.percentiles.time_per_repetition_ns.p50`.
- The group letter (and window key, if quoting a sliding window), when citing a specific group or window.
- The backing count: `count` for a `runs` v1 percentile, phase `count` and `pool.runs` for a pooled `requests` v1 or `requests` v2 percentile, or phase `count` and Run ID for a single Run.
- The unit: nanoseconds of the Run clock for durations, bytes per second for throughput, or USD per hour for Spot and On-Demand rates.
- The moment: `newest_run_started_at` from the Series file when you read the figure.
- For `economics` v1 figures or `best_value` findings, also cite `price_file`, `sku`, and `rate_code` from `citations`, because the timestamp alone does not pin prices.
