// The scratchpad's arithmetic (/math, src/math/Page.tsx): what a reader's workload adds up to, from
// the live figures of the catalog (src/math/catalog.ts, written into the page's chunk at build
// time). Nothing here is a figure any LedgerMath Method derives: every sum, product and quantile of
// a maximum is the reader's arithmetic, on the assumptions ASSUMPTIONS states (independent
// operations that add linearly), and the page says so above it. The catalog's own figures are the
// Methods' and are shown as the data give them; scripts/check-figures.ts holds those to the tree,
// and holds the estimates the page prerenders to this module's arithmetic.
//
// Plain TypeScript with no JSX: the page, its tests and the checks import it alike.
import { binLower, binValue, binWidth } from "../../../methods/requests/v1/numbers";
import { formatDuration, formatRate, plain, roundSignificant, trim } from "../data/figures";
import { tail } from "../data/ratio";
import type { CostKey, MethodKey } from "../data/timetable";
import { type Direction, grouped, type SortValue } from "../tables/sort";

export const MATH_PATH = "/math";

/** The groups the catalog lists its operations under, in order. */
export const MATH_GROUPS = ["CPU & memory", "Storage", "Network", "Object storage (S3)"] as const;
export type MathGroup = (typeof MATH_GROUPS)[number];

/**
 * Where a Series file holds the pooled histogram of an operation's times: an ops v1 metric
 * (pool.metrics[metric]) or a requests phase (pool.phases.total). Null for a benchmark that times a
 * loop (runs v1 only), which has no histogram of single operations.
 */
export type TallyAt = { method: "ops_v1"; metric: string } | { method: "requests_v1" | "requests_v2" } | null;

/** One operation of the catalog: the figures of one Series, copied from the home timetable's cell. */
export type MathOp = {
	/** The timetable row's key: the operation's name in a shared address. */
	key: string;
	label: string;
	group: MathGroup;
	benchmark: string;
	/** What runs v1's time is the time of ("1 GiB pass"), where P50 comes from it; null when per operation. */
	per: string | null;
	/** The machine type the figures were measured on (the timetable's Reference stack). */
	machine: string | null;
	seriesId: string | null;
	url: string | null;
	method: MethodKey | null;
	/** Nanoseconds; P99 null where the Method publishes none (runs v1). */
	p50: number | null;
	p99: number | null;
	/** Median bytes per second, where the operation moves bytes at a rate. */
	rate: number | null;
	costKey: CostKey | null;
	cost: number | null;
	/** How the cost's unit is said beside it, and in full (src/data/timetable.ts's COST_UNITS; "·core" beside a cost per physical core). */
	costUnit: { short: string; long: string } | null;
	/** The cost's title as the home timetable's cell gives it, where that is not "$X" and the unit in full: a single-threaded CPU operation's (src/home/format.ts, costShown). */
	costTitle?: string;
	/** Whether the cost is per physical core (a single-threaded CPU operation the API prices on that basis) or the whole box's; absent: the whole box's. */
	costBasis?: "core" | "box";
	/**
	 * What an hour of the operation's machine time costs: economics v1's total_usd_per_hour (the box,
	 * and the volume measured, per hour), or, where the cost is per physical core (costBasis "core"),
	 * per_physical_core's usd_per_hour, one core's share of it (usdPerHourBasis says which).
	 */
	usdPerHour: number | null;
	/** Whether usdPerHour is one physical core's hourly price or the whole box's; absent: the whole box's. */
	usdPerHourBasis?: "core" | "box";
	/** What its price leaves out, said beside every cost made from it (S3 Express's per-GB retrieval fee); null when nothing. */
	costExcludes: string | null;
	tally: TallyAt;
	/** Why the operation has no figure; null when it has one. */
	absent: string | null;
};

export type Mode = "serial" | "parallel" | "volume";
export type VolumeUnit = "MiB" | "GiB";

/** One row of the reader's workload: an operation, how it is used, and how much. */
export type WorkRow = { op: string; mode: Mode; n: number; unit: VolumeUnit };

export type TrafficPer = "s" | "month";
export type Traffic = { value: number; per: TrafficPer };

export type Workload = { rows: WorkRow[]; traffic: Traffic };

export const MODES: readonly { mode: Mode; label: string; noun: string }[] = [
	{ mode: "serial", label: "Serial", noun: "ops in a row" },
	{ mode: "parallel", label: "Parallel fan-out", noun: "at once (k)" },
	{ mode: "volume", label: "Data volume", noun: "moved or scanned" },
];

