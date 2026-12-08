/**
 * The hand-written words of the API reference (scripts/lib/api-reference.ts): each file page's
 * title, its first paragraph and where its file is, the overview at /docs/api/ and the opening
 * of the machines page. Everything a field means is the schema's, copied by the generator; the
 * API's contract paragraphs are quoted from their one source, the constants of scripts/lib/api.ts,
 * by the generator, at the places marked below. These words are Markdown as written: a path in
 * them is in a code span, so nothing in it needs escaping.
 *
 * Every sentence here is read, and acted on, by agents: each says only what holds always, or
 * gives its exception. Where these words cover the same ground as the glossary
 * (site/content/docs/glossary.md: a boot and what it leaves, a benchmark's list and what it may
 * leave out, a Series' id), they say what it says.
 *
 * A link to another documentation page is a path from scripts/lib/docs-addresses.ts; a link to
 * a file of the API is its full address.
 */

import type { SampleKind } from "../fetch-api-sample";

export interface FilePage {
	/** The page's file, under the directory the reference is written to. */
	file: string;
	/** The page's address on the site. */
	address: string;
	/** The schema the page is generated from, by its path in this repository. */
	schema: string;
	/** The kind of file of the fixed sample its example comes from. */
	sample: SampleKind;
	title: string;
	/** The first paragraph: what the file is, standing alone (an index of pages shows it as the page's description). */
	intro: string;
	/** Where the file is and how a reader reaches it, one list item each (the schema's own link is added after them). */
	where: string[];
	/** True for the API's own files of v1, whose schemas forbid no member they do not list. */
	v1: boolean;
	/** True for a kind of file that is written once and never edited, so that its address serves the bytes the sample holds; absent for one that changes in place. */
	writtenOnce?: true;
	/** What the fields below leave out on purpose, said at the head of the fields: members a schema leaves open. */
	fieldsNote?: string;
}

/** A benchmark's list, and what it may leave out, as the glossary says it. */
const NO_LIST =
	"A benchmark gets a list only if its name is 1 to 64 characters starting with a lowercase letter, using lowercase letters, digits, and underscores.";

