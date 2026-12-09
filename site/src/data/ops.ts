/**
 * The operation pages (/op/<benchmark>): every Series of one benchmark, side by side, as the
 * Series list gives them. One page per benchmark the tree holds. Every figure a row carries is
 * copied from the Series list as the Methods derived it (runs v1, ops v1, requests v1 and v2,
 * economics v1), as src/data/timetable.ts copies them for the home page; nothing is computed here.
 *
 * What a row carries: its P50 → P99.9 per operation (ops v1's metric, or requests' total), or for
 * a benchmark that times a loop, runs v1's time per repetition (P5, P50, P95 across counted Runs);
 * the median bytes per second, from the Method its P99 is from (ops v1's own rate where ops v1
 * publishes one, else runs v1's); the economics v1 figure the benchmark's page shows (OP_META's
 * `cost`: per physical core for a single-threaded CPU Series the API prices on that basis, else
 * the whole box's, ./corecost.ts); for a request, each phase's own P50; and the params that tell it from the benchmark's
 * other Series. The params every Series of the benchmark shares are said once, for the page
 * (`fixed`), so that a page with 250 Series stays small.
 *
 * Plain TypeScript with no file system: the build (scripts/build.ts), the checks
 * (scripts/check-figures.ts) and the page itself (src/op/Page.tsx) all import it.
 */
import { type CoreCost, coreCostOf, shownCost } from "./corecost";
import { perOfParams } from "./per";
import { type CostKey, type MethodKey, TIMETABLE_ROWS } from "./timetable";
import { instanceTypeOf, regionOf, type SeriesRow } from "./tree";
import { type Flag, rowFlags } from "./windows";

type Scalar = string | number | boolean;
type Loose = Record<string, any>;

/** How a page compares its Series: across machine types, along a sweep (queue depth, connections), or across Services. */
export type OpKind = "machine" | "sweep" | "service";

export type OpMeta = {
	benchmark: string;
	/** The page's name for the operation. */
	title: string;
	kind: OpKind;
	/** The economics v1 figure of the Unit cost column; null when the Method gives none that fits. */
	cost: CostKey | null;
	/** The ops v1 metric whose per-operation percentiles a row shows. */
	metric?: string;
	/** The param a sweep page walks. */
	sweep?: "queue_depth" | "concurrency";
	/** What runs v1's time is the time of, where every Series of the benchmark agrees ("call"); a Series whose params change it says its own (./per.ts: "64 B hash"). */
	per?: string;
	/** Where one repetition is a power-of-ten count of smaller operations (mutex). */
	perCount?: { count: number; of: string };
	/** The home timetable's row whose settings the page opens on (by its key); default its first row of the benchmark. */
	prefer?: string;
	/** Dims the page opens with every value of, side by side, whatever the timetable's row fixes. */
	open?: readonly string[];
	/** The other ops v1 metrics a Series of it may give instead of `metric`, in order (s3_throughput's Range GETs give range_latency). */
	metrics?: readonly string[];
	/** The value the benchmark takes for a param a Series leaves out: what its filter and badges say for that Series (s3_throughput's scheme is https unless set). */
	implied?: Readonly<Record<string, Scalar>>;
	/** Setup params (SETUP_PARAMS) that say what is measured on this page, so it filters by them (s3_put_throughput's mode). */
	measures?: readonly string[];
	/**
	 * Setup params that are a filter only where they tell apart Series the other filters and the
	 * machine type do not (s3_throughput's duration_ms: a 3 s window against a 10 s one on the same
	 * machine); elsewhere they say nothing the Service does not, and are left out.
	 */
	splits?: readonly string[];
	/** Params that vary but are never a filter here, since another dim says them (s3_throughput's key_pool_size, set by its key_mode). */
	quiet?: readonly string[];
	/** The filter the page opens with for a dim the timetable's row does not set: a value, or "*" for every value. */
	start?: Readonly<Record<string, Scalar | null>>;
	/** The order of its param filters, after the Region, AZ and Service; a param it does not name follows them. */
	order?: readonly string[];
	/**
	 * Params that are a filter value only on rows taking these values of other params (as dimValue
	 * reads them, so a value the Series leaves out counts); on any other row they stand as null
	 * (s3_throughput's duration_ms is a timed window only for a whole-object GET: a Range GET moves
	 * one full object, and its duration_ms sets the transfer's hard deadline instead).
	 */
	only?: Readonly<Record<string, Readonly<Record<string, Scalar>>>>;
	/** What a row says of itself in its note, whatever else tells it apart (s3_throughput's Range GET: its hard deadline); null for nothing. PARAMS are the page's fixed ones and the row's. */
	says?: (params: Readonly<Record<string, Scalar>>) => string | null;
};

