/**
 * The showdowns (/compare and /compare/<slug>): a few Series set side by side, chosen to answer one
 * question each (local NVMe or EBS? which S3 request? how far is the network? x86 or Graviton?).
 * Every figure is a Series list figure as src/data/ops.ts copies it for the operation pages (runs
 * v1, ops v1, requests v1 and v2, economics v1); nothing is computed here but which Series to show.
 *
 * How an entry's Series is chosen: the rule of the home timetable (src/data/timetable.ts's
 * `candidates`): the Series of the entry's benchmark and build whose params hold every one of the
 * entry's, whose params name none of `without`, whose Service is the entry's, measured from the price
 * file's Region on the entry's machine type, the one with the most counted Runs first. An entry names
 * its machine types in order of preference: the first with a figure is taken, else the first with a
 * Series. An entry taken on a later machine type than its first says so (`fallback`), and an entry
 * with no Series at all says why, in the words of the timetable's dashes.
 *
 * Plain TypeScript with no file system: the build (scripts/build.ts), the checks
 * (scripts/check-figures.ts) and the pages (src/compare/Page.tsx) all import it.
 */
import { formatBytes } from "./figures";
import { millis, opData, type OpData, type OpRow, speedOf } from "./ops";
import { candidates, cellOf, type CostKey, expressLocalityBadge, matchesRow, type RowDef, S3_THROUGHPUT_VARIANTS, TIMETABLE_ROWS, withLocalityBadge } from "./timetable";
import { comparePath, SHOWDOWN_META, type ShowdownMeta } from "./showdowns";
import { instanceTypeOf, regionOf, type SeriesRow } from "./tree";

export { COMPARE_PATH, comparePath } from "./showdowns";

type Scalar = string | number | boolean;

/** A figure a showdown's table shows, by its column. */
export type Column = "p50" | "p99" | "tail" | "rate" | "cost";

/** A section's columns as its table shows them: P99/P50 after the P99 wherever there are both a P50 and a P99, so that no table shows the two without their ratio. */
export function withTail(columns: readonly Column[]): Column[] {
	if (!columns.includes("p50") || !columns.includes("p99") || columns.includes("tail")) return [...columns];
	const at = columns.indexOf("p99") + 1;
	return [...columns.slice(0, at), "tail", ...columns.slice(at)];
}

/** What selects an entry's Series: a row of the home timetable by its key, or the same fields written out. */
type Select = { row: string; az?: string } | (Pick<RowDef, "benchmark" | "params"> & Partial<Pick<RowDef, "service" | "without" | "build" | "metric" | "az">>);

type EntryDef = {
	label: string;
	badges: readonly string[];
	select: Select;
	/** Machine types, in order of preference. */
	machines: readonly string[];
	/** Why it may have no Series yet, when that is known (said in its dash). */
	pending?: string;
	/** Params of the chosen Series to add as badges, in SHOWN_PARAMS' words: what differs between entries that look alike. */
	show?: readonly (keyof typeof SHOWN_PARAMS)[];
};

/** The params a badge may show of an entry's chosen Series, each in a few words. */
const SHOWN_PARAMS = {
	span_bytes: (v: number) => `${bytes(v)} span`,
	file_bytes: (v: number) => `${bytes(v)} file`,
	duration_ms: (v: number) => `${millis(v)} window`,
} as const;
const bytes = (v: number) => {
	const b = formatBytes(v);
	return `${b.full} ${b.unit}`;
};

type SectionDef = {
	key: string;
	title: string;
	/** One line under the title: what is held fixed. */
	note: string;
	columns: readonly Column[];
	entries: readonly EntryDef[];
	/** The charts under the table, each drawn from the entries' figures (histograms: from their Series files, on request). */
	charts?: readonly ("tail" | "phases" | "histogram" | "ladder")[];
	/** Whether every entry is taken on one machine type: the first of the entries' that has a figure for each, when one does. */
	sameMachine?: boolean;
	/** A race of the entries (src/race): their P50s (and P99s) as balls crossing one track, or their median rates. Only where a linear track reads: never across a spread of thousands. */
	race?: "latency" | "throughput";
	/** A saturation sweep: the Series of BENCHMARK holding PARAMS and naming none of WITHOUT, on the machine types the entries were taken on, along SWEEP. */
	sweep?: { benchmark: string; params: Record<string, Scalar | readonly Scalar[]>; without?: readonly string[]; services?: readonly (string | null)[]; title: string };
};

type ShowdownDef = ShowdownMeta & {
	/** economics v1 figures a benchmark shows here instead of its operation page's. */
	costs?: Record<string, CostKey>;
	sections: readonly SectionDef[];
	/** The index card's figures: an entry of a section, by its label, and the column to show. */
	headlines: readonly { section: string; entry: string; column: Column }[];
	/** Where each side wins, in words that hold no figure (the figures are the tables'). */
	tradeoffs?: readonly { who: string; points: readonly string[] }[];
	/** Links that belong to the showdown: another page of the site. */
	more?: readonly { href: string; text: string }[];
};

// ---------------------------------------------------------------- the showdowns

const SAME_BOX = ["m6id.2xlarge", "i4i.2xlarge", "i4g.2xlarge"];
const M6ID = ["m6id.2xlarge"];
const M6ID_PENDING = "scheduled on m6id.2xlarge, which has reported no Run yet";
const AGED_PENDING = "aged Runs fail until objects seeded two days earlier exist";
const AZ1_PENDING = "scheduled in us-east-2a (use2-az1), awaiting its first counted Run";
const AZ2_PENDING = "scheduled in us-east-2b (use2-az2), awaiting its first counted Run";
const PEER = ["c8g.2xlarge", "c8i.2xlarge"];
const S3 = ["c8i.2xlarge", "c8g.2xlarge", "c6i.8xlarge"];
const S3_AZ = ["c8i.2xlarge"];
/** The throughput section's one machine type: the 300 Gigabit c8gn.24xlarge first, giving the NIC headroom over smaller instances. */
const S3_SAME_BOX = ["c8gn.24xlarge", "c8i.2xlarge", "c8g.2xlarge", "c6i.8xlarge"];
const MIB = 1048576;

/** The disks of the NVMe-against-EBS showdown: the instance store, the root gp3 volume, and m6id.2xlarge's three attached EBS volumes. */
const DISKS = [
	{ disk: "instance_store", label: "Local NVMe", badge: "instance store", machines: SAME_BOX },
	{ disk: "root_volume", label: "EBS gp3, 3k IOPS", badge: "root gp3 3k", machines: SAME_BOX },
	{ disk: "gp3_16k", label: "EBS gp3, 16k IOPS", badge: "gp3 16k", machines: M6ID, pending: M6ID_PENDING },
	{ disk: "io2_16k", label: "EBS io2, 16k IOPS", badge: "io2 16k", machines: M6ID, pending: M6ID_PENDING },
	{ disk: "io2_32k", label: "EBS io2, 32k IOPS", badge: "io2 32k", machines: M6ID, pending: M6ID_PENDING },
] as const;

const perDisk = (benchmark: string, params: Record<string, Scalar>, badges: readonly string[]): EntryDef[] =>
	DISKS.map((d) => ({
		label: d.label,
		badges: [d.badge, ...badges],
		select: { benchmark, params: { disk: d.disk, ...params } },
		machines: d.machines,
		show: ["span_bytes", "file_bytes"],
		...("pending" in d ? { pending: d.pending } : {}),
	}));

/** The x86 and Graviton machine types of one tier: Intel, AMD, then Graviton. */
const CPUS = [
	{ type: "c8i.2xlarge", vendor: "Intel" },
	{ type: "i4i.2xlarge", vendor: "Intel" },
	{ type: "c8a.2xlarge", vendor: "AMD" },
	{ type: "c8g.2xlarge", vendor: "Graviton" },
	{ type: "i4g.2xlarge", vendor: "Graviton" },
] as const;

/** One entry per machine type of LIST, each the timetable row ROW measured on it, labelled by its type. */
const perMachine = (row: string, list: readonly { type: string; badges: readonly string[] }[]): EntryDef[] =>
	list.map((c) => ({ label: c.type, badges: c.badges, select: { row }, machines: [c.type] }));

/** One entry per machine type of TYPES (CPUS' order), each the timetable row ROW measured on it. */
const perCpu = (row: string, types: readonly string[] = CPUS.map((c) => c.type)): EntryDef[] =>
	perMachine(
		row,
		CPUS.filter((c) => types.includes(c.type)).map((c) => ({ type: c.type, badges: [c.vendor] })),
	);

