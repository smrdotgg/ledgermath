/**
 * Curated operation-first "Speed of Light" timetable for LedgerMath's home page.
 *
 * Every figure is read verbatim from the deterministic Methods in the tree
 * (`runs_v1`, `ops_v1`, `requests_v1`, `requests_v2`, `economics_v1`, `findings_v1`)
 * and the newest daily price file (`tree.prices`). No statistic is invented or
 * averaged across machines: each row maps to at most one real Series per EC2
 * instance type in the tree's measured Region.
 */

import { benchmarkDocsUrl } from "./headline";
import {
	instanceTypeOf,
	regionOf,
	type PriceFile,
	type SeriesRow,
	type Tree,
} from "./tree";

export type SubsystemId = "cpu_memory" | "os" | "nvme" | "ebs" | "network" | "s3";

export type SubsystemMeta = {
	id: SubsystemId;
	title: string;
	pill: string;
};

export const TIMETABLE_SUBSYSTEMS: readonly SubsystemMeta[] = [
	{ id: "cpu_memory", title: "CPU & Memory", pill: "CPU & Memory" },
	{ id: "os", title: "Operating System", pill: "OS" },
	{ id: "nvme", title: "Local NVMe SSD", pill: "NVMe" },
	{ id: "ebs", title: "Networked Disk (EBS)", pill: "EBS" },
	{ id: "network", title: "Network (EC2 & Inter-Region)", pill: "Network" },
	{ id: "s3", title: "Object Storage (S3)", pill: "S3" },
];

export type LatencyMethod = "ops_v1" | "requests_v1" | "requests_v2" | "runs_v1";

export type EconMetricKey = "usd_per_gb_s" | "usd_per_10k_iops" | "usd_per_1m_ops" | "transfer_usd_per_gb";

export type UnitCostFigure = {
	key: EconMetricKey;
	/** Exact number from `economics_v1.figures`. */
	value: number;
	/** Short unit suffix shown in the table, e.g. "/GB·s·h", "/10k IOPS·h", "/1M", "/GB". */
	unitLabel: string;
	/** Full factual unit description for tooltip. */
	unitFull: string;
	/** Exact AWS price citation(s) from the daily price file (date, SKU, rate code, description). */
	citation: string;
	/** Optional companion figure from economics_v1 (e.g. compute_usd_per_1m_ops or transfer tax). */
	extraNote?: string;
};

export type TimetableCell = {
	instanceType: string;
	seriesId: string;
	seriesUrl: string;
	availabilityZoneId: string | null;
	/** Extra factual badges derived from this specific Series' params (e.g. "AVX2" vs "NEON"). */
	extraBadges: string[];
	/** Which Method produced the lead latency figures. */
	method: LatencyMethod;
	/** Metric or phase name for ops_v1 / requests_v1 / requests_v2 (e.g. "read_latency", "tcp_rtt", "total"). */
	metricName: string | null;
	countedRuns: number;
	failedRuns: number;
	groups: number;
	/** Total timed operations or requests pooled (ops_v1 / requests_v1 / requests_v2), or null for runs_v1. */
	opCount: number | null;
	/** Lead P50 in nanoseconds (per-op for ops/requests; per-repetition for runs_v1, divided by `per.count` only when formatted). */
	p50Ns: number | null;
	/** Strictly per-op P99 in nanoseconds from ops_v1 / requests_v1 / requests_v2; null for loop-only benchmarks. */
	p99Ns: number | null;
	/** Additional percentiles for tooltips / range plots. */
	p5Ns: number | null;
	p95Ns: number | null;
	/** Verbatim summary percentiles from series.json (ops_v1 / requests_v1,2) for instant inspector display & offline/CORS fallback. */
	summaryStats: {
		count: number;
		overflow?: number;
		min: number;
		max: number;
		mean?: number;
		p50: number | null;
		p90: number | null;
		p95: number | null;
		p99: number | null;
		p99_9: number | null;
	} | null;
	/** Verbatim request phase summaries from series.json (requests_v1,2) for instant phase breakdown & offline/CORS fallback. */
	summaryPhases: Record<string, { count: number; min: number; max: number; p50: number | null; p99: number | null }> | null;
	/** Observed bytes/second median, when applicable for this row. */
	bytesPerSecond: number | null;
	/** Power-of-two request size in bytes (e.g. 4096 or 8192) when Rate/IOPS should display IOPS via exact `halve()`. */
	iopsRequestBytes: number | null;
	/** Verbatim unit cost from `economics_v1`, or null if not covered/applicable. */
	unitCost: UnitCostFigure | null;
	/** Number of deterministic findings_v1 entries on this Series. */
	findingsCount: number;
	/** Factual reason when p50Ns is null despite a Series existing (e.g. 0 counted runs yet). */
	absentReason: string | null;
};

export type TimetableRow = {
	id: string;
	subsystem: SubsystemId;
	benchmark: string;
	docsUrl: string;
	label: string;
	what: string;
	repetition: string;
	badges: string[];
	/** When one runs_v1 repetition is a power-of-ten count of operations (mutex: 10,000). */
	per?: { count: number; of: string };
	/** Ruler marker metadata when this row appears on the log10 ScaleRuler. */
	ruler?: { shortLabel: string; order: number };
	/** Preferred Reference Stack host that had a counted figure, or null if none yet. */
	referenceHost: string | null;
	/** Expected host when no Runs exist yet in the tree (e.g. "m6id.2xlarge"). */
	expectedHost: string | null;
	/** Factual explanation when no Series has counted Runs yet. */
	pendingReason: string;
	/** Map of instanceType -> TimetableCell for every host that has a matching Series in this Region. */
	byHost: Record<string, TimetableCell>;
};

export type TimetableData = {
	subsystems: SubsystemMeta[];
	rows: TimetableRow[];
	priceFilePath: string;
	priceDate: string;
};

// ---------------------------------------------------------------- row definitions