/** Each benchmark's page, in the home timetable's order of subsystems. A benchmark missing here still gets a page, by its name. */
export const OP_META: readonly OpMeta[] = [
	{ benchmark: "hash", title: "Hash", kind: "machine", cost: "compute_usd_per_1m_ops", per: "hash" },
	{ benchmark: "memory_read", title: "Read memory sequentially", kind: "machine", cost: "usd_per_gb_s", per: "pass" },
	{ benchmark: "memory_read_random", title: "Read memory in random order", kind: "machine", cost: null, per: "pass" },
	{ benchmark: "memory_latency", title: "Chase pointers across cache and DRAM", kind: "machine", cost: "compute_usd_per_1m_ops", per: "load" },
	{ benchmark: "memory_write", title: "Write memory", kind: "machine", cost: "usd_per_gb_s", per: "pass" },
	{ benchmark: "compressed_memory_read", title: "Decode bit-packed integers", kind: "machine", cost: "usd_per_gb_s", per: "256 B block" },
	{ benchmark: "compress", title: "Compress and decompress JSON", kind: "machine", cost: "usd_per_gb_s", per: "buffer" },
	{ benchmark: "sort", title: "Sort", kind: "machine", cost: "compute_usd_per_1m_ops", per: "sort" },
	{ benchmark: "mutex", title: "Lock and unlock a mutex", kind: "machine", cost: "compute_usd_per_1m_ops", perCount: { count: 10000, of: "critical section" } },
	{ benchmark: "context_switch", title: "Thread handoff and context switch", kind: "machine", cost: "compute_usd_per_1m_ops", per: "handoff" },
	{ benchmark: "syscall", title: "System call", kind: "machine", cost: "compute_usd_per_1m_ops", per: "call" },
	{ benchmark: "tcp_echo", title: "TCP echo over loopback", kind: "machine", cost: null, per: "round trip" },
	{ benchmark: "disk_read_latency", title: "Random disk read, idle", kind: "machine", cost: "usd_per_10k_iops", metric: "read_latency" },
	{ benchmark: "disk_write_latency", title: "Durable disk write, idle", kind: "machine", cost: "usd_per_10k_iops", metric: "write_latency" },
	{ benchmark: "disk_read_random", title: "Random disk read", kind: "machine", cost: "usd_per_10k_iops", per: "read" },
	{ benchmark: "disk_read_sequential", title: "Sequential disk read", kind: "machine", cost: "usd_per_gb_s", per: "8 KiB pread" },
	{ benchmark: "disk_write", title: "Disk write", kind: "machine", cost: "usd_per_10k_iops", per: "write" },
	{ benchmark: "disk_read_io_uring", title: "Disk read with io_uring", kind: "sweep", sweep: "queue_depth", cost: "usd_per_10k_iops", metric: "io_uring_read_latency" },
	{ benchmark: "disk_write_io_uring", title: "Durable disk write with io_uring", kind: "sweep", sweep: "queue_depth", cost: "usd_per_10k_iops", metric: "io_uring_write_latency" },
	{ benchmark: "net_rtt", title: "TCP round trip between machines", kind: "service", cost: "transfer_usd_per_gb", metric: "rtt" },
	{ benchmark: "net_throughput", title: "TCP throughput between machines", kind: "service", cost: "usd_per_gb_s", per: "repetition" },
	{ benchmark: "net_region_mesh", title: "TCP connect between Regions", kind: "service", cost: null, metric: "tcp_rtt" },
	{ benchmark: "ec2_launch_probe", title: "EC2 Spot price API", kind: "machine", cost: null, metric: "ec2_probe_latency" },
	{ benchmark: "http_head", title: "S3 HEAD", kind: "service", cost: "usd_per_1m_ops", prefer: "s3-head", open: ["connection"] },
	{ benchmark: "http_get", title: "S3 GET", kind: "service", cost: "usd_per_1m_ops", prefer: "s3-get", open: ["connection"] },
	{ benchmark: "http_put", title: "S3 PUT", kind: "service", cost: "usd_per_1m_ops", prefer: "s3-put-cas", open: ["service", "condition"] },
	{
		benchmark: "s3_throughput",
		title: "S3 GET throughput",
		kind: "sweep",
		sweep: "concurrency",
		cost: "usd_per_gb_s",
		metric: "get_latency",
		metrics: ["range_latency"],
		implied: { range_bytes: 0, key_mode: "single", scheme: "https", checksum: "sha256" },
		splits: ["duration_ms"],
		quiet: ["key_pool_size"],
		start: { range_bytes: 0, key_mode: "single", scheme: "https", checksum: "sha256" },
		order: ["object_bytes", "range_bytes", "key_mode", "scheme", "checksum", "duration_ms"],
		only: { duration_ms: { range_bytes: 0 } },
		says: (params) => {
			const deadline = rangeDeadlineMs(params);
			return deadline === null ? null : `${millis(deadline)} deadline`;
		},
	},
	{
		benchmark: "s3_put_throughput",
		title: "S3 PUT throughput",
		kind: "sweep",
		sweep: "concurrency",
		cost: "usd_per_gb_s",
		metric: "put_latency",
		metrics: ["part_latency"],
		measures: ["mode"],
		start: { service: "s3_scratch", mode: "put", object_bytes: 16777216, part_bytes: null, key_mode: "spread_prefix", scheme: "https", payload_hash: "unsigned" },
		order: ["mode", "object_bytes", "part_bytes", "key_mode", "scheme", "payload_hash"],
	},
];