/** The 96-vCPU machine types (24xlarge, 192 GiB) of the 2026-12 fleet, each with its processor in AWS's words. */
const FLAGSHIP = [
	{ type: "c8i.24xlarge", badges: ["Intel", "Granite Rapids"] },
	{ type: "c8a.24xlarge", badges: ["AMD", "EPYC 9R45"] },
	{ type: "c8gn.24xlarge", badges: ["Graviton", "Graviton4"] },
] as const;
const perFlagship = (row: string) => perMachine(row, FLAGSHIP);

/** The instance-store machine types: the 4xlarge pair of the 2026-12 fleet, then the 2xlarge pair before them. */
const NVME_BOXES = [
	{ type: "i8g.4xlarge", badges: ["Graviton4", "16 vCPU"] },
	{ type: "i7i.4xlarge", badges: ["Intel", "Emerald Rapids", "16 vCPU"] },
	{ type: "i4g.2xlarge", badges: ["Graviton2", "8 vCPU"] },
	{ type: "i4i.2xlarge", badges: ["Intel", "Ice Lake", "8 vCPU"] },
] as const;
/** One entry per instance-store machine type of TYPES (NVME_BOXES' order), each the timetable row ROW measured on it. */
const perNvme = (row: string, types: readonly string[] = NVME_BOXES.map((b) => b.type)) =>
	perMachine(
		row,
		NVME_BOXES.filter((b) => types.includes(b.type)),
	);

const C8GN_16 = ["c8gn.16xlarge"];
const C8GN_24 = ["c8gn.24xlarge"];
const C8G_2 = ["c8g.2xlarge"];
const C8I_24 = ["c8i.24xlarge"];

/** A TCP throughput entry between two machines of one scope, with STREAMS streams, on MACHINES. */
const peerThroughput = (label: string, scope: "same_az" | "cross_az", streams: number, machines: readonly string[], badges: readonly string[]): EntryDef => ({
	label,
	badges: [scope === "same_az" ? "same AZ" : "cross AZ", `${streams} ${streams === 1 ? "stream" : "streams"}`, ...badges],
	select: { benchmark: "net_throughput", service: `net_peer_${scope}`, params: { scope, streams } },
	machines,
});