type RowSpec = {
	id: string;
	subsystem: SubsystemId;
	benchmark: string;
	label: string;
	what: string;
	repetition: string;
	badges: string[];
	service?: string | null;
	match: (row: SeriesRow) => boolean;
	extraBadges?: (row: SeriesRow) => string[];
	/** Preferred metric key for ops_v1 (defaults to the first metric key). */
	opsMetric?: string;
	/** Whether to display Rate / IOPS in the table. */
	rateDisplay: "none" | "bytes" | "iops";
	/** Fixed power-of-two request size for exact IOPS display (`bytes_per_second / 2^n`). */
	iopsRequestBytes?: number;
	/** Preferred economics_v1 figure key for Unit Cost column. */
	econKey?: EconMetricKey;
	per?: { count: number; of: string };
	ruler?: { shortLabel: string; order: number };
	/** Ordered list of preferred hosts for Reference Stack mode. */
	hostPriority: readonly string[];
	expectedHost?: string;
	pendingReason: string;
};

const CPU_HOST_PRIORITY = [
	"c8a.2xlarge",
	"c8i.2xlarge",
	"c8g.2xlarge",
	"c6i.8xlarge",
	"i4i.2xlarge",
	"i4g.2xlarge",
	"m5.large",
] as const;

const NVME_HOST_PRIORITY = ["i4i.2xlarge", "i4g.2xlarge", "m6id.2xlarge"] as const;

const EBS_ROOT_HOST_PRIORITY = [
	"c8i.2xlarge",
	"c8g.2xlarge",
	"c8a.2xlarge",
	"m6id.2xlarge",
	"i4i.2xlarge",
	"c6i.8xlarge",
	"i4g.2xlarge",
	"m5.large",
] as const;

const EBS_ATTACHED_HOST_PRIORITY = ["m6id.2xlarge", "i4i.2xlarge", "c8i.2xlarge"] as const;

const NET_HOST_PRIORITY = [
	"c8g.2xlarge",
	"c8i.2xlarge",
	"c8a.2xlarge",
	"c6i.8xlarge",
	"i4i.2xlarge",
	"m5.large",
] as const;

const S3_HOST_PRIORITY = [
	"c8i.2xlarge",
	"c8g.2xlarge",
	"c8a.2xlarge",
	"c6i.8xlarge",
	"i4i.2xlarge",
	"i4g.2xlarge",
	"m5.large",
] as const;

