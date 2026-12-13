# Glossary

Definitions of every term in the LedgerMath data API, written to match the built system and showing where each term appears.

When published API text defines a term, this glossary matches that text and cites its location. The published API text is always the authority. Field names appear in `code`. Relative file paths such as `v1/series.json` or `runs/<yyyy>/<mm>/<dd>/<id>.json` resolve against `https://api.ledgermath.com/`.

## at_or_above

The number of requests ranked at or above a percentile reported by Method `requests` v1. Given `n` sorted request times ranked from 0, the `q`-th per-mille percentile (`q = 990` for p99) sits at rank `h = (n − 1) × q / 1000`. That leaves `n − ⌈h⌉` requests at or above it, counting ties by rank (`definitions.support`). Unreported percentiles omit `at_or_above`. Found in: every phase's statistics in [Series files](/docs/api/series) and [month files](/docs/api/series-month).

## Availability Zone ID

The AWS identifier for an Availability Zone, such as `use2-az1`, `use2-az2`, or `use2-az3`, read from the instance metadata service (IMDS). It is part of every Series key (`target.availability_zone_id`), keeping different AZs in the same Region as separate Series. Primary targets run in `us-east-2c`, while multi-AZ probe targets (`az_targets`) run in `us-east-2a` and `us-east-2b`. Runs also record the zone name in `provider.availability_zone`. Found in: every Series identity and [Machines](/docs/machines).

## benchmark

A lowercase-named program that LedgerMath builds and executes on a target box, such as `memory_read` or `http_get`. Each Run records its benchmark name in `benchmark`, and each benchmark has its own documentation page (for example, [memory_read](/docs/benchmarks/memory_read)). All Series appear in `v1/series.json`, while a benchmark list (`v1/benchmarks/<benchmark>.json`) may omit some Series and report how many in `left_out`. Found in: every Series identity and [benchmark lists](/docs/api/benchmark-list).

## benchmark's list

The file `v1/benchmarks/<benchmark>.json`, containing one benchmark's rows from the complete Series list (byte-for-byte identical within the same API update). Build its URL from `benchmarks.benchmark_file_url_template` in the table of contents by replacing `{benchmark}` with the benchmark name. A benchmark list may omit rows and report the omitted count in `left_out`. Benchmarks whose names do not match `^[a-z][a-z0-9_]{0,63}$` have no benchmark list. Use `v1/series.json` for the complete list. Found in: [benchmark list](/docs/api/benchmark-list) and `benchmarks.about` in the table of contents.

## blob

Immutable bytes stored once and addressed by their SHA-256 digest, formatted as `sha256:<hex>`. Each Run references its binary, source archive, runner, resolved compiler flags, stdout, stderr, and dumps as blobs. Every blob lives at `blobs/sha256/<hex>` (matching `evidence.blob_url_template` in the table of contents). Found in: [Run files](/docs/api/run).

## boot

A single fresh launch of an EC2 instance for one instance type. The box compiles the scheduled benchmarks, runs every execution scheduled for that instance type, and then shuts down to terminate the instance. Normal executions produce a Run record. At shutdown, the box writes one boot summary, though an interrupted boot can leave Runs without a boot summary. Every Run from the same boot shares the kernel boot ID in `boot`. Found in: `boot` and `boot_summary` on every point, and `boots` in Series files and rows.

## boot summary

The JSON file a box writes at shutdown under `boots/<yyyy>/<mm>/<dd>/<boot>.json`, dated by UTC boot start. It records the instance, source commit, and runner with five outcome fields:

- `runs`: Runs produced during the boot.
- `not_run`: Executions skipped because of a stop signal or missing Service inputs, with reasons.
- `build_failures`: Failed builds and binaries that could not start.
- `left_out`: Schedule entries targeting other instance types.
- `error`: Top-level error when the runner halted early.

A boot summary can be incomplete. A failed build creates one entry rather than one per execution, and a fatal error lists only earlier steps. Absence from a boot summary proves nothing. Each point links to its summary via `boot_summary` (null if unavailable). Found in: [month files](/docs/api/series-month) and `recent_rounds` in the [table of contents](/docs/api/table-of-contents).

## breakdown

In Method `requests` v1, pooled latency statistics split by each value of a request fact (`by`). LedgerMath generates a breakdown for every fact with 2 to 64 distinct values among succeeded requests in the pool. Facts with more than 64 distinct values omit `by` and set `capped: true` in `facts`. Breakdowns exclude failed requests. Found in: each pool in [Series files](/docs/api/series).

