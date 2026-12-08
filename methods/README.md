# Methods

A Method is a versioned procedure that turns Runs into Derivations (see the
[glossary](../site/content/docs/glossary.md)). Its
input is a directory of Run files and the blobs they name, fetched by hash. Nothing
else: no schedule, no hand-kept list. Its output is a file of Derivations, each naming
the Method, its version, and every Run it used by id, path and the sha256 of the Run
file.

A Method is pure: the same Run files and blobs give the same bytes. So any Derivation can
be recomputed and compared with `cmp`, whoever computes it, wherever.

**A Series is not a Method's.** It is LedgerMath's own, in `series.ts` (ADR-0038): the Runs
that share a key, benchmark, params, build, target and service, read from the Run file alone
and never written into one. `target` is what the Run ran on in the provider's own words:
`provider`, and for `aws` `instance_type` and `availability_zone_id` (null when the box
could not read one); for any other provider, `unknown` included, `provider` alone.
`service` is the name of the Service the Run measured, or null; its inputs (an endpoint, say)
are not in the key, so a Service set up anew, in another account or with a new database, is
still one Series. A Series' id is the first 12 hex digits of the SHA-256 of its key as
canonical JSON. Which Run files can be read at all (`readRuns`) is decided there too, the same
for every Method. No Method, and no version of one, redefines what a Series is: each says
which Series it derives (its definition `applies_to`) and what it makes of them, and keeps
its own groups (`split_on`, `left_out`, what differed), which are a judgement about
comparability and versioned with it.

Eight Methods exist, each with a name and a version:

- **`runs`**, version 1, in `runs/v1/`: every Series, one number per Run, percentiles across
  Runs. It was named `series` until 2026-11-30, when the Series stopped being its own.
- **`requests`**, version 1, in `requests/v1/`: the Series whose requests end in
  `response_ended` or `request_failed` (`http_get`'s), a distribution of each phase across
  the requests, within each Run and pooled.
- **`ops`**, version 1, in `ops/v1/`: the Series whose streams tally their operations' times
  in `op_histogram` events (the disk latency and io_uring benchmarks, `s3_throughput`,
  `net_rtt`, `net_region_mesh`, `ec2_launch_probe`, and any later one that does), each
  metric's distribution per Run and pooled.
- **`requests`**, version 2, in `requests/v2/`: the Series whose requests end in
  `http_op_ended` or `http_op_failed` (`http_head`, `http_put`), the same phases and
  arithmetic as version 1, with each response's status and the bytes sent.
- **`probes`**, version 1, in `probes/v1/`: the Series whose streams emit `ec2_probe` events
  (`ec2_launch_probe` in `spot_price` or `launch_ready` mode, and any later benchmark that
  does), tallying probe outcomes, Spot prices and launch-to-running latencies per Run and
  pooled.
- **`economics`**, version 1, in `economics/v1/`: every Series of `runs` v1, priced: the
  instance's (and an attached volume's) On-Demand price, and the ratios that apply to its
  benchmark, each figure citing the prices it was made from in the daily price files.
- **`findings`**, version 1, in `findings/v1/`: what the figures show that a reader should
  know, as a ranked list of findings by fixed rules (a shift with a binary or kernel, drift
  with nothing recorded changing, levels no fact tells apart, the best value per unit of
  work).
- **`findings`**, version 2, in `findings/v2/`: full-timeline dated findings (`started_at` and
  `ended_at` on every finding) across six kinds: `code_or_kernel_shift`, `cloud_step`
  (permanent contiguous mid-Group changepoints), `cloud_drift`, `transient_spike` (recovered
  anomalous bursts), interleaved `multimodal_levels`, and `best_value`.