/** The most rows a workload may have, and the bounds of each row's quantity. */
export const MAX_ROWS = 12;
export const MAX_N: Record<Mode, number> = { serial: 1_000_000, parallel: 100_000, volume: 1_000_000 };
/** The most requests a traffic figure may say, per second or per month. */
export const MAX_TRAFFIC = 1e12;

/**
 * A traffic figure as the scratchpad holds it, the same from its input, in its address and read
 * back: nine significant digits, at most MAX_TRAFFIC; null for one it cannot hold (negative, not
 * finite). encodeWorkload writes it as String() does, which decodeWorkload reads back to the bit.
 */
export function trafficValue(v: number): number | null {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
	return Math.min(MAX_TRAFFIC, Number(v.toPrecision(9)));
}

/** A month, as AWS bills one: 730 hours. */
export const MONTH_SECONDS = 730 * 3600;
export const UNIT_BYTES: Record<VolumeUnit, number> = { MiB: 2 ** 20, GiB: 2 ** 30 };

/** What the page says first, above everything it computes: whose arithmetic the totals are. */
export const FRAME_LEAD = "Your scratchpad, not a published figure.";
export const FRAME_TEXT =
	"Every operation's P50, P99, rate and unit cost below is a live LedgerMath figure, as its Method derived it. Every total is your arithmetic on them, under the assumptions listed at the end: it is not a Derivation of any LedgerMath Method.";

/** What every estimate on the page assumes; the page lists them. */
export const ASSUMPTIONS: readonly string[] = [
	"Operations are independent: one's time says nothing of another's.",
	"Serial times add: N in a row, and the rows of a request, are summed as N × P50 and N × P99. Adding the percentiles of independent operations is a rough heuristic, not a mathematical bound: the sum of P50s is not the median of the sum, nor a floor under it, and the sum of P99s is not an upper bound (two independent operations can together take more than 2 × P99 more than 1% of the time).",
	"A parallel fan-out waits for the slowest of k: its CDF is F(t)^k, read from the operation's pooled histogram once the page has it, a quantile interpolated linearly in rank between the times of its bins. Where the pooled sample is too small to say the fan-out's P99, the tail is a lower bound: the larger of one operation's P99 and the fan-out's P50.",
	"A data volume moves at the operation's median rate, from start to end.",
	"Costs are the operations' economics v1 figures times your counts: request prices as AWS lists them, box time at the measured speed as if the box did nothing else; for a single-threaded CPU operation, the time of one physical core, priced at its share of the box's hourly price.",
];

/** What no estimate here includes. */
export const EXCLUDED: readonly string[] = [
	"Storage at rest (S3 GB-months, EBS volumes you keep), NAT gateways, load balancers, internet egress and support plans.",
	"S3 Express One Zone's per-GB data retrieval and upload fees: its rows are priced by their request fees ($/1M req) alone.",
	"Your application's own time: parsing, queues, retries, cold starts, connection setup beyond what each benchmark measured.",
	"Contention: the figures are of one box doing one thing; a shared box, a hot key or a throttled bucket is slower.",
];

// ---------------------------------------------------------------- the histogram, and the maximum of k

/** A pooled tally as a Series file gives it: count, least and greatest, and [bin, count] pairs in bin order. */
export type Tally = { count: number; min: number; max: number; bins: readonly (readonly [number, number])[] };

type Loose = Record<string, any>;

/**
 * The pooled tally of OP's operation times in FILE (a Series file, or the drawers pack's trimmed
 * copy of one), or null when it has none that reads whole: its bins must be [bin, count] pairs in
 * bin order, positive counts summing to its count.
 */
export function tallyOf(file: unknown, at: TallyAt): Tally | null {
	if (!at || !file || typeof file !== "object") return null;
	const d = (file as Loose).derivations?.[at.method] as Loose | undefined;
	const t = (at.method === "ops_v1" ? d?.pool?.metrics?.[at.metric] : d?.pool?.phases?.total) as Loose | undefined;
	if (!t || !Array.isArray(t.histogram)) return null;
	const count = t.count;
	const min = at.method === "ops_v1" ? t.min_ns : t.min;
	const max = at.method === "ops_v1" ? t.max_ns : t.max;
	if (!Number.isSafeInteger(count) || count < 1 || typeof min !== "number" || typeof max !== "number" || !(min <= max)) return null;
	let total = 0;
	let last = -1;
	for (const pair of t.histogram as unknown[]) {
		if (!Array.isArray(pair) || pair.length !== 2) return null;
		const [bin, n] = pair as [unknown, unknown];
		if (!Number.isSafeInteger(bin) || (bin as number) <= last || !Number.isSafeInteger(n) || (n as number) < 1) return null;
		last = bin as number;
		total += n as number;
	}
	if (total !== count) return null;
	return { count, min, max, bins: t.histogram as [number, number][] };
}

