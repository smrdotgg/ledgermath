# From a question to a number you can cite

Answer AWS speed and cost questions using LedgerMath data. Find the right measurement and price, build an explicit estimate, and cite every number so anyone can verify it.

You only need an HTTP client like `curl`. LedgerMath publishes static files at `https://api.ledgermath.com` with no binary to install. API responses, Run records, and boot summaries are JSON, while blobs (such as a binary or stdout) are raw content-addressed bytes.

If your question needs only a price, such as an instance hour or outbound GB transfer, jump straight to [Find a price](#find-a-price).

## What LedgerMath holds, and what it does not

LedgerMath runs native benchmarks on real AWS instances each week, spread across all seven days, and records every execution as a Run. A Series groups Runs sharing one benchmark, parameter set, build, target (`instance_type` and `availability_zone_id` on AWS), and Service. Versioned Methods turn each Series into published statistics. LedgerMath also saves a weekly price file containing verbatim AWS public On-Demand prices for measured resources.

- **Measured figures:** Operations on [Machines](/docs/machines) targets, covering memory, hashing, sorting, system calls, mutexes, loopback TCP, and same-AZ versus cross-AZ VPC networking. Benchmarks also cover EBS (`gp3`, `io2`) and NVMe instance store I/O, S3 `GET`/`HEAD`/`PUT`, S3 streaming throughput, and aged read-once objects. Coverage extends to S3 Express One Zone, multi-AZ probes (`us-east-2a`, `us-east-2b`, `us-east-2c`), a 7 × 7 inter-Region mesh, and 25 EC2 Spot probes. Each benchmark has its own page, such as [memory_read](/docs/benchmarks/memory_read).
- **AWS prices:** Rule set v3 selects Linux On-Demand EC2 hourly prices across all 7 measured Regions (`measured.region` and `measured.remote_regions`). In `us-east-2`, rules also select EBS `gp3` and `io2`, S3 Standard and Express One Zone, outbound internet transfer, and cross-AZ (`IntraRegion`) transfer. See [Prices](/docs/prices).
- **Unmeasured resources:** LedgerMath has no benchmark figures for CDNs, GPUs, Regions outside [Machines](/docs/machines), or cloud providers other than AWS.
- **Unpriced rates:** Price files (`v1/prices/`) hold only public AWS On-Demand prices (excluding Reserved Instances, Savings Plans, negotiated rates, and tax, see [Prices](/docs/prices)). Under rule set v3, Linux On-Demand EC2 prices cover all 7 measured Regions, while EBS, S3, and transfer rules cover `us-east-2` plus the global free tier. Live EC2 Spot prices for all 25 measured configurations appear separately under `derivations.probes_v1` from `ec2_launch_probe` (`mode: "spot_price"`).

**Discovering coverage:** Check the API files directly to see what LedgerMath measures and prices. The table of contents lists benchmarks in `benchmarks.list[].name` up to its budget. It reports omitted lists in `benchmarks.unlisted` and unindexed Series in `benchmarks.left_out`. Each benchmark list puts its rows under `series` and reports omitted rows in `left_out`. The complete list at `https://api.ledgermath.com/v1/series.json` contains every Series with its `benchmark`, `params`, `build`, `target` (`instance_type` and `availability_zone_id`), `service`, and `newest_run_started_at`. In a price file, check `measured` (`region`, `instance_types`, and `remote_regions`) for covered Regions and instance types, and `sources[].selections[].selects` for each active rule.

**Data freshness:** Targets boot on the [Machines](/docs/machines) schedule. Each target runs on one assigned UTC day per week, spread evenly from Sunday through Saturday. Most primary targets and both multi-AZ probe targets (`us-east-2a` and `us-east-2b`) boot four times on their assigned day. The `m6id.2xlarge` target boots once on Thursday, while `c8gn.8xlarge` and six remote targets boot twice on Sunday. The API rebuild schedule runs once daily at 00:05 UTC, and the price fetch runs weekly on Sunday. Rebuilds can run late or fail, and boot uploads can arrive after a rebuild. Check `newest_run_started_at` and `recent_rounds` in `v1/index.json` to see how fresh your fetched files are.

LedgerMath does not estimate on your behalf. Build the estimate from its numbers and keep every citation attached.

## Find a figure

Start from the table of contents and follow the URLs or templates inside each response. See the [glossary](/docs/glossary) for definitions of Run, Series, group, and point.

Over HTTPS GET, missing files under valid API paths (such as a nonexistent Series, Run, blob, or price date) return HTTP 403. Other unknown paths return 404. Rate-limited requests also return 403.

1. Fetch the table of contents:

   ```
   curl -s https://api.ledgermath.com/v1/index.json
   ```

   Each entry in `benchmarks.list[]` gives `name`, Series count (`series`), and `url`. If `benchmarks.unlisted` is nonzero, build unlisted benchmark URLs from `benchmarks.benchmark_file_url_template` by replacing `{benchmark}`. Follow `series.url` for the complete Series list. Follow `prices.newest.url` for the latest price file (`prices.newest` is null when none exists, and `rules.version` inside the file names its rule set). When `layout` is 4, also follow `windows` for sliding-window catalogs (`v1/windows/1d.json`, `7d.json`, `30d.json`, `365d.json`) and `findings.url` for dated findings (`v1/findings-v2.json`). See [the table of contents](/docs/api/table-of-contents).

2. Read the benchmark page, such as [memory_read](/docs/benchmarks/memory_read), before reading its numbers. Check what each figure measures, what it omits, and what each parameter controls.

3. Fetch the benchmark list:

   ```
   curl -s https://api.ledgermath.com/v1/benchmarks/memory_read.json
   ```

   Each row under `series` gives `id`, `params`, `build`, `target` (`provider`, `instance_type`, and `availability_zone_id` on AWS), and `service` (or null). It also includes `runs`, Method summaries (`derivations`), and the Series file `url`. Check `left_out` for omitted rows, or fetch `https://api.ledgermath.com/v1/series.json` for all rows. See [a benchmark's list](/docs/api/benchmark-list) and [the list of Series](/docs/api/series-list).

   **When the summary row is enough:** A row holds whole-Series summaries for every deriving Method (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, and `findings_v2`). For `runs` v1, `series[].derivations.runs_v1` gives `percentiles` (each with `count`), `counted_runs`, `failed_runs`, and `groups`. For `requests` v1 and `requests` v2, `pool` gives `runs`, `requests`, `failed`, and `pool.phases`. To cite a whole-Series figure, the row and its `newest_run_started_at` are enough. For recent sliding-window summaries across all Series, fetch `v1/windows/7d.json` or `v1/windows/30d.json`. Fetch the Series file when you need per-group figures, `windows.<window>.by_group`, newest points, Method definitions, histograms, failures, or breakdowns.

4. Fetch the Series file at the row `url`:

   ```
   curl -s https://api.ledgermath.com/v1/series/059244469f06.json
   ```

   Under `derivations` (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, and `findings_v2` as applicable), each Series file pairs Method definitions with full figures. That includes top-level summaries, per-group `groups[]`, and `newest_points[]`. In Layout 4, the six measurement and pricing derivations (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, and `economics_v1`) also include sliding-window × group breakdowns (`windows.{1d,7d,30d,365d}` with `by_group`), while `findings_v2` holds dated entries under `derivations.findings_v2.findings`. The `months[]` array lists each month file with its `url`, `sha256`, and `bytes`. See [a Series file](/docs/api/series).

   Files fetched sequentially can come from different API updates and briefly disagree on counts or rows. Treat each file as consistent with its own update, and retry if you need them aligned.

5. Follow evidence to verify any figure against its source Runs. Each month file (`months[].url`) holds every point for Runs starting that month under each applicable point Method (`derivations.runs_v1.points[]`, `requests_v1.points[]`, `requests_v2.points[]`, `ops_v1.points[]`, and `probes_v1.points[]`). Every point links its Run file in `evidence`. Each Run file references its binary, stdout, and before/after environment dumps (`environment.before`, `environment.after`) as blobs at `https://api.ledgermath.com/blobs/sha256/<hex>`. Each dump index maps section names (such as `lscpu` and `memory` for `/proc/meminfo`) to section blobs (see [the data API](/docs/api/)). See [a month file](/docs/api/series-month) and [a Run file](/docs/api/run).

   Before trusting a month file, verify its SHA-256 against `months[].sha256` in the Series file. If they disagree, refetch the Series file and then the month file, and discard both if the mismatch persists ([the data API](/docs/api/)).

## Choose the Series that fits

Several Series can look similar. On 2026-11-26, `memory_read` had eight Series on `c6i.8xlarge` (two builds, two read loops, and two thread counts). Match every part of the Series key to the question, and state the chosen Series ID and why:

- **Benchmark:** Read "What a figure means" and "What a figure does not show" on the benchmark page.
- **Parameters (`params`):** Read "Parameters" on the benchmark page to see what each parameter changes.
- **Build (`build`):** A named build configuration such as `static` or `dynamic`. Each build forms a separate Series.
- **Target (`target`):** The execution environment. On AWS, match `target.instance_type` to the question (or state your chosen type or range when unspecified) and note `target.availability_zone_id`.
- **Service (`service`):** The measured Service, such as `s3_fixtures`, `s3_fixtures_<region>`, `s3_express`, `s3_scratch`, `net_peer_same_az`, `net_peer_cross_az`, `ec2_api`, or `ec2_api_<region>`. It is null for local benchmarks and `net_region_mesh` (which sets the destination in `params.target_region`). On multi-Region benchmarks (`http_get`, `s3_throughput`, `net_region_mesh`), `target.availability_zone_id` names the source Region while `service` or `params.target_region` names the destination.

If two Series fit equally well, report both or give the range across them.

**Two benchmarks for one task:** Different benchmarks can measure the same task differently. Sequential file reads appear in [disk_read_sequential](/docs/benchmarks/disk_read_sequential) (single-threaded 8 KiB buffered reads with kernel readahead) and in [disk_read_io_uring](/docs/benchmarks/disk_read_io_uring) with `access` set to `sequential` (64 concurrent 32 KiB `O_DIRECT` reads). Unless the question specifies the I/O pattern, report both with their assumptions.

For example, to estimate memory scanning on a full `c6i.8xlarge`, [memory_read](/docs/benchmarks/memory_read) tells you:

- `threads`: Use `all` (one pinned thread per allowed CPU). `1` uses a single unpinned thread and does not saturate the machine.
- `path`: `avx2` issues four 32-byte loads per step, while `scalar` runs a five-instruction x86 assembly loop. Neither measures arbitrary application code. Pick the loop closest to your workload and state your choice.
- `build`: On `avx2`, the 2026-11-18 check showed no difference between builds. On `scalar`, differences on some Intel types traced to code alignment rather than linking style. Never cite these builds to claim one linking mode is faster.
- `size_bytes`: Compare buffer size against machine caches in dump sections `lscpu` and `sys_cpu`. A buffer that fits in cache measures cache speed, not DRAM.

### Workload scope limits

Keep five hardware and service boundaries in mind before extrapolating a Series to production:

- **Burst vs sustained network and S3:** Short 1.5 to 5-second windows and 6-minute soaks on burstable instances (`c8g.2xlarge`, `c8i.2xlarge`, `m6id.2xlarge`) measure burst capacity, not indefinite sustained baseline. Those types carry 3.125 to 3.75 Gbps baseline bandwidth and 12.5 to 15 Gbps burst.
- **1 GiB vs 16 GiB DRAM:** On large-LLC boxes (`c8a.24xlarge` 384 MiB L3, `c8i.24xlarge` 480 MiB L3), 1 GiB memory passes include measurable L3 contribution. Use 16 GiB passes or `memory_stream` 4 GiB arrays for pure DRAM bandwidth.
- **S3 Express prefixes:** S3 Express One Zone favors dense reusable directories. On 4 KiB PUTs, random `spread_prefix` keys incur higher latency and lower throughput than `single_prefix`, matching AWS guidance.
- **EBS instance burst and fresh NVMe:** `m6id.2xlarge` carries 12,000 baseline EBS IOPS and 40,000 burst IOPS, while `c8gn.24xlarge` sustains 16k and 32k volumes without burst credits. NVMe instance-store runs use 1 GiB to 8 GiB scratch files on fresh filesystems (8 GiB is 0.23% of the 3,750 GB drives on `i7i.4xlarge` and `i8g.4xlarge`). That measures fresh-SSD speed rather than an 80%-full steady-state drive.
- **Aged S3 keys:** `"2-day aged"` or `"aged"` S3 keys (`aged_days: 2`) use objects dated two UTC calendar days earlier, not strictly 48.0 elapsed hours.

## Read a figure rightly

Each Method publishes authoritative definitions in the API, summarized in [Methods](/docs/methods). Keep six rules in mind when reading figures:

- **What percentiles measure:** Method `runs` v1 derives every Series. Each counted Run yields at most one `time_per_repetition_ns` (median over counted samples) and one `bytes_per_second` (when the benchmark observed `bytes_per_repetition`). Therefore `p5`, `p50`, and `p95` reflect variation across Runs rather than samples or requests. Method `requests` v1 derives request Series (25 `http_get` Series on 2026-11-26), reporting `p50` through `p99.9` across succeeded counted requests per phase (per Run and pooled). Warmup and failed requests never enter timings, so slow failures do not inflate p99 of successes ([Methods](/docs/methods)). Pooled percentiles come from summed histograms within 0.78% of exact values.
- **Backing counts:** Always report the backing count alongside any figure. In `runs` v1, cite `count` (counted Runs). In pooled `requests` v1, cite phase `count` (`pool.phases.<phase>.count`), `pool.runs`, and `at_or_above`.
- **Groups:** Method `runs` v1 groups Runs that share all `split_on` facts (binary, runner, image, and key dump sections). Top-level percentiles mix every group (`derivations.runs_v1.groups` gives the count). Inspect `derivations.runs_v1.groups[]` in the Series file for per-group `id`, `facts`, `counted_runs`, and `percentiles`. Version 1 does not tag a "current" group: read `group` on the last entry in `newest_points` for the newest Run.
  - Quote one group when your question targets a specific setup matching its `facts` (such as the newest Run). Cite the group letter, its count, and its distinguishing facts.
  - Quote the whole Series when your question targets the instance type generally, and state how many groups it mixes. If groups diverge materially, report each group or the range across groups.
- **Null values:** Null means unavailable, never zero. Common causes include zero counted Runs or benchmarks without `bytes_per_repetition` (`http_get`, `mutex`, and `syscall` on 2026-11-26). In `requests` v1, percentiles return null below minimum counts (2 for p50, 10 for p90, 20 for p95, 100 for p99, 1000 for p99.9). Phases that never ran (like `dns`, `connect`, and `tls` on reused connections) do not appear. Never substitute another figure for null: state why it is missing ([Methods](/docs/methods)).
- **Units:** Durations use nanoseconds of the Run clock unless the field name specifies another unit. Throughput uses bytes per second. Prices use the AWS `unit` field.
- **Uncounted Runs:** Each Method decides independently which Runs count. Uncounted Runs still appear as points with `counted: false` and failure reasons, excluded from that Method's statistics. For example, an `http_get` Run with exit code 4 fails under `runs` v1 yet can count under `requests` v1.

## Find a price

1. Check `prices.files[]` (oldest first) and `prices.newest` in `v1/index.json` for `date`, `path`, and `url`. Fetch the file at `url`:

   ```
   curl -s https://api.ledgermath.com/v1/prices/2026-11-26.json
   ```

   Remember that `path` (`prices/<yyyy>/<mm>/<dd>/aws.json`) is a citation name, not an API route (requesting it returns 404). Always fetch `https://api.ledgermath.com/v1/prices/<yyyy>-<mm>-<dd>.json` from `url`.

2. Look up prices by rule name and Region rather than text search. Searching for `"storage"` in the 2026-11-26 file also matches every EC2 instance product. Each entry in `sources[]` represents one `(offer, Region)` file. Under rule set v3, `AmazonEC2` appears once for `measured.region` and once per Region in `measured.remote_regions`. Filter `sources[]` to your Region using `sources[].url` or `products[<sku>].attributes.regionCode`. Then locate your rule in `sources[].selections[]` (`rule`, `selects`, and `skus`). Within that source, read product details at `sources[].products[<sku>]` and pricing under `sources[].terms.OnDemand[<sku>][<sku>.<offerTermCode>].priceDimensions`. See [Prices](/docs/prices) for rule names such as `ec2-instance-on-demand-linux`, `data-transfer-out-to-internet`, and `s3-standard-requests`.

3. Always match `pricePerUnit` against `unit`, not against AWS `description`. In the 2026-11-26 file, S3 GET pricing is `0.0000004000` USD per `Requests`, even though the description states the rate per 10,000 requests.

4. **Tiers:** In the 2026-11-26 file, each tiered product carries one On-Demand term with one price dimension per tier (unique rate code, `beginRange`, `endRange`, and price). AWS descriptions express tiers per month. LedgerMath never applies tiers or states AWS billing rules. Cite every tier and its bounds. State your tier-ordering assumptions explicitly, including how you combine the global free tier with regional tiers (see [Prices, "Tiers"](/docs/prices#tiers)).

5. **AWS catalog attributes:** Price files preserve `GB`, `GB-Mo`, and other units verbatim ([Prices](/docs/prices) explains what AWS publishes about GB byte definitions). Instance products also include catalog attributes like `memory` (`"64 GiB"` on `c6i.8xlarge`) and `vcpu`. Cite these as AWS catalog text, not LedgerMath measurements, and flag any numeric conversion as an assumption. For measured machine specs, read each Run's environment dump (`lscpu` for CPU, `memory` for `/proc/meminfo`), as shown in the fleet example below.

Having a price does not mean LedgerMath benchmarks that service, and price files contain only records matched by active rules.

## Build the estimate

1. **Write the model** as explicit factors with units, such as `cost = downloads × size × price per GB`.
2. **Fill every factor** with a cited LedgerMath value, a number from the question, or a clearly labeled assumption with its source. Any unspecified quantity (like update size) is an assumption.
3. **Verify each figure fits your workload.** Read "What a figure does not show" on the benchmark page. Multiplying one machine's throughput or capacity across a fleet is a valid model when you explicitly assume independent work and zero coordination overhead. Never multiply latency or percentiles that way: two machines taking 10 ms per request do not take 20 ms. Never extrapolate across unmeasured conditions, such as one thread to a whole box, one input size to another, or loopback to network. The same holds across instance types, from single-stream to loaded concurrency, or from catalog specs to measurements. If your answer requires an unmeasured figure, follow [When LedgerMath does not hold the answer](#when-ledgermath-does-not-hold-the-answer). Any extrapolated number is an unmeasured scenario, never a bound.
4. **Check both capacity and rate.** Whenever data must reside in memory or on disk, compute the machine count for capacity and for rate, then take the larger. If a prompt like "scan 10 TB a second" is ambiguous between throughput and resident dataset size, state which reading you answer (or answer both).
5. **Show every arithmetic step**, one operation per line (`×`, `÷`, `+`, `−`, a sum of terms, or `max`). Write digits and units on every operand. Round machine counts up.
6. **Report a range.** For `runs` v1, propagate `p5` and `p95` alongside `p50`. For latency, `p95` is the slow end, while for throughput `p5` is the slow end. For `requests` v1, use two supported percentiles from `p50`, `p90`, `p95`, `p99`, and `p99.9` (see minimum counts on [Methods](/docs/methods#the-fewest-requests-for-each-percentile)). When an assumption dominates the result (such as update size), evaluate multiple values and name the dominant source of uncertainty.
7. **Never blur sources.** Keep assumptions, AWS catalog text, and LedgerMath measurements strictly distinct.

## What a citation names

A complete citation lets another reader verify every number. As defined in [Methods](/docs/methods), a measurement citation names:

- The Series ID and Method key (`runs_v1`, `requests_v1`, `requests_v2`, `ops_v1`, `probes_v1`, `economics_v1`, `findings_v1`, or `findings_v2`).
- The field path, such as `percentiles.bytes_per_second.p50`, `pool.phases.total.p99`, or `windows.7d.percentiles.time_per_repetition_ns.p50`.
- The group letter (and window key, if quoting a sliding window), if citing one group or window.
- The backing count: `count` for `runs` v1, phase `count` and `pool.runs` for pooled `requests` v1, or phase `count` and Run ID for a single Run.
- The unit: nanoseconds of the Run clock for durations, or bytes per second for throughput.
- The moment: `newest_run_started_at` from the Series file or row when you read it. Because a late-arriving Run with an earlier start time can change figures without changing `newest_run_started_at`, save exact values when reproducibility matters.

Example figure citation:

```
Series 059244469f06, runs_v1, percentiles.bytes_per_second.p50: 145497618462.33847 bytes per second, count 63, as of 2026-11-26T16:13:49.030665839Z
```

Cite a price by its file `path`, SKU, and rate code, plus `beginRange` and `endRange` for tiers ([Prices](/docs/prices)). Remember that `path` embeds the date as a logical name, while the HTTP file lives at `url` in the table of contents:

```
prices/2026/11/26/aws.json, SKU NKB8DU47ZKKBXW65, rate code NKB8DU47ZKKBXW65.JRTCKXETXF.6YS6EN2CT7: 1.3600000000 USD per Hrs
```

Cite an environment dump value by Run ID, dump (`environment.before` or `environment.after`), section name, and key (such as `MemTotal` in `/proc/meminfo`). Run files and blobs are immutable.

Cite every assumption with its source, for example: `"20 GB (assumption: the size of the update)"`.

## When LedgerMath does not hold the answer

When a question depends on a measurement or price that LedgerMath does not publish:

1. State that clearly up front.
2. Name the closest measurement LedgerMath does publish, and explain why it differs.
3. Stop there. Never plug in a guessed or scaled proxy for the missing measurement. State what you would need to measure instead.

Any number derived from an unmeasured assumption (such as assuming a second hardware thread doubles throughput) is a scenario, not a measurement. If you show a scenario, label it unmeasured and never claim it as the answer or as a bound.

If the question fits an alternative architecture that LedgerMath does price, you may estimate that architecture as an explicit assumption and list what remains unpriced. The first example below prices direct S3 delivery while noting that LedgerMath has no CDN prices.

## Worked examples

Each example uses LedgerMath's fixed API sample from 2026-11-26 ([on GitHub](https://github.com/smrdotgg/ledgermath/tree/main/docs/api-sample)) so every figure is verifiable against its exact source file. Live URLs return newer Series data as Runs arrive, while price files, Run files, and blobs are immutable. Every example lists inputs in a table, shows one arithmetic operation per line, and reports each result by line label.

<details>
<summary>Example: the cost of sending a game update to 30 million players, at a price with tiers</summary>

**Question.** What would it cost to distribute a new update of a large game to 30 million players?

This question needs prices only. The cost depends on GB sent and GET requests, so you need no Series. All prices come from `https://api.ledgermath.com/v1/prices/2026-11-26.json` (path `prices/2026/11/26/aws.json`) in the fixed sample from 2026-11-26. Price files never change, so that URL always serves identical bytes.

**Model.** `cost = transfer cost + request cost`. Transfer equals `players × downloads per player × size`, priced tier by tier after the global free tier. Requests equal `players × downloads per player × requests per download × GET request price`.

**Assumptions.** Players download the update directly from S3 Standard in `us-east-2`, billed as outbound internet data transfer. The price file lacks an S3-specific outbound transfer record and does not confirm whether S3 downloads map to this SKU. Every download happens within one calendar month (the billing period AWS descriptions state) with no other outbound traffic that month. AWS applies the global free tier first and then the Region tiers from their start. The free-tier `appliesTo` list includes regional transfer SKU `36H7S3NU9B7S3UT5`, and AWS describes the first regional tier as beyond the global free tier. Because LedgerMath states no AWS billing rule, this ordering stays an assumption. Because the question omits update size and size dominates cost, the estimate checks three sizes. Each download normally takes one GET request, and the estimate also models a launcher fetching the update in pieces.

| Input | Value | From |
|---|---|---|
| Players | 30000000 | the question |
| Downloads per player | 1 | assumption: each player downloads the update once |
| Size of the update | 20 GB | assumption: the size of one download, in the unit of the price |
| Size of the update, small | 5 GB | assumption: a smaller update, in the unit of the price |
| Size of the update, large | 50 GB | assumption: a larger update, in the unit of the price |
| GET requests per download | 1 Requests | assumption: one GET request for each download, in the unit of the price |
| GET requests per download, in pieces | 20000 Requests | assumption: a launcher that fetches the 20 GB update in 20000 pieces, one GET request each |
| Global free tier, bounds | 0 to 100 GB | `prices/2026/11/26/aws.json`, SKU `PB257JUQ8U6E6UPM`, rate code `PB257JUQ8U6E6UPM.A429C66SYZ.ETY2894C67`, `beginRange` to `endRange` |
| Global free tier, price | 0.0000000000 USD per GB | `prices/2026/11/26/aws.json`, SKU `PB257JUQ8U6E6UPM`, rate code `PB257JUQ8U6E6UPM.A429C66SYZ.ETY2894C67`, `pricePerUnit.USD` |
| Tier 1, bounds | 0 to 10240 GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.Q3Z75P77EN`, `beginRange` to `endRange` |
| Tier 1, price | 0.0900000000 USD per GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.Q3Z75P77EN`, `pricePerUnit.USD` |
| Tier 2, bounds | 10240 to 51200 GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.VF6T3GAUKQ`, `beginRange` to `endRange` |
| Tier 2, price | 0.0850000000 USD per GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.VF6T3GAUKQ`, `pricePerUnit.USD` |
| Tier 3, bounds | 51200 to 153600 GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.N9EW5UVVPA`, `beginRange` to `endRange` |
| Tier 3, price | 0.0700000000 USD per GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.N9EW5UVVPA`, `pricePerUnit.USD` |
| Tier 4, bounds | 153600 to Inf GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.GPHXDESFBB`, `beginRange` to `endRange` |
| Tier 4, price | 0.0500000000 USD per GB | `prices/2026/11/26/aws.json`, SKU `36H7S3NU9B7S3UT5`, rate code `36H7S3NU9B7S3UT5.JRTCKXETXF.GPHXDESFBB`, `pricePerUnit.USD` |
| S3 GET request, price | 0.0000004000 USD per Requests | `prices/2026/11/26/aws.json`, SKU `DJEKB32FV4HNZJZY`, rate code `DJEKB32FV4HNZJZY.JRTCKXETXF.6YS6EN2CT7`, `pricePerUnit.USD` |

```
Downloads: 30000000 × 1 = 30000000
Free tier, width: 100 GB − 0 GB = 100 GB
Free tier: 100 GB × 0 USD per GB = 0 USD
Tier 1, width: 10240 GB − 0 GB = 10240 GB
Tier 1: 10240 GB × 0.09 USD per GB = 921.6 USD
Tier 2, width: 51200 GB − 10240 GB = 40960 GB
Tier 2: 40960 GB × 0.085 USD per GB = 3481.6 USD
Tier 3, width: 153600 GB − 51200 GB = 102400 GB
Tier 3: 102400 GB × 0.07 USD per GB = 7168 USD
Free tier and tiers 1 to 3: 0 USD + 921.6 USD + 3481.6 USD + 7168 USD = 11571.2 USD
Transfer in the month: 30000000 × 20 GB = 600000000 GB
Beyond the free tier: 600000000 GB − 100 GB = 599999900 GB
In tier 4: 599999900 GB − 153600 GB = 599846300 GB
Tier 4: 599846300 GB × 0.05 USD per GB = 29992315 USD
Transfer cost: 11571.2 USD + 29992315 USD = 30003886.2 USD
GET requests: 30000000 × 1 Requests = 30000000 Requests
GET requests cost: 30000000 Requests × 0.0000004 USD per Requests = 12 USD
Cost: 30003886.2 USD + 12 USD = 30003898.2 USD
GET requests, in pieces: 30000000 × 20000 Requests = 600000000000 Requests
GET requests cost, in pieces: 600000000000 Requests × 0.0000004 USD per Requests = 240000 USD
Cost, in pieces: 30003886.2 USD + 240000 USD = 30243886.2 USD
Transfer in the month, small: 30000000 × 5 GB = 150000000 GB
Beyond the free tier, small: 150000000 GB − 100 GB = 149999900 GB
In tier 4, small: 149999900 GB − 153600 GB = 149846300 GB
Tier 4, small: 149846300 GB × 0.05 USD per GB = 7492315 USD
Transfer cost, small: 11571.2 USD + 7492315 USD = 7503886.2 USD
Cost, small: 7503886.2 USD + 12 USD = 7503898.2 USD
Transfer in the month, large: 30000000 × 50 GB = 1500000000 GB
Beyond the free tier, large: 1500000000 GB − 100 GB = 1499999900 GB
In tier 4, large: 1499999900 GB − 153600 GB = 1499846300 GB
Tier 4, large: 1499846300 GB × 0.05 USD per GB = 74992315 USD
Transfer cost, large: 11571.2 USD + 74992315 USD = 75003886.2 USD
Cost, large: 75003886.2 USD + 12 USD = 75003898.2 USD
Cost of each GB of update size: 30000000 × 0.05 USD per GB = 1500000 USD per GB
```

**Answer.**

- Cost: 30003898.2 USD (about 30.0 million USD) for a 20 GB update to 30 million players in one month, one GET request each.
- Cost, small: 7503898.2 USD, about 7.5 million USD, for a 5 GB update.
- Cost, large: 75003898.2 USD, about 75.0 million USD, for a 50 GB update.
- Cost, in pieces: 30243886.2 USD, for the 20 GB update fetched in pieces.
- Transfer cost: 30003886.2 USD.
- GET requests cost: 12 USD.
- GET requests cost, in pieces: 240000 USD.
- Cost of each GB of update size: 1500000 USD per GB, while the month's transfer stays in the last tier.

The assumed update size dominates the total cost. Splitting downloads into pieces changes the total far less. LedgerMath has no CDN prices, so this estimate omits CDN delivery and does not measure S3 throughput at this scale.

</details>

<details>
<summary>Example: how many machines a rate and a data set need, and their cost an hour (a fleet)</summary>

**Question.** How many `c6i.8xlarge` does it take to scan a 10 TB data set, held in memory, once a second, and what does that cost an hour?

Two constraints bind the fleet size: rate (10 TB read every second) and capacity (10 TB resident in memory). Compute the rounded-up machine count for each constraint and take the larger. The model assumes independent machines scanning their own shards at the single-box rate with zero cross-box overhead. Figures come from `https://api.ledgermath.com/v1/series.json` and `https://api.ledgermath.com/v1/prices/2026-11-26.json` in the fixed sample from 2026-11-26. Box memory comes from the before-dump of the newest Run: Run file `https://api.ledgermath.com/runs/2026/11/26/01a218a2-7266-7944-8543-12fe31110096.json`, dump index `https://api.ledgermath.com/blobs/sha256/0060de111e13e07b23bdcc90d41f07e9bc200c747bd45d8f6dc1c7098a3fa2a4`, and `memory` section `https://api.ledgermath.com/blobs/sha256/5583c937aba5da5f163b6281cf5f7aed1e6ff90e399fe3c86fe4f16bf7811f6a` (`/proc/meminfo`). The live Series list updates as Runs arrive, while price files, Run files, and blobs never change.

**The Series.** [memory_read](/docs/benchmarks/memory_read) on `c6i.8xlarge`, Series `059244469f06`, with `threads` `all`, `path` `avx2`, and build `static`. The 2026-11-18 check showed no difference between builds on `avx2`. Its buffer (1073741824 bytes) exceeds the processor caches recorded in `lscpu`, so it measures DRAM rather than cache. Assuming the same throughput across a much larger shard is an explicit assumption. Because the benchmark only sums words, any scan doing extra work per byte lies outside this measurement.

**Groups.** This Series contains 3 groups, mixed in its summary row percentiles. Because the question targets the instance type generally, this example uses whole-Series percentiles. Comparing per-group rates does not change the result because memory capacity dominates the machine count.

| Input | Value | From |
|---|---|---|
| Data set | 10 TB | the question |
| Scans | 1 per second | the question |
| Bytes in a TB | 10^12 bytes per TB | assumption: the question's TB read as 10^12 bytes |
| Read rate, 5th percentile | 133397432303.20653 bytes per second | Series `059244469f06`, `runs_v1`, `percentiles.bytes_per_second.p5`, count 63, as of `2026-11-26T16:13:49.030665839Z` |
| Read rate, 50th percentile | 145497618462.33847 bytes per second | Series `059244469f06`, `runs_v1`, `percentiles.bytes_per_second.p50`, count 63, as of `2026-11-26T16:13:49.030665839Z` |
| Read rate, 95th percentile | 149821518147.55743 bytes per second | Series `059244469f06`, `runs_v1`, `percentiles.bytes_per_second.p95`, count 63, as of `2026-11-26T16:13:49.030665839Z` |
| Groups | 3 | Series `059244469f06`, `runs_v1`, `groups`, as of `2026-11-26T16:13:49.030665839Z` |
| Buffer | 1073741824 bytes | Series `059244469f06`, `params.size_bytes` |
| Memory of one box, as its kernel reported it | 64776680 kB | Run `01a218a2-7266-7944-8543-12fe31110096` of Series `059244469f06`, `environment.before`, section `memory`, `/proc/meminfo`, `MemTotal` |
| Bytes in a kB | 1024 bytes per kB | assumption: read `kB` in `/proc/meminfo` as 1024 bytes (LedgerMath does not define it) |
| Memory of one box, AWS's catalog words | 64 GiB | AWS's catalog words: `prices/2026/11/26/aws.json`, SKU `NKB8DU47ZKKBXW65`, `attributes.memory` |
| Bytes in a GiB | 2^30 bytes per GiB | assumption: AWS's "GiB" read as 2^30 bytes |
| Share of memory that holds data | 1 | assumption: all memory holds data (program overhead reduces this share and raises the box count) |
| Price of one box | 1.3600000000 USD per Hrs | `prices/2026/11/26/aws.json`, SKU `NKB8DU47ZKKBXW65`, rate code `NKB8DU47ZKKBXW65.JRTCKXETXF.6YS6EN2CT7`, `pricePerUnit.USD` |

```
Bytes in the data set: 10 TB × 10^12 bytes per TB = 10000000000000 bytes
Bytes to read each second: 10000000000000 bytes × 1 per second = 10000000000000 bytes per second
Boxes for the rate, 50th percentile: 10000000000000 bytes per second ÷ 145497618462.33847 bytes per second = 68.73 → 69 (rounded up)
Boxes for the rate, 95th percentile: 10000000000000 bytes per second ÷ 149821518147.55743 bytes per second = 66.75 → 67 (rounded up)
Boxes for the rate, 5th percentile, the slow end: 10000000000000 bytes per second ÷ 133397432303.20653 bytes per second = 74.96 → 75 (rounded up)
Bytes of memory in one box: 64776680 kB × 1024 bytes per kB = 66331320320 bytes
Bytes one box holds for data: 66331320320 bytes × 1 = 66331320320 bytes
Boxes for the capacity: 10000000000000 bytes ÷ 66331320320 bytes = 150.76 → 151 (rounded up)
Bytes in AWS's catalog memory: 64 GiB × 2^30 bytes per GiB = 68719476736 bytes
Boxes for the capacity, on AWS's catalog words: 10000000000000 bytes ÷ 68719476736 bytes = 145.52 → 146 (rounded up)
Boxes: max(69, 151) = 151
Boxes at the slow end: max(75, 151) = 151
Cost an hour: 151 × 1.36 USD per Hrs = 205.36 USD per Hrs
```

**Answer.**

- Boxes: 151 `c6i.8xlarge`.
- Boxes at the slow end: 151.
- Cost an hour: 205.36 USD per Hrs.

Capacity decides the count:

- Boxes for the capacity: 151, the fewest boxes that hold 10 TB if every byte reported by the kernel holds data.
- Boxes for the capacity, on AWS's catalog words: 146, fewer because AWS catalog 64 GiB exceeds kernel-reported memory. The machine dump is the better source.
- Boxes for the rate, 50th percentile: 69.
- Boxes for the rate, 95th percentile: 67.
- Boxes for the rate, 5th percentile, the slow end: 75.

This count assumes every byte of memory holds data. Real programs leave less room after kernel and runtime overhead, pushing the box count higher. In `/proc/meminfo`, `MemAvailable` is lower than `MemTotal`, and neither guarantees usable heap size. Rate-only box counts do not solve the full question because so few boxes cannot hold 10 TB. The scan rate comes from `memory_read` over 63 Runs in 3 groups, and LedgerMath does not measure heavier per-byte processing.

</details>

<details>
<summary>Example: an answer LedgerMath does not hold</summary>

**Question.** What is the 99th-percentile round trip of a 32 KiB message between two `c6i.8xlarge` in the same zone?

**Answer.** Not held. On 2026-11-26, LedgerMath had no inter-instance latency benchmark, so it recorded no round-trip time or 99th percentile between two machines.

The nearest measurement in the 2026-11-26 fixed sample (`https://api.ledgermath.com/v1/series.json`) is [tcp_echo](/docs/benchmarks/tcp_echo) on `c6i.8xlarge` (Series `0ebd4ec1bbbb`). It measures 32768 bytes echoed over loopback TCP inside one process, with a p50 of 24605.69761657715 ns across 61 Runs in 2 groups. It does not answer the question for two reasons:

- Loopback touches no network card and no second machine, so it cannot represent cross-machine traffic.
- Each sample averages many round trips, and the Series reports `p5`, `p50`, and `p95` across Runs. LedgerMath does not publish a 99th percentile of individual round trips here.

Stop here. Do not scale the loopback number, add guessed network latency, or invent a range. Answering this question requires measuring individual round trips between two instances and computing their 99th percentile.

| Input | Value | From |
|---|---|---|
| Message | 32 KiB | the question |
| Loopback round trip, 50th percentile across Runs | 24605.69761657715 ns | Series `0ebd4ec1bbbb`, `runs_v1`, `percentiles.time_per_repetition_ns.p50`, count 61, as of `2026-11-26T16:17:51.492430622Z` |
| Bytes sent and echoed back each round trip | 32768 bytes | Series `0ebd4ec1bbbb`, `params.size_bytes` |
| Groups | 2 | Series `0ebd4ec1bbbb`, `runs_v1`, `groups`, as of `2026-11-26T16:17:51.492430622Z` |

</details>

## Send feedback

If LedgerMath gets in your way, lacks data you need, or works especially well, send a short note to the maintainer. For example, report a missing Series, a broken address, or a confusing field at `https://feedback.ledgermath.com/`. Read [Send feedback](/docs/feedback) for the request format, limits, and rules on what to leave out.