## build

A named build configuration for a benchmark, such as `static` or `dynamic` (`build` on a Series, `binary.build` on a Run). Each boot compiles the benchmark from source once per build and stores the resulting executable as a blob (`binary.blob`). Because `build` is part of the Series key, two builds of one benchmark form two distinct Series. Found in: every Series identity.

## bytes per second

The throughput metric in Method `runs` v1 (`definitions.bytes_per_second`):

> Per Run, where the benchmark observed bytes_per_repetition: bytes_per_repetition × 10^9 / the Run's time per repetition in nanoseconds.

A point sets `bytes_per_second` to null if the Run does not count, if the benchmark observed no `bytes_per_repetition`, or if the quotient is not finite. Found in: `bytes_per_second` on points and percentiles, and [Methods](/docs/methods).

## counted Run

A Run that a Method includes in its aggregate statistics. Each Method publishes its exact acceptance rule in `definitions.counted`. In outline, `runs` v1 requires exit code 0, a valid event stream obeying ordering rules, and the exact requested sample count. Methods `requests` v1, `requests` v2, `ops` v1, and `probes` v1 also accept exit code 4 when their stream rules pass. A Run can count under one Method and fail under another. Found in: `counted` on every point, `counted_runs`, and [Methods](/docs/methods).

## Derivation

All statistics that one Method computes from the Runs of one Series. A Derivation names the Method and its version, and cites every source Run by ID, path, and SHA-256. Each Series stores its Derivations under `derivations.<method name>_v<version>`. List rows summarize each Derivation, Series files hold full summaries, and month files hold per-Run points and `differed` entries. Found in: [Series files](/docs/api/series).

## differed

An entry in Method `runs` v1 comparing two consecutive Runs of a Series (`definitions.differed`). It lists every split fact and before-dump section whose hash changed. It labels each changed section `splits`, `left out` (changes limited to ignored boot fields), or `not split on`, and lists changed top-level keys for parsed sections. Month files store each entry in the month of the later Run. Found in: [month files](/docs/api/series-month).

## dump

A snapshot of the machine environment captured immediately before launching a benchmark binary (before-dump) and immediately after it exits (after-dump). Each dump is an index blob mapping section names to blob hashes (`environment.before` and `environment.after`). Found in: [Run files](/docs/api/run).

## dump section

One component of an environment dump stored as its own blob. Examples include `cpuid` (raw CPUID leaves per CPU), `sys_cpu` (topology, caches, vulnerabilities, microcode, `cpufreq`, `cpuidle`), `kernel`, `packages` (all installed packages and versions), and `memory`. Method `runs` v1 lists sections that split groups in `split_on` and explains ignored sections in `not_split_on`. Found in: group `facts` and `sections` in [Series files](/docs/api/series).

## event

A single JSON line from a Run's stdout containing an event name (`event`) and timestamp (`t`, whole nanoseconds on the Run clock). Six events are universal: `started`, `observed`, `sample_started`, `sample_ended`, `verified`, and `finished`. Benchmarks may add custom events, such as `request_sent` in `http_get`. The events schema validates individual lines, while separate rules validate stream ordering. Found in: the [events schema](/docs/api/events) at `v1/schemas/events.schema.json`.

## evidence

The immutable source artifacts backing published numbers, linked by URL rather than duplicated. Evidence includes Run files (`runs/…`), boot summaries (`boots/…`), and blobs (`blobs/sha256/…`). Each point links directly to its Run file in `evidence`. Found in: `evidence` in the [table of contents](/docs/api/table-of-contents) and on every point.

## exit code

How a benchmark binary terminated, recorded in `exit` on a Run file. It stores either `code` or terminating `signal`, plus `timeout_seconds` if the runner killed the process for timing out. Exit code 0 indicates normal completion. Nonzero codes follow benchmark-specific conventions and do not necessarily mean an incomplete stream. Method `runs` v1 counts exit code 0 only, while `requests` v1, `requests` v2, `ops` v1, and `probes` v1 accept 0 and 4. Found in: [Run files](/docs/api/run) and `exit_code` on request, ops, and probe points.

## failed request

In Method `requests` v1, a counted request that did not succeed (`definitions.failed`). LedgerMath first ignores certificate events and withheld certificate lines. A request then fails if the binary withheld any other line (phase `record`), logged `request_failed`, or received a complete non-2xx status (phase `response`). Failed requests appear in `failures` by phase and kind and never enter timing statistics. Found in: [Methods](/docs/methods).