/** A 16 MiB GET throughput entry against SERVICE's bucket with CONCURRENCY connections, on MACHINES. */
const s3Throughput = (label: string, service: string, concurrency: number, machines: readonly string[], badges: readonly string[]): EntryDef => ({
	label,
	badges: [...badges, `${concurrency} ${concurrency === 1 ? "conn" : "conns"}`],
	select: { benchmark: "s3_throughput", service, params: { auth: authOf(service), concurrency, object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, metric: "get_latency" },
	machines,
	show: ["duration_ms"],
});

/** The auth a Service's bucket takes: S3 Express One Zone's session token, else SigV4. */
const authOf = (service: string) => (service === "s3_express" ? "s3express" : "sigv4");

/** Why an S3 throughput entry of the 2026-12 schedule may have no Series yet. */
const S3_GET_PENDING = "scheduled, awaiting its first Run";
const S3_PUT_PENDING = "s3_put_throughput is scheduled here, awaiting its first Run";
const S3_SOAK_PENDING = "a daily 6-minute soak on m6id.2xlarge, awaiting its first Run";

/**
 * An s3_throughput entry against SERVICE's bucket: PARAMS as scheduled, naming none of WITHOUT
 * (by default every variant param PARAMS does not set), on MACHINES. A Range GET (range_bytes)
 * is read by its range_latency metric, any other by get_latency.
 */
const s3Get = (label: string, service: string, params: Record<string, Scalar>, machines: readonly string[], badges: readonly string[], without: readonly string[] = S3_THROUGHPUT_VARIANTS.filter((key) => !(key in params))): EntryDef => ({
	label,
	badges,
	select: { benchmark: "s3_throughput", service, params: { auth: authOf(service), ...params }, without, metric: params.range_bytes ? "range_latency" : "get_latency" },
	machines,
	pending: machines === M6ID ? S3_SOAK_PENDING : S3_GET_PENDING,
	...("duration_ms" in params ? { show: ["duration_ms"] as const } : {}),
});

/**
 * An s3_put_throughput entry against SERVICE's bucket (s3_scratch or s3_express): HTTPS, an
 * unsigned payload and keys spread across prefixes unless PARAMS says otherwise, on MACHINES.
 * A Multipart Upload (mode mpu) is read by its part_latency metric, a PUT by put_latency.
 */
const s3Put = (label: string, service: string, params: Record<string, Scalar>, machines: readonly string[], badges: readonly string[]): EntryDef => ({
	label,
	badges,
	select: {
		benchmark: "s3_put_throughput",
		service,
		params: { auth: authOf(service), mode: "put", key_mode: "spread_prefix", scheme: "https", payload_hash: "unsigned", ...params },
		metric: params.mode === "mpu" ? "part_latency" : "put_latency",
	},
	machines,
	pending: S3_PUT_PENDING,
});

const meta = (slug: string): ShowdownMeta => SHOWDOWN_META.find((m) => m.slug === slug)!;

export const SHOWDOWNS: readonly ShowdownDef[] = [
	{
		...meta("nvme-vs-ebs"),
		headlines: [
			{ section: "read-idle", entry: "Local NVMe", column: "p50" },
			{ section: "read-idle", entry: "EBS gp3, 3k IOPS", column: "p50" },
			{ section: "read-qd64", entry: "EBS io2, 32k IOPS", column: "p50" },
		],
		sections: [
			{
				key: "read-idle",
				title: "Random read, idle",
				note: "One 8 KiB read at a time, O_DIRECT, queue depth 1; each disk reads across its own span, shown on its row",
				columns: ["p50", "p99", "tail", "cost"],
				entries: perDisk("disk_read_latency", { request_bytes: 8192 }, ["O_DIRECT", "QD=1", "8 KiB"]),
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "read-qd64",
				title: "Random read, saturated",
				note: "4 KiB reads through io_uring, O_DIRECT, 64 in flight; each disk reads across its own span, shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				entries: perDisk("disk_read_io_uring", { access: "random", request_bytes: 4096, queue_depth: 64 }, ["O_DIRECT", "QD=64", "4 KiB"]),
				charts: ["histogram"],
				sweep: { benchmark: "disk_read_io_uring", params: { access: "random", request_bytes: 4096 }, title: "Random 4 KiB reads, queue depth 1 to 256" },
				race: "throughput",
			},
			{
				key: "write-idle",
				title: "Durable write, idle",
				note: "One 8 KiB write at a time, each followed by fdatasync",
				columns: ["p50", "p99", "tail", "cost"],
				entries: perDisk("disk_write_latency", { request_bytes: 8192, sync: "fdatasync" }, ["fdatasync", "QD=1", "8 KiB"]),
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "write-qd64",
				title: "Durable write, saturated",
				note: "4 KiB writes through io_uring with RWF_DSYNC, 64 in flight; each disk writes across its own file, shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				entries: perDisk("disk_write_io_uring", { access: "random", request_bytes: 4096, queue_depth: 64, sync: "dsync" }, ["RWF_DSYNC", "QD=64", "4 KiB"]),
				charts: ["histogram"],
				sweep: { benchmark: "disk_write_io_uring", params: { access: "random", request_bytes: 4096, sync: "dsync" }, title: "Durable 4 KiB writes, queue depth 1 to 256" },
				race: "throughput",
			},
		],
		tradeoffs: [
			{
				who: "Where local NVMe wins",
				points: [
					"Latency: no network between the machine and the flash, so an idle read or a durable write returns sooner, at the median and at the P99 (P50 and P99 above).",
					"The read tail: an idle read's P99 sits closer to its median than on gp3 (P99/P50 above).",
					"Durable writes are a tradeoff in the tail: the drive's P99 is still far below gp3's, but its P99/P50 is wider, measured against a much lower median (P99/P50 above).",
					"Throughput at depth: the drive takes as many requests in flight as the sweep gives it, with no provisioned IOPS ceiling.",
					"Cost per IOPS: the drive comes with the instance, so economics v1 divides only the instance's price by the rate.",
				],
			},
			{
				who: "Where EBS wins",
				points: [
					"Storage outlives compute: a volume survives stopping or replacing the instance and attaches to another; the instance store is erased when the instance stops or terminates.",
					"Snapshots: a volume can be snapshotted to S3 and restored as a new volume.",
					"Size and performance are chosen apart from the instance type, and changed while the volume is in use.",
					"A volume is replicated inside its Availability Zone; an instance store drive is one machine's.",
				],
			},
		],
		more: [{ href: comparePath("local-nvme"), text: "Local NVMe across machine types: i8g and i7i 4xlarge against i4g and i4i 2xlarge →" }],
	},
	{
		...meta("s3"),
		headlines: [
			{ section: "small", entry: "Standard HEAD", column: "p50" },
			{ section: "small", entry: "Standard repeated-key GET", column: "p50" },
			{ section: "small", entry: "Standard GET, 2-day aged, read once", column: "p50" },
			{ section: "small", entry: "Express GET", column: "p50" },
		],
		sections: [
			{
				key: "small",
				title: "One small object, reused connection",
				note: "4 KiB objects; each request on a connection already open",
				columns: ["p50", "p99", "tail", "cost"],
				entries: [
					{ label: "Standard HEAD", badges: ["Standard", "reused"], select: { row: "s3-head" }, machines: S3 },
					{ label: "Standard repeated-key GET", badges: ["Standard", "reused", "same key every request"], select: { row: "s3-get" }, machines: S3 },
					{ label: "Standard GET, 2-day aged, read once", badges: ["Standard", "reused", "2-day aged", "read once"], select: { row: "s3-get-aged" }, machines: S3, pending: AGED_PENDING },
					{ label: "Standard PUT", badges: ["Standard", "unconditional"], select: { benchmark: "http_put", service: "s3_scratch", params: { auth: "sigv4", condition: "none", object_bytes: 4096 } }, machines: S3 },
					{ label: "Standard PUT, If-None-Match", badges: ["Standard", "create only"], select: { row: "s3-put-cas" }, machines: S3 },
					{ label: "Standard PUT, If-Match", badges: ["Standard", "compare and swap"], select: { benchmark: "http_put", service: "s3_scratch", params: { auth: "sigv4", condition: "if_match", object_bytes: 4096 } }, machines: S3 },
					{ label: "Express HEAD", badges: ["One Zone", "reused"], select: { row: "s3x-head" }, machines: S3 },
					{ label: "Express GET", badges: ["One Zone", "reused"], select: { row: "s3x-get" }, machines: S3 },
					{ label: "Express PUT", badges: ["One Zone", "unconditional"], select: { benchmark: "http_put", service: "s3_express", params: { auth: "s3express", condition: "none", object_bytes: 4096 } }, machines: S3 },
				],
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "connection",
				title: "Reused against new connections",
				note: "4 KiB objects; a new connection pays DNS, TCP and TLS before its first byte",
				columns: ["p50", "p99", "tail", "cost"],
				entries: [
					{ label: "Standard HEAD, reused", badges: ["Standard", "reused"], select: { row: "s3-head" }, machines: S3 },
					{ label: "Standard HEAD, new", badges: ["Standard", "new"], select: { benchmark: "http_head", service: "s3_fixtures", params: { auth: "sigv4", connection: "new" } }, machines: S3 },
					{ label: "Standard GET, reused", badges: ["Standard", "reused"], select: { row: "s3-get" }, machines: S3 },
					{ label: "Standard GET, new", badges: ["Standard", "new"], select: { benchmark: "http_get", service: "s3_fixtures", params: { auth: "sigv4", connection: "new", object_bytes: 4096, key: "http_get/v1/4096" }, without: ["aged_days", "key_pool_size"] }, machines: S3 },
					{ label: "Express GET, reused", badges: ["One Zone", "reused"], select: { row: "s3x-get" }, machines: S3 },
				],
				charts: ["phases"],
				race: "latency",
			},
			{
				key: "throughput",
				title: "GET throughput, 16 MiB objects",
				note: "Parallel GETs of one 16 MiB object, from one machine type where both buckets were measured on it; each bucket's sample window is shown on its row. On a 2xlarge machine, a window of a few seconds shows burst bandwidth, not baseline. Unit cost is EC2 machine time; the line beneath adds the S3 Express fee per TB",
				columns: ["p50", "p99", "rate", "cost"],
				sameMachine: true,
				entries: [
					{ label: "Standard, 1 connection", badges: ["Standard", "1 conn"], select: { benchmark: "s3_throughput", service: "s3_fixtures", params: { auth: "sigv4", concurrency: 1, object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Express, 1 connection", badges: ["One Zone", "1 conn"], select: { benchmark: "s3_throughput", service: "s3_express", params: { auth: "s3express", concurrency: 1, object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Standard, 64 connections", badges: ["Standard", "64 conns"], select: { benchmark: "s3_throughput", service: "s3_fixtures", params: { auth: "sigv4", concurrency: 64, object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Express, 64 connections", badges: ["One Zone", "64 conns"], select: { benchmark: "s3_throughput", service: "s3_express", params: { auth: "s3express", concurrency: 64, object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
				],
				sweep: { benchmark: "s3_throughput", params: { object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, services: ["s3_fixtures", "s3_express"], title: "16 MiB GETs, 1 to 256 connections" },
				race: "throughput",
			},
			{
				key: "get-put",
				title: "GET against PUT, 16 MiB objects",
				note: "Parallel 16 MiB GETs (one object, except Express at 256 connections which spreads across 256 prefixes) against PUTs of new keys spread across prefixes, HTTPS with an unsigned payload, on c8gn.24xlarge; P50 and P99 are per request",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("Standard GET, 64 connections", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 64 }, C8GN_24, ["Standard", "GET", "64 conns"]),
					s3Put("Standard PUT, 64 connections", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 64 }, C8GN_24, ["Standard", "PUT", "64 conns"]),
					s3Get("Standard GET, 256 connections", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 256 }, C8GN_24, ["Standard", "GET", "256 conns"]),
					s3Put("Standard PUT, 256 connections", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 256 }, C8GN_24, ["Standard", "PUT", "256 conns"]),
					s3Get("Express GET, 64 connections", "s3_express", { object_bytes: 16 * MIB, concurrency: 64 }, C8GN_24, ["One Zone", "GET", "64 conns"]),
					s3Put("Express PUT, 64 connections", "s3_express", { object_bytes: 16 * MIB, concurrency: 64 }, C8GN_24, ["One Zone", "PUT", "64 conns"]),
					s3Get("Express GET, 256 connections", "s3_express", { object_bytes: 16 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 256 }, C8GN_24, ["One Zone", "GET", "spread prefixes", "256 conns"]),
					s3Put("Express PUT, 256 connections", "s3_express", { object_bytes: 16 * MIB, concurrency: 256 }, C8GN_24, ["One Zone", "PUT", "256 conns"]),
				],
				charts: ["histogram"],
				sweep: {
					benchmark: "s3_put_throughput",
					params: { mode: "put", object_bytes: 16 * MIB, key_mode: "spread_prefix", scheme: "https", payload_hash: "unsigned" },
					services: ["s3_scratch", "s3_express"],
					title: "16 MiB PUTs, 1 to 256 connections",
				},
				race: "throughput",
			},
			{
				key: "large-object",
				title: "One large object: Range GET against Multipart Upload",
				note: "Each sample moves one 1 GiB or 10 GiB object end to end on c8gn.24xlarge: a GET in parallel 16 MiB ranges, or a Multipart Upload of 64 MiB parts, create to complete; P50 and P99 are per range or per part",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("Standard Range GET, 1 GiB", "s3_fixtures", { object_bytes: 1024 * MIB, range_bytes: 16 * MIB, concurrency: 128, checksum: "crc32c" }, C8GN_24, ["Standard", "16 MiB ranges", "128 conns"]),
					s3Put("Standard Multipart Upload, 1 GiB", "s3_scratch", { mode: "mpu", object_bytes: 1024 * MIB, part_bytes: 64 * MIB, concurrency: 64 }, C8GN_24, ["Standard", "64 MiB parts", "64 conns"]),
					s3Get("Express Range GET, 1 GiB", "s3_express", { object_bytes: 1024 * MIB, range_bytes: 16 * MIB, concurrency: 128, checksum: "crc32c" }, C8GN_24, ["One Zone", "16 MiB ranges", "128 conns"]),
					s3Put("Express Multipart Upload, 1 GiB", "s3_express", { mode: "mpu", object_bytes: 1024 * MIB, part_bytes: 64 * MIB, concurrency: 64 }, C8GN_24, ["One Zone", "64 MiB parts", "64 conns"]),
					s3Get("Standard Range GET, 10 GiB", "s3_fixtures", { object_bytes: 10240 * MIB, range_bytes: 16 * MIB, concurrency: 128, checksum: "crc32c" }, C8GN_24, ["Standard", "16 MiB ranges", "128 conns"]),
					s3Put("Standard Multipart Upload, 10 GiB", "s3_scratch", { mode: "mpu", object_bytes: 10240 * MIB, part_bytes: 64 * MIB, concurrency: 128 }, C8GN_24, ["Standard", "64 MiB parts", "128 conns"]),
					s3Get("Express Range GET, 10 GiB", "s3_express", { object_bytes: 10240 * MIB, range_bytes: 16 * MIB, concurrency: 128, checksum: "crc32c" }, C8GN_24, ["One Zone", "16 MiB ranges", "128 conns"]),
					s3Put("Express Multipart Upload, 10 GiB", "s3_express", { mode: "mpu", object_bytes: 10240 * MIB, part_bytes: 64 * MIB, concurrency: 128 }, C8GN_24, ["One Zone", "64 MiB parts", "128 conns"]),
				],
				charts: ["histogram"],
				race: "throughput",
			},
			{
				key: "key-pool",
				title: "One hot key against prefix pools",
				note: "S3 Standard on c8gn.24xlarge: 64 MiB GETs at 256 connections of one key, of 256 keys under one prefix, and of 256 keys under 256 prefixes; 16 MiB PUTs at 64 connections of new keys under one prefix and under 256 prefixes",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("GET, one hot key", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "single", concurrency: 256, checksum: "crc32c" }, C8GN_24, ["Standard", "GET", "single key", "256 conns"], ["range_bytes", "scheme"]),
					s3Get("GET, 256 keys, one prefix", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "single_prefix", key_pool_size: 256, concurrency: 256, checksum: "crc32c" }, C8GN_24, ["Standard", "GET", "one prefix", "256 conns"], ["range_bytes", "scheme"]),
					s3Get("GET, 256 keys, 256 prefixes", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 256, checksum: "crc32c" }, C8GN_24, ["Standard", "GET", "spread prefixes", "256 conns"], ["range_bytes", "scheme"]),
					s3Put("PUT, one prefix", "s3_scratch", { object_bytes: 16 * MIB, key_mode: "single_prefix", concurrency: 64 }, C8GN_24, ["Standard", "PUT", "one prefix", "64 conns"]),
					s3Put("PUT, 256 prefixes", "s3_scratch", { object_bytes: 16 * MIB, key_mode: "spread_prefix", concurrency: 64 }, C8GN_24, ["Standard", "PUT", "spread prefixes", "64 conns"]),
				],
				charts: ["histogram"],
				race: "throughput",
			},
			{
				key: "tls",
				title: "HTTPS against HTTP, and the checksum",
				note: "S3 Standard, 16 MiB objects; HTTP is plaintext inside the VPC through its S3 gateway endpoint, still SigV4-signed. GETs verify each body with SHA-256 or CRC32C. The HTTPS, SHA-256 GET warms up for 3 s and counts five samples; the other three GETs warm up for 1.5 s and count three. Plaintext HTTP PUTs sign with a full SHA-256 payload hash (AWS S3 rejects UNSIGNED-PAYLOAD over HTTP); HTTPS PUTs compare UNSIGNED-PAYLOAD with and without an x-amz-checksum-crc32c header",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("GET, HTTPS, SHA-256", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 256 }, C8GN_24, ["Standard", "GET", "HTTPS", "SHA-256", "256 conns"]),
					s3Get("GET, HTTPS, CRC32C", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 256, scheme: "https", checksum: "crc32c" }, C8GN_24, ["Standard", "GET", "HTTPS", "CRC32C", "256 conns"], ["range_bytes", "key_mode"]),
					s3Get("GET, HTTP, CRC32C", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 256, scheme: "http", checksum: "crc32c" }, C8GN_24, ["Standard", "GET", "HTTP", "CRC32C", "256 conns"], ["range_bytes", "key_mode"]),
					s3Get("GET, HTTP, SHA-256", "s3_fixtures", { object_bytes: 16 * MIB, concurrency: 256, scheme: "http", checksum: "sha256" }, C8GN_24, ["Standard", "GET", "HTTP", "SHA-256", "256 conns"], ["range_bytes", "key_mode"]),
					s3Put("PUT, HTTPS", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 128 }, C8I_24, ["Standard", "PUT", "HTTPS", "unsigned payload", "128 conns"]),
					s3Put("PUT, HTTP", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 128, scheme: "http", payload_hash: "sha256" }, C8I_24, ["Standard", "PUT", "HTTP", "SHA-256 payload", "128 conns"]),
					s3Put("PUT, HTTPS, unsigned payload", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 64 }, C8GN_24, ["Standard", "PUT", "HTTPS", "unsigned payload", "64 conns"]),
					s3Put("PUT, HTTPS, CRC32C payload", "s3_scratch", { object_bytes: 16 * MIB, concurrency: 64, payload_hash: "crc32c" }, C8GN_24, ["Standard", "PUT", "HTTPS", "CRC32C payload", "64 conns"]),
				],
				charts: ["histogram"],
			},
			{
				key: "small-rps",
				title: "Small objects, 4 KiB",
				note: "Parallel 4 KiB GETs and PUTs on c8i.24xlarge, keys spread across prefixes; each request moves 4 KiB, so the rate is 4 KiB times the requests per second",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("Standard GET, 64 connections", "s3_fixtures", { object_bytes: 4096, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 64, checksum: "crc32c" }, C8I_24, ["Standard", "GET", "64 conns"], ["range_bytes", "scheme"]),
					s3Get("Express GET, 64 connections", "s3_express", { object_bytes: 4096, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 64, checksum: "crc32c" }, C8I_24, ["One Zone", "GET", "64 conns"], ["range_bytes", "scheme"]),
					s3Put("Standard PUT, 64 connections", "s3_scratch", { object_bytes: 4096, concurrency: 64 }, C8I_24, ["Standard", "PUT", "64 conns"]),
					s3Put("Express PUT, 64 connections", "s3_express", { object_bytes: 4096, concurrency: 64 }, C8I_24, ["One Zone", "PUT", "64 conns"]),
					s3Get("Standard GET, 256 connections", "s3_fixtures", { object_bytes: 4096, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 256, checksum: "crc32c" }, C8I_24, ["Standard", "GET", "256 conns"], ["range_bytes", "scheme"]),
					s3Get("Express GET, 256 connections", "s3_express", { object_bytes: 4096, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 256, checksum: "crc32c" }, C8I_24, ["One Zone", "GET", "256 conns"], ["range_bytes", "scheme"]),
				],
				charts: ["tail", "histogram"],
				race: "throughput",
			},
			{
				key: "soak",
				title: "Sustained reads: a 6-minute soak against short windows",
				note: "S3 Standard, 64 MiB GETs of 256 keys under 256 prefixes, CRC32C; each row's sample window is shown on it. Each rate is the median across the row's counted Runs; a soak Run gives the average throughput of its one 6-minute sample, and also records one rate per second",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Get("m6id.2xlarge, 6-minute soak", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 64, checksum: "crc32c", duration_ms: 360000 }, M6ID, ["Standard", "64 conns"], ["range_bytes", "scheme"]),
					s3Get("c6i.8xlarge, short window", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 64, checksum: "crc32c", duration_ms: 3000 }, ["c6i.8xlarge"], ["Standard", "64 conns"], ["range_bytes", "scheme"]),
					s3Get("c8i.24xlarge, short window", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 128, checksum: "crc32c", duration_ms: 3000 }, C8I_24, ["Standard", "128 conns"], ["range_bytes", "scheme"]),
					s3Get("c8i.24xlarge, 10-second window", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 128, checksum: "crc32c", duration_ms: 10000 }, C8I_24, ["Standard", "128 conns"], ["range_bytes", "scheme"]),
					s3Get("c8gn.24xlarge, 10-second window", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 128, checksum: "crc32c", duration_ms: 10000 }, C8GN_24, ["Standard", "128 conns"], ["range_bytes", "scheme"]),
					s3Get("c8a.24xlarge, 10-second window", "s3_fixtures", { object_bytes: 64 * MIB, key_mode: "spread_prefix", key_pool_size: 256, concurrency: 128, checksum: "crc32c", duration_ms: 10000 }, ["c8a.24xlarge"], ["Standard", "128 conns"], ["range_bytes", "scheme"]),
				],
				charts: ["histogram"],
			},
			{
				key: "az",
				title: "Same AZ vs. cross AZ",
				note: "4 KiB objects on c8i.2xlarge, reused connection; the S3 Express directory bucket lives in us-east-2b (use2-az2), while S3 Standard spans the Region",
				columns: ["p50", "p99", "tail", "cost"],
				entries: [
					{ label: "Express GET, same AZ", badges: ["One Zone", "same AZ", "use2-az2", "reused"], select: { row: "s3x-get", az: "use2-az2" }, machines: S3_AZ, pending: AZ2_PENDING },
					{ label: "Express GET, cross AZ (use2-az1)", badges: ["One Zone", "cross AZ", "use2-az1", "reused"], select: { row: "s3x-get", az: "use2-az1" }, machines: S3_AZ, pending: AZ1_PENDING },
					{ label: "Express GET, cross AZ (use2-az3)", badges: ["One Zone", "cross AZ", "use2-az3", "reused"], select: { row: "s3x-get", az: "use2-az3" }, machines: S3_AZ },
					{ label: "Express HEAD, same AZ", badges: ["One Zone", "same AZ", "use2-az2", "reused"], select: { row: "s3x-head", az: "use2-az2" }, machines: S3_AZ, pending: AZ2_PENDING },
					{ label: "Express HEAD, cross AZ (use2-az1)", badges: ["One Zone", "cross AZ", "use2-az1", "reused"], select: { row: "s3x-head", az: "use2-az1" }, machines: S3_AZ, pending: AZ1_PENDING },
					{ label: "Express HEAD, cross AZ (use2-az3)", badges: ["One Zone", "cross AZ", "use2-az3", "reused"], select: { row: "s3x-head", az: "use2-az3" }, machines: S3_AZ },
					{ label: "Express PUT, same AZ", badges: ["One Zone", "same AZ", "use2-az2", "unconditional"], select: { row: "s3x-put", az: "use2-az2" }, machines: S3_AZ, pending: AZ2_PENDING },
					{ label: "Express PUT, cross AZ (use2-az1)", badges: ["One Zone", "cross AZ", "use2-az1", "unconditional"], select: { row: "s3x-put", az: "use2-az1" }, machines: S3_AZ, pending: AZ1_PENDING },
					{ label: "Express PUT, cross AZ (use2-az3)", badges: ["One Zone", "cross AZ", "use2-az3", "unconditional"], select: { row: "s3x-put", az: "use2-az3" }, machines: S3_AZ },
					{ label: "Standard GET (use2-az1)", badges: ["Standard", "use2-az1", "reused"], select: { row: "s3-get", az: "use2-az1" }, machines: S3_AZ, pending: AZ1_PENDING },
					{ label: "Standard GET (use2-az2)", badges: ["Standard", "use2-az2", "reused"], select: { row: "s3-get", az: "use2-az2" }, machines: S3_AZ, pending: AZ2_PENDING },
					{ label: "Standard GET (use2-az3)", badges: ["Standard", "use2-az3", "reused"], select: { row: "s3-get", az: "use2-az3" }, machines: S3_AZ },
				],
				charts: ["tail", "histogram"],
			},
		],
		more: [{ href: comparePath("network-optimized"), text: "200 and 300 Gigabit: TCP and S3 throughput at scale →" }],
	},
	{
		...meta("network"),
		costs: { net_throughput: "transfer_usd_per_gb" },
		headlines: [
			{ section: "latency", entry: "Same AZ", column: "p50" },
			{ section: "latency", entry: "Cross AZ", column: "p50" },
			{ section: "latency", entry: "us-east-2 → eu-west-1", column: "p50" },
		],
		sections: [
			{
				key: "latency",
				title: "Round trip",
				note: "Loopback echoes 32 KiB; the peers echo 64 B; across Regions, a TCP handshake from us-east-2",
				columns: ["p50", "p99", "tail", "cost"],
				entries: [
					{ label: "Loopback", badges: ["127.0.0.1", "32 KiB"], select: { row: "tcp-echo" }, machines: PEER },
					{ label: "Same AZ", badges: ["same AZ", "64 B"], select: { row: "net-rtt-same-az" }, machines: PEER },
					{ label: "Cross AZ", badges: ["cross AZ", "64 B"], select: { row: "net-rtt-cross-az" }, machines: PEER },
					{ label: "us-east-2 → us-east-1", badges: ["cross Region", "TCP handshake"], select: { benchmark: "net_region_mesh", params: { target_region: "us-east-1" }, metric: "tcp_rtt" }, machines: PEER },
					{ label: "us-east-2 → eu-west-1", badges: ["cross Region", "TCP handshake"], select: { row: "net-region-eu-west-1" }, machines: PEER },
					{ label: "us-east-2 → ap-southeast-1", badges: ["cross Region", "TCP handshake"], select: { benchmark: "net_region_mesh", params: { target_region: "ap-southeast-1" }, metric: "tcp_rtt" }, machines: PEER },
				],
				charts: ["ladder", "histogram"],
			},
			{
				key: "throughput",
				title: "Throughput",
				note: "One stream against four, each sample a 3 to 5 s window: on these 2xlarge machines that is burst bandwidth, not their baseline. The cost is what AWS charges per GB moved",
				columns: ["rate", "cost"],
				entries: [
					{ label: "Loopback", badges: ["127.0.0.1", "32 KiB"], select: { row: "tcp-echo" }, machines: PEER },
					{ label: "Same AZ, 1 stream", badges: ["same AZ", "1 stream"], select: { benchmark: "net_throughput", service: "net_peer_same_az", params: { scope: "same_az", streams: 1 } }, machines: PEER },
					{ label: "Same AZ, 4 streams", badges: ["same AZ", "4 streams"], select: { row: "net-throughput-same-az" }, machines: PEER },
					{ label: "Cross AZ, 4 streams", badges: ["cross AZ", "4 streams"], select: { row: "net-throughput-cross-az" }, machines: PEER },
				],
				race: "throughput",
			},
		],
		more: [
			{ href: "/regions", text: "Every Region to every Region: the full 7 × 7 matrix →" },
			{ href: comparePath("network-optimized"), text: "200 and 300 Gigabit: c8gn's TCP and S3 throughput →" },
		],
	},
	{
		...meta("x86-vs-arm"),
		headlines: [
			{ section: "hash", entry: "c8i.2xlarge", column: "p50" },
			{ section: "hash", entry: "c8a.2xlarge", column: "p50" },
			{ section: "hash", entry: "c8g.2xlarge", column: "p50" },
		],
		sections: [
			{ key: "hash", title: "SHA-256 of 64 B", note: "One thread", columns: ["p50", "rate", "cost"], entries: perCpu("hash-sha256") },
			{ key: "memory-read-1t", title: "Sequential memory read, one thread", note: "1 GiB, SIMD", columns: ["p50", "rate", "cost"], entries: perCpu("memory-read-1t") },
			{ key: "memory-read-all", title: "Sequential memory read, all cores", note: "1 GiB, SIMD, every thread", columns: ["p50", "rate", "cost"], entries: perCpu("memory-read-all") },
			{ key: "memory-write-all", title: "Sequential memory write, all cores", note: "1 GiB, every thread", columns: ["p50", "rate", "cost"], entries: perCpu("memory-write-all") },
			{ key: "compressed-memory-read", title: "Decode bit-packed integers", note: "8-bit integers, a million blocks", columns: ["p50", "rate", "cost"], entries: perCpu("compressed-memory-read") },
			{ key: "sort", title: "Sort 1 MiB", note: "One thread", columns: ["p50", "rate", "cost"], entries: perCpu("sort-1mib") },
			{ key: "syscall", title: "System call: getpid", note: "One call", columns: ["p50", "cost"], entries: perCpu("syscall-getpid") },
			{ key: "mutex", title: "Lock and unlock a mutex", note: "One thread, one idle thread, one CPU", columns: ["p50", "cost"], entries: perCpu("mutex") },
			{ key: "nvme-read", title: "Local NVMe: random read, idle", note: "8 KiB, O_DIRECT, queue depth 1", columns: ["p50", "p99", "cost"], entries: perCpu("nvme-read", ["i4i.2xlarge", "i4g.2xlarge"]) },
			{ key: "nvme-read-qd64", title: "Local NVMe: random read, saturated", note: "4 KiB, io_uring, queue depth 64", columns: ["p50", "p99", "rate", "cost"], entries: perCpu("nvme-read-qd64", ["i4i.2xlarge", "i4g.2xlarge"]) },
			{ key: "s3-get", title: "S3 Standard GET 4 KiB", note: "Reused connection, same Region", columns: ["p50", "p99", "cost"], entries: perCpu("s3-get") },
			{ key: "s3-throughput", title: "S3 Standard GET throughput", note: "16 MiB objects, 64 connections, a 3 s window: burst bandwidth on these 2xlarge machines, not their baseline", columns: ["p50", "rate", "cost"], entries: perCpu("s3-throughput-64", ["c8i.2xlarge", "i4i.2xlarge", "c8g.2xlarge", "i4g.2xlarge"]) },
		],
		more: [{ href: comparePath("flagship-96-vcpu"), text: "The same question at 96 vCPU: c8i, c8a and c8gn 24xlarge →" }],
	},
	{
		...meta("flagship-96-vcpu"),
		headlines: [
			{ section: "memory-read-all", entry: "c8i.24xlarge", column: "rate" },
			{ section: "memory-read-all", entry: "c8a.24xlarge", column: "rate" },
			{ section: "memory-read-all", entry: "c8gn.24xlarge", column: "rate" },
		],
		sections: [
			{ key: "hash", title: "SHA-256 of 64 B", note: "One thread", columns: ["p50", "rate", "cost"], entries: perFlagship("hash-sha256") },
			{ key: "hash-1mib", title: "SHA-256 of 1 MiB", note: "One thread", columns: ["p50", "rate", "cost"], entries: perFlagship("hash-sha256-1mib") },
			{ key: "memory-read-random", title: "Random-order memory read, one core", note: "1 GiB in 64 B lines, one thread", columns: ["p50", "rate"], entries: perFlagship("memory-read-random") },
			{ key: "memory-read-1t", title: "Sequential memory read, one thread", note: "1 GiB, SIMD", columns: ["p50", "rate", "cost"], entries: perFlagship("memory-read-1t") },
			{ key: "memory-read-all", title: "Sequential memory read, all cores", note: "1 GiB, SIMD, all 96 vCPUs", columns: ["p50", "rate", "cost"], entries: perFlagship("memory-read-all") },
			{ key: "memory-write-all", title: "Sequential memory write, all cores", note: "1 GiB, all 96 vCPUs", columns: ["p50", "rate", "cost"], entries: perFlagship("memory-write-all") },
			{ key: "compressed-memory-read", title: "Decode bit-packed integers", note: "8-bit integers, a million blocks", columns: ["p50", "rate", "cost"], entries: perFlagship("compressed-memory-read") },
			{ key: "sort", title: "Sort 1 MiB", note: "One thread", columns: ["p50", "rate", "cost"], entries: perFlagship("sort-1mib") },
			{ key: "sort-64mib", title: "Sort 64 MiB", note: "One thread, 192 MiB across three buffers", columns: ["p50", "rate", "cost"], entries: perFlagship("sort-64mib") },
			{ key: "syscall", title: "System call: getpid", note: "One call", columns: ["p50", "cost"], entries: perFlagship("syscall-getpid") },
			{ key: "mutex", title: "Lock and unlock a mutex", note: "One thread, one idle thread, one CPU", columns: ["p50", "cost"], entries: perFlagship("mutex") },
			{ key: "mutex-contended", title: "Lock and unlock a mutex, contended", note: "Two threads on distinct cores", columns: ["p50", "cost"], entries: perFlagship("mutex-contended") },
			{ key: "tcp-echo", title: "TCP echo over loopback", note: "32 KiB round trip on 127.0.0.1", columns: ["p50", "rate"], entries: perFlagship("tcp-echo") },
			{ key: "ebs-read", title: "EBS: random read, idle", note: "Root gp3 volume, 3,000 IOPS; 8 KiB, O_DIRECT, queue depth 1", columns: ["p50", "p99"], entries: perFlagship("ebs-read") },
			{ key: "s3-get", title: "S3 Standard GET 4 KiB", note: "Reused connection, same Region", columns: ["p50", "p99", "cost"], entries: perFlagship("s3-get") },
			{ key: "s3-throughput", title: "S3 Standard GET throughput", note: "16 MiB objects, 64 connections", columns: ["p50", "rate", "cost"], entries: perFlagship("s3-throughput-64") },
		],
		tradeoffs: [
			{
				who: "What differs besides the processor",
				points: [
					"The Graviton4 machine here is c8gn, the network-optimized family: AWS gives it 300 Gigabit against 40000 Megabit for c8i and c8a, and prices it higher per hour, which every compute-derived unit cost above carries.",
					"All three have 96 vCPU and 192 GiB; an all-cores figure uses every vCPU, so it compares the whole machine, not one core.",
				],
			},
		],
		more: [{ href: comparePath("x86-vs-arm"), text: "The same question at 2xlarge: c8i, c8a and c8g →" }],
	},
	{
		...meta("local-nvme"),
		headlines: [
			{ section: "read-idle", entry: "i8g.4xlarge", column: "p50" },
			{ section: "read-idle", entry: "i7i.4xlarge", column: "p50" },
			{ section: "read-qd64", entry: "i8g.4xlarge", column: "rate" },
		],
		sections: [
			{
				key: "read-idle",
				title: "Random read, idle",
				note: "One 8 KiB read at a time from the instance store, O_DIRECT, queue depth 1",
				columns: ["p50", "p99", "tail", "cost"],
				entries: perNvme("nvme-read"),
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "write-idle",
				title: "Durable write, idle",
				note: "One 8 KiB write at a time to the instance store, each followed by fdatasync",
				columns: ["p50", "p99", "tail", "cost"],
				entries: perNvme("nvme-write"),
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "write-qd4",
				title: "Durable write, io_uring, 4 in flight",
				note: "4 KiB writes through io_uring with RWF_DSYNC, queue depth 4",
				columns: ["p50", "p99", "rate", "cost"],
				entries: perNvme("nvme-write-qd4", ["i8g.4xlarge", "i7i.4xlarge", "i4i.2xlarge"]),
				charts: ["histogram"],
			},
			{
				key: "write-qd64",
				title: "Durable write, saturated",
				note: "4 KiB writes through io_uring with RWF_DSYNC, 64 in flight",
				columns: ["p50", "p99", "rate", "cost"],
				entries: perNvme("nvme-write-qd64", ["i8g.4xlarge", "i7i.4xlarge", "i4i.2xlarge"]),
				charts: ["histogram"],
				sweep: { benchmark: "disk_write_io_uring", params: { disk: "instance_store", access: "random", request_bytes: 4096, sync: "dsync" }, title: "Durable 4 KiB writes, queue depth 1 to 256" },
				race: "throughput",
			},
			{
				key: "read-qd64",
				title: "Random read, saturated",
				note: "4 KiB reads through io_uring, O_DIRECT, 64 in flight",
				columns: ["p50", "p99", "rate", "cost"],
				entries: perNvme("nvme-read-qd64"),
				charts: ["histogram"],
				sweep: { benchmark: "disk_read_io_uring", params: { disk: "instance_store", access: "random", request_bytes: 4096 }, title: "Random 4 KiB reads, queue depth 1 to 256" },
				race: "throughput",
			},
			{
				key: "sequential",
				title: "Sequential read, buffered",
				note: "8 KiB preads with the page cache dropped",
				columns: ["p50", "rate", "cost"],
				entries: perNvme("nvme-sequential"),
				race: "throughput",
			},
			{
				key: "sequential-256k",
				title: "Sequential read, io_uring, 256 KiB",
				note: "256 KiB reads through io_uring, O_DIRECT, 64 in flight",
				columns: ["p50", "p99", "rate"],
				entries: perNvme("nvme-sequential-256k"),
				race: "throughput",
			},
		],
		tradeoffs: [
			{
				who: "What differs besides the drive",
				points: [
					"The 4xlarge pair has 16 vCPU, 128 GiB and one 3750 GB drive; the 2xlarge pair before it has 8 vCPU, 64 GiB and one 1875 GB drive, so each unit cost divides a different hourly price.",
					"Each drive is read and written across its own span or file; the Series' params give the size.",
				],
			},
		],
		more: [{ href: comparePath("nvme-vs-ebs"), text: "Local NVMe against EBS volumes on the same box →" }],
	},
	{
		...meta("network-optimized"),
		costs: { net_throughput: "transfer_usd_per_gb" },
		headlines: [
			{ section: "peer-throughput", entry: "c8gn.16xlarge, same AZ, 32 streams", column: "rate" },
			{ section: "s3-standard", entry: "c8gn.24xlarge, 256 connections", column: "rate" },
			{ section: "s3-express", entry: "c8gn.24xlarge, 128 connections", column: "rate" },
		],
		sections: [
			{
				key: "peer-throughput",
				title: "TCP throughput between two machines",
				note: "From 1 to 32 parallel streams to a peer in the same Availability Zone, and across Availability Zones; the cost is what AWS charges per GB moved",
				columns: ["rate", "cost"],
				entries: [
					peerThroughput("c8gn.16xlarge, same AZ, 1 stream", "same_az", 1, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8gn.16xlarge, same AZ, 4 streams", "same_az", 4, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8gn.16xlarge, same AZ, 16 streams", "same_az", 16, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8gn.16xlarge, same AZ, 32 streams", "same_az", 32, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8gn.16xlarge, cross AZ, 4 streams", "cross_az", 4, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8gn.16xlarge, cross AZ, 16 streams", "cross_az", 16, C8GN_16, ["200 Gigabit"]),
					peerThroughput("c8g.2xlarge, same AZ, 1 stream", "same_az", 1, C8G_2, ["burst, up to 15 Gigabit"]),
					peerThroughput("c8g.2xlarge, same AZ, 4 streams", "same_az", 4, C8G_2, ["burst, up to 15 Gigabit"]),
					peerThroughput("c8g.2xlarge, cross AZ, 4 streams", "cross_az", 4, C8G_2, ["burst, up to 15 Gigabit"]),
				],
				race: "throughput",
			},
			{
				key: "rtt",
				title: "TCP round trip between two machines",
				note: "A 64 B echo to a peer, in the same Availability Zone and across Availability Zones",
				columns: ["p50", "p99", "tail", "cost"],
				entries: [
					{ label: "c8gn.16xlarge, same AZ", badges: ["same AZ", "64 B", "200 Gigabit"], select: { row: "net-rtt-same-az" }, machines: C8GN_16 },
					{ label: "c8gn.16xlarge, cross AZ", badges: ["cross AZ", "64 B", "200 Gigabit"], select: { row: "net-rtt-cross-az" }, machines: C8GN_16 },
					{ label: "c8g.2xlarge, same AZ", badges: ["same AZ", "64 B", "burst, up to 15 Gigabit"], select: { row: "net-rtt-same-az" }, machines: C8G_2 },
					{ label: "c8g.2xlarge, cross AZ", badges: ["cross AZ", "64 B", "burst, up to 15 Gigabit"], select: { row: "net-rtt-cross-az" }, machines: C8G_2 },
				],
				charts: ["tail", "histogram"],
				race: "latency",
			},
			{
				key: "s3-standard",
				title: "S3 Standard GET throughput, 16 MiB objects",
				note: "Parallel GETs of one 16 MiB object from the same Region's bucket, from 1 to 256 connections; each entry's sample window is shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Throughput("c8gn.24xlarge, 1 connection", "s3_fixtures", 1, C8GN_24, ["Standard", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 16 connections", "s3_fixtures", 16, C8GN_24, ["Standard", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 64 connections", "s3_fixtures", 64, C8GN_24, ["Standard", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 128 connections", "s3_fixtures", 128, C8GN_24, ["Standard", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 256 connections", "s3_fixtures", 256, C8GN_24, ["Standard", "300 Gigabit"]),
					s3Throughput("c8i.24xlarge, 64 connections", "s3_fixtures", 64, C8I_24, ["Standard", "40000 Megabit"]),
					s3Throughput("c8g.2xlarge, 64 connections", "s3_fixtures", 64, C8G_2, ["Standard", "burst, up to 15 Gigabit"]),
				],
				charts: ["histogram"],
				sweep: { benchmark: "s3_throughput", params: { object_bytes: 16 * MIB }, without: S3_THROUGHPUT_VARIANTS, services: ["s3_fixtures"], title: "16 MiB GETs from S3 Standard, 1 to 256 connections" },
			},
			{
				key: "s3-express",
				title: "S3 Express GET throughput, 16 MiB objects",
				note: "Parallel GETs of 16 MiB objects from the S3 Express One Zone directory bucket, from 1 to 256 connections (256 connections spreads across a 256-prefix pool); each entry's sample window is shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Throughput("c8gn.24xlarge, 1 connection", "s3_express", 1, C8GN_24, ["One Zone", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 16 connections", "s3_express", 16, C8GN_24, ["One Zone", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 64 connections", "s3_express", 64, C8GN_24, ["One Zone", "300 Gigabit"]),
					s3Throughput("c8gn.24xlarge, 128 connections", "s3_express", 128, C8GN_24, ["One Zone", "300 Gigabit"]),
					{ ...s3Get("c8gn.24xlarge, 256 connections", "s3_express", { concurrency: 256, object_bytes: 16 * MIB, key_mode: "spread_prefix", key_pool_size: 256 }, C8GN_24, ["One Zone", "300 Gigabit", "256 conns", "spread prefixes"]), show: ["duration_ms"] },
					s3Throughput("c8i.24xlarge, 64 connections", "s3_express", 64, C8I_24, ["One Zone", "40000 Megabit"]),
					s3Throughput("c8g.2xlarge, 64 connections", "s3_express", 64, C8G_2, ["One Zone", "burst, up to 15 Gigabit"]),
				],
				charts: ["histogram"],
			},
			{
				key: "s3-regions",
				title: "S3 Standard GET throughput, to every Region",
				note: "64 parallel GETs of one 16 MiB object from c8gn.24xlarge in us-east-2, to each Region's bucket; each entry's sample window is shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				entries: [
					s3Throughput("us-east-2 → us-east-2", "s3_fixtures", 64, C8GN_24, ["Standard", "same Region"]),
					s3Throughput("us-east-2 → us-east-1", "s3_fixtures_us_east_1", 64, C8GN_24, ["Standard", "cross Region"]),
					s3Throughput("us-east-2 → us-west-2", "s3_fixtures_us_west_2", 64, C8GN_24, ["Standard", "cross Region"]),
					s3Throughput("us-east-2 → eu-west-1", "s3_fixtures_eu_west_1", 64, C8GN_24, ["Standard", "cross Region"]),
					s3Throughput("us-east-2 → eu-central-1", "s3_fixtures_eu_central_1", 64, C8GN_24, ["Standard", "cross Region"]),
					s3Throughput("us-east-2 → ap-northeast-1", "s3_fixtures_ap_northeast_1", 64, C8GN_24, ["Standard", "cross Region"]),
					s3Throughput("us-east-2 → ap-southeast-1", "s3_fixtures_ap_southeast_1", 64, C8GN_24, ["Standard", "cross Region"]),
				],
				charts: ["histogram"],
				race: "throughput",
			},
		],
		more: [
			{ href: comparePath("network"), text: "Loopback, Availability Zone and Region round trips →" },
			{ href: comparePath("s3"), text: "S3 requests, side by side →" },
		],
	},
];

