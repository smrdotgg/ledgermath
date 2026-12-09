/**
 * The home page's timetable: one row per operation, fastest to slowest within six subsystems,
 * each row one Series per machine type, chosen at build time by a written rule (TIMETABLE_ROWS)
 * from the tree's Series list. Every figure a cell carries is copied from the list as the
 * Methods derived it (runs v1, ops v1, requests v1 and v2, economics v1); nothing is computed
 * here. Which figure fills which column:
 *
 *   P50    the per-operation median of ops v1 (the row's metric) or of requests v1/v2 (the
 *          request's total), else the median across counted Runs of runs v1's time per
 *          repetition (for a benchmark that times a loop, not single operations)
 *   P99    the per-operation 99th percentile of ops v1 or requests v1/v2; none for runs v1 alone
 *   Rate   runs v1's median bytes per second, where the benchmark observes bytes per repetition
 *   Cost   one figure of economics v1, the one the row names (`cost`): per physical core for a
 *          single-threaded CPU Series the API prices on that basis, else the whole box's
 *          (./corecost.ts)
 *
 * How a cell is chosen: the Series of the row's benchmark and build whose params hold every one
 * of the row's (a list is "one of"), whose params name none of `without`, whose Service is the
 * row's, measured on the machine type in the price file's Region. When more than one matches
 * (a param the row does not fix, such as s3_throughput's duration_ms), the one with the most
 * counted Runs, then the newest Run, then the lowest id. That is a rule for picking one Series,
 * not a statistic.
 *
 * The Reference stack shows, for each row, the first machine type of the row's `ref` whose cell
 * has a figure: the host each tier is usually measured on, so that every subsystem is on one
 * screen.
 */
import { type CoreCost, coreCostOf, coreHourOf, onCore, shownCost } from "./corecost";
import { perOfParams } from "./per";
import type { SeriesRow } from "./tree";
import { instanceTypeOf, regionOf } from "./tree";
import { type Flag, rowFlags } from "./windows";

export type Subsystem = "cpu" | "os" | "nvme" | "ebs" | "net" | "s3";

export const SUBSYSTEMS: readonly { id: Subsystem; title: string; pill: string }[] = [
	{ id: "cpu", title: "CPU & Memory", pill: "CPU & Memory" },
	{ id: "os", title: "Operating system", pill: "OS" },
	{ id: "nvme", title: "Local NVMe SSD", pill: "NVMe" },
	{ id: "ebs", title: "Networked disk (EBS)", pill: "EBS" },
	{ id: "net", title: "Network (EC2 & inter-Region)", pill: "Network" },
	{ id: "s3", title: "Object storage (S3)", pill: "S3" },
];

/** The economics v1 figures a row may show, as the Series list names them. */
export type CostKey = "usd_per_gb_s" | "usd_per_10k_iops" | "usd_per_1m_ops" | "compute_usd_per_1m_ops" | "transfer_usd_per_gb";

/** How each economics v1 figure is said beside its value (the Method's own units, shortened). */
export const COST_UNITS: Record<CostKey, { short: string; long: string }> = {
	usd_per_gb_s: { short: "/GB/s·h", long: "USD of machine time per hour per GB/s of the rate (economics v1, usd_per_gb_s)" },
	usd_per_10k_iops: { short: "/10k IOPS·h", long: "USD per hour per 10,000 IOPS (economics v1, usd_per_10k_iops)" },
	usd_per_1m_ops: { short: "/1M req", long: "USD per 10^6 requests: AWS's request price (economics v1, usd_per_1m_ops)" },
	compute_usd_per_1m_ops: { short: "/1M ops", long: "USD per 10^6 operations of the box's time (economics v1, compute_usd_per_1m_ops)" },
	transfer_usd_per_gb: { short: "/GB moved", long: "USD per GB AWS charges for the bytes moved (economics v1, transfer_usd_per_gb)" },
};

type Scalar = string | number | boolean;

export type RowDef = {
	/** A stable name for the row: its DOM id. */
	key: string;
	subsystem: Subsystem;
	/** What one operation is, in a few words. */
	label: string;
	benchmark: string;
	/** Default "static". */
	build?: string;
	/** Default null: no Service. */
	service?: string | null;
	params: Record<string, Scalar | readonly Scalar[]>;
	/** Params the Series must not have. */
	without?: readonly string[];
	/** Availability Zone ID to pin the row to (e.g. "use2-az2"); omitted uses the region's default AZ preference. */
	az?: string;
	/** The ops v1 metric whose per-operation percentiles fill P50 and P99. */
	metric?: string;
	/** What runs v1's time is the time of, where P50 comes from it ("64 B hash"). */
	per?: string;
	/** Where one repetition is a power-of-ten count of smaller operations (mutex): the P50 is shown per one of them. */
	perCount?: { count: number; of: string };
	/** Show runs v1's median bytes per second in the Rate column. */
	rate?: boolean;
	/** The economics v1 figure of the Unit cost column; null when the Method gives none that fits. */
	cost: CostKey | null;
	/** Facts of the configuration (ADR-0004: what was set, never a judgement). */
	badges: readonly string[];
	/** The Reference stack's machine types for the row, in order of preference. */
	ref: readonly string[];
	/** Why no machine has the row yet, when that is known: said in the dash's title. */
	pending?: string;
	/**
	 * The same measurement to every Region's S3 fixtures bucket (the drawer offers each): the row
	 * itself is one of them, the one its `service` names.
	 */
	destinations?: boolean;
};