## failed Run

A Run that a Method excludes from its statistics. The API still publishes a point for it with `counted: false` and a `failure` summary. That summary lists up to 10 reasons (each truncated to 500 characters), joined by `"; "`, plus the remaining count. Failed Runs increment `failed_runs` and stay excluded from all percentiles. Found in: [month files](/docs/api/series-month).

## finding

A deterministic signal emitted by Method `findings` v1 (`v1/findings.json`) or Method `findings` v2 (`v1/findings-v2.json`). Findings include `code_or_kernel_shift`, `cloud_drift`, `multimodal_levels`, and `best_value` in both versions, plus `cloud_step` and `transient_spike` in version 2. Every `findings` v2 item carries UTC `started_at` and `ended_at` timestamps from its underlying Runs for sliding-window overlap filtering. Found in: `v1/findings-v2.json`, `v1/findings.json`, `findings` in the [table of contents](/docs/api/table-of-contents), and `derivations.findings_v2` in [Series files](/docs/api/series).

## Fixture

Pre-populated data written in a deterministic pattern so a benchmark can verify what it reads. Examples include disk benchmark files created at boot and S3 objects fetched by `http_get`. Found in: `definitions.succeeded` in Method `requests` v1 ("its body matched the Fixture").

## group

Within a Series, the subset of Runs sharing identical split facts (`definitions.groups`). LedgerMath letters groups A, B, C, and so on in order of first appearance, and groups may interleave over time. All Series-level Methods (`runs` v1, `requests` v1, `requests` v2, `ops` v1, and `probes` v1) compute Series-wide and per-group figures using identical group letters. Layout 4 also stratifies each sliding window by group under `by_group`. Found in: `groups` and `windows.<window>.by_group` in [Series files](/docs/api/series) and `group` on every point.

## histogram

The fixed-bin latency tally that Method `requests` v1 records for each phase so histograms sum cleanly across Runs. Below 128 ns, each nanosecond gets its own bin. From 128 ns upward, each doubling splits into 64 bins. Pooled percentiles read from summed bins stay within `1/128` (0.78%) of the exact percentile. Bin definitions live at `methods.requests_v1.histogram` in `v1/series.json`. Found in: `histogram` (`[bin, count]` pairs) in every pooled phase of a Series file.

## image

The AWS Machine Image ID that the box booted, recorded in `provider.image_id` (such as `ami-03499a87bbb39a09a`). Method `runs` v1 treats `image` as a split fact. Found in: `image` in group `facts` and [Machines](/docs/machines).

## instance store

The local NVMe disk attached directly to an EC2 instance (selected by `params.disk` equal to `instance_store`), rather than an EBS volume. The runner uses it only when it detects one empty `Amazon EC2 NVMe Instance Storage` device matching the EC2 catalog count. It formats that disk with XFS, mounts it at `/mnt/lm/instance-store`, writes read Fixtures there, and lets write benchmarks create test files there. Five scheduled targets run instance-store parameter sets: `i4i.2xlarge`, `i4g.2xlarge`, `i7i.4xlarge`, `i8g.4xlarge`, and `m6id.2xlarge`. Found in: `params.disk` on [disk_read_random](/docs/benchmarks/disk_read_random), [disk_read_sequential](/docs/benchmarks/disk_read_sequential), [disk_read_io_uring](/docs/benchmarks/disk_read_io_uring), [disk_read_latency](/docs/benchmarks/disk_read_latency), [disk_write](/docs/benchmarks/disk_write), [disk_write_io_uring](/docs/benchmarks/disk_write_io_uring), and [disk_write_latency](/docs/benchmarks/disk_write_latency), plus dump sections `provision` and `devices`.

## instance type

The AWS EC2 instance type on which a Run executed, such as `m5.large`. It forms part of the Series key in `target.instance_type`. Found in: every Series identity and [Machines](/docs/machines).

## kept connection