/** s3_throughput's timeout_ms where a Series leaves it out (s3_throughput.c). */
const S3_THROUGHPUT_TIMEOUT_MS = 5000;

/**
 * The hard deadline of one sample of an s3_throughput Range GET, in milliseconds, as
 * s3_throughput.c sets it: the larger of duration_ms and timeout_ms, plus timeout_ms. A Range GET
 * downloads one full object per sample, so duration_ms is no measurement window: a transfer still
 * running at the deadline is cut. Null for a whole-object GET (no range_bytes) or no duration_ms.
 */
export function rangeDeadlineMs(params: Readonly<Record<string, Scalar>>): number | null {
	if (!(Number(params.range_bytes ?? 0) > 0) || typeof params.duration_ms !== "number") return null;
	const timeout = typeof params.timeout_ms === "number" ? params.timeout_ms : S3_THROUGHPUT_TIMEOUT_MS;
	return Math.max(params.duration_ms, timeout) + timeout;
}

/** BENCHMARK's page: its entry in OP_META, or one made from its name. */
export function opMeta(benchmark: string): OpMeta {
	return OP_META.find((m) => m.benchmark === benchmark) ?? { benchmark, title: benchmark.replace(/_/g, " "), kind: "machine", cost: null };
}

/** The address of BENCHMARK's page. */
export const opPath = (benchmark: string) => `/op/${benchmark}`;

/**
 * Params that set how a Series was run rather than what it measures (a file, a timeout, a key's
 * name): never a filter. Where one tells two Series apart that the page's filters do not, the row
 * says so in its `note`.
 */
export const SETUP_PARAMS: ReadonlySet<string> = new Set([
	"ca_file",
	"resolv_conf",
	"timeout_ms",
	"budget_seconds",
	"gap_mean_ms",
	"gap_ms",
	"duration_ms",
	"key_prefix",
	"dir",
	"span_bytes",
	"file_bytes",
	"precondition_mib",
	"warmup_ms",
	"bytes_per_sample",
	"max_total_bytes",
	"chunk_bytes",
	"key",
	"interval_ms",
	"launch_timeout_seconds",
	"target_zone",
	"auth",
	"mode",
]);

/** One Series as an operation page shows it: figures copied from the Series list. */
export type OpRow = {
	id: string;
	url: string;
	/** Instance type, Region (from its Availability Zone ID) and Availability Zone ID; null when the Series does not say. */
	type: string | null;
	region: string | null;
	az: string | null;
	service: string | null;
	build: string;
	/** Its params that not every Series of the benchmark shares (the rest are the page's `fixed`). */
	p: Record<string, Scalar>;
	/** The Method the percentiles come from. */
	method: MethodKey;
	counted: number;
	failed: number;
	/** P50, P90, P95, P99, P99.9 per operation, in nanoseconds (ops v1's metric or requests' total); null for runs v1 alone. */
	q: [number | null, number | null, number | null, number | null, number | null] | null;
	/** How many operations (or requests) the percentiles rest on. */
	n: number | null;
	/** The ops v1 metric its percentiles come from, which can differ from the page's (a mixed disk write Run emits read_latency and write_latency); null where its Method is not ops v1. */
	metric: string | null;
	/** Runs v1's time per repetition across counted Runs: P5, P50, P95 (nanoseconds), and how many Runs. */
	runs: [number | null, number | null, number | null, number] | null;
	/** The median bytes per second: ops v1's pooled rate where the row's Method is ops v1 and it publishes one, else runs v1's. */
	rate: number | null;
	/** The page's economics v1 figure: per physical core where `core` gives one, else the whole box's. */
	cost: number | null;
	/** A single-threaded CPU Series' figure on each basis and the box's topology (./corecost.ts); absent for any other Series, and on a tree written before the API gave them. */
	core?: CoreCost;
	/** Economics v1's transfer_usd_per_gb: the AWS charge per GB the bytes carry beside machine time (S3 Express, cross-AZ); absent where it gives none. */
	fee?: number;
	/** Each request phase's own P50 (requests v1 and v2), in nanoseconds. */
	phases: Record<string, number> | null;
	newest: string | null;
	/** What its runs v1 time is per, where its params say (./per.ts: "16 GiB pass", "byte"); absent where the page's `per` stands. */
	per?: string;
	/** What tells it from Series the filters do not tell it from (a setup param): "duration_ms 3000". */
	note?: string;
	/** What its P50 is flagged with in the page's window (./windows.ts): absent when nothing. */
	flags?: Flag[];
};