const ROW_SPECS: readonly RowSpec[] = [
	// -------------------------------------------------------------- 1. CPU & Memory
	{
		id: "mem_read_1t",
		subsystem: "cpu_memory",
		benchmark: "memory_read",
		label: "Read memory sequentially",
		what: "Single-core sequential read across a 1 GiB buffer using SIMD loads.",
		repetition: "One full 1 GiB pass.",
		badges: ["1T", "1 GiB"],
		match: (r) =>
			r.benchmark === "memory_read" &&
			r.build === "static" &&
			r.service === null &&
			r.params.size_bytes === 1073741824 &&
			r.params.threads === 1 &&
			(r.params.path === "avx2" || r.params.path === "neon"),
		extraBadges: (r) => (r.params.path === "neon" ? ["NEON"] : ["AVX2"]),
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for 1-thread SIMD memory_read on this machine.",
	},
	{
		id: "mem_read_all",
		subsystem: "cpu_memory",
		benchmark: "memory_read",
		label: "Read memory sequentially",
		what: "All-core parallel sequential read across a 1 GiB buffer using SIMD loads.",
		repetition: "One full 1 GiB pass across all vCPUs.",
		badges: ["all cores", "1 GiB"],
		match: (r) =>
			r.benchmark === "memory_read" &&
			r.build === "static" &&
			r.service === null &&
			r.params.size_bytes === 1073741824 &&
			r.params.threads === "all" &&
			(r.params.path === "avx2" || r.params.path === "neon"),
		extraBadges: (r) => (r.params.path === "neon" ? ["NEON"] : ["AVX2"]),
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for all-core SIMD memory_read on this machine.",
	},
	{
		id: "mem_read_random",
		subsystem: "cpu_memory",
		benchmark: "memory_read_random",
		label: "Read memory in random order",
		what: "Single-core shuffled reads of 64-byte cache lines across a 1 GiB buffer.",
		repetition: "One shuffled pass over 1 GiB.",
		badges: ["1T", "64 B", "1 GiB"],
		match: (r) =>
			r.benchmark === "memory_read_random" &&
			r.build === "static" &&
			r.service === null &&
			r.params.size_bytes === 1073741824 &&
			r.params.threads === 1,
		rateDisplay: "bytes",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for memory_read_random on this machine.",
	},
	{
		id: "compressed_mem_read",
		subsystem: "cpu_memory",
		benchmark: "compressed_memory_read",
		label: "Unpack 8-bit integers",
		what: "Single-core bit-unpacking of 8-bit integers into 32-bit integers from memory.",
		repetition: "One 256-integer block (256 B in, 1 KiB out).",
		badges: ["1T", "8→32 bit"],
		match: (r) =>
			r.benchmark === "compressed_memory_read" &&
			r.build === "static" &&
			r.service === null &&
			r.params.bits === 8 &&
			r.params.blocks === 1000000,
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for compressed_memory_read on this machine.",
	},
	{
		id: "hash_sha256",
		subsystem: "cpu_memory",
		benchmark: "hash",
		label: "Hash 64 bytes",
		what: "Single-core cryptographic SHA-256 digest of a 64-byte input.",
		repetition: "One SHA-256 hash of 64 bytes.",
		badges: ["SHA-256", "64 B"],
		match: (r) =>
			r.benchmark === "hash" &&
			r.build === "static" &&
			r.service === null &&
			r.params.algorithm === "sha256" &&
			r.params.size_bytes === 64,
		rateDisplay: "bytes",
		econKey: "usd_per_1m_ops",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for SHA-256 hash on this machine.",
	},
	{
		id: "sort_1mib",
		subsystem: "cpu_memory",
		benchmark: "sort",
		label: "Sort 1 MiB of 64-bit keys",
		what: "Single-core radix sort of 131,072 unsorted 64-bit keys.",
		repetition: "One copy and radix sort of 1 MiB.",
		badges: ["radix", "1 MiB"],
		match: (r) =>
			r.benchmark === "sort" &&
			r.build === "static" &&
			r.service === null &&
			r.params.size_bytes === 1048576,
		rateDisplay: "bytes",
		econKey: "usd_per_1m_ops",
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for 1 MiB sort on this machine.",
	},

	// -------------------------------------------------------------- 2. Operating System
	{
		id: "mutex_uncontended",
		subsystem: "os",
		benchmark: "mutex",
		label: "Lock & unlock a mutex",
		what: "Uncontended pthread mutex lock, increment, and unlock with atomic instructions active.",
		repetition: "One critical section (10,000 per repetition).",
		badges: ["1T + 1 idle", "pthread"],
		match: (r) =>
			r.benchmark === "mutex" &&
			r.build === "static" &&
			r.service === null &&
			r.params.threads === 1 &&
			r.params.placement === "one_cpu" &&
			r.params.critical_section_lines === 1 &&
			r.params.lock === "pthread_mutex_default" &&
			r.params.idle_threads === 1,
		per: { count: 10000, of: "critical section" },
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		ruler: { shortLabel: "mutex", order: 1 },
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for 1T + 1 idle mutex on this machine.",
	},
	{
		id: "syscall_getpid",
		subsystem: "os",
		benchmark: "syscall",
		label: "Make a system call",
		what: "Cost of entering and leaving the Linux kernel via syscall(SYS_getpid).",
		repetition: "One syscall(SYS_getpid).",
		badges: ["getpid"],
		match: (r) =>
			r.benchmark === "syscall" &&
			r.build === "static" &&
			r.service === null &&
			r.params.call === "getpid",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		ruler: { shortLabel: "syscall", order: 2 },
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for syscall getpid on this machine.",
	},
	{
		id: "tcp_echo_32k",
		subsystem: "os",
		benchmark: "tcp_echo",
		label: "Loopback TCP round trip",
		what: "Send 32 KiB to a local peer thread over loopback TCP and read it back.",
		repetition: "One 32 KiB loopback TCP echo.",
		badges: ["loopback", "32 KiB"],
		match: (r) =>
			r.benchmark === "tcp_echo" &&
			r.build === "static" &&
			r.service === null &&
			r.params.size_bytes === 32768,
		rateDisplay: "bytes",
		ruler: { shortLabel: "tcp_echo", order: 3 },
		hostPriority: CPU_HOST_PRIORITY,
		pendingReason: "No counted Runs for loopback tcp_echo on this machine.",
	},

	// -------------------------------------------------------------- 3. Local NVMe SSD
	{
		id: "nvme_read_idle",
		subsystem: "nvme",
		benchmark: "disk_read_latency",
		label: "Local NVMe random read",
		what: "Idle single-outstanding O_DIRECT random 8 KiB read from local instance-store NVMe.",
		repetition: "One 8 KiB O_DIRECT read.",
		badges: ["O_DIRECT", "QD=1", "8 KiB"],
		match: (r) =>
			r.benchmark === "disk_read_latency" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.request_bytes === 8192,
		opsMetric: "read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 8192,
		econKey: "usd_per_10k_iops",
		ruler: { shortLabel: "Local NVMe", order: 5 },
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Only instances with local NVMe instance store (i4i, i4g, m6id) run this benchmark.",
	},
	{
		id: "nvme_read_qd64",
		subsystem: "nvme",
		benchmark: "disk_read_io_uring",
		label: "Local NVMe random read",
		what: "Saturated io_uring random 4 KiB O_DIRECT reads at queue depth 64 on instance-store NVMe.",
		repetition: "One 4 KiB O_DIRECT read at QD=64.",
		badges: ["O_DIRECT", "QD=64", "4 KiB"],
		match: (r) =>
			r.benchmark === "disk_read_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64,
		opsMetric: "io_uring_read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Only instances with local NVMe instance store run this benchmark.",
	},
	{
		id: "nvme_write_idle",
		subsystem: "nvme",
		benchmark: "disk_write_latency",
		label: "Local NVMe durable write",
		what: "Idle 8 KiB write followed by fdatasync on local instance-store NVMe.",
		repetition: "One 8 KiB write + fdatasync.",
		badges: ["fdatasync", "QD=1", "8 KiB"],
		match: (r) =>
			r.benchmark === "disk_write_latency" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.request_bytes === 8192 &&
			r.params.sync === "fdatasync",
		opsMetric: "write_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 8192,
		econKey: "usd_per_10k_iops",
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Only instances with local NVMe instance store run this benchmark.",
	},
	{
		id: "nvme_write_qd4",
		subsystem: "nvme",
		benchmark: "disk_write_io_uring",
		label: "Local NVMe random write",
		what: "io_uring random 4 KiB RWF_DSYNC writes at queue depth 4 (latency knee) on local NVMe.",
		repetition: "One 4 KiB RWF_DSYNC write at QD=4.",
		badges: ["RWF_DSYNC", "QD=4", "4 KiB"],
		match: (r) =>
			r.benchmark === "disk_write_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 4 &&
			r.params.sync === "dsync",
		opsMetric: "io_uring_write_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Queue-depth sweep runs on i4i.2xlarge and m6id.2xlarge.",
	},
	{
		id: "nvme_write_qd64",
		subsystem: "nvme",
		benchmark: "disk_write_io_uring",
		label: "Local NVMe random write",
		what: "Saturated io_uring random 4 KiB RWF_DSYNC writes at queue depth 64 on local NVMe.",
		repetition: "One 4 KiB RWF_DSYNC write at QD=64.",
		badges: ["RWF_DSYNC", "QD=64", "4 KiB"],
		match: (r) =>
			r.benchmark === "disk_write_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64 &&
			r.params.sync === "dsync",
		opsMetric: "io_uring_write_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Queue-depth sweep runs on i4i.2xlarge and m6id.2xlarge.",
	},
	{
		id: "nvme_read_seq",
		subsystem: "nvme",
		benchmark: "disk_read_sequential",
		label: "Local NVMe sequential read",
		what: "Cold-page-cache sequential buffered 8 KiB reads across local instance-store NVMe.",
		repetition: "One 8 KiB sequential read.",
		badges: ["buffered", "8 KiB"],
		match: (r) =>
			r.benchmark === "disk_read_sequential" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "instance_store" &&
			r.params.request_bytes === 8192,
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: NVME_HOST_PRIORITY,
		pendingReason: "Only instances with local NVMe instance store run this benchmark.",
	},

	// -------------------------------------------------------------- 4. Networked Disk (EBS)
	{
		id: "ebs_root_read_idle",
		subsystem: "ebs",
		benchmark: "disk_read_latency",
		label: "EBS gp3 3k random read",
		what: "Idle single-outstanding O_DIRECT random 8 KiB read from root EBS gp3 (3,000 IOPS).",
		repetition: "One 8 KiB O_DIRECT read.",
		badges: ["gp3 3k", "O_DIRECT", "QD=1"],
		match: (r) =>
			r.benchmark === "disk_read_latency" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "root_volume" &&
			r.params.request_bytes === 8192,
		opsMetric: "read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 8192,
		econKey: "usd_per_10k_iops",
		ruler: { shortLabel: "EBS gp3", order: 7 },
		hostPriority: EBS_ROOT_HOST_PRIORITY,
		pendingReason: "No counted Runs for root EBS gp3 read latency on this machine.",
	},
	{
		id: "ebs_root_write_idle",
		subsystem: "ebs",
		benchmark: "disk_write_latency",
		label: "EBS gp3 3k durable write",
		what: "Idle 8 KiB write followed by fdatasync on root EBS gp3 (3,000 IOPS).",
		repetition: "One 8 KiB write + fdatasync.",
		badges: ["gp3 3k", "fdatasync", "QD=1"],
		match: (r) =>
			r.benchmark === "disk_write_latency" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "root_volume" &&
			r.params.request_bytes === 8192 &&
			r.params.sync === "fdatasync",
		opsMetric: "write_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 8192,
		econKey: "usd_per_10k_iops",
		hostPriority: EBS_ROOT_HOST_PRIORITY,
		pendingReason: "No counted Runs for root EBS gp3 write latency on this machine.",
	},
	{
		id: "ebs_root_read_qd64",
		subsystem: "ebs",
		benchmark: "disk_read_io_uring",
		label: "EBS gp3 3k random read",
		what: "Saturated io_uring random 4 KiB O_DIRECT reads at QD=64 on root EBS gp3 (3,000 IOPS ceiling).",
		repetition: "One 4 KiB O_DIRECT read at QD=64.",
		badges: ["gp3 3k", "O_DIRECT", "QD=64"],
		match: (r) =>
			r.benchmark === "disk_read_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "root_volume" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64,
		opsMetric: "io_uring_read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: EBS_ROOT_HOST_PRIORITY,
		pendingReason: "No counted Runs for root EBS gp3 QD=64 reads on this machine.",
	},
	{
		id: "ebs_gp3_16k_qd64",
		subsystem: "ebs",
		benchmark: "disk_read_io_uring",
		label: "EBS gp3 16k random read",
		what: "io_uring random 4 KiB O_DIRECT reads at QD=64 on attached gp3 (16,000 IOPS, 1,000 MiB/s).",
		repetition: "One 4 KiB O_DIRECT read at QD=64.",
		badges: ["gp3 16k", "O_DIRECT", "QD=64"],
		match: (r) =>
			r.benchmark === "disk_read_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "gp3_16k" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64,
		opsMetric: "io_uring_read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: EBS_ATTACHED_HOST_PRIORITY,
		expectedHost: "m6id.2xlarge",
		pendingReason: "Scheduled on m6id.2xlarge (attached gp3_16k volume); awaiting its first published boot in this tree.",
	},
	{
		id: "ebs_io2_16k_qd64",
		subsystem: "ebs",
		benchmark: "disk_read_io_uring",
		label: "EBS io2 16k random read",
		what: "io_uring random 4 KiB O_DIRECT reads at QD=64 on attached Provisioned IOPS io2 (16,000 IOPS).",
		repetition: "One 4 KiB O_DIRECT read at QD=64.",
		badges: ["io2 16k", "O_DIRECT", "QD=64"],
		match: (r) =>
			r.benchmark === "disk_read_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "io2_16k" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64,
		opsMetric: "io_uring_read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: EBS_ATTACHED_HOST_PRIORITY,
		expectedHost: "m6id.2xlarge",
		pendingReason: "Scheduled on m6id.2xlarge (attached io2_16k volume); awaiting its first published boot in this tree.",
	},
	{
		id: "ebs_io2_32k_qd64",
		subsystem: "ebs",
		benchmark: "disk_read_io_uring",
		label: "EBS io2 32k random read",
		what: "io_uring random 4 KiB O_DIRECT reads at QD=64 on attached Provisioned IOPS io2 (32,000 IOPS).",
		repetition: "One 4 KiB O_DIRECT read at QD=64.",
		badges: ["io2 32k", "O_DIRECT", "QD=64"],
		match: (r) =>
			r.benchmark === "disk_read_io_uring" &&
			r.build === "static" &&
			r.service === null &&
			r.params.disk === "io2_32k" &&
			r.params.access === "random" &&
			r.params.request_bytes === 4096 &&
			r.params.queue_depth === 64,
		opsMetric: "io_uring_read_latency",
		rateDisplay: "iops",
		iopsRequestBytes: 4096,
		econKey: "usd_per_10k_iops",
		hostPriority: EBS_ATTACHED_HOST_PRIORITY,
		expectedHost: "m6id.2xlarge",
		pendingReason: "Scheduled on m6id.2xlarge (attached io2_32k volume); awaiting its first published boot in this tree.",
	},

	// -------------------------------------------------------------- 5. Network (EC2 & Inter-Region)
	{
		id: "net_rtt_same_az",
		subsystem: "network",
		benchmark: "net_rtt",
		label: "EC2 TCP round trip",
		what: "64-byte TCP echo round trip to a peer instance in the same Availability Zone.",
		repetition: "One 64 B same-AZ TCP RTT.",
		badges: ["same-AZ", "64 B"],
		service: "net_peer_same_az",
		match: (r) =>
			r.benchmark === "net_rtt" &&
			r.build === "static" &&
			r.service === "net_peer_same_az" &&
			r.params.scope === "same_az",
		opsMetric: "rtt",
		rateDisplay: "none",
		econKey: "transfer_usd_per_gb",
		ruler: { shortLabel: "Same-AZ RTT", order: 4 },
		hostPriority: NET_HOST_PRIORITY,
		pendingReason: "EC2 peer network RTT currently runs on c8g.2xlarge.",
	},
	{
		id: "net_rtt_cross_az",
		subsystem: "network",
		benchmark: "net_rtt",
		label: "EC2 TCP round trip",
		what: "64-byte TCP echo round trip to a peer instance in another Availability Zone.",
		repetition: "One 64 B cross-AZ TCP RTT.",
		badges: ["cross-AZ", "az3→az2", "64 B"],
		service: "net_peer_cross_az",
		match: (r) =>
			r.benchmark === "net_rtt" &&
			r.build === "static" &&
			r.service === "net_peer_cross_az" &&
			r.params.scope === "cross_az",
		opsMetric: "rtt",
		rateDisplay: "none",
		econKey: "transfer_usd_per_gb",
		ruler: { shortLabel: "Cross-AZ RTT", order: 6 },
		hostPriority: NET_HOST_PRIORITY,
		pendingReason: "EC2 peer network RTT currently runs on c8g.2xlarge.",
	},
	{
		id: "net_tp_same_az",
		subsystem: "network",
		benchmark: "net_throughput",
		label: "EC2 TCP throughput",
		what: "Sustained 4-stream TCP throughput to a peer instance in the same Availability Zone.",
		repetition: "One 256 MiB transfer over 4 TCP streams.",
		badges: ["same-AZ", "4 streams"],
		service: "net_peer_same_az",
		match: (r) =>
			r.benchmark === "net_throughput" &&
			r.build === "static" &&
			r.service === "net_peer_same_az" &&
			r.params.scope === "same_az" &&
			r.params.streams === 4,
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: NET_HOST_PRIORITY,
		pendingReason: "EC2 peer network throughput currently runs on c8g.2xlarge.",
	},
	{
		id: "net_tp_cross_az",
		subsystem: "network",
		benchmark: "net_throughput",
		label: "EC2 TCP throughput",
		what: "Sustained 4-stream TCP throughput to a peer instance in another Availability Zone.",
		repetition: "One 128 MiB transfer over 4 TCP streams.",
		badges: ["cross-AZ", "az3→az2", "4 streams"],
		service: "net_peer_cross_az",
		match: (r) =>
			r.benchmark === "net_throughput" &&
			r.build === "static" &&
			r.service === "net_peer_cross_az" &&
			r.params.scope === "cross_az" &&
			r.params.streams === 4,
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: NET_HOST_PRIORITY,
		pendingReason: "EC2 peer network throughput currently runs on c8g.2xlarge.",
	},
	{
		id: "net_mesh_us_eu",
		subsystem: "network",
		benchmark: "net_region_mesh",
		label: "Inter-region TCP RTT",
		what: "TCP connect round trip from us-east-2 (Ohio) to AWS eu-west-1 (Ireland).",
		repetition: "One TCP handshake RTT (us-east-2 → eu-west-1).",
		badges: ["us-east-2→eu-west-1", "TCP"],
		match: (r) =>
			r.benchmark === "net_region_mesh" &&
			r.build === "static" &&
			r.service === null &&
			r.params.target_region === "eu-west-1",
		opsMetric: "tcp_rtt",
		rateDisplay: "none",
		ruler: { shortLabel: "US→EU RTT", order: 11 },
		hostPriority: NET_HOST_PRIORITY,
		pendingReason: "Inter-region mesh runs on c8g.2xlarge, c8i.2xlarge, and m5.large.",
	},

	// -------------------------------------------------------------- 6. Object Storage (S3)
	{
		id: "s3_express_head",
		subsystem: "s3",
		benchmark: "http_head",
		label: "S3 Express HEAD",
		what: "HTTPS HEAD against an S3 Express One Zone directory bucket on a reused connection.",
		repetition: "One HTTPS HEAD request.",
		badges: ["Express", "reused"],
		service: "s3_express",
		match: (r) =>
			r.benchmark === "http_head" &&
			r.build === "static" &&
			r.service === "s3_express" &&
			r.params.connection === "reused",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		ruler: { shortLabel: "S3 Express HEAD", order: 8 },
		hostPriority: S3_HOST_PRIORITY,
		pendingReason: "S3 Express HEAD currently runs on c8i.2xlarge and c8g.2xlarge.",
	},
	{
		id: "s3_express_get",
		subsystem: "s3",
		benchmark: "http_get",
		label: "S3 Express GET",
		what: "HTTPS GET of a 4 KiB object from S3 Express One Zone on a reused connection.",
		repetition: "One 4 KiB HTTPS GET request.",
		badges: ["Express", "reused", "4 KiB"],
		service: "s3_express",
		match: (r) =>
			r.benchmark === "http_get" &&
			r.build === "static" &&
			r.service === "s3_express" &&
			r.params.object_bytes === 4096 &&
			r.params.connection === "reused",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		hostPriority: S3_HOST_PRIORITY,
		pendingReason: "No counted Runs for S3 Express 4 KiB GET on this machine.",
	},
	{
		id: "s3_std_head",
		subsystem: "s3",
		benchmark: "http_head",
		label: "S3 Standard HEAD",
		what: "HTTPS HEAD against S3 Standard in the same Region on a reused connection.",
		repetition: "One HTTPS HEAD request.",
		badges: ["Standard", "reused"],
		service: "s3_fixtures",
		match: (r) =>
			r.benchmark === "http_head" &&
			r.build === "static" &&
			r.service === "s3_fixtures" &&
			r.params.connection === "reused",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		ruler: { shortLabel: "S3 Std HEAD", order: 9 },
		hostPriority: S3_HOST_PRIORITY,
		pendingReason: "No counted Runs for S3 Standard HEAD on this machine.",
	},
	{
		id: "s3_std_get_repeated",
		subsystem: "s3",
		benchmark: "http_get",
		label: "S3 Standard GET",
		what: "HTTPS GET of a repeated 4 KiB fixture key from S3 Standard on a reused connection.",
		repetition: "One 4 KiB HTTPS GET request.",
		badges: ["Standard", "reused", "4 KiB"],
		service: "s3_fixtures",
		match: (r) =>
			r.benchmark === "http_get" &&
			r.build === "static" &&
			r.service === "s3_fixtures" &&
			r.params.object_bytes === 4096 &&
			r.params.connection === "reused" &&
			r.params.key === "http_get/v1/4096" &&
			r.params.aged_days === undefined,
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		ruler: { shortLabel: "S3 Std GET", order: 10 },
		hostPriority: S3_HOST_PRIORITY,
		pendingReason: "No counted Runs for S3 Standard 4 KiB GET on this machine.",
	},
	{
		id: "s3_std_get_aged",
		subsystem: "s3",
		benchmark: "http_get",
		label: "S3 Standard GET (read-once)",
		what: "HTTPS GET of 48-hour-aged read-once 4 KiB objects from S3 Standard (no front-end cache).",
		repetition: "One 4 KiB read-once HTTPS GET.",
		badges: ["Standard", "48h aged", "reused", "4 KiB"],
		service: "s3_fixtures",
		match: (r) =>
			r.benchmark === "http_get" &&
			r.build === "static" &&
			r.service === "s3_fixtures" &&
			r.params.aged_days === 2 &&
			r.params.connection === "reused",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		hostPriority: S3_HOST_PRIORITY,
		expectedHost: "c8i.2xlarge",
		pendingReason: "48h-aged read-once objects require 48 hours to age before first counted Run (available after 2026-12-04).",
	},
	{
		id: "s3_std_put_cas",
		subsystem: "s3",
		benchmark: "http_put",
		label: "S3 Standard PUT (CAS)",
		what: "Conditional HTTPS PUT of a 4 KiB object with If-None-Match: * on a reused connection.",
		repetition: "One 4 KiB conditional PUT.",
		badges: ["Standard", "If-None-Match", "reused", "4 KiB"],
		service: "s3_scratch",
		match: (r) =>
			r.benchmark === "http_put" &&
			r.build === "static" &&
			r.service === "s3_scratch" &&
			r.params.condition === "if_none_match" &&
			r.params.connection === "reused",
		rateDisplay: "none",
		econKey: "usd_per_1m_ops",
		hostPriority: S3_HOST_PRIORITY,
		pendingReason: "S3 conditional PUT currently runs on c8i.2xlarge and c8g.2xlarge.",
	},
	{
		id: "s3_std_throughput",
		subsystem: "s3",
		benchmark: "s3_throughput",
		label: "S3 Standard GET throughput",
		what: "Sustained concurrent HTTPS GETs of 16 MiB objects across 64 parallel connections.",
		repetition: "One 16 MiB GET within 64-connection stream.",
		badges: ["Standard", "16 MiB · 64 conns"],
		service: "s3_fixtures",
		match: (r) =>
			r.benchmark === "s3_throughput" &&
			r.build === "static" &&
			r.service === "s3_fixtures" &&
			r.params.object_bytes === 16777216 &&
			r.params.concurrency === 64,
		opsMetric: "get_latency",
		rateDisplay: "bytes",
		econKey: "usd_per_gb_s",
		hostPriority: ["c8g.2xlarge", "c8i.2xlarge", "c6i.8xlarge", "i4i.2xlarge"],
		pendingReason: "S3 throughput runs on c8g.2xlarge, c8i.2xlarge, c6i.8xlarge, and i4i.2xlarge.",
	},
];