/**
 * The params of s3_throughput's variants (Range GETs, key pools, plaintext HTTP, CRC32C, a
 * warmup of its own): a row of its plain whole-object GETs names none of them, so that it never
 * takes a variant measured on the same machine type with the same object and connections.
 */
export const S3_THROUGHPUT_VARIANTS: readonly string[] = ["range_bytes", "key_mode", "key_pool_size", "scheme", "checksum", "warmup_ms"];

// The Reference stack prefers the 2026-12 fleet (24xlarge compute, 4xlarge NVMe, c8gn network)
// and keeps the earlier machine types after it, so that a row still has a figure where the newer
// fleet has not measured it.
const FLAGSHIP_COMPUTE = ["c8i.24xlarge", "c8a.24xlarge", "c8gn.24xlarge"];
const X86_ARM = [...FLAGSHIP_COMPUTE, "c8i.2xlarge", "c8a.2xlarge", "c8g.2xlarge", "c6i.8xlarge", "i4i.2xlarge", "i4g.2xlarge", "m5.large", "m6id.2xlarge"];
const NVME = ["i8g.4xlarge", "i7i.4xlarge", "i4i.2xlarge", "i4g.2xlarge", "m6id.2xlarge"];
const EBS = [...FLAGSHIP_COMPUTE, "c8i.2xlarge", "c8a.2xlarge", "c8g.2xlarge", "c6i.8xlarge", "m5.large"];
/** The attached gp3 and io2 volumes: on c8gn.24xlarge and on m6id.2xlarge. */
const ATTACHED_EBS = ["c8gn.24xlarge", "m6id.2xlarge"];
const ATTACHED_PENDING = "scheduled on c8gn.24xlarge and m6id.2xlarge, awaiting a counted Run";
const PEER = ["c8gn.16xlarge", "c8g.2xlarge", "c8i.2xlarge"];
const REGION_MESH = ["c8i.24xlarge", "c8gn.24xlarge", "c8i.2xlarge", "c8g.2xlarge", "m5.large"];
/** S3 Standard and throughput rows: the 300 Gigabit c8gn.24xlarge first. */
const S3 = ["c8gn.24xlarge", "c8i.24xlarge", "c8a.24xlarge", "c8i.2xlarge", "c8g.2xlarge", "c6i.8xlarge"];
/**
 * S3 Express request rows: the machine type measured in the directory bucket's own AZ first
 * (S3_EXPRESS_AZ; the 2026-12 fleet runs in another AZ, so it would show cross-AZ requests).
 */
const S3_EXPRESS = ["c8i.2xlarge", "c8gn.24xlarge", "c8i.24xlarge", "c8g.2xlarge", "c6i.8xlarge"];
const GIB = 1073741824;
const MIB = 1048576;
const SCRATCH = "/var/tmp/ledgermath/disk";
const STORE = "/mnt/lm/instance-store";
/** Why a row added with its parameter set has no Series until the boxes have run it. */
const NEW = "newly scheduled: no box has run it yet";