/** A param (or the Service, the Region it ran from, the build, the architecture) the page filters by. */
export type OpDim = { key: string; label: string; values: (Scalar | null)[] };

export type OpData = {
	benchmark: string;
	title: string;
	kind: OpKind;
	metric: string | null;
	sweep: string | null;
	cost: CostKey | null;
	/** What runs v1's time is per: what every row says (./per.ts), else OP_META's word for any of them ("pass"). */
	per: string | null;
	perCount: { count: number; of: string } | null;
	/** Params every Series of the benchmark has, with one value. */
	fixed: Record<string, Scalar>;
	/** The benchmark's value of a param a Series leaves out (OP_META's `implied`): what its filter says for that Series. */
	implied: Record<string, Scalar>;
	/** Params that are a filter value only on rows taking these values of other params (OP_META's `only`); null on any other row. */
	only: Record<string, Record<string, Scalar>>;
	dims: OpDim[];
	/** The filter the page opens with: each dim's value, or "*" for every value. */
	defaults: Record<string, Scalar | null>;
	/** The rows checked when the page opens, by id. */
	checked: string[];
	rows: OpRow[];
};

const DIM_LABELS: Record<string, string> = {
	service: "Service",
	from: "From",
	az: "AZ",
	build: "Build",
	arch: "CPU",
	algorithm: "Algorithm",
	direction: "Direction",
	level: "Level",
	size_bytes: "Size",
	object_bytes: "Object",
	request_bytes: "Request",
	threads: "Threads",
	workload: "Workload",
	path: "Path",
	disk: "Disk",
	call: "Call",
	placement: "Placement",
	sync: "Sync",
	access: "Access",
	order: "Order",
	connection: "Connection",
	condition: "Condition",
	aged_days: "Aged",
	key_pool_size: "Key pool",
	key_mode: "Keys",
	range_bytes: "Range",
	part_bytes: "Part",
	scheme: "Scheme",
	checksum: "Checksum",
	payload_hash: "Payload",
	mode: "Mode",
	duration_ms: "Window",
	scope: "Scope",
	streams: "Streams",
	queue_depth: "Queue depth",
	concurrency: "Connections",
	target_region: "To",
	target_instance_type: "Launch",
	critical_section_lines: "Section",
	idle_threads: "Idle",
	lock: "Lock",
	bits: "Bits",
	blocks: "Blocks",
	protocol: "Protocol",
};

/** Whether an instance type is a Graviton (arm64) one: c8g, i4g, m6gd. */
export const isGraviton = (type: string | null) => !!type && /^[a-z]+\d+[a-z]*g[a-z]*\./.test(type);

/**
 * A row's value of DIM: its Service, the Region it ran from, its AZ, its build, its CPU, or a param
 * (the benchmark's own value where the Series leaves it out; null when there is none, or where the
 * param says nothing of this row: `only`).
 */
export function dimValue(data: Pick<OpData, "fixed"> & Partial<Pick<OpData, "implied" | "only">>, row: OpRow, key: string): Scalar | null {
	if (key === "service") return row.service;
	if (key === "from") return row.region;
	if (key === "az") return row.az;
	if (key === "build") return row.build;
	if (key === "arch") return row.type ? (isGraviton(row.type) ? "Graviton" : "x86") : null;
	const only = data.only?.[key];
	if (only && Object.entries(only).some(([k, v]) => dimValue(data, row, k) !== v)) return null;
	return row.p[key] ?? data.fixed[key] ?? data.implied?.[key] ?? null;
}

/** The rows of DATA that FILTER shows: each dim at "*" or at the row's value. */
export function filtered(data: Pick<OpData, "fixed" | "dims" | "rows"> & Partial<Pick<OpData, "implied" | "only">>, filter: Readonly<Record<string, Scalar | null>>, rows: readonly OpRow[] = data.rows): OpRow[] {
	return rows.filter((row) => data.dims.every((dim) => filter[dim.key] === undefined || filter[dim.key] === "*" || dimValue(data, row, dim.key) === filter[dim.key]));
}