// ---------------------------------------------------------------- what the pages carry

/** One entry of a section: the Series chosen for it, or why there is none. */
export type CompareEntry = {
	label: string;
	badges: string[];
	benchmark: string;
	/** The chosen Series (a row of the showdown's `ops[benchmark]`), or null. */
	id: string | null;
	/** The machine type it was taken on, and the one it would be taken on first. */
	machine: string | null;
	preferred: string;
	/** Why it shows no Series; null when it has one. */
	why: string | null;
	/** Why it may have no figure yet: appended to a dash's reason. */
	pending: string | null;
	/** Whether the site has its benchmark's operation page (the tree holds a Series of it), which the entry links to. */
	linked: boolean;
};

export type CompareSection = {
	key: string;
	title: string;
	note: string;
	columns: Column[];
	entries: CompareEntry[];
	charts: ("tail" | "phases" | "histogram" | "ladder")[];
	/** The saturation sweep: an OpData of the sweep's Series, and its heading. */
	sweep: { op: OpData; title: string } | null;
	/** Which race of the entries the section draws (src/race), or null. */
	race: "latency" | "throughput" | null;
};

export type ShowdownData = {
	slug: string;
	title: string;
	lede: string;
	/** Each benchmark's chosen Series, as an operation page shapes them. */
	ops: Record<string, OpData>;
	sections: CompareSection[];
	headlines: ShowdownDef["headlines"];
	tradeoffs: NonNullable<ShowdownDef["tradeoffs"]>;
	more: NonNullable<ShowdownDef["more"]>;
};