`requests` is a Method of its own, not version 2 of `runs`: a version replaces the one
before it, and `runs` v1 goes on giving every Series, the Series of requests included, its
one number per Run. `requests` v2 does not replace v1 either, and the two run side by side
on disjoint Series: each claims the Series whose requests end in its own events, so
`http_get`'s are v1's and `http_head`'s and `http_put`'s are v2's, and no Series' requests
are given twice (the data API's build refuses a Series both derive). v1's definitions were
published before `http_head` and `http_put` existed, and say which events end a request;
deriving their Series under v1 would have changed what v1 outputs, which a published version
never does. Each Method goes in `<name>/v<n>/`.

| Path | What it is |
|------|------------|
| `run.ts` | The Run as every version reads it: types, schema validation, dump indexes, canonical JSON |
| `series.ts` | The Series, LedgerMath's own: its key, its id, the order of a list, which Run files can be read, and its words for the data API |
| `records.ts` | A stream's reduced record, kept between runs: the store, its keys, and reading each stream once for every Method |
| `runs/v1/index.ts` | Method `runs` v1: `gather()` fetches the blobs it reads, `derive()` is the Method, `serialize()` the file |
| `runs/v1/facts.ts` | The facts version 1 splits on and why, which Runs count |
| `runs/v1/numbers.ts` | The number a Run gives, the median, percentiles |
| `runs/v1/stream.ts` | Whether a stream obeys the contract's order: a port of `scripts/check-events.py` |
| `runs/v1/record.ts` | Version 1's reduced record of a stream: its summary |
| `runs/v1/output.ts` | The shape of version 1's Derivations file |
| `requests/v1/index.ts` | Method `requests` v1: `gather()`, `derive()`, `serialize()` |
| `requests/v1/requests.ts` | A stream read request by request: the phases, the facts of each request's connection, failures |
| `requests/v1/numbers.ts` | Percentiles per mille, the support rule, the histogram's bins, percentiles read from a histogram |
| `requests/v1/record.ts` | Its reduced record of a stream |
| `requests/v1/output.ts` | The shape of its Derivations file |
| `ops/v1/index.ts` | Method `ops` v1: `gather()`, `derive()`, `serialize()` |
| `ops/v1/ops.ts` | An `op_histogram` read and checked, its figures, histograms summed |
| `ops/v1/record.ts` | Its reduced record of a stream |
| `requests/v2/index.ts` | Method `requests` v2: `gather()`, `derive()`, `serialize()` |
| `requests/v2/requests.ts` | A stream read request by request, ending in `http_op_ended` or `http_op_failed` |
| `requests/v2/record.ts` | Its reduced record of a stream |
| `probes/v1/index.ts` | Method `probes` v1: `gather()`, `derive()`, `serialize()` |
| `probes/v1/probes.ts` | `ec2_probe` events read and checked, probe counts, Spot price and launch latency summaries |
| `probes/v1/record.ts` | Its reduced record of a stream |
| `economics/v1/index.ts` | Method `economics` v1: `derive()` from `runs` v1's file and the price files, `serialize()` |
| `economics/v1/prices.ts` | The price files read into rows, each price found by AWS's own attributes |
| `economics/v1/ratios.ts` | Which figures apply to a benchmark, and the volumes' prices |
| `findings/v1/index.ts` | Method `findings` v1: `derive()` from `runs` v1's and `economics` v1's files, `serialize()` |
| `findings/v1/detect.ts` | Each rule's detection, its thresholds |
| `findings/v2/index.ts` | Method `findings` v2: full-timeline dated findings (`derive()`, `serialize()`) |
| `findings/v2/detect.ts` | Version 2 detection rules (`cloud_step`, `transient_spike`, interleaved `multimodal_levels`, `cloud_drift`, `code_or_kernel_shift`, `best_value`) |

`scripts/derive.ts` runs the Methods; `scripts/build-page.ts` turns their files into the page;
`scripts/build-api.ts` cuts the data API from them.

## Versions

A version may still change until its data is first published; from then on a change
is a new version. Once Derivations of a version are published, a change to what it
outputs is a new version, never an edit: version 2 of `runs` goes in `runs/v2/`, beside `runs/v1/`
(of `requests`, in `requests/v2/`), with its own `output.ts`, and `scripts/derive.ts` and
the page learn to choose it. Rewriting a Method never touches a stored Run; only the Run
record is forever.

A Method's words (its definitions, and what it splits on, leaves out and does not split
on, its phases and facts) are part of what it outputs, and the data API publishes them
word for word to readers who have the API and nothing else. So they name nothing such a
reader cannot fetch: no file or directory of this repository, no README or document
section, no issue, pull request or ADR, no function of the code or option of a program; a
definition states its rule instead (`tests/api-words.test.ts` scans every word a built tree
publishes). Rewording a definition, every number the same, is still a change to what the
version outputs: free until its data is first published, as on 2026-11-23, when both
versions' definitions stopped naming `scripts/check-events.py` and the binary's README
before the API was public; a new version after.

`economics` v1 was corrected in place on its launch day, 2026-12-02, before any Run on an
attached EBS volume had been published; any later change to `economics` is a new version.

## The reduced record of a stream

A Method reads a Run's events from its stdout blob, 4 KB for most benchmarks and 150 to
750 KB for `http_get`. Each Method reduces a stream once to a small record of exactly what
its Derivations need of it (`StreamReducer` in `records.ts`), and a store keeps the records
between runs (`scripts/derive.ts --records DIR`, as
`DIR/<method>-v<version>-<code>/<stdout hex>.json`). A stream is fetched only when a
Method asked for has no record of it, and then once for all of them.