/**
 * Whether a tally of COUNT times can say its P-quantile (0 < p < 1): the support rule of Method
 * requests v1 (at least one of the times expected above it, count × (1 − p) ≥ 1), with a hair's
 * slack for the rounding of 1 − p.
 */
export const supported = (count: number, p: number): boolean => count * (1 - p) >= 1 - 1e-9;

/**
 * The P-quantile (0 ≤ p ≤ 1) of the times TALLY holds, by the rule Method requests v1 reads its
 * percentiles from a tally with (tallyStats): rank h = (count − 1) × p, interpolated between the
 * order statistics x[⌊h⌋] and x[⌊h⌋ + 1], each read as the value of the bin it falls in (binValue),
 * held within the least and greatest, x[0] and x[count − 1] exact. At p = 0.5 and 0.99 it is the
 * published P50 and P99 of the same tally. Null for an empty tally.
 */
export function quantile(tally: Tally, p: number): number | null {
	const { count, min, max, bins } = tally;
	if (count < 1 || bins.length === 0 || !(p >= 0 && p <= 1)) return null;
	const ends: number[] = [];
	let total = 0;
	for (const [, n] of bins) ends.push((total += n));
	const order = (rank: number): number => {
		if (rank <= 0) return min;
		if (rank >= count - 1) return max;
		let lo = 0;
		let hi = ends.length - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (ends[mid]! > rank) hi = mid;
			else lo = mid + 1;
		}
		return Math.min(max, Math.max(min, binValue(bins[lo]![0])));
	};
	// Per mille, as tallyStats computes it, so that p = 0.5 and 0.99 give its figures to the bit.
	const scaled = (count - 1) * (p * 1000);
	const low = Math.floor(scaled / 1000);
	const rest = scaled - low * 1000;
	const lower = order(low);
	if (rest === 0) return lower;
	return lower + (rest / 1000) * (order(low + 1) - lower);
}

/**
 * The empirical CDF of TALLY at T nanoseconds: the share of its times at or below T, each bin's
 * count spread evenly over its width. 0 below the least time, 1 at or above the greatest.
 */
export function cdf(tally: Tally, t: number): number {
	if (tally.count < 1) return 0;
	if (t < tally.min) return 0;
	if (t >= tally.max) return 1;
	let below = 0;
	for (const [bin, n] of tally.bins) {
		const lo = binLower(bin);
		const hi = lo + binWidth(bin);
		if (t >= hi) below += n;
		else {
			if (t > lo) below += (n * (t - lo)) / (hi - lo);
			break;
		}
	}
	return Math.min(1, below / tally.count);
}

/**
 * The Q-quantile of the slowest of K independent operations, each drawn from TALLY. The slowest
 * of k is at or below t when every one is, so its CDF is F(t)^k, and its q-quantile is the
 * single operation's quantile at q^(1/k). K = 1 is the operation's own quantile. Null when k is
 * not a whole number from 1, the tally is empty, or it holds too few times to say that quantile
 * (supported).
 */
export function fanOutQuantile(tally: Tally, q: number, k: number): number | null {
	if (!Number.isSafeInteger(k) || k < 1 || !(q > 0 && q < 1) || tally.count < 1 || tally.bins.length === 0) return null;
	const p = k === 1 ? q : q ** (1 / k);
	if (!supported(tally.count, p)) return null;
	return quantile(tally, p);
}

/** The chance at least one of K independent operations is slower than the single operation's P-quantile: 1 − p^k. */
export const exceedance = (k: number, p = 0.99): number => (k >= 1 ? 1 - p ** k : 0);

// ---------------------------------------------------------------- a row, and the workload

export type RowResult = {
	op: MathOp | null;
	/** Nanoseconds the row adds to the sum of P50s and to the sum of P99s; null with no figure. */
	p50: number | null;
	p99: number | null;
	/** True when p50 or p99 is a lower bound (a fan-out without a histogram, a tail without a P99). */
	p50AtLeast: boolean;
	p99AtLeast: boolean;
	/** How the latency was made: serial sums, the histogram's F(t)^k, the analytical note, or bytes ÷ rate. */
	basis: "serial" | "histogram" | "analytical" | "volume" | "none";
	/** The latency's formula, said with the figures in it. */
	formula: string;
	/** For a fan-out of an operation with a published P99: 1 − 0.99^k; null otherwise. */
	exceed: number | null;
	/** USD per request, and how it was made; or null, and why. */
	cost: number | null;
	costFormula: string | null;
	costNote: string | null;
	/** Bytes, for a data volume. */
	bytes: number | null;
};