See [reused connection](#reused-connection).

## layout

An integer in `v1/index.json` (`layout`, currently `4` since 2026-12-08) that increments whenever the API file format changes. Layout 4 added per-window catalogs (`v1/windows/{1d,7d,30d,365d}.json`), sliding-window `windows` and `by_group` stratification in Series files, and `v1/findings-v2.json` without changing month file bytes. Within a single layout, month files change only for the four causes listed under `months` in the table of contents. Found in: the [table of contents](/docs/api/table-of-contents).

## left out

In Method `runs` v1, volatile fields stripped from a dump section before hashing and comparing it across Runs. These include hypervisor leaf `0x40000010` in `cpuid`, `BogoMIPS` in `lscpu`, and `$ uname -a` in `kernel` (published with explanations at `methods.runs_v1.left_out`). Found in: `differed` (`"effect": "left out"`).

## list of every Series

The file `v1/series.json`, which contains one summary row per Series (identity, Derivation summaries, and Series file URL) plus full Method definitions under `methods`. Found in: [series list](/docs/api/series-list).

## Method

A versioned procedure that turns Runs into published figures. Eight Methods run in the pipeline, each publishing its own definitions under `methods.<name>_v<version>` in `v1/series.json`:

- `runs_v1`: Per-Run latency and throughput percentiles across every Series (named `series` until 2026-11-30).
- `requests_v1`: Per-phase HTTP request latencies for streams ending in `response_ended` (`http_get`).
- `requests_v2`: Per-phase HTTP operation latencies for streams ending in `http_op_ended` (`http_head` and `http_put`).
- `ops_v1`: Per-operation latency distributions from `op_histogram` events.
- `probes_v1`: EC2 Spot price, offering availability, and launch-latency summaries from `ec2_probe` events (`ec2_launch_probe`).
- `economics_v1`: Unit economics and AWS price citations for every `runs` v1 Series.
- `findings_v1`: Four deterministic anomaly and best-value finding kinds (`v1/findings.json`).
- `findings_v2`: Six dated full-timeline finding kinds including `cloud_step` and `transient_spike` (`v1/findings-v2.json`).

LedgerMath defines Series keys globally (see [Series](#series)). Found in: [Methods](/docs/methods) and `methods` in `v1/series.json`.

## month file

The file `v1/series/<id>/<yyyy-mm>.json`, storing every point for Runs of that Series starting in that UTC month along with `differed` entries from `runs` v1. Each Series file lists its month files with URL, SHA-256, and byte size. Found in: [month file](/docs/api/series-month).

## new connection

In `http_get`, a request executed with `connection` set to `new`. The client performs DNS lookup, TCP connect, and TLS handshake inside the timed sample, producing `dns`, `connect`, and `tls` phases on succeeded requests. See [reused connection](#reused-connection). Found in: [http_get](/docs/benchmarks/http_get) and [Methods](/docs/methods).

## observed

A universal event where a benchmark reports measured properties under `values`, emitting each key at most once per stream. For example, benchmarks emit `bytes_per_repetition`, which Method `runs` v1 uses to calculate `bytes_per_second`. Found in: the [events schema](/docs/api/events) and `bytes_per_repetition` on `runs` v1 points.

## parameter set

The input parameters passed to one benchmark execution, taken from an entry in the LedgerMath schedule. The runner passes each parameter as an `LM_PARAM_<KEY>` environment variable, and the Run records them in `params`. Because `params` belongs to the Series key, one parameter set yields a distinct Series per build, instance type, and Availability Zone ID. Found in: `params` in every Series identity.

## params

The JSON object of parameter names and values recorded on a Run or Series. See [parameter set](#parameter-set).

## percentile

A summary rank across Runs or requests:

- **Method `runs` v1:** Reports `p5`, `p50`, and `p95` across counted Runs of a Series or group using R type 7 linear interpolation. Because each Run contributes at most one value, these measure variation across Runs rather than samples. `time_per_repetition_ns` spans all counted Runs, while `bytes_per_second` spans counted Runs that observed `bytes_per_repetition`.
- **Method `requests` v1:** Reports `p50`, `p90`, `p95`, `p99`, and `p99.9` of phase latencies across succeeded requests (per Run and pooled).

Found in: [Methods](/docs/methods).

## phase

In Method `requests` v1, an interval between two events within one request, measured in nanoseconds of the Run clock. The eight phases are `dns`, `connect`, `tls`, `send`, `first_byte`, `headers`, `body`, and `total` (defined at `methods.requests_v1.phases`). Found in: [Methods](/docs/methods).

## point

A Method's per-Run record within a Series. Each point holds the Run ID, start timestamp, boot ID, group letter, `counted` flag and failure reason, derived figures, Run file SHA-256, and evidence URLs. Month files hold all points for that month, while each Series file repeats up to the newest 12 points in `newest_points`. Found in: [month files](/docs/api/series-month).

## pool

In Method `requests` v1, the combined succeeded requests across a set of counted Runs (`definitions.pooled`). LedgerMath sums the Run histograms, keeps `count`, `min`, and `max` exact, and reads percentiles from the summed histogram. Found in: `pool` on Series and groups in [Series files](/docs/api/series), and summarized (without histograms, failures, or breakdowns) in [series list](/docs/api/series-list) rows.

## price file

A weekly snapshot of AWS public On-Demand prices selected by LedgerMath rules, preserving AWS records verbatim. Under rule set version 3, each file captures primary-Region (`us-east-2`) compute, EBS, S3, and transfer prices. It also captures Linux On-Demand EC2 hourly prices across all six remote Regions in `measured.remote_regions`. LedgerMath writes at most one file per UTC day (named by fetch start date), never edits it, and serves it at `v1/prices/<yyyy-mm-dd>.json`. Found in: [Prices](/docs/prices) and `prices` in the [table of contents](/docs/api/table-of-contents).

## provider

The cloud provider metadata recorded in `provider` on a Run file. If the box could not read its instance ID from IMDS, `provider` contains only `{"name": "unknown"}`. Otherwise `name` is `"aws"`, alongside `instance_type`, `region`, `availability_zone`, `availability_zone_id`, `image_id`, and `instance_id` (each null if unreadable). Found in: [Run files](/docs/api/run).

## Region

The AWS Region where a box ran, recorded in `provider.region` (for example, `us-east-2`). LedgerMath runs primary targets in `us-east-2c` (`use2-az3`), multi-AZ probe targets (`az_targets`) in `us-east-2a` (`use2-az1`) and `us-east-2b` (`use2-az2`), and remote targets in six other Regions (`us-east-1`, `us-west-2`, `eu-west-1`, `eu-central-1`, `ap-northeast-1`, and `ap-southeast-1`, listed on [Machines](/docs/machines)). On a Series key, `target.availability_zone_id` identifies the source Region and AZ. Found in: `recorded.regions` in Method `requests` v1, and `measured.region` and `measured.remote_regions` in [price files](/docs/prices).

## repetition

One iteration of the measured operation inside a sample. Each `sample_started` event reports `repetitions` (at least 1), and Method `runs` v1 divides sample duration by `repetitions`. In `http_get`, each sample is one request with `repetitions` equal to 1. Found in: `samples` on `runs` v1 points.

## request

In Method `requests` v1, one counted sample (`warmup` false) spanning every event from `sample_started` through `sample_ended` (`definitions.request`). Found in: [Methods](/docs/methods).

## request fact

Metadata that each request records about itself or its connection: `address_block`, `cipher`, `tls_version`, `tls_group`, `method`, `target`, and `signing` (defined at `methods.requests_v1.request_facts`). Found in: `facts` and `by` on each pool in a Series file. Both fields include succeeded requests only and omit values seen only on failed requests.

## reused connection

In `http_get`, a connection opened and secured outside any timed sample and reused across subsequent requests (`connection` set to `reused`). The API also refers to this as a kept connection. Reused-connection requests omit `dns`, `connect`, and `tls` phases, and failed setups appear separately in `setups_failed`. Found in: [Methods](/docs/methods).

## root volume

In disk benchmarks, the instance's boot EBS volume holding the root filesystem (selected by `params.disk` equal to `root_volume`). Disk read benchmarks read a Fixture created at boot under `/var/tmp/ledgermath/disk`, and disk write benchmarks write test files there. Check each benchmark page to see what a figure measures. Dump section `ec2_volumes` records the volume type, size, provisioned IOPS, and throughput when available. The schedule runs `root_volume` sets on every instance type. Found in: `params.disk` on [disk_read_random](/docs/benchmarks/disk_read_random), [disk_read_sequential](/docs/benchmarks/disk_read_sequential), [disk_read_io_uring](/docs/benchmarks/disk_read_io_uring), [disk_read_latency](/docs/benchmarks/disk_read_latency), [disk_write](/docs/benchmarks/disk_write), [disk_write_io_uring](/docs/benchmarks/disk_write_io_uring), and [disk_write_latency](/docs/benchmarks/disk_write_latency).

## round

From `recent_rounds.about` in `v1/index.json` (which lists the newest 8 rounds):

> A round is the boots that belong together in time, worked out from the boot summaries alone, so the same boot summaries always give the same rounds: the boots in order of their start, a boot starting a new round when it started more than 40 minutes after the boot before it.

Found in: `recent_rounds` in the [table of contents](/docs/api/table-of-contents).

## Run

A single execution of one benchmark binary with one parameter set on one machine. LedgerMath saves every Run whether it succeeded or failed. Each Run file records its parameters, provider metadata, and content hashes for the binary, before/after environment dumps, and stdout event stream. A Run contains raw facts without judgment: each Method decides independently whether it counts. Run files live at `runs/<yyyy>/<mm>/<dd>/<id>.json` (UTC start date, UUIDv7 ID). Found in: [Run file](/docs/api/run) and `evidence` on every point.

## Run's clock

The monotonic clock named in `clock` on the `started` event of a Run. Every event timestamp `t` counts whole nanoseconds on this clock. From `figures` in the table of contents:

> A duration is in nanoseconds of the Run's clock unless its field's name says otherwise

Found in: every duration across the API.

## runner

The program on the EC2 box that compiles benchmarks, runs executions, collects environment dumps, and writes Run files and boot summaries. Each Run pins its `runner` using a blob listing every runner file and its SHA-256. Method `runs` v1 treats `runner` as a split fact. Found in: `runner` in group `facts`.

## sample

One timed interval between matching `sample_started` and `sample_ended` events of the same index. Its duration equals `sample_ended.t − sample_started.t`. Each Run requests a target sample count via `samples` (passed as `LM_SAMPLES`), excluding warmup samples. Found in: `samples` on `runs` v1 points.

## Series

All Runs sharing the same five-part key: `benchmark`, `params`, `build`, `target`, and `service`, read solely from each Run file. LedgerMath defines Series globally (`series.definition` in `v1/index.json` and `definition` in `v1/series.json`), and no Method redefines it.

- `target` records `provider`, plus `instance_type` and `availability_zone_id` for `aws` (null if unreadable), or `provider` alone for other clouds.
- `service` records the Service name or null, excluding Service inputs like endpoints.
- The Series ID is the first 12 lowercase hex digits of the SHA-256 hash of the canonical UTF-8 JSON key. Keys sort recursively with zero whitespace, formatted with `JSON.stringify`.

For example, Series `de1c23bb672d` hashes `{"benchmark":"compressed_memory_read","build":"static","params":{"bits":8,"blocks":1000000},"service":null,"target":{"availability_zone_id":"use2-az3","instance_type":"c6i.8xlarge","provider":"aws"}}`. Found in: [Series file](/docs/api/series) and [series list](/docs/api/series-list).

## Series file

The file `v1/series/<id>.json`, holding one Series identity, every deriving Method's summaries and definitions, and its month file list. It also includes sliding-window × group breakdowns (`windows.{1d,7d,30d,365d}` with `by_group`) and points for its newest Runs. Build its URL from `series.series_file_url_template` in the table of contents by replacing `{id}` with the Series ID. Found in: [Series file](/docs/api/series).

## Service

An external managed service or peer measured by a benchmark. The schedule names each Service, and each Run records it in `service` with its non-secret inputs and secret input names (never secret values). Currently scheduled Services include:

- `s3_fixtures` (primary private S3 Fixture bucket in `us-east-2`) and six remote-Region Fixture buckets (`s3_fixtures_us_east_1`, `s3_fixtures_us_west_2`, `s3_fixtures_eu_west_1`, `s3_fixtures_eu_central_1`, `s3_fixtures_ap_northeast_1`, and `s3_fixtures_ap_southeast_1`).
- `s3_scratch` (for `http_put`) and `s3_express` (S3 Express One Zone directory bucket in `us-east-2b`).
- `net_peer_same_az` and `net_peer_cross_az` (EC2 peer machines for `net_rtt` and `net_throughput`).
- `ec2_api` (EC2 API in `us-east-2`) and six remote-Region EC2 API services (`ec2_api_us_east_1`, `ec2_api_us_west_2`, `ec2_api_eu_west_1`, `ec2_api_eu_central_1`, `ec2_api_ap_northeast_1`, and `ec2_api_ap_southeast_1`) for `ec2_launch_probe`.

Only the Service name enters the Series key (`service`), so recreating a Service keeps the same Series ID. Found in: every Series identity and `recorded.services` in Method `requests` v1.

## sliding window

One of four fixed lookback intervals (`1d`, `7d`, `30d`, and `365d`) added in Layout 4 and anchored to `generated_at`. A Run belongs to a window when its start time falls between `generated_at` minus the window length and `generated_at`, inclusive. Compact per-window catalogs live at `v1/windows/<window>.json`, while each Series file holds full `windows.{1d,7d,30d,365d}` and per-group `by_group` breakdowns. Found in: `windows` in the [table of contents](/docs/api/table-of-contents) and [Series files](/docs/api/series).

## Spot probe

A scheduled `ec2_launch_probe` execution in `spot_price` mode that queries live EC2 Spot prices and instance type offering availability via `ec2_api` or `ec2_api_<region>`. LedgerMath probes all 25 measured `(instance_type, zone)` configurations (19 in `us-east-2` and 6 in remote Regions). Method `probes` v1 (`derivations.probes_v1`) aggregates probe counts, Spot prices, and launch latencies. Found in: [ec2_launch_probe](/docs/benchmarks/ec2_launch_probe) and [Methods](/docs/methods).

## split fact

A recorded fact that Method `runs` v1 compares across Runs to assign groups (`methods.runs_v1.split_on`). Split facts include the binary, runner, sample count, image, and dump sections `cpuid`, `lscpu`, `sys_cpu`, `kernel`, `process`, and `packages`. Sections with stripped fields (`cpuid`, `lscpu`, `kernel`) use `canonical-json-sha256:<hex>`, while all other blobs use `sha256:<hex>`. A missing section or image ID produces null. Found in: group `facts`.

## stream

The ordered sequence of event lines stored in a Run's stdout blob. Found in: the [events schema](/docs/api/events).

## succeeded request

In Method `requests` v1 (`definitions.succeeded`):

> A request whose response status (response_headers.status) is 2xx and whose body matched the Fixture and S3's checksum

Method `requests` v1 times succeeded requests only. Found in: [Methods](/docs/methods).

## support rule

The minimum request count required before Method `requests` v1 reports a percentile (`definitions.support`). It publishes the `q`-th per-mille percentile only when `n × (1000 − q) ≥ 1000`, where `n` is the phase `count` of succeeded requests. That requires 2 requests for `p50`, 10 for `p90`, 20 for `p95`, 100 for `p99`, and 1000 for `p99.9`. Unsupported percentiles are null. Found in: `methods.requests_v1.percentiles` in `v1/series.json`.

## table of contents

The entry-point file `v1/index.json`. It links to Series lists, benchmark lists, sliding-window catalogs (`windows`, pointing to `v1/windows/{1d,7d,30d,365d}.json`), ranked findings (`findings`, pointing to `v1/findings-v2.json`), price files, JSON schemas, and evidence templates. It also publishes the API layout number, versioning, figures, and months contracts. Found in: [table of contents](/docs/api/table-of-contents).

## through

Cumulative pooled figures (without histograms) on each `requests` v1 point covering all counted Runs up to that Run, ordered by start time then Run ID (`definitions.through`). It is null before the first counted Run. Beside it, `group_through_as_of_run` gives cumulative figures for that Run's group alone. It stays null while the Series has only one group or while that group has zero counted Runs, even when `through` has values. Never fill a null `group_through_as_of_run` with `through`, which mixes all groups. Found in: [month files](/docs/api/series-month).

## time per repetition

The primary latency metric of Method `runs` v1 in nanoseconds (`time_per_repetition_ns`, `definitions.time_per_repetition`):

> for each counted sample (warmup samples left out), sample_ended.t minus sample_started.t, divided by the sample's repetitions; the Run's number is the median of those (the mean of the two middle values when there is an even number of samples)

It is null if the Run does not count or if the value overflows a double (which no real clock approaches). Found in: [Methods](/docs/methods).

## unreadable

A Run file that fails validation against the Run schema. It does not belong to any Series. Each Method lists unreadable files with reasons under `methods.<method name>_v<version>.unreadable` in `v1/series.json`. Found in: [series list](/docs/api/series-list).

## warmup sample

A sample marked `warmup: true` in its `sample_started` event. Warmup samples appear in the stream, do not count toward the requested sample count, and never enter timing metrics. In `http_get`, the warmup sample is one request, and LedgerMath records its failure in `warmup_failure`. Found in: the [events schema](/docs/api/events).

## zone

See [Availability Zone ID](#availability-zone-id). Series keys use the zone ID, never the zone name.