// ---------------------------------------------------------------- price citation lookup

type PriceLookup = {
	priceFilePath: string;
	ec2ByType: Map<string, { sku: string; rateCode: string; usd: string; description: string }>;
	byRule: Map<string, Array<{ sku: string; rateCode: string; usd: string; unit: string; description: string }>>;
};

function buildPriceLookup(prices: PriceFile, priceFilePath: string): PriceLookup {
	const ec2ByType = new Map<string, { sku: string; rateCode: string; usd: string; description: string }>();
	const byRule = new Map<string, Array<{ sku: string; rateCode: string; usd: string; unit: string; description: string }>>();

	for (const source of prices.sources) {
		for (const sel of source.selections) {
			const entries: Array<{ sku: string; rateCode: string; usd: string; unit: string; description: string }> = [];
			for (const sku of sel.skus) {
				const product = source.products[sku];
				const terms = Object.values(source.terms.OnDemand[sku] ?? {});
				const dim = terms.flatMap((t) => Object.values(t.priceDimensions))[0];
				if (!product || !dim) continue;
				const entry = {
					sku,
					rateCode: dim.rateCode,
					usd: dim.pricePerUnit.USD,
					unit: dim.unit,
					description: dim.description,
				};
				entries.push(entry);
				if (sel.rule === "ec2-instance-on-demand-linux" && product.attributes.instanceType) {
					ec2ByType.set(product.attributes.instanceType, entry);
				}
			}
			byRule.set(sel.rule, entries);
		}
	}
	return { priceFilePath, ec2ByType, byRule };
}