/** The bytes a data-volume row says. */
export const rowBytes = (row: Pick<WorkRow, "n" | "unit">) => row.n * UNIT_BYTES[row.unit];

/** Which modes an operation can be used in: a data volume only where it has a rate. */
export function modesOf(op: Pick<MathOp, "rate">): Mode[] {
	return op.rate !== null && op.rate > 0 ? ["serial", "parallel", "volume"] : ["serial", "parallel"];
}

/** How the scratchpad says a duration it computed: three significant digits, in ns, µs, ms or s. */
export function sayNs(ns: number): string {
	const s = formatDuration(ns, { significant: 3 });
	return `${s.short} ${s.unit}`;
}

/** How it says a dollar figure it computed: whole dollars grouped from $1,000, cents from $1, else three significant digits. */
export function sayUsd(usd: number): string {
	if (!Number.isFinite(usd)) return "—";
	if (usd === 0) return "$0";
	if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
	if (usd >= 1) return `$${usd.toFixed(2)}`;
	return `$${plain(Number(usd.toPrecision(3)))}`;
}

/** A count as the scratchpad says it: whole numbers grouped, others to three significant digits. */
export function sayCount(n: number): string {
	if (Number.isInteger(n)) return n.toLocaleString("en-US");
	return plain(Number(n.toPrecision(3)));
}

export const sayPercent = (share: number) => `${(share * 100).toFixed(1)}%`;

/** A volume as the reader gave it: "64 MiB". */
export const sayVolume = (row: Pick<WorkRow, "n" | "unit">) => `${sayCount(row.n)} ${row.unit}`;

/** A rate the scratchpad divides by, as it says it: GB/s to three significant digits. */
const sayRate = (bps: number) => `${plain(Number((bps / 1e9).toPrecision(3)))} GB/s`;

/** A price as a formula says it: four significant digits (the arithmetic uses every digit). */
const sayPrice = (usd: number) => `$${trim(roundSignificant(plain(usd), 4))}`;

/** USD per request of COUNT operations of OP, or why there is none; a request price says what it leaves out (costExcludes). */
function opsCost(op: MathOp, count: number): Pick<RowResult, "cost" | "costFormula" | "costNote"> {
	const priced = requestCost(op, count);
	if (op.costKey !== "usd_per_1m_ops" || !op.costExcludes || priced.costFormula === null) return priced;
	return { ...priced, costFormula: `${priced.costFormula} (request fees only: excludes ${op.costExcludes})` };
}

function requestCost(op: MathOp, count: number): Pick<RowResult, "cost" | "costFormula" | "costNote"> {
	if (op.costKey === null || op.cost === null) return { cost: null, costFormula: null, costNote: "economics v1 gives this operation no price" };
	const v = op.cost;
	switch (op.costKey) {
		case "usd_per_1m_ops":
			return { cost: (count * v) / 1e6, costFormula: `${sayCount(count)} × ${sayPrice(v)} / 10⁶ requests`, costNote: null };
		case "compute_usd_per_1m_ops":
			return { cost: (count * v) / 1e6, costFormula: `${sayCount(count)} × ${sayPrice(v)} / 10⁶ ops of ${op.costBasis === "core" ? "one physical core's" : "box"} time`, costNote: null };
		case "usd_per_10k_iops":
			return { cost: (count * v) / 3.6e7, costFormula: `${sayCount(count)} × ${sayPrice(v)} / (10⁴ IOPS × 3,600 s)`, costNote: null };
		case "usd_per_gb_s":
			return { cost: null, costFormula: null, costNote: "priced per GB/s of throughput: use a data volume row to cost it" };
		case "transfer_usd_per_gb":
			if (v === 0) return { cost: 0, costFormula: "$0/GB moved: AWS charges nothing for these bytes", costNote: null };
			return { cost: null, costFormula: null, costNote: "priced per GB moved, and a round trip's bytes are not measured: use a data volume row of Cross-AZ transfer" };
	}
	return { cost: null, costFormula: null, costNote: "economics v1 gives this operation no price" };
}

/** Bytes in a GB as AWS meters data transfer: 2³⁰, so 1 GiB at $0.02/GB is $0.02. */
export const AWS_TRANSFER_GB = 2 ** 30;