/** A showdown's state for its card: how many entries show a figure, and what is not there yet. */
export type ShowdownStatus = { live: number; total: number; pending: string[]; fallbacks: { preferred: string; used: string[] }[] };

/** What the index card of a showdown carries: its words, its state, and its headline entries with the rows they show. */
export type ShowdownCard = {
	slug: string;
	title: string;
	lede: string;
	status: ShowdownStatus;
	/** Every benchmark it shows, and whether the site has its operation page. */
	benchmarks: { benchmark: string; linked: boolean }[];
	headlines: { label: string; section: string; column: Column; entry: CompareEntry; op: Pick<OpData, "benchmark" | "cost" | "per" | "perCount">; row: OpRow | null }[];
};


/** The RowDef an entry selects with. */
function defOf(select: Select): RowDef {
	if ("row" in select) {
		const row = TIMETABLE_ROWS.find((r) => r.key === select.row);
		if (!row) throw new Error(`a showdown names the timetable row ${select.row}, which TIMETABLE_ROWS lacks`);
		return select.az !== undefined ? { ...row, az: select.az } : row;
	}
	return { key: "", subsystem: "cpu", label: "", cost: null, badges: [], ref: [], ...select };
}

/** Whether the Series has a figure the way the timetable says it: a P50, or a rate where it has no P50. */
const hasFigure = (def: RowDef, row: SeriesRow) => {
	const cell = cellOf({ ...def, rate: true }, row);
	return cell.p50 !== null || cell.rate !== null;
};