export const FILE_PAGES: readonly FilePage[] = [
	{
		file: "docs/api/table-of-contents.md",
		address: "/docs/api/table-of-contents",
		schema: "schemas/api/v1/index.schema.json",
		sample: "index",
		title: "The table of contents",
		intro:
			"`v1/index.json` is the entry point for LedgerMath's data API. It provides the API rules, links to the Series list, price files, and schemas, plus benchmark summaries, URL templates, and recent boot rounds.",
		where: [
			"Address: [https://api.ledgermath.com/v1/index.json](https://api.ledgermath.com/v1/index.json), the one address a reader needs to know.",
			"Reached from: the list of every Series, each benchmark list, each Series file, and each month file via `index`.",
			"Links to: the full Series list (`series.url`), listed benchmark files (`benchmarks.list[].url`, with omitted count in `benchmarks.unlisted`), and URL templates (`benchmarks.benchmark_file_url_template`, `series.series_file_url_template`, `evidence.blob_url_template`). Also links price files (`prices.files[].url`, `prices.newest.url`), schemas (`schemas[].url`), and boot summaries (`recent_rounds.rounds[].by_boot[].boot_summary`, `recent_rounds.left_out.summaries[].boot_summary`).",
			"Changes: updates with new data. No immutability guarantee covers its bytes.",
		],
		v1: true,
	},
	{
		file: "docs/api/series-list.md",
		address: "/docs/api/series-list",
		schema: "schemas/api/v1/series-list.schema.json",
		sample: "series-list",
		title: "The list of Series",
		intro:
			"`v1/series.json` lists every Series with its ID, key, counts, per-Method summary figures, and file URL. It also includes the Series `definition`, Run counts (`runs_read`, `unreadable`), and each Method's definitions.",
		where: [
			"Address: [https://api.ledgermath.com/v1/series.json](https://api.ledgermath.com/v1/series.json).",
			"Reached from: the table of contents (`series.url`).",
			"Links to: each Series file (`series[].url`), the table of contents (`index`), its schema (`schema_url`), and unreadable Run files (`unreadable[].evidence`).",
			`Each benchmark's rows also appear in [a benchmark's list of Series](/docs/api/benchmark-list), byte for byte identical within one update. A benchmark list may omit rows (counted in \`left_out\`). ${NO_LIST} This file is always complete.`,
		],
		v1: true,
	},
	{
		file: "docs/api/benchmark-list.md",
		address: "/docs/api/benchmark-list",
		schema: "schemas/api/v1/benchmark.schema.json",
		sample: "benchmark",
		title: "A benchmark's list of Series",
		intro:
			"`v1/benchmarks/<benchmark>.json` holds one benchmark's rows from the full Series list, identical byte for byte within one update. It may omit rows that exceed its budget and reports that count in `left_out`.",
		where: [
			`Address: \`https://api.ledgermath.com/v1/benchmarks/<benchmark>.json\`, using the benchmark name. ${NO_LIST}`,
			"Reached from: the table of contents (`benchmarks.list[].url`), or `benchmarks.benchmark_file_url_template` filled with the `benchmark` field from any row or Series file.",
			"Links to: each listed Series file (`series[].url`), the table of contents (`index`), and its schema (`schema_url`).",
			"Any Series omitted from a benchmark list appears in [the list of every Series](/docs/api/series-list), `v1/series.json`.",
		],
		v1: true,
	},
	{
		file: "docs/api/series.md",
		address: "/docs/api/series",
		schema: "schemas/api/v1/series.schema.json",
		sample: "series",
		title: "A Series file",
		intro:
			"`v1/series/<id>.json` holds one Series: its identity, each Method's summary figures and definitions, its newest Run points, and its month file list with sha256 digests and sizes.",
		where: [
			"Address: `https://api.ledgermath.com/v1/series/<id>.json`, with the Series ID (12 lowercase hex digits).",
			"Reached from: the `url` field of a row in the full Series list or a benchmark list, or `series.series_file_url_template` in the table of contents.",
			"Links to: month files (`months[].url`), the table of contents (`index`), its schema (`schema_url`), each newest point's Run file (`evidence`), and its boot summary (`boot_summary`, or null).",
		],
		v1: true,
	},
	{
		file: "docs/api/series-month.md",
		address: "/docs/api/series-month",
		schema: "schemas/api/v1/series-month.schema.json",
		sample: "series-month",
		title: "A month file",
		intro:
			"`v1/series/<id>/<yyyy-mm>.json` holds every Run point for one Series in one UTC month, with each Run's sha256, evidence URL, and boot summary URL. It also holds consecutive-Run diffs from Method `runs` v1.",
		where: [
			"Address: `https://api.ledgermath.com/v1/series/<id>/<yyyy-mm>.json`, with the Series ID and month.",
			"Reached from: the Series file (`months[].url`), which gives the `sha256` and `bytes` of the month file. Verify fetched bytes against both ([what to do when they differ](/docs/api/)).",
			"Links to: the Series file (`series_url`), the table of contents (`index`), its schema (`schema_url`), each point's Run file (`evidence`), and its boot summary (`boot_summary`, or null).",
		],
		v1: true,
	},
	{
		file: "docs/api/prices.md",
		address: "/docs/api/prices",
		schema: "schemas/prices.schema.json",
		sample: "prices",
		title: "A price file",
		intro:
			"`v1/prices/<yyyy-mm-dd>.json` holds one day's AWS On-Demand prices for measured resources. A versioned rule set selects these records verbatim from AWS price lists, and published files are never edited.",
		where: [
			"Address: `https://api.ledgermath.com/v1/prices/<yyyy-mm-dd>.json`, dated by the UTC fetch start. At most one file exists per day.",
			"Reached from: the table of contents (`prices.files[].url`, with the newest also at `prices.newest.url`).",
			"Links to: the versioned AWS price list files it was cut from (`sources[].url`).",
			"Cite a price by its file path (`prices.files[].path`), SKU, and rate code: see [Prices](/docs/prices). Fetch the file from the `url` field in the same entry.",
		],
		v1: false,
		writtenOnce: true,
		fieldsNote:
			"LedgerMath objects in this file allow only the listed members. AWS objects (`header`, products, terms, `termAttributes`, and price dimensions) are copied verbatim and may include unlisted members.",
	},
	{
		file: "docs/api/run.md",
		address: "/docs/api/run",
		schema: "schemas/run.schema.json",
		sample: "run",
		title: "A Run file",
		intro:
			"A Run file records one execution of one benchmark binary with one parameter set on one machine, whether it succeeded or failed. Every Method's figures rest on these files.",
		where: [
			"Address: `https://api.ledgermath.com/runs/<yyyy>/<mm>/<dd>/<id>.json`, with the UTC start day and Run ID.",
			"Reached from: the `evidence` field of a point in a month or Series file, or `methods.<method>_v<version>.unreadable[].evidence` in `v1/series.json`.",
			"Links to: blobs named by `sha256:<hex>` (binary, source archive, runner, compiler flags, stdout, stderr, and dumps). Fetch them using `evidence.blob_url_template` in the table of contents.",
			"Not a version 1 API file: a Run file is written once on the host that ran the binary and never edited.",
		],
		v1: false,
		writtenOnce: true,
	},
	{
		file: "docs/api/events.md",
		address: "/docs/api/events",
		schema: "schemas/events.schema.json",
		sample: "events",
		title: "An event: one line of a Run's stdout",
		intro:
			"A benchmark prints a stream of JSONL events to stdout, one object per line. The events schema defines each line's shape, and Methods count a Run only when every line matches.",
		where: [
			"Address: events are stored in the stdout blob named by the `stdout` field (`sha256:<hex>`) of a Run file, at `https://api.ledgermath.com/blobs/sha256/<hex>` (via `evidence.blob_url_template`).",
			"Reached from: the `stdout` field in a Run file.",
			"The schema describes one line. Separate line-ordering rules appear in the schema description below.",
		],
		v1: false,
		fieldsNote:
			"Benchmarks may emit custom events with any name except the six universal events below, using custom fields. Keys inside `observed` event `values` are also benchmark-specific (see [http_get](/docs/benchmarks/http_get)).",
	},
];