function citationFor(lookup: PriceLookup, spec: RowSpec, instanceType: string, econKey: EconMetricKey): string {
	const file = lookup.priceFilePath;
	if (econKey === "transfer_usd_per_gb") {
		const intra = lookup.byRule.get("data-transfer-intra-region")?.[0];
		if (spec.id === "net_rtt_same_az") {
			return `${file} · AWS same-AZ intra-Region transfer ($0/GB)`;
		}
		if (intra) {
			return `${file} · SKU ${intra.sku} (${intra.rateCode}): ${intra.description}`;
		}
		return `${file} · AWS cross-AZ intra-Region transfer`;
	}
	if (econKey === "usd_per_1m_ops" && spec.subsystem === "s3") {
		const rule = spec.service === "s3_express" ? "s3-express-requests" : "s3-standard-requests";
		const list = lookup.byRule.get(rule) ?? [];
		const isWrite = spec.benchmark === "http_put";
		const picked =
			list.find((e) => (isWrite ? /PUT|Tier1/i.test(e.description) : /GET|Tier2|SELECT/i.test(e.description))) ?? list[0];
		if (picked) {
			return `${file} · SKU ${picked.sku} (${picked.rateCode}): ${picked.description}`;
		}
	}
	const ec2 = lookup.ec2ByType.get(instanceType);
	const parts: string[] = [];
	if (ec2) parts.push(`SKU ${ec2.sku} (${ec2.rateCode}): ${ec2.description}`);
	if (spec.subsystem === "ebs") {
		const isIo2 = spec.id.includes("io2");
		const vol = lookup.byRule.get(isIo2 ? "ebs-io2-storage" : "ebs-gp3-storage")?.[0];
		if (vol) parts.push(`+ EBS SKU ${vol.sku}: ${vol.description}`);
	}
	return parts.length > 0 ? `${file} · ${parts.join(" ")}` : file;
}