/** The Series an entry takes, and on which machine type; or why it has none. */
function choose(entry: EntryDef, series: readonly SeriesRow[], region: string, machines: readonly string[] = entry.machines): { row: SeriesRow | null; machine: string | null; why: string | null } {
	const def = defOf(entry.select);
	const found = machines.map((type) => ({ type, rows: candidates(def, series, type, region) }));
	const best = found.find((f) => f.rows.length > 0 && hasFigure(def, f.rows[0]!)) ?? found.find((f) => f.rows.length > 0);
	if (best) return { row: best.rows[0]!, machine: best.type, why: null };
	const anywhere = series.some((row) => matchesRow(def, row));
	const where = entry.machines.join(" or ");
	const pending = entry.pending ?? def.pending;
	return {
		row: null,
		machine: null,
		why: anywhere ? `not measured on ${where} in ${region}` : pending ? `no Series yet: ${pending}` : "no Series for this in the data yet",
	};
}

const matchesParams = (row: SeriesRow, params: Record<string, Scalar | readonly Scalar[]>) =>
	Object.entries(params).every(([key, want]) => (Array.isArray(want) ? want.includes(row.params[key] as Scalar) : row.params[key] === want));

/** Every showdown, from the tree's Series, measured from REGION; MACHINE_ORDER sorts rows as the operation pages do. */
export function compareData(series: readonly SeriesRow[], region: string, machineOrder: readonly string[] = []): ShowdownData[] {
	const present = new Set(series.map((row) => row.benchmark));
	return SHOWDOWNS.map((show) => {
		const chosen = new Map<string, SeriesRow[]>();
		const metrics = new Map<string, string>();
		const sections = show.sections.map((section) => {
			// One machine type for every entry, when the section asks and one has a figure for each.
			const shared = section.sameMachine
				? [...new Set(section.entries.flatMap((e) => e.machines))].find((type) =>
						section.entries.every((e) => {
							const rows = candidates(defOf(e.select), series, type, region);
							return rows.length > 0 && hasFigure(defOf(e.select), rows[0]!);
						}),
					)
				: undefined;
			const entries = section.entries.map((entry): CompareEntry => {
				const def = defOf(entry.select);
				const { row, machine, why } = shared ? choose(entry, series, region, [shared]) : choose(entry, series, region);
				if (row) {
					const list = chosen.get(def.benchmark) ?? [];
					if (!list.includes(row)) list.push(row);
					chosen.set(def.benchmark, list);
				}
				if (def.metric) metrics.set(def.benchmark, def.metric);
				const shown = (entry.show ?? []).flatMap((key) => (typeof row?.params[key] === "number" ? [SHOWN_PARAMS[key](row.params[key] as number)] : []));
				const locality = expressLocalityBadge(def.service, row?.target.availability_zone_id as string | null | undefined, region);
				return { label: entry.label, badges: [...withLocalityBadge(entry.badges, locality), ...shown], benchmark: def.benchmark, id: row?.id ?? null, machine, preferred: entry.machines[0]!, why, pending: entry.pending ?? def.pending ?? null, linked: present.has(def.benchmark) };
			});
			let sweep: CompareSection["sweep"] = null;
			if (section.sweep) {
				const s = section.sweep;
				const boxes = new Set(entries.flatMap((e) => (e.machine ? [e.machine] : [])));
				const rows = series.filter(
					(row) =>
						row.benchmark === s.benchmark &&
						row.build === "static" &&
						regionOf(row) === region &&
						boxes.has(instanceTypeOf(row) ?? "") &&
						(s.services ? s.services.includes(row.service) : true) &&
						matchesParams(row, s.params) &&
						!(s.without ?? []).some((key) => key in row.params),
				);
				if (rows.length > 0) sweep = { op: opData(s.benchmark, rows, region, machineOrder, { cost: show.costs?.[s.benchmark] }), title: s.title };
			}
			return { key: section.key, title: section.title, note: section.note, columns: withTail(section.columns), entries, charts: [...(section.charts ?? [])], sweep, race: section.race ?? null };
		});
		const ops: Record<string, OpData> = {};
		for (const [benchmark, rows] of chosen) {
			const override: Parameters<typeof opData>[4] = {};
			if (show.costs?.[benchmark]) override.cost = show.costs[benchmark];
			if (metrics.has(benchmark)) override.metric = metrics.get(benchmark);
			ops[benchmark] = opData(benchmark, rows, region, machineOrder, override);
		}
		return { slug: show.slug, title: show.title, lede: show.lede, ops, sections, headlines: show.headlines, tradeoffs: show.tradeoffs ?? [], more: show.more ?? [] };
	});
}