/** The overview, /docs/api/: its title and first paragraph. */
export const OVERVIEW = {
	file: "docs/api/index.md",
	address: "/docs/api/",
	title: "The data API",
	intro:
		"LedgerMath's data API at `https://api.ledgermath.com` is a tree of static JSON files linked from `v1/index.json`. It serves Series lists, Series and month files, daily price files, JSON Schemas, and raw Run evidence.",
} as const;

/** The boot, in the words agreed for it: what it is and what an execution leaves, and no account of how a boot can fail. */
const BOOT =
	"A boot is one fresh launch of an EC2 instance of one instance type: the box builds and runs the executions LedgerMath's schedule names for its type, then shuts down. An execution that runs normally leaves a Run.";

/**
 * The environment dump, as runner/run.py takes it (dump_sections, boot_sections, take_dump) and as
 * methods/runs/v1/facts.ts reads it: nothing more is said of what a Method does with it.
 */
const DUMP =
	"**The environment dump.** Around every Run, the host records raw system diagnostics in two dumps: `environment.before` (before launch) and `environment.after` (after exit). " +
	"Each hash points to a dump index blob at `https://api.ledgermath.com/blobs/sha256/<hex>`. " +
	"The index uses `schema` `ledgermath.dump/1`, with `taken_at` and a `sections` map of `sha256:<hex>` blob hashes. " +
	"Fetching a section takes two requests: first the dump index, then the section blob from `sections`. " +
	"Each section is a JSON object mapping file paths to file text and command lines (`$ …`) to exit codes and output. " +
	"Per-Run sections are `cpuid`, `cpuinfo` (`/proc/cpuinfo`), `lscpu` (`lscpu -J`), `sys_cpu` (`/sys/devices/system/cpu`), `kernel` (`uname -a` and kernel settings), and `memory` (`/proc/meminfo` and pressure). " +
	"They also include `devices`, `block_stat`, `nvme_stats`, `network`, `net_counters`, `process`, `packages`, and `provider` (IMDS metadata). " +
	"Per-boot sections shared across a boot's Runs are `ec2_instance_type`, `ec2_volumes`, `ec2_instance`, `ec2_route_tables`, `ec2_vpc_endpoints`, and `provision`. " +
	"Some indexes omit optional sections, and individual sections may record a skip reason or command error instead of data. " +
	"Method `runs` v1 reads six before-dump sections (`cpuid`, `lscpu`, `sys_cpu`, `kernel`, `process`, `packages`) to group Runs and compares all section hashes between consecutive Runs (see [Methods](/docs/methods)). " +
	"The dump format has no JSON Schema yet, so it has no dedicated schema page here.";