const ECON_LABELS: Record<EconMetricKey, { short: string; full: string }> = {
	usd_per_gb_s: { short: "/GB·s·h", full: "USD per hour per GB/s" },
	usd_per_10k_iops: { short: "/10k IOPS·h", full: "USD per hour per 10,000 IOPS" },
	usd_per_1m_ops: { short: "/1M ops", full: "USD per 1,000,000 operations" },
	transfer_usd_per_gb: { short: "/GB", full: "USD per GB transferred" },
};

function buildUnitCost(row: SeriesRow, spec: RowSpec, lookup: PriceLookup, instanceType: string): UnitCostFigure | null {
	const econ = row.derivations.economics_v1;
	if (!econ?.covered || !econ.figures || !spec.econKey) return null;
	const key = spec.econKey;
	const value = econ.figures[key];
	if (value === null || value === undefined || !Number.isFinite(value)) return null;

	let extraNote: string | undefined;
	if (key === "usd_per_1m_ops" && spec.subsystem === "s3" && econ.figures.compute_usd_per_1m_ops !== null) {
		extraNote = `Compute time cost: $${econ.figures.compute_usd_per_1m_ops.toPrecision(4)} per 1M ops`;
	} else if (key === "usd_per_gb_s" && econ.figures.transfer_usd_per_gb !== null && econ.figures.transfer_usd_per_gb > 0) {
		extraNote = `Plus cross-AZ transfer: $${econ.figures.transfer_usd_per_gb}/GB`;
	}

	const label =
		key === "usd_per_1m_ops" && spec.subsystem === "s3"
			? { short: "/1M req", full: "USD per 1,000,000 S3 requests" }
			: ECON_LABELS[key];

	return {
		key,
		value,
		unitLabel: label.short,
		unitFull: label.full,
		citation: citationFor(lookup, spec, instanceType, key),
		...(extraNote ? { extraNote } : {}),
	};
}