/** The row of the showdown an entry shows, or null. */
export const entryRow = (show: Pick<ShowdownData, "ops">, entry: CompareEntry): OpRow | null => (entry.id ? (show.ops[entry.benchmark]?.rows.find((r) => r.id === entry.id) ?? null) : null);

/** How many of a showdown's entries show a figure, the reasons the others do not, and the entries taken on a later machine type. */
export function statusOf(show: ShowdownData): ShowdownStatus {
	const all = show.sections.flatMap((section) => section.entries);
	const live = all.filter((entry) => {
		const row = entryRow(show, entry);
		return row !== null && speedOf(row) !== null;
	});
	const pending = [
		...new Set(
			all
				.filter((e) => !live.includes(e))
				.map((e) => {
					const row = entryRow(show, e);
					if (row !== null && row.counted === 0 && row.failed > 0 && e.pending !== AGED_PENDING) {
						return `${e.label} has no counted Run yet (recorded Runs failed)`;
					}
					return e.pending ?? e.why ?? "no figure yet";
				}),
		),
	];
	const fallbacks = new Map<string, string[]>();
	for (const e of all) {
		if (e.machine === null || e.machine === e.preferred) continue;
		const used = fallbacks.get(e.preferred) ?? [];
		if (!used.includes(e.machine)) used.push(e.machine);
		fallbacks.set(e.preferred, used);
	}
	return { live: live.length, total: all.length, pending, fallbacks: [...fallbacks].map(([preferred, used]) => ({ preferred, used })) };
}

