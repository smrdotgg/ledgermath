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
import { formatBytes, formatCount } from "./figures";
import { opData, type OpData, type OpRow, speedOf } from "./ops";
import { candidates, cellOf, type CostKey, expressLocalityBadge, matchesRow, type RowDef, TIMETABLE_ROWS, withLocalityBadge } from "./timetable";
import { SHOWDOWN_META, type ShowdownMeta } from "./showdowns";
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
	duration_ms: (v: number) => `${formatCount(v).full} ms window`,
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
	/** A saturation sweep: the Series of BENCHMARK holding PARAMS, on the machine types the entries were taken on, along SWEEP. */
	sweep?: { benchmark: string; params: Record<string, Scalar | readonly Scalar[]>; services?: readonly (string | null)[]; title: string };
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
const S3_SAME_BOX = ["c8i.2xlarge", "c8g.2xlarge", "c6i.8xlarge"];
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

/** One entry per machine type of TYPES (CPUS' order), each the timetable row ROW measured on it. */
const perCpu = (row: string, types: readonly string[] = CPUS.map((c) => c.type)): EntryDef[] =>
	CPUS.filter((c) => types.includes(c.type)).map((c) => ({ label: c.type, badges: [c.vendor], select: { row }, machines: [c.type] }));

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
	},
	{
		...meta("s3"),
		headlines: [
			{ section: "small", entry: "Standard HEAD", column: "p50" },
			{ section: "small", entry: "Standard repeated-key GET", column: "p50" },
			{ section: "small", entry: "Standard GET, 48h aged, read once", column: "p50" },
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
					{ label: "Standard GET, 48h aged, read once", badges: ["Standard", "reused", "48h aged", "read once"], select: { row: "s3-get-aged" }, machines: S3, pending: AGED_PENDING },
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
				note: "Parallel GETs of one 16 MiB object, from one machine type where both buckets were measured on it; each bucket's sample window is shown on its row",
				columns: ["p50", "p99", "rate", "cost"],
				sameMachine: true,
				entries: [
					{ label: "Standard, 1 connection", badges: ["Standard", "1 conn"], select: { benchmark: "s3_throughput", service: "s3_fixtures", params: { auth: "sigv4", concurrency: 1, object_bytes: 16 * MIB }, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Express, 1 connection", badges: ["One Zone", "1 conn"], select: { benchmark: "s3_throughput", service: "s3_express", params: { auth: "s3express", concurrency: 1, object_bytes: 16 * MIB }, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Standard, 64 connections", badges: ["Standard", "64 conns"], select: { benchmark: "s3_throughput", service: "s3_fixtures", params: { auth: "sigv4", concurrency: 64, object_bytes: 16 * MIB }, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
					{ label: "Express, 64 connections", badges: ["One Zone", "64 conns"], select: { benchmark: "s3_throughput", service: "s3_express", params: { auth: "s3express", concurrency: 64, object_bytes: 16 * MIB }, metric: "get_latency" }, machines: S3_SAME_BOX, show: ["duration_ms"] },
				],
				sweep: { benchmark: "s3_throughput", params: { object_bytes: 16 * MIB }, services: ["s3_fixtures", "s3_express"], title: "16 MiB GETs, 1 to 64 connections" },
				race: "throughput",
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
				note: "One stream against four; the cost is what AWS charges per GB moved",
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
		more: [{ href: "/regions", text: "Every Region to every Region: the full 7 × 7 matrix →" }],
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
			{ key: "s3-throughput", title: "S3 Standard GET throughput", note: "16 MiB objects, 64 connections", columns: ["p50", "rate", "cost"], entries: perCpu("s3-throughput-64") },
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
						matchesParams(row, s.params),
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