/**
 * The overview's words, with the API's own contract paragraphs quoted where `quote` puts them
 * (the generator passes the constants of scripts/lib/api.ts, never a copy) and the list of file
 * pages where `pages` puts it.
 */
export function overviewBody(parts: {
	quote: (text: string, source: string) => string;
	quotes: { about: string; versioning: string; figures: string; months: string; listUpdates: string; evidence: string };
	pages: string;
}): string[] {
	const { quote, quotes } = parts;
	return [
		"## What it is",
		"The table of contents describes LedgerMath and the API in its own words:",
		quote(quotes.about, "`about`, in the table of contents"),
		"There is no server: every file is static JSON updated several times a day. " +
			"Run files, boot summaries, blobs, and price files are written once and never changed. " +
			"A month file changes only for the four causes in the `months` field of the table of contents (quoted below). " +
			"Files include every link a reader needs, except for three templates in `v1/index.json`: blob hashes, Series IDs, and benchmark names.",
		"## How a reader walks it",
		[
			"1. **The table of contents**, [https://api.ledgermath.com/v1/index.json](https://api.ledgermath.com/v1/index.json) ([the page](/docs/api/table-of-contents)). It links `series.url`, `prices`, `schemas`, `recent_rounds`, and `benchmarks.list` (with `name`, `url`, `series`, and `benchmarks.unlisted`).",
			`2. **A benchmark's list**, \`https://api.ledgermath.com/v1/benchmarks/<benchmark>.json\` ([the page](/docs/api/benchmark-list)), at \`benchmarks.list[].url\` or \`benchmarks.benchmark_file_url_template\`. Each \`series\` row gives identity, counts, Method summaries, and \`url\`. Lists may omit rows (\`left_out\`). ${NO_LIST} [The list of every Series](/docs/api/series-list) (\`v1/series.json\`) is always complete.`,
			"3. **A Series file**, `https://api.ledgermath.com/v1/series/<id>.json` ([the page](/docs/api/series)), at the `url` field of a row or `series.series_file_url_template`. It gives each Method's summaries, definitions, groups, newest Run points, and `months` (with URL, sha256, and byte size).",
			"4. **A month file**, `https://api.ledgermath.com/v1/series/<id>/<yyyy-mm>.json` ([the page](/docs/api/series-month)), at `months[].url`. It holds every Run point started in that month. Verify its sha256 against `months` before use.",
			"5. **The evidence.** Each point links its Run file (`evidence`) at `https://api.ledgermath.com/runs/<yyyy>/<mm>/<dd>/<id>.json` ([the page](/docs/api/run)) and its `boot_summary` (or null). A Run file names blobs by `sha256:<hex>` at `https://api.ledgermath.com/blobs/sha256/<hex>` (via `evidence.blob_url_template`), including the JSONL event stream in stdout ([the page](/docs/api/events)).",
		].join("\n"),
		"Daily prices live at `https://api.ledgermath.com/v1/prices/<yyyy-mm-dd>.json` ([the page](/docs/api/prices)), listed under `prices.files` and `prices.newest` in `v1/index.json`. " +
			"Cite each price by file path, SKU, and rate code ([Prices](/docs/prices)). " +
			"See [Machines](/docs/machines) for target hosts, the [glossary](/docs/glossary) for terms, and [Methods](/docs/methods) for computation rules.",
		"## When a month file does not match its Series file",
		"A month file updates in place, so a Series file and month file fetched sequentially can come from different updates due to caching or an in-progress publish. " +
			"Each entry in the `months` list of a Series file therefore records the expected sha256 and byte size. " +
			"Follow this rule:",
		[
			"1. Compute the sha256 of the fetched month file bytes and compare it with `sha256` (and size with `bytes`) in the Series file.",
			"2. If they differ, fetch the Series file again, then fetch the month file, and compare again.",
			"3. While they still differ, use neither file and try again later.",
		].join("\n"),
		"A cached month file remains current while its sha256 matches the Series file. The table of contents states the full contract:",
		quote(quotes.months, "`months`, in the table of contents"),
		"The table of contents, benchmark lists, the full Series list, and Series files can also come from different updates:",
		quote(quotes.listUpdates, "from `benchmarks.about`, in the table of contents"),
		"## Versioning",
		quote(quotes.versioning, "`versioning`, in the table of contents"),
		"The table of contents also includes `layout`, which rises when file formatting changes. Readers holding cached month files from an older layout should fetch them again ([the table of contents](/docs/api/table-of-contents)).",
		"## The figures",
		quote(quotes.figures, "`figures`, in the table of contents"),
		"## The evidence",
		quote(quotes.evidence, "`evidence.about`, in the table of contents"),
		`**The boot summary.** ${BOOT} ` +
			"At shutdown, the host writes one boot summary at `https://api.ledgermath.com/boots/<yyyy>/<mm>/<dd>/<boot>.json`, dated by UTC start day. " +
			"Its fields are `runs`, `not_run` (skipped executions with reasons), `build_failures`, `left_out` (entries for other instance types), and `error`. " +
			"A boot cut off or stopped on an error may leave unlisted executions or no summary, so absence proves nothing. " +
			"Each point links its summary in `boot_summary` (or null when unavailable). " +
			"The boot summary has no JSON Schema yet, so it has no dedicated schema page here.",
		DUMP,
		"## The files",
		parts.pages,
	];
}