/**
 * The filter once the reader picks VALUE for KEY's filter: FILTER with that choice. Where that
 * shows no Series (a multipart upload of the 16 MiB object a PUT opened on), each other dim the
 * filter sets, in the page's order, keeps its value where Series remain with it; else it moves to
 * the value the page opens with, where Series remain with that; else to the value most of the
 * remaining Series take (the first in the filter's order on a tie). So a pill never empties the
 * table, and picking PUT again after a multipart upload returns the 16 MiB object.
 */
export function chooseFilter(
	data: Pick<OpData, "fixed" | "dims" | "rows" | "defaults"> & Partial<Pick<OpData, "implied" | "only">>,
	filter: Readonly<Record<string, Scalar | null>>,
	key: string,
	value: Scalar | null,
): Record<string, Scalar | null> {
	const next: Record<string, Scalar | null> = { ...filter, [key]: value };
	if (filtered(data, next).length > 0) return next;
	let left = filtered(data, { [key]: value });
	if (left.length === 0) return next;
	for (const dim of data.dims) {
		const want = next[dim.key];
		if (dim.key === key || want === undefined || want === "*") continue;
		const valueOf = (row: OpRow) => dimValue(data, row, dim.key);
		const keep = left.filter((row) => valueOf(row) === want);
		if (keep.length > 0) {
			left = keep;
			continue;
		}
		const opening = data.defaults[dim.key];
		const counts = dim.values.map((v) => ({ v, n: left.filter((row) => valueOf(row) === v).length }));
		const pick =
			opening !== undefined && opening !== "*" && counts.some((c) => c.v === opening && c.n > 0)
				? opening
				: counts.reduce((best, c) => (c.n > best.n ? c : best), { v: null as Scalar | null, n: 0 }).v;
		next[dim.key] = pick;
		left = left.filter((row) => valueOf(row) === pick);
	}
	return next;
}

/** A row's full params: the page's fixed ones and its own. */
export const paramsOf = (data: Pick<OpData, "fixed">, row: OpRow): Record<string, Scalar> => ({ ...data.fixed, ...row.p });

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One Series as the page shows it (its `p` filled in by opData). */
function rowOf(meta: OpMeta, row: SeriesRow): OpRow {
	const d = row.derivations as Loose;
	const runsV1 = d.runs_v1 as Loose | undefined;
	const time = runsV1?.percentiles?.time_per_repetition_ns as Loose | null | undefined;
	const bps = runsV1?.percentiles?.bytes_per_second as Loose | null | undefined;
	let method: MethodKey = "runs_v1";
	let counted: number = runsV1?.counted_runs ?? 0;
	let failed: number = runsV1?.failed_runs ?? 0;
	let q: OpRow["q"] = null;
	let n: number | null = null;
	let phases: OpRow["phases"] = null;
	const ops = d.ops_v1 as Loose | undefined;
	const metrics = (ops?.pool?.metrics ?? {}) as Record<string, Loose>;
	// The page's metric where the row gives it; else read_latency (a mixed disk write gives both); else the first other metric the benchmark may give instead; else the page's.
	const metric =
		[meta.metric, "read_latency", ...(meta.metrics ?? [])].find((name) => name !== undefined && metrics[name] !== undefined) ?? meta.metric ?? Object.keys(metrics).sort()[0];
	const requests = d.requests_v2 ? "requests_v2" : d.requests_v1 ? "requests_v1" : null;
	if (ops && metric) {
		const m = metrics[metric];
		method = "ops_v1";
		counted = ops.counted_runs ?? 0;
		failed = ops.failed_runs ?? failed;
		if (m) {
			q = [num(m.p50_ns), num(m.p90_ns), num(m.p95_ns), num(m.p99_ns), num(m.p99_9_ns)];
			n = num(m.count);
		}
	} else if (requests) {
		const r = d[requests] as Loose;
		method = requests;
		counted = r.counted_runs ?? 0;
		failed = r.failed_runs ?? 0;
		const all = (r.pool?.phases ?? {}) as Record<string, Loose>;
		const total = all.total;
		if (total) {
			q = [num(total.p50), num(total.p90), num(total.p95), num(total.p99), num(total["p99.9"])];
			n = num(total.count);
		}
		const own: Record<string, number> = {};
		for (const [name, t] of Object.entries(all)) if (name !== "total" && num(t?.p50) !== null) own[name] = t.p50;
		if (Object.keys(own).length > 0) phases = own;
	}
	// The rate comes from the Method the row's P99 does: ops v1's own pooled rate where it publishes
	// one, so a sweep point's throughput and tail are of the same Runs; runs v1's otherwise.
	const opsRate = method === "ops_v1" ? (ops?.pool?.bytes_per_second as Loose | null | undefined) : undefined;
	const rateFigure = opsRate != null ? num(opsRate.p50) : bps ? num(bps.p50) : null;
	const e = d.economics_v1 as Loose | undefined;
	const figures = e?.covered ? (e.figures as Loose) : null;
	const core = coreCostOf(e, meta.cost);
	const fee = figures ? num(figures.transfer_usd_per_gb) : null;
	return {
		id: row.id,
		url: row.url,
		type: instanceTypeOf(row),
		region: regionOf(row),
		az: (row.target.availability_zone_id as string | null | undefined) ?? null,
		service: row.service,
		build: row.build,
		p: {},
		method,
		counted,
		failed,
		q,
		n,
		metric: method === "ops_v1" ? (metric ?? null) : null,
		runs: time ? [num(time.p5), num(time.p50), num(time.p95), time.count ?? 0] : null,
		rate: rateFigure,
		cost: shownCost(meta.cost && figures ? num(figures[meta.cost]) : null, core),
		...(core ? { core } : {}),
		...(fee !== null ? { fee } : {}),
		phases,
		newest: (row.newest_run_started_at as string | undefined) ?? null,
		...(rowFlags(row) ? { flags: rowFlags(row) } : {}),
	};
}