- **The key** is the stdout blob's hash and the reducer's key, `requests-v1-<16 hex digits>`
  or `runs-v1-<16 hex digits>`: the Method, its version, and the first 16 hex digits of
  the digest of the code that makes the record (`codeDigest`): the source text of the
  reducer's module and of every module it imports by a relative path, transitively, and
  what the schemas `run.ts` compiles say a value must be. Nobody has to remember to change
  it: any change to that code (for `requests` v1: `records.ts`, `run.ts`, `runs/v1/facts.ts`,
  `runs/v1/numbers.ts`, `runs/v1/stream.ts`, `requests/v1/numbers.ts`, `requests.ts`, `record.ts`,
  and the two schemas) gives a new key, under which no record exists yet, so a record made
  by other code is never read. **A schema's words are not in it**: each schema is
  digested as it parses, with every string-valued `title` and `description` it holds as a
  schema's annotation taken out (not a member so named, nor anything under `const`, `enum`,
  `default` or `examples`) and written as JSON with no white space, its members in the
  order the file gives them, since a validator reports what a value lacks in that order and
  those words go into a record's problems. So rewording or reflowing a schema keeps every
  record, and a change to what it accepts (a type, a `required` list, a pattern, a member)
  does not (`withoutAnnotations`; `tests/requests-method.test.ts`). A schema holding a
  number too large for a double (`1e400`, which reads as infinity and would be written as
  `null`, the same as a schema saying `null` there) is refused with a plain error, and no
  key is made from it. Until 2026-11-27 a
  schema was digested byte for byte, and two pull requests that only reworded the two
  schemas (#103, #109) each made every stream be read again. **The cost**, accepted: after
  a change to the code every stream is fetched and reduced once more (11,758 streams, about
  830 MB, on 2026-11-27, growing by about 44 MB a day of `http_get` streams), on the next
  run of the workflow: under two minutes from inside AWS, longer from a GitHub runner,
  which reads the bucket across the internet. A read that fails for a reason that may pass
  is made again, a bounded number of times (`scripts/derive.ts --bucket`), and what the
  derive step fetched and reduced is saved in the workflow's cache however the step ended,
  so a rebuild cut off part way leaves the next run only what it did not read (README,
  "The workflow"). A change elsewhere (the derive step, the output's shape, the page)
  costs nothing. `scripts/derive.ts` removes the directories of records made by other code
  for the Methods it runs, which are never read, so the workflow's cache does not grow with
  every change. Packages imported by name (ajv) are not in the digest; the lockfile pins
  them.
- **A record is kept with the sha256 of its content** (canonical JSON), and used only when
  it parses, names its reducer and its blob, has that digest, and **holds together** by the
  reducer's own checks: for `requests` v1, every count is the sum of its histogram's bins,
  the least and greatest times lie in the histogram's first and last bins, every percentile
  the support rule asks for is there with its `at_or_above` and none it does not, least ≤
  each percentile ≤ greatest in order, each per-Run percentile lies between the bins of the
  two ranked times it falls between, every succeeded request is in every phase and in one
  value of each fact, and the failures add up; for `runs` v1, the samples are whole,
  in order, and as many as the stream counted. Any other record is ignored, and the stream
  read again: a damaged record costs a fetch, never a figure.
- **The same bytes, kept or not.** A record is always used as it reads back from its kept
  form, on the run that makes it as on every later one, so the Derivations are the same
  bytes with or without kept records (`tests/requests-method.test.ts`,
  `tests/stdout-events.test.ts`).
- **What a record holds.** For `runs` v1, its stream summary: the stream's problems, its
  count of counted samples, each counted sample as `[sample, ns, repetitions]`, and the bytes
  per repetition observed. For `requests` v1, see below.

## Version 1, briefly

- **Series**: every Series, as LedgerMath defines it (`series.ts`, above), every Run of it shown.
- **One number per Run**: the median, over its counted samples, of
  (`sample_ended.t` − `sample_started.t`) / `repetitions`. Warmup samples are left out.
  Where the benchmark observed `bytes_per_repetition`, bytes per second is
  `bytes_per_repetition × 10^9 /` that median.
- **Percentiles** (5th, 50th, 95th) across the counted Runs of a Series and of each
  group, by linear interpolation between closest ranks (R type 7), with the Runs behind
  them.
- **Groups**: the Runs whose split facts are all equal. They may interleave in time.
- **What differed**: for each pair of consecutive Runs, every split fact and every
  before-dump section whose value changed, split on or not, with the top-level keys
  that changed, except for the sections it does not read: `cpuinfo`, `memory`,
  `block_stat`, `nvme_stats` and `net_counters`, which change on every read and are never
  fetched.
- **Which Runs count**: exit code 0, every stdout line an event matching the events
  schema, and every order rule of `scripts/check-events.py` (`runs/v1/stream.ts` is a port of it,
  and `tests/stream.test.ts` checks the two agree), with the Run's own `samples` as the
  count of counted samples to expect. The events are read from each Run's stdout blob,
  which `gather` fetches with its dumps (`readStream`, `methods/run.ts`), reduces to what
  the Derivations need (`summarizeStream`, `runs/v1/facts.ts`) and lets go, for every Run:
  those written before the runner stopped copying them into the record count as they did
  when version 1 read them there, byte for byte (`tests/samples/older-shape-derivations.json`).
- **Failed Runs**: shown, with the reasons, in their group, in no percentile. A point shows
  the first 10 reasons, each cut to its first 500 characters, then how many more there are
  (`failureText` in `runs/v1/facts.ts`, for both Methods): a stream can have a problem on every
  line, and one failed Run must not write more into a published file than its ceiling allows.

### What version 1 splits on, and why

The binary, the runner, the sample count, the image (`provider.image_id`), and these
sections of the before-dump: `cpuid`, `lscpu`, `sys_cpu`, `kernel`, `process` and
`packages`, each compared whole apart from the short list of per-boot values below.
Never `source_commit` or `source`. Any other difference in those sections splits,
whether anyone foresaw it or not.

The sections were chosen from the Runs. Within every boot available (the real
`c6i.8xlarge` boots of 2026-11-10 23:36 UTC and 2026-11-11 00:23 UTC, eight Runs each,
and the three sample boots in `tests/samples`), eight sections held the same hash before
and after every Run and across all Runs of the boot: `cpuid`, `lscpu`, `sys_cpu`,
`kernel`, `devices`, `process`, `packages`, `provider`. `cpuinfo` (each CPU's current MHz)
and `memory` (meminfo, loadavg, uptime) changed on every read, before against after in
every Run. Of the steady eight, two name the box itself, and would split every boot from
every other, so they are not split on:

- `provider`: the instance ID, private address and launch time. Its instance type and
  zone ID make the Series, and its image is split on.
- `devices`: the root volume's serial, new on every launch.

Sections added to the dump since then for the disk benchmarks are not split on either,
and "what differed" lists each one that changed:

- `block_stat` (every block device's I/O counters) and `nvme_stats` (every Amazon NVMe
  disk's counters and latency histograms) change on every read, before against after,
  like `cpuinfo` and `memory`, so their contents are not fetched.
- `provision` (the box script's record of preparing its disks, with every command's start
  and end times and the disks' serials), `ec2_volumes` (the volumes' IDs, creation times
  and status) and `ec2_instance` (the instance's ID, addresses and launch time) are new on
  every boot.
- `ec2_instance_type`, the catalog record of the instance type, is taken once per boot:
  the instance type already makes the Series, AWS may revise the record without the
  machine changing, and a failed call records its error instead.

Nor are those added for the Service benchmarks:

- `net_counters` (the network card's own statistics, `ethtool -S`, and the kernel's
  `/proc/net/dev`, `snmp` and `netstat`) changes on every read, so its contents are not
  fetched.
- `network` (routes, MTUs, TCP and socket settings, the resolver's files, the network
  driver), and `ec2_route_tables` and `ec2_vpc_endpoints` (the EC2 API's record of the
  path out of the subnet, once per boot) were added after version 1's facts were chosen;
  a Method that reads requests one by one is the place to split on them.

### What is left out of a section before it is compared

Between the two real boots, `sys_cpu`, `process`, `packages`, the binaries, the runner
and the image were identical. Three sections differed, each only in a value assigned or
measured anew at every boot. Version 1 leaves out exactly these (`LEFT_OUT` in
`runs/v1/facts.ts`), and nothing else:

| Section | Left out | Why, with what the Runs show |
|---------|----------|------------------------------|
| `cpuid` | Every line of hypervisor leaf `0x40000010` (one per CPU) | Its `eax` is the TSC frequency in kHz, as calibrated for the boot: `0x002c401c` = 2,899,996 on the first boot, `0x002c400a` = 2,899,978 on the second. Those 32 lines were the only difference among the 2,240 lines of each dump. |
| `lscpu` | The `BogoMIPS` field | The kernel's delay-loop calibration at boot, from the same TSC frequency: `5799.99` and `5799.95`. It was the only difference. |
| `kernel` | The `$ uname -a` entry | It holds the host name, which comes from the private address and is new on every launch. The kernel version, command line, sysctls, transparent hugepages, clocksource and NUMA layout in the rest of the section were identical. |

The fact read from one of these sections is `canonical-json-sha256:<hex>`: the sha256 of
what remains, as JSON with keys sorted and no whitespace; `lscpu`'s output is parsed and
re-written that way too, without any entry whose field is `BogoMIPS:` (if it does not
parse as JSON, it is compared as it is). With these left out, each of the eight real
Series is one group of two Runs; without them, every boot was a group of its own.

"What differed" still lists every section whose raw hash changed, and marks each change:
it splits, it lies only in what is left out, or the section is not split on. If a value
on this list turns out to matter, or another per-boot value turns up, that is a new
version, never an edit to this one.

### Where the measured code lands

A figure can move with where the measured code lands in the binary, while the code itself
stays the same. `memory_read` shows it: its static and dynamic builds run the same 15-byte
`scalar` loop, but at different places in a 64-byte line, and on three Intel instance types
that alone made one build's Series faster than the other's
(`benchmarks/memory_read/README.md`, issue #84). `mutex` `one_cpu` with no idle thread
moves too. On Ice Lake it moved by up to 20%, in steps of one clock cycle per critical
section, and on `m5.large` from 11% faster to 31% slower than the published binary, as
`pthread_mutex_lock`, `pthread_mutex_unlock` and the benchmark's loop were moved within
their 64-byte lines with their bytes unchanged. That the processor's front end causes it
is inferred, not shown (`benchmarks/mutex/README.md`, issue #84).

What a reader can see of it:

- **Two builds are two Series.** `build` is part of a Series' key (`runs/v1/facts.ts`), so a
  static and a dynamic build are never mixed in one Series.
- **A new binary is a new group.** Every Run records the bytes that ran (`binary.blob`),
  and the binary is one of version 1's split facts: within one Series, a Run with another
  binary goes into another group. One binary can also be in several groups, when another
  split fact changes. The Method still gives percentiles for the whole Series as well as
  for each group.
- **The hash says only that the bytes differ.** It does not say where a loop landed, or
  why a figure moved. Version 1 does not hold placement fixed. A change elsewhere in the
  binary (the harness, the compiler, the C library, the way it is linked) can land the
  measured code somewhere else and move the figure, with no change to the benchmark's own
  code. Within one binary, nothing in the Series says whether its code landed in a fast
  place or a slow one.

### Boots that differ in a way no fact records

The Runs of one Series can come from boots that differ in a way nothing recorded shows.
`mutex` `one_cpu` with an idle thread shows it: on `c6i.8xlarge` and `i4i.2xlarge`, with
one binary, the Runs sit at one of two usual levels about 30% apart, from boot to boot,
with one Run so far between them. Within each boot tested, with the sibling hardware
thread idle or offline, every process gave the same level. No fact in the Run or its dumps tells the levels apart. That the level comes from
the physical host a boot lands on is inferred, not shown, and the cause is not known
(`benchmarks/mutex/README.md`, issue #84).

What a reader can see of it:

- **Version 1 does not split on it.** It splits only on recorded facts, so Runs at both
  levels fall in one group whenever their split facts agree. In that `mutex` Series on
  `c6i.8xlarge`, in its 57 Runs up to 2026-11-25 16:18 UTC, group B held 14 of the 15 fast
  Runs, all 41 slow ones and the one Run between.
- **The percentiles mix them.** The 5th, 50th and 95th percentiles are taken across every
  counted Run of the Series, and of the group. When one level is rarer, the median is the
  common level and the 5th or the 95th percentile can be the rarer one. The spread between
  the percentiles is then two levels, not noise from Run to Run. In that `mutex` Series the
  median is the slow level and the 5th percentile the fast one.
- **Each counted Run's own number shows it.** Every counted Run's number is published with
  the percentiles (a Run that does not count is published with its reason and no number).
  Runs that cluster at separate levels, with few or none between, are the sign; version 1
  does not look for levels.

## Method `requests`, version 1

For the Series whose samples are requests: a distribution of each phase of a request,
within each Run and pooled across Runs.

### Which Runs

A Series (LedgerMath's own, `series.ts`: benchmark, params, build, target and service) is this
Method's when the stream of any of its Runs holds a request: a `response_ended` or a
`request_failed` event carrying a whole-number `request`, the two ways a request ends in the
binary's contract (`benchmarks/http_get/README.md`). Then every Run of the Series is in it,
counted or not, so a Run whose stream breaks is shown with why. Nothing is keyed on a
benchmark's name; a Series whose Runs' streams never hold a request is not this Method's.

**A Run counts** when its binary exited 0 or 4 (the Method reads nothing into a 4 that it
does not read into a 0, but for the rule below that an exit 0 has no failure; `http_get`
exits 4 when a request it made, the warmup's included, failed or was answered with a status
that is not 2xx, when a setup of a kept connection failed, or when it made fewer requests
than it was asked for, and 1 before any of these when a body did not match), its stream
passes every check `runs` v1 makes (each line an event of the schema, every order rule of
`scripts/check-events.py`), it has as many counted samples as the Run asked for (fewer: the
Run was cut short, at its budget or because nothing was reachable), every timestamp is a
safe integer (at most 2^53 − 1 ns, about 104 days of the clock: past that the parser has
already rounded it), every request reads as below, its counted requests that succeeded all
have the same phases, and an exit 0 has no failed request, no failed warmup request and no
failed setup of a kept connection (the binary's README makes each of these exit 4). Any
other Run is failed: shown, with the reasons, in no figure. A Run that exited 1 (a body that
did not match the Fixture) or was killed is failed.

**The same phases.** A Run's figures tally each phase over its succeeded counted requests,
one time of each, and the record that keeps them (below) holds to that. A request over a new
connection has `dns`, `connect` and `tls`; one over a kept connection does not. `http_get`
never mixes the two in one Run (a kept connection is reopened outside any sample), but a
stream from another benchmark may, and until 2026-11-24 such a Run made a record that did
not read back, which stopped the whole Method. Such a Run is now failed, with the count of
each set of phases as its reason. Keeping both sets in one record, so that such a Run can
count, is a larger change, left for when a benchmark needs it.

**No stream stops a Method.** Whatever a Run's stdout holds, each Method's reducer gives a
record that reads back, and the Run is counted or failed with its reasons. The events
schema closes the six universal events and leaves a benchmark's own open, so a field may be
absent, null, of any type, or a name such as `constructor` that an object lookup could take
for its own. Three such streams stopped a Method until 2026-11-24: an `observed` event
without its `values` (both Methods; the schema refuses it, but the reducer read it first),
`request_sent.signing` null, and a `request_failed` in phase `constructor`.
`tests/requests-method.test.ts` sets each field of each event of three streams to each such
value, and to each event name, and holds both reducers to this.

### One request

Each counted sample (`warmup` false) is one request. Its phases are differences of event
timestamps, in nanoseconds of the Run's clock, exactly as the binary's README defines them:

| Phase | Interval |
|---|---|
| `dns` | `name_resolved.t − sample_started.t` (new connection only) |
| `connect` | `connection_opened.t − name_resolved.t` (new connection only) |
| `tls` | `connection_secured.t − connection_opened.t` (new connection only) |
| `send` | `request_sent.t − connection_secured.t`; over a reused connection `request_sent.t − sample_started.t` |
| `first_byte` | `first_byte.t − request_sent.t` |
| `headers` | `response_headers.t − first_byte.t` |
| `body` | `response_ended.t − response_headers.t` |
| `total` | `sample_ended.t − sample_started.t` |

- **Succeeded**: its status (`response_headers.status`) is 2xx and its body matched
  (`response_ended.fixture` and `.s3_checksum` both `match`). Its events, `certificate`
  aside, must then be `name_resolved`, `connection_opened`, `connection_secured`,
  `request_sent`, `first_byte`, `response_headers`, `response_ended` in that order (a new
  connection: the three first on one connection) or the last four (a reused connection,
  opened and secured outside any sample), every phase at least 0, `sample_ended` at
  `response_ended`'s `t`, and one `request` throughout. Only succeeded requests are timed.
- **Failed**: it holds a `request_failed` (counted by its `phase` and `error`), or its
  status is not 2xx (phase `response`, kind `status_<code>`), or a line of it was withheld
  (phase `record`, its kind from the request's first withheld line, in stream order, that is
  not a certificate's: `line_withheld_<event>` when that line names the event it replaced as
  a word, and `line_withheld` when it does not; a withheld `certificate` line is aside, like
  a certificate, and no failure). Counted per Run and pooled, never timed.
  The warmup request's failure, and reused-connection setups that failed outside any sample
  (`connection_failed`), are counted apart. A `request_failed` must be the sample's last
  event, at `sample_ended`'s `t`, and the events before it the start of the order above up
  to where its phase says the request got, as the binary writes them: `dns` after none or
  `name_resolved`; `connect` and `tls` after `connection_opened` (written for a failed
  connect too); `send` after `connection_secured`, or none over a reused connection;
  `first_byte` after `request_sent`; `headers` after `first_byte`; `body` after
  `response_headers`. What it opened is one connection, and a request it sent went over one
  still open.
- **One request, one number.** Every event in a sample that names a request names the
  sample's own number, as the binary numbers them.
- **A kept connection** is open from its `connection_opened` to its `connection_closed`; a
  request sent on it after that breaks the contract.
- **Its facts**, from the connection it went over and from what it sent: `address_block`
  (the /16 of the IPv4 address connected to, `a.b.0.0/16`; any other address whole),
  `cipher`, `tls_version` and `tls_group` (`connection_secured`'s `cipher`, `tls`, `group`),
  `method` and `target` (`request_sent`'s, or `(none)`), and `signing`
  (`request_sent.signing.algorithm`, `unsigned` when the request carries none, or
  `(no algorithm)` when its signing is null, not an object, or names no algorithm).

Anything else in a sample is a problem: the Run breaks the contract.

### Within a Run

For each phase, over the Run's succeeded counted requests: the count, least and greatest
time, and the 50th, 90th, 95th, 99th and 99.9th percentiles, each exactly, by linear
interpolation between closest ranks (R type 7, `runs` v1's rule, per mille here): with n
times sorted and h = (n − 1) × q / 1000, x[⌊h⌋] + (h − ⌊h⌋) × (x[⌊h⌋+1] − x[⌊h⌋]).

**The support rule.** The q-th per-mille percentile of n requests is reported only when
n × (1000 − q) ≥ 1000, that is when at least one request is expected above it: a median
needs 2 requests, a 90th 10, a 95th 20, a 99th 100 and a 99.9th 1000. So a Run of 200
requests has no 99.9th, and a Run of 40 (16 MiB) no 99th. Beside each percentile reported,
`at_or_above` is how many requests are ranked at or above it, n − ⌈h⌉, ties counted by
rank: for the 99th of 200 requests, 2.

### The histogram

Each phase's times are tallied in fixed bins, the same for every Run, so the tallies of any
Runs add. Below 128 ns every nanosecond is a bin (bin = ns). From 128 ns, with e = ⌊log2 ns⌋,
each doubling [2^e, 2^(e+1)) is cut into 64 bins of width 2^(e−6):
bin = 64 × (e − 5) + ⌊ns / 2^(e−6)⌋ − 64. A bin is at most 1/64 as wide as the least time
in it. Every power of two is exact in a double, so the bin of a time is computed exactly.

### Pooled

Across the counted Runs of a Series, and of each group (`runs` v1's split facts and
letters: the same groups `runs` v1 gives the same Runs), the Runs' tallies are summed. The
count, least and greatest are exact. Each percentile follows the same rules as within a Run,
with each ranked time read as the middle of its bin (the time itself in a bin of width 1),
held between the least and greatest, the least and greatest themselves exact: so a pooled
percentile is **within 1/128 (0.78%)** of the exact percentile of the same requests. A
Series of one Run therefore pools to figures within that of the Run's own. Each pooled
phase gives its histogram, `[bin, count]` pairs.

**Through each Run**, the pooled figures (without histograms) of the counted Runs that
started at or before it, for the Series and, when it has more than one group, for its
group: what a citation of the Series as of that Run's start is checked against.

**What the requests showed differed.** The pooled figures again for the requests that had
each value of a fact each request records (`address_block`, `cipher`, `tls_version`,
`tls_group`, `method`, `target`, `signing`), for every fact that took more than one value
among the pool's requests, with how many Runs and requests each value had. Only the newest
moment's breakdown is kept. Each pool also lists every value each fact took, one value
included (`facts`): what the requests recorded.

**What the Runs record beside their requests** (`recorded`, per Series): the box's Region as
each Run's provider names it, and the Service each Run names with its inputs that are not
secret, as delivered. Words for a reader, not figures; nothing about the path between box
and server, which each Run's dumps record (`network`, `ec2_route_tables`,
`ec2_vpc_endpoints`).

### Memory and the record

Each stream is read once, reduced to its record and let go. The record holds: whether the
stream holds requests, its problems, its count of counted samples, the counts of succeeded
and failed requests, each phase's exact statistics and tally, each request fact's values
with the tallies of the requests that had each (none when one value had them all), and the
failures counted by phase and kind. Its size grows with the bins a Run's times fall in, at
most 64 per doubling, never with the number of requests: 4 to 21 KB for the 35 real
`http_get` Runs of 2026-11-11, 9.5 KB on average, against 160 to 750 KB of stream; 305 bytes
for a stream that holds no request. The pooled figures are made from the records alone.

### What it writes

One file of Derivations (`ledgermath.derivations/1`, method `{"name": "requests",
"version": 1}`): the definitions above in words, the phases, the percentiles with the fewest
requests each needs, the histogram's definition and precision, the request facts, `runs`
v1's split facts, and per Series its Runs cited by id, path and sha256, what they record
beside their requests, each Run's exact figures, failures and the figures through it, the
pooled figures with histograms, breakdowns and the facts' values, and each group's. JSON, two-space indented, except that a value whose members
are all primitives or arrays of them (one phase's statistics, a histogram) is written on one
line. The same Runs give the same bytes, records kept or not, whatever order the files come
in.

## Method `ops`, version 1

**Which Series.** A Series any of whose Runs' streams holds an `op_histogram` carrying a
string `metric`; every Run of it is then shown, counted or not. No benchmark is named.

**Per Run, per metric** (a Run may give several, one `op_histogram` each, as
`net_region_mesh` gives `tcp_rtt` and `tls_rtt`): the count (overflow included), the
overflow, the least, greatest and mean time exactly, and each percentile the count supports
(`p50_ns` … `p99_9_ns`, by the same support rule as `requests` v1) read from the Run's own
histogram, within 0.78%. **Pooled**, across the counted Runs of the Series and of each
group (`runs` v1's split facts, the same letters): the histograms summed bin by bin, the same
figures read from the sum, and the sum's bins, on a pool only. When the Runs' overflows start
at different times, the sum is coarsened at the lowest start among those that overflowed:
every time in a bin reaching past it is counted in overflow, so no binned time ranks above an
overflowed one it may be below. Each Run's bytes per second: the median of its counted
samples' `throughput_sample.throughput_bps` when its stream holds that event (`s3_throughput`;
0 for a sample in which nothing completed, whatever placeholder repetitions it wrote), else,
where the benchmark observed `bytes_per_repetition`, as `runs` v1 gives it; and the least,
median and greatest across a pool. The bins are `requests` v1's (64 per doubling), so
histograms add across Runs and across benchmarks alike.

**Which Runs count**: exit 0, or 4 with at least one operation timed; every check of `runs`
v1's stream rules; every `op_histogram` read whole (its bins in order, of the shared bins,
their counts and overflow adding up to its count, its least and greatest within them); no two
naming one metric.

**Memory and the record.** Each stream is read once into a record of its histograms and
problems (`ops/v1/record.ts`, keyed `ops-v1-<digest>`), kept between runs like every other
Method's.

## Method `requests`, version 2

**Which Series.** A Series any of whose Runs' streams holds a request that ends in
`http_op_ended` or `http_op_failed` carrying an integer `request` (`http_head`, `http_put`).
A Series whose requests end in `response_ended` or `request_failed` stays version 1's.

**What changes from version 1**, everything else being version 1's (its phases, histogram,
support rule and percentiles, `requests/v1/numbers.ts`, unchanged): a request ends in
`http_op_ended` or `http_op_failed`; a response with no body (a `HEAD`'s) has no `body`
phase; a request succeeded when its response is complete and 2xx, so a conditional write
refused with `412` is a failure of phase `response`, kind `status_412`; a complete response
must end at or after its headers, held by name since a `HEAD` has no `body` phase; each counted complete
response is counted by status (`statuses`), the bytes the succeeded requests sent are summed
(`bytes_sent`), and each Run gives how many distinct targets its requests went to. Its
request facts add the service a request was signed for (`signing_service`) and a write's
`condition`, and leave out its `target`.

## Method `probes`, version 1

**Which Series.** A Series any of whose Runs' streams holds an `ec2_probe` event carrying a
string `status`; every Run of it is then shown, counted or not. Covers both `spot_price` and
`launch_ready` modes of `ec2_launch_probe` (and any later benchmark that emits `ec2_probe`)
with one Method.

**Per Run and pooled** (across the counted Runs of the Series and of each group, `runs` v1's
split facts and letters): probe outcome counts (`total`, `ok`, `capacity_error`, `timeout`,
`error`, `offering_available_true`, `offering_available_false`), Spot price summary over
counted `ok` events when any observed `spot_price_usd` (`count`, `latest_usd`, `min_usd`,
`p50_usd`, `max_usd`, plus `runs` and `latest_at` on a pool), and launch-to-running latency
summary over counted `ok` events when any observed `launch_to_running_ns` (`count`, `min_ns`,
`p50_ns`, `p95_ns`, `max_ns`, plus `runs` on a pool). Warmup samples' `ec2_probe` events are
left out.

**Which Runs count**: exit 0 or 4; every check of `runs` v1's stream rules; counted sample
count matching the Run's `samples`; every counted sample having exactly one valid `ec2_probe`
event.

**Memory and the record.** Each stream is read once into a record of its probe counts, Spot
prices, launch latencies and problems (`probes/v1/record.ts`, keyed `probes-v1-<digest>`),
kept between runs like every other Method's.

## Method `economics`, version 1

**Its input** is `runs` v1's Derivations, the daily price files
(`prices/<yyyy>/<mm>/<dd>/aws.json`, each with the SHA-256 of its bytes, which its file records
in `price_files`; the data API's build and check refuse a tree whose copy of a price file has
another), the EBS volume each disk benchmark measured, as the counted Runs of its newest group
recorded it in their before-dumps (`economics/v1/evidence.ts`, `gather`: the root volume from
`ec2_instance`'s root device and `ec2_volumes`, an attached volume from the `provision`
record's entry of its name, in state `ready`, as `ec2_volumes` describes that volume ID (never
another volume at the same device), what AWS bills; the record's declared spec only when
`ec2_volumes` cannot be read, or describes the volume but for its throughput and the declared
spec agrees on type, size and IOPS; a spec is complete with a size above 0, IOPS above 0 for
gp3 and io2, and a gp3 throughput above 0; only those Runs' dumps are read, each blob once;
never `schedule.json`, so a later schedule reprices nothing), and,
optionally, the files of `ops` v1 and both versions of `requests`, read only to say which of
them derived each Series (`derived_by`). No clock, no network, no schedule.

**Per Series**: the newest group (the group of its newest counted Run) and that group's
median time per repetition and bytes per second (`basis`, the Runs behind it the group's
counted Runs); the On-Demand price per hour of its instance type in its Region, from the
newest price file holding it; for a disk benchmark on an EBS volume, the root volume or an
attached one, the volume's price too (`total_usd_per_hour` is the instance and the medium
measured; the instance store is in the instance's price, so a benchmark on it, or on no disk,
is the instance alone); every counted Run of the newest group must have recorded the same
complete spec (`source` `ec2_volumes` only when every one's was read there): when any recorded
none, or two disagree, the volume, the total and the ratios made from it are not covered, with
why, the instance's price still covered, and a type other than gp3 and io2 is recorded but not priced; and the ratios that apply to the benchmark: a price per GB/s and per 10^12 bytes moved
for a sustained rate, per 10,000 IOPS for one I/O to the device a repetition (not
`disk_write` with `sync` `none`, whose writes the page cache absorbs), per million operations for a
fixed number of operations a repetition (and AWS's own price for a million S3 requests), per
GB transferred for bytes a benchmark moves between zones or to S3 Express One Zone. Every
figure cites each price it used (the price file, SKU, rate code, USD price, unit, rule). A
price no file holds is not covered, with why, never guessed.

## Method `findings`, version 1

**Its input** is `runs` v1's Derivations and `economics` v1's. Four kinds of finding, each by
a fixed rule, nothing random (`findings/v1/detect.ts`, `THRESHOLDS`):
`code_or_kernel_shift` (the median moved when the binary or kernel changed, by at least 5%
and by more than twice the larger of the two groups' median absolute deviations),
`cloud_drift` (within one group, nothing recorded changing, the newest Runs moved away from
those before them by at least 5% and by more than 2 standard deviations, robust and plain,
never against a baseline whose standard deviation is 0, which Welford's algorithm gives
exactly for equal times), `multimodal_levels` (one group's Runs sit at two or three levels no fact tells
apart) and `best_value` (of the Series sharing a benchmark, params, build and Service, the
instance type whose price per unit of work is lowest). Each finding has a 12-hex-digit id, a
severity (`high`, `medium`, `info`), a summary in words a reader of the data alone can
follow (a param, Service, instance type or zone that would name an option, an issue, a file
or the like is left out of it), and the figures it was read from, which the data API's
schema requires by kind; the list is ranked by severity, kind and size.

## Method `findings`, version 2

**Its input** is `runs` v1's Derivations and `economics` v1's (leaving `findings` v1 untouched).
Every finding carries `started_at` and `ended_at` (ISO-8601 UTC timestamps from the underlying
Runs) so UIs and agents can filter findings overlapping any sliding window `[start, end]`. Six
kinds, each deterministic (`findings/v2/detect.ts`, `THRESHOLDS`): `code_or_kernel_shift`
(Group-to-Group shift with binary/kernel change, dated to the `after` Group's span),
`cloud_step` (contiguous mid-Group changepoint that stays detected permanently without demotion
to `info`), `cloud_drift` (recent tail shift within a Group when neither `cloud_step` nor
interleaved `multimodal_levels` explains it), `transient_spike` (full-timeline scan for
recovered 1–8 Run anomalous bursts flanked by normal baseline Runs, suppressed on noisy or
interleaved multimodal Groups), `multimodal_levels` (strictly interleaved multi-level Groups
verified by per-level episode counting), and `best_value` (dated from compared Series' newest
Runs). Published at `v1/findings-v2.json` alongside `v1/findings.json`, with
`derivations.findings_v2` in Series files and rows, and per-window overlapping counts in
`v1/windows/{1d,7d,30d,365d}.json`.

## In the data API

All four are published inside the kinds of file the data API already served, so their first
tree needed no deploy of the edge first: under `derivations` in each Series file a block per
Method (`ops_v1`, `requests_v2`, `economics_v1`, `findings_v1`), `ops_v1`'s and
`requests_v2`'s points in the month files (first published by cause (d), a Method first
applying), a summary of each in every row of the lists, each Method's words once in
`v1/series.json`, and in `v1/index.json` the Methods and the first findings
(`scripts/lib/api.ts`). A dedicated `v1/findings.json` is served ahead of the build
(`SERVED_AHEAD`) for a later change to write.