/** Every benchmark a showdown shows, in order, and whether the site has its operation page. */
export function benchmarksOf(show: Pick<ShowdownData, "sections">): { benchmark: string; linked: boolean }[] {
	const out: { benchmark: string; linked: boolean }[] = [];
	for (const entry of show.sections.flatMap((s) => s.entries)) if (!out.some((b) => b.benchmark === entry.benchmark)) out.push({ benchmark: entry.benchmark, linked: entry.linked });
	return out;
}

/** The index's cards: each showdown's words, its state, its benchmarks and its headline entries. */
export function compareCards(shows: readonly ShowdownData[]): ShowdownCard[] {
	return shows.map((show) => ({
		slug: show.slug,
		title: show.title,
		lede: show.lede,
		status: statusOf(show),
		benchmarks: benchmarksOf(show),
		headlines: show.headlines.map((h) => {
			const section = show.sections.find((s) => s.key === h.section)!;
			const entry = section.entries.find((e) => e.label === h.entry)!;
			const op = show.ops[entry.benchmark];
			return {
				label: entry.label,
				section: section.title,
				column: h.column,
				entry,
				op: { benchmark: entry.benchmark, cost: op?.cost ?? null, per: op?.per ?? null, perCount: op?.perCount ?? null },
				row: entryRow(show, entry),
			};
		}),
	}));
}