/**
 * USD per request of moving BYTES with OP, or why there is none. Data transfer is billed per
 * AWS's binary GB (AWS_TRANSFER_GB); the throughput price ($ per GB/s·h) is LedgerMath's own
 * ratio of decimal GB (10⁹ bytes), as economics v1 derives it.
 */
function volumeCost(op: MathOp, bytes: number, seconds: number): Pick<RowResult, "cost" | "costFormula" | "costNote"> {
	if (op.costKey === "usd_per_gb_s" && op.cost !== null) {
		const gb = bytes / 1e9;
		return { cost: (gb * op.cost) / 3600, costFormula: `${sayCount(gb)} GB × ${sayPrice(op.cost)} per GB/s·h${op.costBasis === "core" ? " of one physical core" : ""} / 3,600 s`, costNote: null };
	}
	if (op.costKey === "transfer_usd_per_gb" && op.cost !== null) {
		const gib = bytes / AWS_TRANSFER_GB;
		return { cost: gib * op.cost, costFormula: `${sayCount(gib)} GiB × ${sayPrice(op.cost)}/GB (AWS bills a GB of transfer as 2³⁰ bytes)`, costNote: null };
	}
	if (op.usdPerHour !== null) {
		const of = op.usdPerHourBasis === "core" ? "one physical core's time" : "box time";
		return { cost: (op.usdPerHour * seconds) / 3600, costFormula: `${sayNs(seconds * 1e9)} of ${of} × ${sayPrice(op.usdPerHour)}/h`, costNote: null };
	}
	return { cost: null, costFormula: null, costNote: "economics v1 gives this operation no price" };
}

/** What ROW adds to one request, from the catalog's OPS; TALLY, the operation's pooled histogram when the page holds it. */
export function rowResult(row: WorkRow, ops: readonly MathOp[], tally: Tally | null = null): RowResult {
	const op = ops.find((o) => o.key === row.op) ?? null;
	const none: RowResult = { op, p50: null, p99: null, p50AtLeast: false, p99AtLeast: false, basis: "none", formula: "", exceed: null, cost: null, costFormula: null, costNote: null, bytes: null };
	if (!op) return { ...none, formula: "no such operation" };
	if (op.p50 === null) return { ...none, formula: op.absent ?? "no figure yet" };
	const per = op.per ? ` per ${op.per}` : "";
	if (row.mode === "volume") {
		if (op.rate === null || op.rate <= 0) return { ...none, formula: "this operation has no rate to move a volume at" };
		const bytes = rowBytes(row);
		const seconds = bytes / op.rate;
		return { ...none, p50: seconds * 1e9, p99: seconds * 1e9, basis: "volume", formula: `${sayVolume(row)} ÷ ${sayRate(op.rate)}`, bytes, ...volumeCost(op, bytes, seconds) };
	}
	const n = row.n;
	if (row.mode === "serial") {
		const tail = op.p99 ?? op.p50;
		return {
			...none,
			p50: n * op.p50,
			p99: n * tail,
			p99AtLeast: op.p99 === null,
			basis: "serial",
			formula: op.p99 === null ? `${sayCount(n)} × ${sayNs(op.p50)}${per} (no P99 published: its P99 counts P50)` : `P50 ${sayCount(n)} × ${sayNs(op.p50)} · P99 ${sayCount(n)} × ${sayNs(op.p99)}`,
			...opsCost(op, n),
		};
	}
	// A parallel fan-out of k. The chance one op of k passes one op's P99 only where there is a P99.
	const exceed = op.p99 === null ? null : exceedance(n);
	const q50 = tally ? fanOutQuantile(tally, 0.5, n) : null;
	const q99 = tally ? fanOutQuantile(tally, 0.99, n) : null;
	if (tally && q50 !== null) {
		// Too few times for the fan-out's P99: a lower bound, never under one op's P99 or the fan-out's own P50.
		const p99 = q99 ?? Math.max(op.p99 ?? op.p50, q50);
		return {
			...none,
			p50: q50,
			p99,
			p99AtLeast: q99 === null,
			basis: "histogram",
			formula:
				q99 === null
					? `F(t)^${n} of ${sayCount(tally.count)} pooled times: P50 at F⁻¹(0.5^(1/${n})); too few times for its P99, so it is at least the larger of one op's P99 and this P50`
					: `F(t)^${n} of ${sayCount(tally.count)} pooled times: F⁻¹(0.5^(1/${n})) and F⁻¹(0.99^(1/${n}))`,
			exceed,
			...opsCost(op, n),
		};
	}
	return {
		...none,
		p50: op.p50,
		p99: op.p99 ?? op.p50,
		p50AtLeast: n > 1,
		p99AtLeast: n > 1 || op.p99 === null,
		basis: "analytical",
		formula:
			exceed === null
				? `slowest of ${sayCount(n)}: at least one op's P50 (no P99 published)`
				: `slowest of ${sayCount(n)}: at least one op's P50 and P99; 1 − 0.99^${n} = ${sayPercent(exceed)} of requests wait past one op's P99 (independence assumed)`,
		exceed,
		...opsCost(op, n),
	};
}