// ---------------------------------------------------------------- build cell from SeriesRow

function buildCell(row: SeriesRow, spec: RowSpec, lookup: PriceLookup, instanceType: string): TimetableCell {
	const req2 = row.derivations.requests_v2;
	const req1 = row.derivations.requests_v1;
	const ops = row.derivations.ops_v1;
	const runs = row.derivations.runs_v1;

	let method: LatencyMethod = "runs_v1";
	let metricName: string | null = null;
	let p50Ns: number | null = null;
	let p99Ns: number | null = null;
	let p5Ns: number | null = null;
	let p95Ns: number | null = null;
	let opCount: number | null = null;
	let countedRuns = runs?.counted_runs ?? 0;
	let failedRuns = runs?.failed_runs ?? 0;
	let groups = runs?.groups ?? 1;
	let summaryStats: TimetableCell["summaryStats"] = null;
	let summaryPhases: TimetableCell["summaryPhases"] = null;

	const extractPhases = (phases: Record<string, { count: number; min: number; max: number; p50: number | null; p99: number | null }>) => {
		const out: Record<string, { count: number; min: number; max: number; p50: number | null; p99: number | null }> = {};
		for (const [k, v] of Object.entries(phases)) {
			if (k === "total") continue;
			out[k] = { count: v.count, min: v.min, max: v.max, p50: v.p50, p99: v.p99 };
		}
		return Object.keys(out).length > 0 ? out : null;
	};

	if (req2?.pool?.phases?.total) {
		const total = req2.pool.phases.total;
		method = "requests_v2";
		metricName = "total";
		p50Ns = total.p50;
		p99Ns = total.p99;
		p95Ns = total.p95;
		opCount = total.count;
		countedRuns = req2.counted_runs;
		failedRuns = req2.failed_runs;
		groups = req2.groups ?? groups;
		summaryStats = {
			count: total.count,
			min: total.min,
			max: total.max,
			p50: total.p50,
			p90: total.p90,
			p95: total.p95,
			p99: total.p99,
			p99_9: total["p99.9"],
		};
		summaryPhases = extractPhases(req2.pool.phases);
	} else if (req1?.pool?.phases?.total) {
		const total = req1.pool.phases.total;
		method = "requests_v1";
		metricName = "total";
		p50Ns = total.p50;
		p99Ns = total.p99;
		p95Ns = total.p95;
		opCount = total.count;
		countedRuns = req1.counted_runs;
		failedRuns = req1.failed_runs;
		groups = req1.groups ?? groups;
		summaryStats = {
			count: total.count,
			min: total.min,
			max: total.max,
			p50: total.p50,
			p90: total.p90,
			p95: total.p95,
			p99: total.p99,
			p99_9: total["p99.9"],
		};
		summaryPhases = extractPhases(req1.pool.phases);
	} else if (ops?.pool?.metrics) {
		const keys = Object.keys(ops.pool.metrics);
		const chosenKey = spec.opsMetric && ops.pool.metrics[spec.opsMetric] ? spec.opsMetric : keys[0];
		const m = chosenKey ? ops.pool.metrics[chosenKey] : undefined;
		if (m) {
			method = "ops_v1";
			metricName = chosenKey ?? null;
			p50Ns = m.p50_ns;
			p99Ns = m.p99_ns;
			p95Ns = m.p95_ns;
			opCount = m.count;
			countedRuns = ops.counted_runs;
			failedRuns = ops.failed_runs;
			groups = ops.groups ?? groups;
			summaryStats = {
				count: m.count,
				overflow: m.overflow,
				min: m.min_ns,
				max: m.max_ns,
				mean: m.mean_ns,
				p50: m.p50_ns,
				p90: m.p90_ns,
				p95: m.p95_ns,
				p99: m.p99_ns,
				p99_9: m.p99_9_ns,
			};
		}
	}

	if (p50Ns === null && runs?.percentiles.time_per_repetition_ns) {
		const t = runs.percentiles.time_per_repetition_ns;
		method = "runs_v1";
		p50Ns = t.p50;
		p5Ns = t.p5;
		p95Ns = t.p95;
		countedRuns = runs.counted_runs;
		failedRuns = runs.failed_runs;
		groups = runs.groups ?? groups;
	}

	let bytesPerSecond: number | null = null;
	if (spec.rateDisplay !== "none") {
		bytesPerSecond = ops?.pool?.bytes_per_second?.p50 ?? runs?.percentiles.bytes_per_second?.p50 ?? null;
	}

	let absentReason: string | null = null;
	if (p50Ns === null) {
		if (countedRuns === 0 && failedRuns > 0) {
			absentReason = `${failedRuns} Run${failedRuns === 1 ? "" : "s"} recorded, 0 counted yet. ${spec.pendingReason}`;
		} else {
			absentReason = spec.pendingReason;
		}
	}

	return {
		instanceType,
		seriesId: row.id,
		seriesUrl: row.url,
		availabilityZoneId: row.target.availability_zone_id ?? null,
		extraBadges: spec.extraBadges ? spec.extraBadges(row) : [],
		method,
		metricName,
		countedRuns,
		failedRuns,
		groups,
		opCount,
		p50Ns,
		p99Ns,
		p5Ns,
		p95Ns,
		summaryStats,
		summaryPhases,
		bytesPerSecond,
		iopsRequestBytes: spec.rateDisplay === "iops" ? (spec.iopsRequestBytes ?? null) : null,
		unitCost: buildUnitCost(row, spec, lookup, instanceType),
		findingsCount: row.derivations.findings_v1?.count ?? 0,
		absentReason,
	};
}