const sortValue = (v: Scalar | null) => (v === null ? "" : typeof v === "number" ? v : String(v));
const compareValues = (a: Scalar | null, b: Scalar | null) => {
	if (a === b) return 0;
	if (a === null) return -1;
	if (b === null) return 1;
	if (typeof a === "number" && typeof b === "number") return a - b;
	// "all" after any number of threads; otherwise as text.
	if (typeof a === "number") return -1;
	if (typeof b === "number") return 1;
	return String(sortValue(a)).localeCompare(String(sortValue(b)));
};

/** The ops v1 metric a row's histogram and history come from: its own, else the page's. */
export const metricOf = (op: Pick<OpData, "metric">, row: Pick<OpRow, "metric">): string | null => row.metric ?? op.metric;

/** The order a row's speed sorts it in: the fastest first (the highest rate, else the lowest P50); rows with no figure last. */
export function speedOf(row: OpRow): { value: number; higher: boolean } | null {
	if (row.rate !== null) return { value: row.rate, higher: true };
	const p50 = row.q?.[0] ?? row.runs?.[1] ?? null;
	return p50 === null ? null : { value: p50, higher: false };
}

/** A whole number of milliseconds as a reader says it: "1.5 s", "6 min". */
export function millis(ms: number): string {
	if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000} min`;
	if (ms >= 1000) return `${Number((ms / 1000).toFixed(3))} s`;
	return `${ms} ms`;
}

/** A setup param that tells a row from rows the filters do not, in its note: "10 s window", "3 s warmup"; another (or one the Series leaves out) by its name and value. */
export function setupNote(key: string, value: Scalar | null): string {
	if (typeof value === "number" && key === "duration_ms") return `${millis(value)} window`;
	if (typeof value === "number" && key === "warmup_ms") return `${millis(value)} warmup`;
	if (typeof value === "number" && key === "timeout_ms") return `${millis(value)} timeout`;
	return `${key} ${value ?? "none"}`;
}

/**
 * Every Series of BENCHMARK among SERIES as its page shows them, measured anywhere (a Region other
 * than HOME's is a value of the dim "From"). Rows are sorted by their dims, then machine type.
 * OVERRIDE replaces OP_META's economics v1 figure or ops v1 metric (a showdown, src/data/compare.ts,
 * that shows what a transfer costs where the operation page shows what a rate costs).
 */
export function opData(benchmark: string, series: readonly SeriesRow[], home: string, machineOrder: readonly string[] = [], override: Partial<Pick<OpMeta, "cost" | "metric">> = {}): OpData {
	const meta: OpMeta = { ...opMeta(benchmark), ...override };
	const mine = series.filter((row) => row.benchmark === benchmark);
	const rows = mine.map((row) => rowOf(meta, row));

	// Params with one value across every Series (and present on every one) are the page's; the rest each row's.
	const keys = [...new Set(mine.flatMap((row) => Object.keys(row.params)))].sort();
	const fixed: Record<string, Scalar> = {};
	const varying: string[] = [];
	for (const key of keys) {
		const values = new Set(mine.map((row) => (key in row.params ? JSON.stringify(row.params[key]) : "∅")));
		if (values.size === 1 && !values.has("∅")) fixed[key] = mine[0]!.params[key]!;
		else varying.push(key);
	}
	mine.forEach((row, i) => {
		for (const key of varying) if (key in row.params) rows[i]!.p[key] = row.params[key]!;
		const per = perOfParams(benchmark, row.params);
		if (per !== null) rows[i]!.per = per;
	});
	const pers = new Set(rows.map((row) => row.per ?? meta.per ?? null));

	// Expose AZ as a filter/badge dim whenever any single Region has Series from multiple Availability Zones.
	const azsByRegion = new Map<string, Set<string>>();
	for (const row of rows) {
		if (!row.region || !row.az) continue;
		azsByRegion.set(row.region, (azsByRegion.get(row.region) ?? new Set()).add(row.az));
	}
	const multiAzInRegion = [...azsByRegion.values()].some((azs) => azs.size > 1);

	// The dims: the Service, the Region a Series ran from, the AZ (where a Region has multiple), the build, the CPU (where both kinds ran), and every param that varies and says what is measured.
	const filters = (key: string) => (!SETUP_PARAMS.has(key) || !!meta.measures?.includes(key)) && !meta.quiet?.includes(key);
	const candidates = ["service", "from", ...(multiAzInRegion ? ["az"] : []), "build", "arch", ...varying.filter(filters)];
	const implied: Record<string, Scalar> = { ...(meta.implied ?? {}) };
	const only: Record<string, Record<string, Scalar>> = Object.fromEntries(Object.entries(meta.only ?? {}).map(([k, v]) => [k, { ...v }]));
	const partial: Pick<OpData, "fixed" | "implied" | "only"> = { fixed, implied, only };
	const dims: OpDim[] = [];
	const dimOf = (key: string): OpDim | null => {
		const values = [...new Set(rows.map((row) => JSON.stringify(dimValue(partial, row, key))))].map((v) => JSON.parse(v) as Scalar | null).sort(compareValues);
		return values.length < 2 ? null : { key, label: DIM_LABELS[key] ?? key.replace(/_/g, " "), values };
	};
	for (const key of candidates) {
		const dim = dimOf(key);
		if (dim) dims.push(dim);
	}
	// A param that splits: a filter where two Series alike in every other filter and the machine type differ in it.
	const alike = (row: OpRow) => JSON.stringify([row.type, ...dims.map((dim) => dimValue(partial, row, dim.key))]);
	for (const key of (meta.splits ?? []).filter((k) => varying.includes(k))) {
		const seen = new Map<string, string>();
		const splits = rows.some((row) => {
			const was = seen.get(alike(row));
			const value = JSON.stringify(dimValue(partial, row, key));
			seen.set(alike(row), value);
			return was !== undefined && was !== value;
		});
		const dim = splits ? dimOf(key) : null;
		if (dim) dims.push(dim);
	}
	// A sweep page walks its sweep param last; the "From" Region, AZ and Service lead.
	const named = (key: string) => (meta.order?.includes(key) ? meta.order.indexOf(key) : (meta.order?.length ?? 0)) / 1000;
	const order = (key: string) => (key === meta.sweep ? 99 : key === "from" ? 0 : key === "az" ? 1 : key === "service" ? 2 : 3 + named(key));
	dims.sort((a, b) => order(a.key) - order(b.key));

	// A setup param that tells apart rows the dims and the machine type do not: said in the row's note.
	const identity = (row: OpRow) => JSON.stringify([row.type, ...dims.map((dim) => dimValue(partial, row, dim.key))]);
	const groups = new Map<string, OpRow[]>();
	for (const row of rows) {
		const id = identity(row);
		groups.set(id, [...(groups.get(id) ?? []), row]);
	}
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const differing = varying.filter((key) => !dims.some((dim) => dim.key === key) && (SETUP_PARAMS.has(key) || meta.quiet?.includes(key)) && new Set(group.map((row) => JSON.stringify(row.p[key] ?? null))).size > 1);
		for (const row of group) {
			// A param `only` leaves out of this row (a Range GET's duration_ms) is said by `says` instead.
			const note = differing.flatMap((key) => (only[key] && dimValue(partial, row, key) === null ? [] : [setupNote(key, row.p[key] ?? null)])).join(" · ");
			if (note) row.note = note;
		}
	}
	// What a row always says of itself (a Range GET's hard deadline), ahead of what tells it apart.
	if (meta.says)
		for (const row of rows) {
			const own = meta.says({ ...fixed, ...row.p });
			if (own) row.note = row.note ? `${own} · ${row.note}` : own;
		}

	const machineIndex = (type: string | null) => {
		const i = type ? machineOrder.indexOf(type) : -1;
		return i < 0 ? machineOrder.length : i;
	};
	rows.sort((a, b) => {
		for (const dim of dims) {
			const c = compareValues(dimValue(partial, a, dim.key), dimValue(partial, b, dim.key));
			if (c !== 0) return c;
		}
		return machineIndex(a.type) - machineIndex(b.type) || String(a.type).localeCompare(String(b.type)) || String(a.note ?? "").localeCompare(String(b.note ?? "")) || a.id.localeCompare(b.id);
	});

	// The filter the page opens with: the home timetable's first row of the benchmark, where it fixes a dim; the home Region; otherwise every value.
	const def = TIMETABLE_ROWS.find((row) => row.key === meta.prefer) ?? TIMETABLE_ROWS.find((row) => row.benchmark === benchmark);
	const defaults: Record<string, Scalar | null> = {};
	for (const dim of dims) {
		let want: Scalar | null | "*" = "*";
		if (dim.key === "from") want = dim.values.includes(home) ? home : "*";
		else if (dim.key === "service" && def && !meta.open?.includes("service")) want = def.service ?? null;
		else if (dim.key === "build") want = dim.values.includes("static") ? "static" : "*";
		else if (dim.key === meta.sweep || dim.key === "arch" || dim.key === "az" || meta.open?.includes(dim.key)) want = "*";
		else if (def && dim.key in def.params) {
			const p = def.params[dim.key]!;
			want = Array.isArray(p) ? ((p as Scalar[]).find((v) => dim.values.includes(v)) ?? "*") : (p as Scalar);
		} else if (def?.without?.includes(dim.key)) want = implied[dim.key] ?? null;
		if (want === "*" && meta.start && dim.key in meta.start && dim.key !== meta.sweep && dim.key !== "from") want = meta.start[dim.key]!;
		defaults[dim.key] = dim.values.some((v) => v === want) ? want : "*";
	}
	// A filter that leaves nothing (the timetable's row has no Series here): every value of the dims it set instead.
	const shown = (filter: Record<string, Scalar | null>) => rows.filter((row) => dims.every((dim) => filter[dim.key] === "*" || dimValue(partial, row, dim.key) === filter[dim.key]));
	if (shown(defaults).length === 0) for (const dim of dims) if (dim.key !== "from") defaults[dim.key] = "*";

	// The rows checked when the page opens: up to three with a figure, at the timetable's sweep value
	// where the page sweeps; each of another machine type, and where the page opens with a dim's every
	// value (reused and new connections), of another such value first.
	const sweepWant = meta.sweep && def ? def.params[meta.sweep] : undefined;
	const openKeys = dims.filter((dim) => defaults[dim.key] === "*" && dim.key !== "arch" && dim.key !== meta.sweep).map((dim) => dim.key);
	const first = shown(defaults)
		.filter((row) => speedOf(row) !== null && (sweepWant === undefined || (row.p[meta.sweep!] ?? fixed[meta.sweep!]) === sweepWant))
		.sort((a, b) => machineIndex(a.type) - machineIndex(b.type));
	const checked: string[] = [];
	const types = new Set<string | null>();
	const combos = new Set<string>();
	const combo = (row: OpRow) => JSON.stringify(openKeys.map((key) => dimValue(partial, row, key)));
	for (const fresh of [true, false]) {
		for (const row of first) {
			if (checked.length >= 3) break;
			if (checked.includes(row.id) || types.has(row.type) || (fresh && combos.has(combo(row)))) continue;
			types.add(row.type);
			combos.add(combo(row));
			checked.push(row.id);
		}
	}
	if (checked.length === 0) checked.push(...shown(defaults).filter((row) => speedOf(row) !== null).slice(0, 3).map((row) => row.id));

	return {
		benchmark,
		title: meta.title,
		kind: meta.kind,
		metric: meta.metric ?? null,
		sweep: meta.sweep && dims.some((dim) => dim.key === meta.sweep) ? meta.sweep : null,
		cost: meta.cost,
		per: pers.size === 1 ? [...pers][0]! : (meta.per ?? null),
		perCount: meta.perCount ?? null,
		fixed,
		implied,
		only,
		dims,
		defaults,
		checked,
		rows,
	};
}

/** A piece of a sentence from a benchmark's README: text, or code (`algorithm`). */
export type AboutSegment = string | { code: string };
/** What a benchmark's README says it measures and does not, cut short, for its operation page (scripts/op-pages.ts). */
export type About = { measures: AboutSegment[]; not: AboutSegment[][] };

/** Every benchmark of SERIES, in OP_META's order, then any other by name. */
export function opBenchmarks(series: readonly SeriesRow[]): string[] {
	const present = new Set(series.map((row) => row.benchmark));
	const known = OP_META.map((m) => m.benchmark).filter((b) => present.has(b));
	return [...known, ...[...present].filter((b) => !known.includes(b)).sort()];
}