export type WorkloadResult = {
	rows: RowResult[];
	p50: number;
	p99: number;
	p50AtLeast: boolean;
	p99AtLeast: boolean;
	/** USD per request; costed: how many rows have a price. */
	cost: number;
	costed: number;
	requestsPerMonth: number;
	monthly: number;
};

/** Requests a month from a traffic figure: per second × 730 hours, or as given. */
export const requestsPerMonth = (t: Traffic) => (t.per === "s" ? t.value * MONTH_SECONDS : t.value);

/** The workload's totals: the rows' P50s summed and their P99s summed (the serial composition of its steps, a rough heuristic: see ASSUMPTIONS), their costs per request, and a month of the traffic. */
export function workloadResult(w: Workload, ops: readonly MathOp[], tallies: (op: MathOp) => Tally | null = () => null): WorkloadResult {
	const rows = w.rows.map((row) => {
		const op = ops.find((o) => o.key === row.op);
		return rowResult(row, ops, op && row.mode === "parallel" ? tallies(op) : null);
	});
	const sum = (pick: (r: RowResult) => number | null) => rows.reduce((s, r) => s + (pick(r) ?? 0), 0);
	const cost = sum((r) => r.cost);
	const perMonth = requestsPerMonth(w.traffic);
	return {
		rows,
		p50: sum((r) => r.p50),
		p99: sum((r) => r.p99),
		p50AtLeast: rows.some((r) => r.p50AtLeast || r.p50 === null),
		p99AtLeast: rows.some((r) => r.p99AtLeast || r.p99 === null),
		cost,
		costed: rows.filter((r) => r.cost !== null).length,
		requestsPerMonth: perMonth,
		monthly: cost * perMonth,
	};
}

// ---------------------------------------------------------------- presets, and the address

export type Preset = { id: string; title: string; note: string; workload: Workload };

export const PRESETS: readonly Preset[] = [
	{
		id: "search",
		title: "Object-store search query",
		note: "16 S3 Standard GETs at once, a 64 MiB scan of local NVMe, then two hops across AZs.",
		workload: {
			rows: [
				{ op: "s3-get", mode: "parallel", n: 16, unit: "MiB" },
				{ op: "nvme-sequential", mode: "volume", n: 64, unit: "MiB" },
				{ op: "net-rtt-cross-az", mode: "serial", n: 2, unit: "MiB" },
			],
			traffic: { value: 100, per: "s" },
		},
	},
	{
		id: "express",
		title: "Low-latency S3 Express path",
		note: "8 S3 Express GETs at once, then four round trips within the AZ.",
		workload: {
			rows: [
				{ op: "s3x-get", mode: "parallel", n: 8, unit: "MiB" },
				{ op: "net-rtt-same-az", mode: "serial", n: 4, unit: "MiB" },
			],
			traffic: { value: 1000, per: "s" },
		},
	},
	{
		id: "ingest",
		title: "Bulk ingest / patch push",
		note: "Pull 1 GiB from S3, send it across an AZ, and SHA-256 it.",
		workload: {
			rows: [
				{ op: "s3-throughput-64", mode: "volume", n: 1, unit: "GiB" },
				{ op: "net-throughput-cross-az", mode: "volume", n: 1, unit: "GiB" },
				{ op: "hash-sha256", mode: "volume", n: 1, unit: "GiB" },
			],
			traffic: { value: 10000, per: "month" },
		},
	},
	{
		id: "lookup",
		title: "EBS-backed key lookup",
		note: "One round trip within the AZ, three random reads of the EBS root volume, a PUT to S3.",
		workload: {
			rows: [
				{ op: "net-rtt-same-az", mode: "serial", n: 1, unit: "MiB" },
				{ op: "ebs-read", mode: "serial", n: 3, unit: "MiB" },
				{ op: "s3-put-cas", mode: "serial", n: 1, unit: "MiB" },
			],
			traffic: { value: 500, per: "s" },
		},
	},
];

/** The workload the page opens with: the first preset. */
export const DEFAULT_WORKLOAD: Workload = PRESETS[0]!.workload;