// ---------------------------------------------------------------- build full timetable from Tree

export function buildTimetable(tree: Tree): TimetableData {
	const region = tree.prices.measured.region;
	const priceDate = tree.index.prices.newest.date;
	const priceFilePath = `prices/${priceDate.replace(/-/g, "/")}/aws.json`;
	const lookup = buildPriceLookup(tree.prices, priceFilePath);

	const regionSeries = tree.seriesList.series.filter((row) => {
		const r = regionOf(row);
		return r === null || r === region;
	});

	const rows: TimetableRow[] = ROW_SPECS.map((spec) => {
		const matched = regionSeries.filter(spec.match);
		const byHost: Record<string, TimetableCell> = {};

		// Group by instance type; if a host has multiple Series (shouldn't happen for curated specs), prefer most counted runs.
		for (const row of matched) {
			const host = instanceTypeOf(row);
			if (!host) continue;
			const cell = buildCell(row, spec, lookup, host);
			const prev = byHost[host];
			if (!prev || (prev.p50Ns === null && cell.p50Ns !== null) || cell.countedRuns > prev.countedRuns) {
				byHost[host] = cell;
			}
		}

		// Pick Reference Stack host: first in priority order that has a live p50 figure; else first that has a Series at all.
		let referenceHost: string | null = null;
		for (const host of spec.hostPriority) {
			if (byHost[host]?.p50Ns !== null && byHost[host]?.p50Ns !== undefined) {
				referenceHost = host;
				break;
			}
		}
		if (!referenceHost) {
			for (const host of Object.keys(byHost)) {
				if (byHost[host]?.p50Ns !== null && byHost[host]?.p50Ns !== undefined) {
					referenceHost = host;
					break;
				}
			}
		}
		if (!referenceHost) {
			for (const host of spec.hostPriority) {
				if (byHost[host]) {
					referenceHost = host;
					break;
				}
			}
		}

		return {
			id: spec.id,
			subsystem: spec.subsystem,
			benchmark: spec.benchmark,
			docsUrl: benchmarkDocsUrl(spec.benchmark),
			label: spec.label,
			what: spec.what,
			repetition: spec.repetition,
			badges: spec.badges,
			...(spec.per ? { per: spec.per } : {}),
			...(spec.ruler ? { ruler: spec.ruler } : {}),
			referenceHost,
			expectedHost: spec.expectedHost ?? null,
			pendingReason: spec.pendingReason,
			byHost,
		};
	});

	return {
		subsystems: [...TIMETABLE_SUBSYSTEMS],
		rows,
		priceFilePath,
		priceDate,
	};
}