export const TIMETABLE_ROWS: readonly RowDef[] = [
	// ---------------------------------------------------------------- CPU & memory
	{
		key: "hash-sha256",
		subsystem: "cpu",
		label: "SHA-256 of 64 B",
		benchmark: "hash",
		params: { algorithm: "sha256", size_bytes: 64 },
		per: "hash",
		rate: true,
		cost: "compute_usd_per_1m_ops",
		badges: ["1 thread"],
		ref: X86_ARM,
	},
	{
		key: "hash-sha256-1mib",
		subsystem: "cpu",
		label: "SHA-256 of 1 MiB",
		benchmark: "hash",
		params: { algorithm: "sha256", size_bytes: MIB },
		per: "1 MiB hash",
		rate: true,
		cost: "compute_usd_per_1m_ops",
		badges: ["1 thread"],
		ref: X86_ARM,
		pending: NEW,
	},
	{
		key: "memory-read-random",
		subsystem: "cpu",
		label: "Random-order read, one core",
		benchmark: "memory_read_random",
		params: { size_bytes: GIB, threads: 1 },
		per: "1 GiB pass",
		rate: true,
		cost: null,
		badges: ["1 GiB", "64 B lines", "1 thread"],
		ref: X86_ARM,
	},
	{
		key: "memory-read-1t",
		subsystem: "cpu",
		label: "Sequential read, one thread",
		benchmark: "memory_read",
		params: { size_bytes: GIB, threads: 1, path: ["avx2", "neon"] },
		per: "1 GiB pass",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["1 GiB", "SIMD"],
		ref: X86_ARM,
	},
	{
		key: "memory-read-all",
		subsystem: "cpu",
		label: "Sequential read, all cores",
		benchmark: "memory_read",
		params: { size_bytes: GIB, threads: "all", path: ["avx2", "neon"] },
		per: "1 GiB pass",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["1 GiB", "all threads", "SIMD"],
		ref: X86_ARM,
	},
	{
		key: "memory-write-all",
		subsystem: "cpu",
		label: "Sequential write, all cores",
		benchmark: "memory_write",
		params: { size_bytes: GIB, threads: "all", order: "sequential" },
		per: "1 GiB pass",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["1 GiB", "all threads", "SIMD"],
		ref: X86_ARM,
		pending: NEW,
	},
	{
		key: "compressed-memory-read",
		subsystem: "cpu",
		label: "Decode bit-packed integers",
		benchmark: "compressed_memory_read",
		params: { bits: 8, blocks: 1000000 },
		per: "256 B block",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["8 bits", "10⁶ blocks"],
		ref: X86_ARM,
	},
	{
		key: "sort-1mib",
		subsystem: "cpu",
		label: "Sort 1 MiB",
		benchmark: "sort",
		params: { size_bytes: 1048576 },
		per: "1 MiB sort",
		rate: true,
		cost: "compute_usd_per_1m_ops",
		badges: ["1 thread"],
		ref: X86_ARM,
	},
	{
		key: "sort-64mib",
		subsystem: "cpu",
		label: "Sort 64 MiB",
		benchmark: "sort",
		params: { size_bytes: 64 * MIB },
		per: "64 MiB sort",
		rate: true,
		cost: "compute_usd_per_1m_ops",
		badges: ["1 thread"],
		ref: X86_ARM,
		pending: NEW,
	},
	// ---------------------------------------------------------------- operating system
	{
		key: "mutex",
		subsystem: "os",
		label: "Lock and unlock a mutex",
		benchmark: "mutex",
		params: { threads: 1, idle_threads: 1, placement: "one_cpu", critical_section_lines: 1, lock: "pthread_mutex_default" },
		perCount: { count: 10000, of: "critical section" },
		cost: "compute_usd_per_1m_ops",
		badges: ["1 thread", "+1 idle thread", "one CPU"],
		ref: X86_ARM,
	},
	{
		key: "mutex-contended",
		subsystem: "os",
		label: "Lock and unlock a mutex, contended",
		benchmark: "mutex",
		params: { threads: 2, idle_threads: 0, placement: "distinct_cores", critical_section_lines: 1, lock: "pthread_mutex_default" },
		perCount: { count: 10000, of: "critical section" },
		cost: "compute_usd_per_1m_ops",
		badges: ["2 threads", "distinct cores"],
		ref: X86_ARM,
	},
	{
		key: "syscall-getpid",
		subsystem: "os",
		label: "System call: getpid",
		benchmark: "syscall",
		params: { call: "getpid" },
		per: "call",
		cost: "compute_usd_per_1m_ops",
		badges: [],
		ref: X86_ARM,
	},
	{
		key: "tcp-echo",
		subsystem: "os",
		label: "TCP echo over loopback",
		benchmark: "tcp_echo",
		params: { size_bytes: 32768 },
		per: "32 KiB round trip",
		rate: true,
		cost: null,
		badges: ["32 KiB", "127.0.0.1"],
		ref: X86_ARM,
	},
	// ---------------------------------------------------------------- local NVMe
	{
		key: "nvme-read",
		subsystem: "nvme",
		label: "Random read, idle",
		benchmark: "disk_read_latency",
		params: { disk: "instance_store", dir: STORE, request_bytes: 8192 },
		metric: "read_latency",
		cost: "usd_per_10k_iops",
		badges: ["O_DIRECT", "QD=1", "8 KiB"],
		ref: NVME,
	},
	{
		key: "nvme-write",
		subsystem: "nvme",
		label: "Durable write, idle",
		benchmark: "disk_write_latency",
		params: { disk: "instance_store", dir: STORE, request_bytes: 8192, sync: "fdatasync" },
		metric: "write_latency",
		cost: "usd_per_10k_iops",
		badges: ["fdatasync", "QD=1", "8 KiB"],
		ref: NVME,
	},
	{
		key: "nvme-write-qd4",
		subsystem: "nvme",
		label: "Durable write, io_uring",
		benchmark: "disk_write_io_uring",
		params: { disk: "instance_store", dir: STORE, access: "random", request_bytes: 4096, queue_depth: 4, sync: "dsync" },
		metric: "io_uring_write_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["RWF_DSYNC", "QD=4", "4 KiB"],
		ref: NVME,
	},
	{
		key: "nvme-write-qd64",
		subsystem: "nvme",
		label: "Durable write, io_uring, saturated",
		benchmark: "disk_write_io_uring",
		params: { disk: "instance_store", dir: STORE, access: "random", request_bytes: 4096, queue_depth: 64, sync: "dsync" },
		metric: "io_uring_write_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["RWF_DSYNC", "QD=64", "4 KiB"],
		ref: NVME,
	},
	{
		key: "nvme-read-qd64",
		subsystem: "nvme",
		label: "Random read, io_uring, saturated",
		benchmark: "disk_read_io_uring",
		params: { disk: "instance_store", dir: STORE, access: "random", request_bytes: 4096, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["O_DIRECT", "QD=64", "4 KiB"],
		ref: NVME,
	},
	{
		key: "nvme-sequential",
		subsystem: "nvme",
		label: "Sequential read",
		benchmark: "disk_read_sequential",
		params: { disk: "instance_store", dir: STORE, request_bytes: 8192 },
		per: "8 KiB pread",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["buffered", "8 KiB", "page cache dropped"],
		ref: NVME,
	},
	{
		key: "nvme-sequential-256k",
		subsystem: "nvme",
		label: "Sequential read, io_uring, 256 KiB",
		benchmark: "disk_read_io_uring",
		params: { disk: "instance_store", dir: STORE, access: "sequential", request_bytes: 262144, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["O_DIRECT", "QD=64"],
		ref: NVME,
		pending: NEW,
	},
	// ---------------------------------------------------------------- EBS
	{
		key: "ebs-read",
		subsystem: "ebs",
		label: "Random read, idle",
		benchmark: "disk_read_latency",
		params: { disk: "root_volume", dir: SCRATCH, request_bytes: 8192 },
		metric: "read_latency",
		cost: "usd_per_10k_iops",
		badges: ["root gp3 3k", "O_DIRECT", "QD=1", "8 KiB"],
		ref: EBS,
	},
	{
		key: "ebs-write",
		subsystem: "ebs",
		label: "Durable write, idle",
		benchmark: "disk_write_latency",
		params: { disk: "root_volume", dir: SCRATCH, request_bytes: 8192, sync: "fdatasync" },
		metric: "write_latency",
		cost: "usd_per_10k_iops",
		badges: ["root gp3 3k", "fdatasync", "QD=1", "8 KiB"],
		ref: EBS,
	},
	{
		key: "ebs-write-qd64",
		subsystem: "ebs",
		label: "Durable write, io_uring, saturated",
		benchmark: "disk_write_io_uring",
		params: { disk: "root_volume", dir: SCRATCH, access: "random", request_bytes: 4096, queue_depth: 64, sync: "dsync" },
		metric: "io_uring_write_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["root gp3 3k", "RWF_DSYNC", "QD=64", "4 KiB"],
		ref: EBS,
	},
	{
		key: "ebs-read-qd64",
		subsystem: "ebs",
		label: "Random read, io_uring, saturated",
		benchmark: "disk_read_io_uring",
		params: { disk: "root_volume", dir: SCRATCH, access: "random", request_bytes: 4096, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["root gp3 3k", "O_DIRECT", "QD=64", "4 KiB"],
		ref: EBS,
	},
	{
		key: "ebs-sequential-256k",
		subsystem: "ebs",
		label: "Sequential read, io_uring, 256 KiB",
		benchmark: "disk_read_io_uring",
		params: { disk: "root_volume", dir: SCRATCH, access: "sequential", request_bytes: 262144, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["root gp3 125 MiB/s", "O_DIRECT", "QD=64"],
		ref: EBS,
		pending: NEW,
	},
	{
		key: "ebs-gp3-16k-sequential",
		subsystem: "ebs",
		label: "Sequential read, gp3 1000 MiB/s",
		benchmark: "disk_read_io_uring",
		params: { disk: "gp3_16k", access: "sequential", request_bytes: 262144, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["gp3 16k", "O_DIRECT", "QD=64", "256 KiB"],
		ref: ATTACHED_EBS,
		pending: ATTACHED_PENDING,
	},
	{
		key: "ebs-gp3-16k-qd64",
		subsystem: "ebs",
		label: "Random read, gp3 16k IOPS",
		benchmark: "disk_read_io_uring",
		params: { disk: "gp3_16k", access: "random", request_bytes: 4096, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["O_DIRECT", "QD=64", "4 KiB"],
		ref: ATTACHED_EBS,
		pending: ATTACHED_PENDING,
	},
	{
		key: "ebs-io2-16k-qd64",
		subsystem: "ebs",
		label: "Random read, io2 16k IOPS",
		benchmark: "disk_read_io_uring",
		params: { disk: "io2_16k", access: "random", request_bytes: 4096, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["O_DIRECT", "QD=64", "4 KiB"],
		ref: ATTACHED_EBS,
		pending: ATTACHED_PENDING,
	},
	{
		key: "ebs-io2-32k-qd64",
		subsystem: "ebs",
		label: "Random read, io2 32k IOPS",
		benchmark: "disk_read_io_uring",
		params: { disk: "io2_32k", access: "random", request_bytes: 4096, queue_depth: 64 },
		metric: "io_uring_read_latency",
		rate: true,
		cost: "usd_per_10k_iops",
		badges: ["O_DIRECT", "QD=64", "4 KiB"],
		ref: ATTACHED_EBS,
		pending: ATTACHED_PENDING,
	},
	// ---------------------------------------------------------------- network
	{
		key: "net-rtt-same-az",
		subsystem: "net",
		label: "TCP round trip, same AZ",
		benchmark: "net_rtt",
		service: "net_peer_same_az",
		params: { scope: "same_az", protocol: "tcp_echo", size_bytes: 64 },
		metric: "rtt",
		cost: "transfer_usd_per_gb",
		badges: ["64 B"],
		ref: PEER,
	},
	{
		key: "net-rtt-cross-az",
		subsystem: "net",
		label: "TCP round trip, cross AZ",
		benchmark: "net_rtt",
		service: "net_peer_cross_az",
		params: { scope: "cross_az", protocol: "tcp_echo", size_bytes: 64 },
		metric: "rtt",
		cost: "transfer_usd_per_gb",
		badges: ["64 B"],
		ref: PEER,
	},
	{
		key: "net-throughput-same-az",
		subsystem: "net",
		label: "TCP throughput, same AZ",
		benchmark: "net_throughput",
		service: "net_peer_same_az",
		params: { scope: "same_az", streams: 4 },
		per: "256 MiB sample",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["4 streams"],
		ref: PEER,
	},
	{
		key: "net-throughput-cross-az",
		subsystem: "net",
		label: "TCP throughput, cross AZ",
		benchmark: "net_throughput",
		service: "net_peer_cross_az",
		params: { scope: "cross_az", streams: 4 },
		per: "128 MiB sample",
		rate: true,
		cost: "transfer_usd_per_gb",
		badges: ["4 streams"],
		ref: PEER,
	},
	{
		key: "net-region-eu-west-1",
		subsystem: "net",
		label: "TCP connect, to eu-west-1",
		benchmark: "net_region_mesh",
		params: { target_region: "eu-west-1" },
		metric: "tcp_rtt",
		cost: null,
		badges: ["from us-east-2"],
		ref: REGION_MESH,
	},
	{
		key: "net-region-eu-west-1-tls",
		subsystem: "net",
		label: "TLS handshake, to eu-west-1",
		benchmark: "net_region_mesh",
		params: { target_region: "eu-west-1" },
		metric: "tls_rtt",
		cost: null,
		badges: ["from us-east-2"],
		ref: REGION_MESH,
	},
	// ---------------------------------------------------------------- S3
	{
		key: "s3x-head",
		subsystem: "s3",
		label: "S3 Express HEAD",
		benchmark: "http_head",
		service: "s3_express",
		params: { auth: "s3express", connection: "reused" },
		cost: "usd_per_1m_ops",
		badges: ["One Zone", "reused", "4 KiB object"],
		ref: S3_EXPRESS,
	},
	{
		key: "s3x-get",
		subsystem: "s3",
		label: "S3 Express GET 4 KiB",
		benchmark: "http_get",
		service: "s3_express",
		params: { auth: "s3express", connection: "reused", object_bytes: 4096 },
		cost: "usd_per_1m_ops",
		badges: ["One Zone", "reused"],
		ref: S3_EXPRESS,
	},
	{
		key: "s3x-put",
		subsystem: "s3",
		label: "S3 Express PUT 4 KiB",
		benchmark: "http_put",
		service: "s3_express",
		params: { auth: "s3express", connection: "reused", condition: "none", object_bytes: 4096 },
		cost: "usd_per_1m_ops",
		badges: ["One Zone", "reused"],
		ref: S3_EXPRESS,
	},
	{
		key: "s3-head",
		subsystem: "s3",
		label: "S3 Standard HEAD",
		benchmark: "http_head",
		service: "s3_fixtures",
		params: { auth: "sigv4", connection: "reused" },
		cost: "usd_per_1m_ops",
		badges: ["reused", "4 KiB object"],
		ref: S3,
	},
	{
		key: "s3-get",
		subsystem: "s3",
		label: "S3 Standard GET 4 KiB",
		benchmark: "http_get",
		service: "s3_fixtures",
		params: { auth: "sigv4", connection: "reused", object_bytes: 4096, key: "http_get/v1/4096" },
		without: ["aged_days", "key_pool_size"],
		cost: "usd_per_1m_ops",
		badges: ["reused", "repeated key"],
		ref: S3,
	},
	{
		key: "s3-get-aged",
		subsystem: "s3",
		label: "S3 Standard GET, aged object",
		benchmark: "http_get",
		service: "s3_fixtures",
		params: { auth: "sigv4", connection: "reused", object_bytes: 4096, aged_days: 2 },
		cost: "usd_per_1m_ops",
		badges: ["reused", "4 KiB", "2-day aged", "read once"],
		ref: S3,
		pending: "aged Runs fail until objects seeded two days earlier exist",
	},
	{
		key: "s3-put-cas",
		subsystem: "s3",
		label: "S3 Standard PUT, conditional",
		benchmark: "http_put",
		service: "s3_scratch",
		params: { auth: "sigv4", connection: "reused", condition: "if_none_match", object_bytes: 4096 },
		cost: "usd_per_1m_ops",
		badges: ["If-None-Match", "4 KiB"],
		ref: S3,
	},
	{
		key: "s3-put-16mib",
		subsystem: "s3",
		label: "S3 Standard PUT 16 MiB",
		benchmark: "http_put",
		service: "s3_scratch",
		params: { auth: "sigv4", connection: "reused", condition: "none", object_bytes: 16 * MIB },
		cost: "usd_per_1m_ops",
		badges: ["reused", "one connection"],
		ref: S3,
		pending: NEW,
	},
	{
		key: "s3-throughput-64",
		subsystem: "s3",
		label: "S3 Standard GET throughput",
		benchmark: "s3_throughput",
		service: "s3_fixtures",
		params: { auth: "sigv4", concurrency: 64, object_bytes: 16777216 },
		without: S3_THROUGHPUT_VARIANTS,
		metric: "get_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["same region", "16 MiB", "64 conns"],
		ref: S3,
	},
	{
		key: "s3x-throughput-64",
		subsystem: "s3",
		label: "S3 Express GET throughput",
		benchmark: "s3_throughput",
		service: "s3_express",
		params: { auth: "s3express", concurrency: 64, object_bytes: 16777216 },
		without: S3_THROUGHPUT_VARIANTS,
		metric: "get_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["One Zone", "same region", "16 MiB", "64 conns"],
		ref: S3,
	},
	{
		key: "s3-throughput-cross",
		subsystem: "s3",
		label: "S3 Standard GET throughput, cross-region",
		benchmark: "s3_throughput",
		service: "s3_fixtures_eu_west_1",
		params: { auth: "sigv4", concurrency: 16, object_bytes: 16777216 },
		without: S3_THROUGHPUT_VARIANTS,
		metric: "get_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["us-east-2 → eu-west-1", "16 MiB", "16 conns"],
		ref: S3,
		destinations: true,
	},
];

/** The seven AWS Regions LedgerMath measures between: the home Region first, then the six remote ones. */
export const AWS_REGIONS = ["us-east-2", "us-east-1", "us-west-2", "eu-west-1", "eu-central-1", "ap-northeast-1", "ap-southeast-1"] as const;

/** Primary Availability Zone ID per Region (preferred default for non-Express rows when multi-AZ probes exist). */
export const PRIMARY_AZ: Readonly<Record<string, string>> = { "us-east-2": "use2-az3" };

/** Availability Zone ID of the S3 Express One Zone directory bucket per Region (preferred same-AZ Series once it has counted Runs). */
export const S3_EXPRESS_AZ: Readonly<Record<string, string>> = { "us-east-2": "use2-az2" };

/** Whether an S3 Express Series ran in the directory bucket's AZ ("same AZ") or another AZ ("cross AZ"); null for other Services or unknown AZ. */
export function expressLocalityBadge(service: string | null | undefined, az: string | null | undefined, region: string): "same AZ" | "cross AZ" | null {
	if (service !== "s3_express" || !az) return null;
	const expressAz = S3_EXPRESS_AZ[region];
	if (!expressAz) return null;
	return az === expressAz ? "same AZ" : "cross AZ";
}

/** Inserts LOCALITY ("same AZ" or "cross AZ") into BADGES (replacing "same region" if present, else after "One Zone"), when not already stated. */
export function withLocalityBadge(badges: readonly string[], locality: "same AZ" | "cross AZ" | null): string[] {
	if (!locality || badges.includes("same AZ") || badges.includes("cross AZ")) return [...badges];
	const sameRegion = badges.indexOf("same region");
	if (sameRegion >= 0) return [...badges.slice(0, sameRegion), locality, ...badges.slice(sameRegion + 1)];
	const oneZone = badges.indexOf("One Zone");
	if (oneZone >= 0) return [...badges.slice(0, oneZone + 1), locality, ...badges.slice(oneZone + 1)];
	return [...badges, locality];
}

/** The Service of a Region's S3 fixtures bucket: s3_fixtures for the home Region, s3_fixtures_eu_west_1 for eu-west-1. */
export const s3FixturesService = (region: string) => (region === AWS_REGIONS[0] ? "s3_fixtures" : `s3_fixtures_${region.replace(/-/g, "_")}`);

// ---------------------------------------------------------------- what the page carries

export type MethodKey = "ops_v1" | "requests_v1" | "requests_v2" | "runs_v1";

/** One cell: the figures of one Series, copied from the Series list, or why there are none. */
export type TimetableCell = {
	/** The Series' id and the address of its own file in the API. */
	id: string;
	url: string;
	/** Availability Zone ID the Runs ran in. */
	az: string | null;
	/** The Method P50 and P99 come from. */
	method: MethodKey;
	/** Counted and failed Runs of that Method, and runs v1's split-fact groups. */
	counted: number;
	failed: number;
	groups: number;
	/** Nanoseconds. P50 per operation (ops, requests) or per repetition (runs); P99 and P99.9 per operation only. */
	p50: number | null;
	p99: number | null;
	/** Null too where the Method publishes none: too few operations for a 99.9th percentile yet. */
	p99_9: number | null;
	/** The successful operations the percentiles are of, pooled across counted Runs (ops v1's metric count, requests v1/v2's total count); absent for runs v1. */
	ops?: number;
	/** What its runs v1 time is per, from its Series' params (./per.ts: "16 GiB pass", "byte"); absent where the row's `per` stands. */
	per?: string;
	/** Runs v1's time per repetition across counted Runs, in nanoseconds. */
	runs: { p5: number | null; p50: number | null; p95: number | null; count: number } | null;
	/**
	 * The median bytes per second, where the row shows a rate: ops v1's own pooled rate where the
	 * cell's percentiles are ops v1's and it publishes one, so that the rate and the tail are of the
	 * same Runs (as the operation pages, src/data/ops.ts); runs v1's otherwise.
	 */
	rate: number | null;
	/** The Method the rate is of: ops v1 or runs v1; null where the cell has no rate. */
	rateMethod: "ops_v1" | "runs_v1" | null;
	/**
	 * The row's economics v1 figure, and the total price per hour of the box. The figure is per
	 * physical core where `core` gives one, else the whole box's (./corecost.ts).
	 */
	cost: number | null;
	/** A single-threaded CPU Series' figure on each basis (per physical core, per vCPU, whole box) and the box's topology; absent for any other Series, and on a tree written before the API gave them. */
	core?: CoreCost;
	/** Economics v1's transfer_usd_per_gb: the AWS charge per GB the bytes carry beside machine time (S3 Express, cross-AZ); absent where it gives none. */
	fee?: number;
	/** Its Series' Service ("s3_express"); absent for none. */
	service?: string;
	totalUsdPerHour: number | null;
	/**
	 * The hourly price of one physical core (economics v1's per_physical_core usd_per_hour), where
	 * the cell's figure is per physical core: what box time of a single-threaded CPU Series costs
	 * (src/math/math.ts, a data volume row). Absent where the figure is the whole box's.
	 */
	coreUsdPerHour?: number;
	newestRunStartedAt: string | null;
	/** Why the cell shows no P50; null when it has one. */
	absent: string | null;
	/** What its P50 is flagged with in the page's window (./windows.ts): absent when nothing. */
	flags?: Flag[];
};

export type Cells = (TimetableCell | { absent: string })[];

export type TimetableRow = Omit<RowDef, "params" | "without" | "build" | "service" | "pending" | "destinations" | "az"> & {
	/** One per machine type, in the order of the page's machines: a cell, or why there is none. */
	cells: Cells;
	/** For a row with `destinations`: the same cells for each Region's bucket, in AWS_REGIONS' order; `self` is the row's own. */
	destinations?: { regions: readonly string[]; cells: Cells[]; self: number };
	/**
	 * The Reference stack's machine type for the row, an index into the machines: the first of `ref`
	 * with a figure, else the first with a Series, else the first the price file names; null when it names none.
	 */
	refIndex: number | null;
};

const matchesParam = (value: unknown, want: Scalar | readonly Scalar[]) => (Array.isArray(want) ? want.includes(value as Scalar) : value === want);

/** True when ROW is one the definition selects (its region aside). */
export function matchesRow(def: RowDef, row: SeriesRow): boolean {
	return (
		row.benchmark === def.benchmark &&
		row.build === (def.build ?? "static") &&
		row.service === (def.service ?? null) &&
		(def.az === undefined || row.target.availability_zone_id === def.az) &&
		Object.entries(def.params).every(([key, want]) => matchesParam(row.params[key], want)) &&
		(def.without ?? []).every((key) => !(key in row.params))
	);
}

type Loose = Record<string, any>;

/** A pooled metric's or phase's count of operations, where it gives one. */
const opsCount = (m: Loose | null | undefined): number | undefined => (typeof m?.count === "number" ? m.count : undefined);

export function cellOf(def: RowDef, row: SeriesRow): TimetableCell {
	const d = row.derivations as Loose;
	const runsV1 = d.runs_v1 as Loose | undefined;
	const time = runsV1?.percentiles?.time_per_repetition_ns as Loose | null | undefined;
	const bps = runsV1?.percentiles?.bytes_per_second as Loose | null | undefined;
	const runs = time ? { p5: time.p5 ?? null, p50: time.p50 ?? null, p95: time.p95 ?? null, count: time.count } : null;
	let method: MethodKey = "runs_v1";
	let p50: number | null = runs?.p50 ?? null;
	let p99: number | null = null;
	let p99_9: number | null = null;
	let opsRate: Loose | null | undefined;
	let pooled: number | undefined;
	let counted: number = runsV1?.counted_runs ?? 0;
	let failed: number = runsV1?.failed_runs ?? 0;
	let absent: string | null = runsV1 ? (runs ? (p50 === null ? "the median is given as null: infinite or undefined" : null) : "no Run of this Series counts yet") : "Method runs v1 does not derive this Series";
	if (def.metric) {
		const ops = d.ops_v1 as Loose | undefined;
		const m = ops?.pool?.metrics?.[def.metric] as Loose | undefined;
		method = "ops_v1";
		counted = ops?.counted_runs ?? 0;
		failed = ops?.failed_runs ?? failed;
		p50 = m?.p50_ns ?? null;
		p99 = m?.p99_ns ?? null;
		p99_9 = m?.p99_9_ns ?? null;
		pooled = opsCount(m);
		opsRate = ops?.pool?.bytes_per_second as Loose | null | undefined;
		absent = !ops ? "Method ops v1 does not derive this Series" : !m ? `no counted Run gave the ${def.metric} metric yet` : p50 === null ? "too few operations for a median" : null;
	} else {
		const key = d.requests_v2 ? "requests_v2" : d.requests_v1 ? "requests_v1" : null;
		if (key) {
			const r = d[key] as Loose;
			const total = r.pool?.phases?.total as Loose | undefined;
			method = key;
			counted = r.counted_runs ?? 0;
			failed = r.failed_runs ?? 0;
			p50 = total?.p50 ?? null;
			p99 = total?.p99 ?? null;
			p99_9 = total?.["p99.9"] ?? null;
			pooled = opsCount(total);
			absent = !total ? "no counted Run gave a request yet" : p50 === null ? "too few requests for a median" : null;
		} else if (def.benchmark.startsWith("http_")) {
			absent = runsV1 && runsV1.counted_runs === 0 ? "no Run of this Series counts yet" : "Method requests does not derive this Series yet";
			p50 = null;
		}
	}
	const rate: number | null = !def.rate ? null : opsRate != null ? (opsRate.p50 ?? null) : bps && bps.p50 !== null ? bps.p50 : null;
	const e = d.economics_v1 as Loose | undefined;
	const figures = e?.covered ? (e.figures as Loose) : null;
	const box: number | null = def.cost && figures ? (figures[def.cost] ?? null) : null;
	const core = coreCostOf(e, def.cost);
	const coreHour = onCore(core) ? coreHourOf(e) : null;
	const per = perOfParams(def.benchmark, row.params);
	return {
		id: row.id,
		url: row.url,
		az: (row.target.availability_zone_id as string | null | undefined) ?? null,
		method,
		counted,
		failed,
		groups: runsV1?.groups ?? 0,
		p50,
		p99,
		p99_9,
		...(pooled !== undefined ? { ops: pooled } : {}),
		...(per !== null ? { per } : {}),
		runs,
		rate,
		rateMethod: rate === null ? null : opsRate != null ? "ops_v1" : "runs_v1",
		cost: shownCost(box, core),
		...(core ? { core } : {}),
		...(typeof figures?.transfer_usd_per_gb === "number" ? { fee: figures.transfer_usd_per_gb as number } : {}),
		...(row.service ? { service: row.service } : {}),
		totalUsdPerHour: figures?.total_usd_per_hour ?? null,
		...(coreHour !== null ? { coreUsdPerHour: coreHour } : {}),
		newestRunStartedAt: (row.newest_run_started_at as string | undefined) ?? null,
		absent,
		...(rowFlags(row) ? { flags: rowFlags(row) } : {}),
	};
}

/** Counted Runs of ROW for the Method DEF reads from it. */
function countedOf(def: RowDef, row: SeriesRow): number {
	const d = row.derivations as Loose;
	if (def.metric) return (d.ops_v1?.counted_runs ?? 0) as number;
	if (d.requests_v2) return (d.requests_v2.counted_runs ?? 0) as number;
	if (d.requests_v1) return (d.requests_v1.counted_runs ?? 0) as number;
	return (d.runs_v1?.counted_runs ?? 0) as number;
}

/**
 * AZ preference rank for multi-AZ Regions when DEF does not pin `az`:
 *  - S3 Express: same-AZ (S3_EXPRESS_AZ, e.g. use2-az2) with counted Runs > 0 first,
 *    then primary AZ (PRIMARY_AZ, e.g. use2-az3) with counted Runs > 0 as a clean fallback
 *    while the same-AZ probe has 0 counted Runs, then any other AZ with counted Runs,
 *    then 0-run Series in the same preference order.
 *  - Non-Express: primary AZ (PRIMARY_AZ, e.g. use2-az3) with counted Runs > 0 first,
 *    then any other AZ with counted Runs, then 0-run Series in the same preference order.
 */
function azRank(def: RowDef, row: SeriesRow, region: string): number {
	if (def.az !== undefined) return 0;
	const az = row.target.availability_zone_id as string | null | undefined;
	const hasRuns = countedOf(def, row) > 0;
	const primaryAz = PRIMARY_AZ[region];
	const expressAz = S3_EXPRESS_AZ[region];
	if (def.service === "s3_express" && expressAz) {
		if (hasRuns) return az === expressAz ? 0 : az === primaryAz ? 1 : 2;
		return az === expressAz ? 3 : az === primaryAz ? 4 : 5;
	}
	if (hasRuns) return !primaryAz || az === primaryAz ? 0 : 1;
	return !primaryAz || az === primaryAz ? 2 : 3;
}

/** The Series DEF selects among SERIES: measured on TYPE from REGION, preferred AZ first, then most counted Runs, newest Run, lowest id. */
export function candidates(def: RowDef, series: readonly SeriesRow[], type: string, region: string): SeriesRow[] {
	return series
		.filter((row) => instanceTypeOf(row) === type && regionOf(row) === region && matchesRow(def, row))
		.sort((a, b) => {
			const rankDiff = azRank(def, a, region) - azRank(def, b, region);
			if (rankDiff !== 0) return rankDiff;
			const ca = countedOf(def, a);
			const cb = countedOf(def, b);
			return cb - ca || String(b.newest_run_started_at ?? "").localeCompare(String(a.newest_run_started_at ?? "")) || a.id.localeCompare(b.id);
		});
}

/** One cell per machine type: the Series DEF selects on it from REGION, or why there is none. */
export function selectCells(def: RowDef, series: readonly SeriesRow[], machines: readonly string[], region: string): Cells {
	return machines.map((type) => {
		const found = candidates(def, series, type, region);
		if (found.length === 0) {
			const anywhere = series.some((row) => matchesRow(def, row));
			return { absent: anywhere ? `not measured on ${type} in ${region}` : def.pending ? `no Series yet: ${def.pending}` : `no Series for this in the data yet` };
		}
		const cell = cellOf(def, found[0]!);
		if (cell.absent && def.pending) cell.absent = `${cell.absent}: ${def.pending}`;
		return cell;
	});
}

/** The timetable, from every Series of the tree, for MACHINES (in the page's order), in REGION. */
export function timetable(series: readonly SeriesRow[], machines: readonly string[], region: string, notes: string[] = []): TimetableRow[] {
	return TIMETABLE_ROWS.map((def): TimetableRow => {
		const { params: _p, without: _w, build: _b, service: _s, pending: _n, destinations: _d, az: _a, ...shown } = def;
		const cells = selectCells(def, series, machines, region);
		const at = def.ref.map((type) => machines.indexOf(type)).filter((i) => i >= 0);
		const has = (i: number, figure: boolean) => {
			const cell = cells[i];
			return !!cell && "id" in cell && (!figure || cell.p50 !== null);
		};
		const refIndex = at.find((i) => has(i, true)) ?? at.find((i) => has(i, false)) ?? at[0] ?? null;
		if (refIndex === null || !has(refIndex, true)) notes.push(`timetable row ${def.key}: no machine of its Reference stack has a figure, so it shows a dash`);
		const refCell = refIndex !== null ? cells[refIndex] : undefined;
		const refAz = refCell && "id" in refCell ? refCell.az : null;
		const badges = withLocalityBadge(def.badges, expressLocalityBadge(def.service, refAz, region));
		const row: TimetableRow = { ...shown, badges, cells, refIndex };
		if (def.destinations) {
			const all = AWS_REGIONS.map((to) => selectCells({ ...def, service: s3FixturesService(to) }, series, machines, region));
			row.destinations = { regions: AWS_REGIONS, cells: all, self: AWS_REGIONS.findIndex((to) => s3FixturesService(to) === def.service) };
		}
		return row;
	});
}