const MODE_CODE: Record<Mode, string> = { serial: "s", parallel: "p", volume: "v" };
const CODE_MODE: Record<string, Mode> = { s: "serial", p: "parallel", v: "volume" };

/** The workload as the fragment of a shared address: rows=p.s3-get.16~v.nvme-sequential.64MiB&rate=100&per=s. */
export function encodeWorkload(w: Workload): string {
	const rows = w.rows.map((r) => `${MODE_CODE[r.mode]}.${r.op}.${r.n}${r.mode === "volume" ? r.unit : ""}`).join("~");
	return `rows=${rows}&rate=${String(trafficValue(w.traffic.value) ?? DEFAULT_WORKLOAD.traffic.value)}&per=${w.traffic.per}`;
}

/** The longest fragment decodeWorkload reads; anything longer is not one this page wrote. */
export const MAX_FRAGMENT = 2048;

const KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COUNT = /^[1-9]\d{0,6}$/;
/** A traffic figure as String() writes one trafficValue holds: a decimal, perhaps with an exponent (1e-7). */
const NUMBER = /^(?:0|[1-9]\d{0,12})(?:\.\d{1,20})?(?:e[+-]?\d{1,3})?$/;

/**
 * The workload a shared address's fragment says (with or without its "#"), or null when it says
 * none this page can read. Anything not exactly in encodeWorkload's form is refused piece by
 * piece: a row whose operation is not one of OPS (by key), whose mode is unknown or not one the
 * operation allows (a volume needs a rate), or whose count is not a whole number within MAX_N is
 * dropped; past MAX_ROWS rows the rest are, and a list none of whose rows reads gives null (an
 * empty list, rows=, is a workload of no rows). A traffic figure that is not a decimal (perhaps
 * with an exponent) from 0 to MAX_TRAFFIC, or a period that is not s or month, gives the default
 * traffic; one that is reads as trafficValue holds it. Nothing read is run,
 * written into the page as HTML, or used but as a key, a number or one of these words.
 */
export function decodeWorkload(fragment: string, ops: readonly Pick<MathOp, "key" | "rate">[]): Workload | null {
	if (typeof fragment !== "string") return null;
	const text = fragment.startsWith("#") ? fragment.slice(1) : fragment;
	if (text.length === 0 || text.length > MAX_FRAGMENT) return null;
	let params: URLSearchParams;
	try {
		params = new URLSearchParams(text);
	} catch {
		return null;
	}
	const rowsText = params.get("rows");
	if (rowsText === null) return null;
	const byKey = new Map(ops.map((o) => [o.key, o]));
	const rows: WorkRow[] = [];
	const pieces = rowsText === "" ? [] : rowsText.split("~");
	for (const piece of pieces) {
		if (rows.length >= MAX_ROWS) break;
		const m = /^([spv])\.([^.]+)\.(\d+)(MiB|GiB)?$/.exec(piece);
		if (!m) continue;
		const [, code, key, count, unit] = m;
		const mode = CODE_MODE[code!];
		const op = KEY.test(key!) ? byKey.get(key!) : undefined;
		if (!mode || !op || !COUNT.test(count!)) continue;
		const n = Number(count);
		if (n < 1 || n > MAX_N[mode]) continue;
		if (mode === "volume" ? !unit || !modesOf(op).includes("volume") : unit !== undefined) continue;
		rows.push({ op: op.key, mode, n, unit: (unit as VolumeUnit | undefined) ?? "MiB" });
	}
	if (rows.length === 0 && pieces.length > 0) return null;
	const rate = params.get("rate");
	const per = params.get("per");
	const read = rate !== null && NUMBER.test(rate) ? Number(rate) : NaN;
	const value = read <= MAX_TRAFFIC ? trafficValue(read) : null;
	const traffic: Traffic = value !== null && (per === "s" || per === "month") ? { value, per } : { ...DEFAULT_WORKLOAD.traffic };
	return { rows, traffic };
}

// ---------------------------------------------------------------- what the page says of an estimate

/** A latency the scratchpad computed, with "≥" when it is a lower bound; a dash with none. */
export const sayLatency = (ns: number | null, atLeast: boolean) => (ns === null ? "—" : `${atLeast ? "≥ " : ""}${sayNs(ns)}`);

/**
 * Every estimate the page shows for workload W, by the name it renders it under (data-est): each
 * row's latency at the median and in the tail, its formula, its cost per request and per month and
 * how that was made; and the totals. The page renders these texts and nothing else of its own
 * arithmetic, and `bun run check` holds the prerendered page to them (the default workload, before
 * any histogram is held).
 */