/** The machines page, /docs/machines: its title, and its first paragraph for a schedule of `count` instance types. */
export const MACHINES = {
	file: "docs/machines.md",
	address: "/docs/machines",
	title: "Machines",
	intro: (count: number): string =>
		`LedgerMath's schedule runs primary benchmarks on ${count} EC2 instance types in its primary Availability Zone, plus AZ probe targets and remote targets in six other AWS Regions. This page lists each target, its zone, and its scheduled UTC boot times. Manual boots may run at other times or on other types.`,
	boot: `${BOOT} See the [glossary](/docs/glossary), and see [the data API](/docs/api/) for Runs and boot summaries.`,
	columns: "| Instance type | vCPUs | Zone | Scheduled boots (UTC) |",
	after:
		"vCPUs is the instance type's default vCPU count from the schedule. " +
		"The table shows zone names, while Series are keyed by Availability Zone ID. " +
		"Every Series row and file includes `target.availability_zone_id` (or null), and the `provider` section of a Run records both `availability_zone_id` and `availability_zone` from IMDS. " +
		"The schedule does not declare CPU models or core counts. " +
		"Each Run records them in its environment dump under `lscpu` and `sys_cpu` (see [the data API](/docs/api/)). " +
		"AWS price catalog attributes (`physicalProcessor`, `vcpu`, `memory`) do not always match observed hardware. " +
		"For example, AWS lists Intel Xeon Platinum 8175 for `m5.large`, while 65 checked boots from 2026-11-11 to 2026-11-26 recorded Xeon Platinum 8259CL in `lscpu`.",
	azHeading: "## Additional Availability Zone targets",
	azIntro:
		"Besides the primary Availability Zone, the schedule boots lightweight probe boxes in the other two zones of the primary Region. " +
		"They measure S3 Express One Zone (same-AZ vs. cross-AZ), S3 Standard, and root-volume EBS latency across all three AZs. " +
		"Each probe box runs only the `az_probe` entries listed below, and its Series carry the `target.availability_zone_id` of that zone.",
	azColumns: "| Instance type | vCPUs | Zone | Scheduled boots (UTC) | Benchmarks |",
	remoteHeading: "## Remote-region targets",
	remoteIntro:
		"Besides the primary targets, the schedule boots boxes in six other AWS Regions to measure the 7 × 7 inter-Region network mesh and 7 × 7 S3 mesh. " +
		"Each remote box runs only the benchmarks listed below (skipping primary-only entries such as S3 Express One Zone in `us-east-2b`), and its Series carry the `target.availability_zone_id` of that zone.",
	remoteColumns: "| Instance type | Zone | Scheduled boots (UTC) | Benchmarks |",
	someTypesHeading: "## Benchmarks for some types only",
	someTypes: "Every entry of the schedule is for every primary type above, except these, each of which names the types (and, where relevant, the Service or target scope) it is for:",
} as const;