export function estimates(w: Workload, result: WorkloadResult): Record<string, string> {
	const out: Record<string, string> = {};
	result.rows.forEach((r, i) => {
		out[`r${i}-p50`] = sayLatency(r.p50, r.p50AtLeast);
		out[`r${i}-p99`] = sayLatency(r.p99, r.p99AtLeast);
		out[`r${i}-how`] = r.formula;
		out[`r${i}-cost`] = r.cost === null ? "—" : sayUsd(r.cost);
		out[`r${i}-costhow`] = r.costFormula ?? r.costNote ?? "";
		out[`r${i}-month`] = r.cost === null ? "—" : sayUsd(r.cost * result.requestsPerMonth);
	});
	out.p50 = sayLatency(result.rows.length ? result.p50 : null, result.p50AtLeast);
	out.p99 = sayLatency(result.rows.length ? result.p99 : null, result.p99AtLeast);
	out.cost = sayUsd(result.cost);
	out.costed = `${result.costed} of ${w.rows.length} rows priced`;
	out.requests = sayCount(Math.round(result.requestsPerMonth));
	out.monthly = sayUsd(result.monthly);
	return out;
}

// ---------------------------------------------------------------- the catalog's own figures

/** A figure as the home timetable says it (src/home/format.ts): its rounded text, and every digit in the title. */
export type Said = { text: string; title: string };

const sayShown = (s: { short: string; full: string; unit: string; source: string }): Said => ({ text: `${s.short} ${s.unit}`, title: `${s.full} ${s.unit} (the data: ${s.source})` });

/** The catalog's figures for OP, said as the home timetable says them; null for a figure it has none of. */
export function catalogCells(op: MathOp): { p50: Said | null; p99: Said | null; tail: Said | null; rate: Said | null; cost: Said | null } {
	const time = (ns: number | null) => (ns === null ? null : sayShown(formatDuration(ns, { significant: 4 })));
	let cost: Said | null = null;
	if (op.costKey && op.cost !== null && op.costUnit) {
		const full = plain(op.cost);
		cost = { text: `$${trim(roundSignificant(full, 3))} ${op.costUnit.short}`, title: op.costTitle ?? `$${full} ${op.costUnit.long}` };
	}
	const t = tail(op.p50, op.p99);
	return { p50: time(op.p50), p99: time(op.p99), tail: t ? { text: t.text, title: `P99/P50 = ${t.ratio.toFixed(2)}` } : null, rate: op.rate === null ? null : sayShown(formatRate(op.rate)), cost };
}

/** Why a catalog cell is a dash, column by column (its title). */
export function catalogDash(op: Pick<MathOp, "absent" | "p50" | "p99">): { p50: string; p99: string; tail: string; rate: string; cost: string } {
	const p50 = op.absent ?? "the Method publishes none";
	const p99 = op.absent ?? "runs v1 publishes no P99: it times a loop, not single operations";
	return { p50, p99, tail: op.absent ?? (op.p99 === null ? p99 : op.p50 === null ? p50 : "no P99/P50: its P50 and P99 give no finite ratio above zero"), rate: "no rate: the operation moves no bytes at a measured rate", cost: "economics v1 gives this operation no price" };
}

/** A column of the catalog that sorts: all seven. */
export type CatalogSort = "op" | "machine" | "p50" | "p99" | "tail" | "rate" | "cost";

/** The catalog's heads, in order, each with the direction its first click sorts in: words A to Z, figures the best first. */
export const CATALOG_SORTS: readonly { key: CatalogSort; head: string; first: Direction }[] = [
	{ key: "op", head: "Operation", first: "ascending" },
	{ key: "machine", head: "Machine", first: "ascending" },
	{ key: "p50", head: "P50", first: "ascending" },
	{ key: "p99", head: "P99", first: "ascending" },
	{ key: "tail", head: "P99/P50", first: "ascending" },
	{ key: "rate", head: "Rate", first: "descending" },
	{ key: "cost", head: "Unit cost", first: "ascending" },
];

/** The value a catalog row sorts by in KEY's column: its label, its machine, or the figure its cell shows (a unit cost among those of its unit only); null for a dash, which sorts last. */
export function catalogSortValue(op: MathOp, key: CatalogSort): SortValue {
	if (key === "op") return op.label;
	if (key === "machine") return op.machine;
	if (!catalogCells(op)[key]) return null;
	if (key === "tail") return tail(op.p50, op.p99)?.ratio ?? null;
	// A unit cost compares only with others in its unit: per GB/s-hour, per million requests, ...
	if (key === "cost") return op.costUnit ? grouped(op.costUnit.short, op.cost) : null;
	return op[key];
}
