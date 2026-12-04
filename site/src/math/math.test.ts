import { describe, expect, test } from "bun:test";
import { tallyOf as methodTally, tallyStats } from "../../../methods/requests/v1/numbers";
import { type Order, sortRows } from "../tables/sort";
import {
	CATALOG_SORTS,
	catalogCells,
	catalogDash,
	type CatalogSort,
	catalogSortValue,
	AWS_TRANSFER_GB,
	cdf,
	DEFAULT_WORKLOAD,
	decodeWorkload,
	encodeWorkload,
	estimates,
	exceedance,
	fanOutQuantile,
	MATH_GROUPS,
	MAX_FRAGMENT,
	MAX_ROWS,
	MONTH_SECONDS,
	type MathOp,
	modesOf,
	PRESETS,
	quantile,
	requestsPerMonth,
	rowResult,
	sayCount,
	sayNs,
	sayPercent,
	sayUsd,
	type Tally,
	tallyOf,
	trafficValue,
	workloadResult,
} from "./math";

/** A deterministic spread of times: a pseudo-random log-normal-ish sample of N whole nanoseconds around CENTRE. */
function sample(n: number, centre: number, seed = 7): number[] {
	let x = seed;
	const next = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
	return Array.from({ length: n }, () => Math.round(centre * Math.exp((next() + next() + next() - 1.5) * 0.6)));
}

const tally = (values: number[]) => methodTally(values);

const op = (over: Partial<MathOp>): MathOp => ({
	key: "x",
	label: "X",
	group: MATH_GROUPS[0],
	benchmark: "x",
	per: null,
	machine: "c8i.2xlarge",
	seriesId: "abc",
	url: "https://api.ledgermath.com/v1/series/abc.json",
	method: "requests_v1",
	p50: 1_000_000,
	p99: 3_000_000,
	rate: null,
	costKey: "usd_per_1m_ops",
	cost: 0.4,
	costUnit: { short: "/1M req", long: "USD per 10^6 requests" },
	usdPerHour: 0.37,
	tally: { method: "requests_v1" },
	absent: null,
	costExcludes: null,
	...over,
});

const CATALOG: MathOp[] = [
	op({ key: "s3-get", label: "S3 Standard GET 4 KiB", p50: 22_937_600, p99: 33_423_360, cost: 0.39999999999999997 }),
	op({ key: "s3x-get", label: "S3 Express GET 4 KiB", p50: 4_489_216, p99: 5_538_447.36, cost: 0.03, costExcludes: "S3 Express's per-GB data retrieval fee" }),
	op({ key: "nvme-sequential", label: "NVMe sequential read", method: "runs_v1", per: "8 KiB pread", p50: 7135.35, p99: null, rate: 1_148_086_429.69, costKey: "usd_per_gb_s", cost: 0.6548, tally: null, usdPerHour: 0.686 }),
	op({ key: "net-rtt-cross-az", label: "Cross-AZ RTT", method: "ops_v1", p50: 203_776, p99: 214_036.48, costKey: "transfer_usd_per_gb", cost: 0.02, tally: { method: "ops_v1", metric: "rtt" } }),
	op({ key: "net-rtt-same-az", label: "Same-AZ RTT", method: "ops_v1", p50: 77_440, p99: 111_104, costKey: "transfer_usd_per_gb", cost: 0, tally: { method: "ops_v1", metric: "rtt" } }),
	op({ key: "net-throughput-cross-az", label: "Cross-AZ transfer", method: "runs_v1", p50: 80_540_761, p99: null, rate: 1_666_558_195.48, costKey: "transfer_usd_per_gb", cost: 0.02, tally: null }),
	op({ key: "s3-throughput-64", label: "S3 Standard GET throughput", method: "ops_v1", p50: 463_470_592, p99: 2_298_478_592, rate: 1_802_085_690, costKey: "usd_per_gb_s", cost: 0.208, tally: { method: "ops_v1", metric: "get_latency" } }),
	op({ key: "hash-sha256", label: "SHA-256 of 64 B", method: "runs_v1", per: "hash", p50: 76.7, p99: null, rate: 834_456_707.65, costKey: "compute_usd_per_1m_ops", cost: 0.000008, tally: null, usdPerHour: 0.3727 }),
	op({ key: "ebs-read", label: "EBS gp3 random read", method: "ops_v1", p50: 342_016, p99: 733_184, costKey: "usd_per_10k_iops", cost: 1.435, tally: { method: "ops_v1", metric: "read_latency" } }),
	op({ key: "s3-put-cas", label: "S3 Standard PUT 4 KiB", method: "requests_v2", p50: 24_641_536, p99: 31_461_212.16, cost: 5, tally: { method: "requests_v2" } }),
	op({ key: "net-region-eu-west-1", label: "Cross-Region RTT, to eu-west-1", method: "ops_v1", p50: 79_167_488, p99: 81_267_920.83, costKey: null, cost: null, costUnit: null, tally: { method: "ops_v1", metric: "tcp_rtt" } }),
	op({ key: "pending", label: "Pending", seriesId: null, url: null, method: null, p50: null, p99: null, cost: null, tally: null, absent: "no Series yet" }),
];

describe("the maximum of k, from a histogram", () => {
	const values = sample(20_000, 5_000_000);
	const t = tally(values);
	const stats = tallyStats(t);

	test("k = 1 is the operation's own P50 and P99, as Method requests v1 reads them from the same tally, to the bit", () => {
		expect(fanOutQuantile(t, 0.5, 1)).toBe(stats.p50!);
		expect(fanOutQuantile(t, 0.99, 1)).toBe(stats.p99!);
		expect(quantile(t, 0.9)).toBe(stats.p90!);
		expect(quantile(t, 0.999)).toBe(stats["p99.9"]!);
	});

	test("k = 1 matches for tallies of every size the support rule allows", () => {
		for (const n of [2, 3, 10, 99, 100, 101, 1000, 4321]) {
			const tn = tally(sample(n, 80_000, n));
			const s = tallyStats(tn);
			expect(fanOutQuantile(tn, 0.5, 1)).toBe(s.p50!);
			if (s.p99 !== null) expect(fanOutQuantile(tn, 0.99, 1)).toBe(s.p99);
			else expect(fanOutQuantile(tn, 0.99, 1)).toBeNull();
		}
	});

	test("quantiles rise with k and with q, never past the greatest time", () => {
		let last50 = 0;
		let last99 = 0;
		for (const k of [1, 2, 4, 8, 16, 32, 64]) {
			const q50 = fanOutQuantile(t, 0.5, k)!;
			const q99 = fanOutQuantile(t, 0.99, k)!;
			expect(q50).toBeGreaterThanOrEqual(last50);
			expect(q99).toBeGreaterThanOrEqual(last99);
			expect(q99).toBeGreaterThanOrEqual(q50);
			expect(q99).toBeLessThanOrEqual(t.max);
			last50 = q50;
			last99 = q99;
		}
		let prev = 0;
		for (let p = 0; p <= 1; p += 0.01) {
			const v = quantile(t, p)!;
			expect(v).toBeGreaterThanOrEqual(prev);
			prev = v;
		}
	});

	test("k = 16 amplifies the tail: F(t)^16 at the fan-out's quantiles is 0.5 and 0.99, within the histogram's precision", () => {
		const q50 = fanOutQuantile(t, 0.5, 16)!;
		const q99 = fanOutQuantile(t, 0.99, 16)!;
		expect(cdf(t, q50) ** 16).toBeCloseTo(0.5, 1);
		expect(cdf(t, q99) ** 16).toBeCloseTo(0.99, 2);
		// The exact quantile of the sample's own slowest-of-16 law is within 1/128 of the tally's.
		const sorted = [...values].sort((a, b) => a - b);
		const exact = (p: number) => sorted[Math.floor((sorted.length - 1) * p)]!;
		expect(Math.abs(q50 / exact(0.5 ** (1 / 16)) - 1)).toBeLessThan(0.01);
		expect(Math.abs(q99 / exact(0.99 ** (1 / 16)) - 1)).toBeLessThan(0.01);
		// The slowest of 16 has its median near the single operation's 95.8th percentile.
		expect(q50).toBeGreaterThan(stats.p95! * 0.98);
		expect(q99).toBeGreaterThan(stats.p99!);
	});

	test("a uniform spread: the slowest of k's quantile is the single quantile at q^(1/k)", () => {
		const uniform = tally(Array.from({ length: 100_000 }, (_, i) => 1_000_000 + i * 10));
		const want = 1_000_000 + 0.99 ** (1 / 16) * 999_990;
		expect(Math.abs(fanOutQuantile(uniform, 0.99, 16)! / want - 1)).toBeLessThan(1 / 128);
	});

	test("k = 0, a fraction, a q of 0 or 1, an empty tally, or too few times for the quantile: no figure", () => {
		expect(fanOutQuantile(t, 0.5, 0)).toBeNull();
		expect(fanOutQuantile(t, 0.5, -3)).toBeNull();
		expect(fanOutQuantile(t, 0.5, 1.5)).toBeNull();
		expect(fanOutQuantile(t, 0.5, Number.NaN)).toBeNull();
		expect(fanOutQuantile(t, 0, 4)).toBeNull();
		expect(fanOutQuantile(t, 1, 4)).toBeNull();
		const empty: Tally = { count: 0, min: 0, max: 0, bins: [] };
		expect(fanOutQuantile(empty, 0.5, 1)).toBeNull();
		expect(quantile(empty, 0.5)).toBeNull();
		expect(cdf(empty, 5)).toBe(0);
		// 0.99^(1/16) = 0.99937: a tally needs 1,592 times to say it.
		const small = tally(sample(1500, 1000));
		expect(fanOutQuantile(small, 0.99, 1)).not.toBeNull();
		expect(fanOutQuantile(small, 0.99, 16)).toBeNull();
		expect(fanOutQuantile(small, 0.5, 16)).not.toBeNull();
	});

	test("the CDF runs from 0 below the least time to 1 at the greatest", () => {
		expect(cdf(t, t.min - 1)).toBe(0);
		expect(cdf(t, t.max)).toBe(1);
		const mid = cdf(t, stats.p50!);
		expect(mid).toBeGreaterThan(0.49);
		expect(mid).toBeLessThan(0.51);
	});

	test("1 − 0.99^k: at k = 16, 14.9% of requests wait past one operation's P99", () => {
		expect(exceedance(1)).toBeCloseTo(0.01, 12);
		expect(exceedance(16)).toBeCloseTo(1 - 0.99 ** 16, 12);
		expect(sayPercent(exceedance(16))).toBe("14.9%");
		expect(exceedance(0)).toBe(0);
	});
});

describe("reading a tally from a Series file", () => {
	const good = { count: 3, min: 100, max: 300, histogram: [[100, 1], [140, 1], [200, 1]] };
	test("a requests phase and an ops metric, as the drawers pack trims them", () => {
		expect(tallyOf({ derivations: { requests_v1: { pool: { phases: { total: good } } } } }, { method: "requests_v1" })).toEqual({ count: 3, min: 100, max: 300, bins: good.histogram as [number, number][] });
		const ops = { count: 3, min_ns: 100, max_ns: 300, histogram: good.histogram };
		expect(tallyOf({ derivations: { ops_v1: { pool: { metrics: { rtt: ops } } } } }, { method: "ops_v1", metric: "rtt" })?.count).toBe(3);
	});
	test("refuses a histogram that does not read whole", () => {
		const at = { method: "requests_v1" } as const;
		const file = (total: unknown) => ({ derivations: { requests_v1: { pool: { phases: { total } } } } });
		expect(tallyOf(file({ ...good, count: 4 }), at)).toBeNull();
		expect(tallyOf(file({ ...good, histogram: [[200, 1], [100, 2]] }), at)).toBeNull();
		expect(tallyOf(file({ ...good, histogram: [[100, 0], [140, 3]] }), at)).toBeNull();
		expect(tallyOf(file({ ...good, histogram: [[100, "1"], [140, 2]] }), at)).toBeNull();
		expect(tallyOf(file({ ...good, histogram: "nope" }), at)).toBeNull();
		expect(tallyOf(file({ ...good, min: 400 }), at)).toBeNull();
		expect(tallyOf(file(good), null)).toBeNull();
		expect(tallyOf(null, at)).toBeNull();
		expect(tallyOf({ derivations: {} }, at)).toBeNull();
	});
});

describe("a row's arithmetic", () => {
	test("serial: N × P50 at the median and N × P99 in the tail; the request price N × $/10⁶", () => {
		const r = rowResult({ op: "s3-get", mode: "serial", n: 3, unit: "MiB" }, CATALOG);
		expect(r.p50).toBe(3 * 22_937_600);
		expect(r.p99).toBe(3 * 33_423_360);
		expect(r.p50AtLeast || r.p99AtLeast).toBe(false);
		expect(r.cost).toBeCloseTo((3 * 0.4) / 1e6, 15);
		expect(r.costFormula).toBe("3 × $0.4 / 10⁶ requests");
	});
	test("serial without a P99 (runs v1): the tail counts P50 and says it is a lower bound", () => {
		const r = rowResult({ op: "nvme-sequential", mode: "serial", n: 10, unit: "MiB" }, CATALOG);
		expect(r.p99).toBeCloseTo(71_353.5, 6);
		expect(r.p99AtLeast).toBe(true);
		expect(r.costNote).toContain("data volume");
	});
	test("serial IOPS: box time per operation is $/10k IOPS·h ÷ (10⁴ × 3,600)", () => {
		const r = rowResult({ op: "ebs-read", mode: "serial", n: 3, unit: "MiB" }, CATALOG);
		expect(r.cost).toBeCloseTo((3 * 1.435) / 3.6e7, 15);
	});
	test("a round trip priced per GB moved has no cost per request, and says why", () => {
		const r = rowResult({ op: "net-rtt-cross-az", mode: "serial", n: 2, unit: "MiB" }, CATALOG);
		expect(r.cost).toBeNull();
		expect(r.costNote).toContain("Cross-AZ transfer");
		expect(rowResult({ op: "net-region-eu-west-1", mode: "serial", n: 1, unit: "MiB" }, CATALOG).costNote).toBe("economics v1 gives this operation no price");
	});
	test("data volume: bytes ÷ the median rate, priced per GB/s·h, per GB moved, or by box time", () => {
		const scan = rowResult({ op: "nvme-sequential", mode: "volume", n: 64, unit: "MiB" }, CATALOG);
		expect(scan.p50).toBeCloseTo((64 * 2 ** 20 * 1e9) / 1_148_086_429.69, 3);
		expect(scan.p50).toBe(scan.p99);
		expect(scan.cost).toBeCloseTo((((64 * 2 ** 20) / 1e9) * 0.6548) / 3600, 15);
		const xfer = rowResult({ op: "net-throughput-cross-az", mode: "volume", n: 1, unit: "GiB" }, CATALOG);
		expect(xfer.cost).toBeCloseTo(0.02, 15);
		expect(xfer.costFormula).toBe("1 GiB × $0.02/GB (AWS bills a GB of transfer as 2³⁰ bytes)");
		const hash = rowResult({ op: "hash-sha256", mode: "volume", n: 1, unit: "GiB" }, CATALOG);
		expect(hash.cost).toBeCloseTo((0.3727 * (2 ** 30 / 834_456_707.65)) / 3600, 12);
		expect(rowResult({ op: "s3-get", mode: "volume", n: 1, unit: "GiB" }, CATALOG).p50).toBeNull();
	});
	test("parallel without a histogram: at least one operation's P50 and P99, with the exceedance said", () => {
		const r = rowResult({ op: "s3-get", mode: "parallel", n: 16, unit: "MiB" }, CATALOG);
		expect(r.basis).toBe("analytical");
		expect(r.p50).toBe(22_937_600);
		expect(r.p50AtLeast && r.p99AtLeast).toBe(true);
		expect(r.formula).toContain("1 − 0.99^16 = 14.9%");
		expect(r.cost).toBeCloseTo((16 * 0.4) / 1e6, 15);
	});
	test("data transfer is billed per binary GB: 1 GiB at $0.02/GB is $0.02, 64 MiB a sixteenth of it", () => {
		expect(AWS_TRANSFER_GB).toBe(1024 ** 3);
		expect(rowResult({ op: "net-throughput-cross-az", mode: "volume", n: 1, unit: "GiB" }, CATALOG).cost).toBe(0.02);
		expect(rowResult({ op: "net-throughput-cross-az", mode: "volume", n: 64, unit: "MiB" }, CATALOG).cost).toBeCloseTo(0.02 / 16, 15);
	});
	test("S3 Express: the request fee only, and its formula says the retrieval fee is left out", () => {
		for (const mode of ["serial", "parallel"] as const) {
			const r = rowResult({ op: "s3x-get", mode, n: 8, unit: "MiB" }, CATALOG);
			expect(r.cost).toBeCloseTo((8 * 0.03) / 1e6, 15);
			expect(r.costFormula).toBe("8 × $0.03 / 10⁶ requests (request fees only: excludes S3 Express's per-GB data retrieval fee)");
		}
		expect(rowResult({ op: "s3-get", mode: "serial", n: 1, unit: "MiB" }, CATALOG).costFormula).not.toContain("request fees only");
	});
	test("serial sums are said as sums of P50s and P99s", () => {
		expect(rowResult({ op: "s3-get", mode: "serial", n: 3, unit: "MiB" }, CATALOG).formula).toBe("P50 3 × 22.9 ms · P99 3 × 33.4 ms");
	});
	test("a fan-out too wide for the pooled sample's P99: its lower bound is never under the fan-out's own P50", () => {
		// 2,000 times: enough for F⁻¹(0.5^(1/173)) (count × (1 − p) ≈ 8), far too few for F⁻¹(0.99^(1/173)) (≈ 0.12).
		const t = tally(sample(2_000, 1_000_000));
		const ops = [op({ p50: 1_000_000, p99: 1_100_000 })];
		for (const k of [2, 16, 173]) {
			const r = rowResult({ op: "x", mode: "parallel", n: k, unit: "MiB" }, ops, t);
			expect(r.basis).toBe("histogram");
			expect(r.p99!).toBeGreaterThanOrEqual(r.p50!);
			expect(r.p99!).toBeGreaterThanOrEqual(1_100_000);
		}
		const wide = rowResult({ op: "x", mode: "parallel", n: 173, unit: "MiB" }, ops, t);
		expect(fanOutQuantile(t, 0.99, 173)).toBeNull();
		expect(wide.p50!).toBeGreaterThan(1_100_000);
		expect(wide.p99).toBe(wide.p50);
		expect(wide.p99AtLeast).toBe(true);
		expect(wide.formula).toContain("at least the larger of one op's P99 and this P50");
	});
	test("a fan-out of an operation with no P99: no 1 − 0.99^k said", () => {
		const ops = [op({ p99: null })];
		const plain = rowResult({ op: "x", mode: "parallel", n: 16, unit: "MiB" }, ops);
		expect(plain.exceed).toBeNull();
		expect(plain.formula).toBe("slowest of 16: at least one op's P50 (no P99 published)");
		expect(plain.formula).not.toContain("0.99");
		const held = rowResult({ op: "x", mode: "parallel", n: 16, unit: "MiB" }, ops, tally(sample(20_000, 1_000_000)));
		expect(held.basis).toBe("histogram");
		expect(held.exceed).toBeNull();
		expect(rowResult({ op: "x", mode: "parallel", n: 16, unit: "MiB" }, [op({})]).exceed).toBeCloseTo(1 - 0.99 ** 16, 12);
	});
	test("parallel with a histogram: the slowest of k from F(t)^k", () => {
		const t = tally(sample(20_000, 22_937_600));
		const r = rowResult({ op: "s3-get", mode: "parallel", n: 16, unit: "MiB" }, CATALOG, t);
		expect(r.basis).toBe("histogram");
		expect(r.p50).toBe(fanOutQuantile(t, 0.5, 16)!);
		expect(r.p99).toBe(fanOutQuantile(t, 0.99, 16)!);
		expect(r.p50AtLeast || r.p99AtLeast).toBe(false);
	});
	test("an operation with no figure, or none of that name, adds nothing", () => {
		expect(rowResult({ op: "pending", mode: "serial", n: 1, unit: "MiB" }, CATALOG).p50).toBeNull();
		expect(rowResult({ op: "nope", mode: "serial", n: 1, unit: "MiB" }, CATALOG).formula).toBe("no such operation");
	});
	test("modes: a data volume only where there is a rate", () => {
		expect(modesOf(CATALOG[0]!)).toEqual(["serial", "parallel"]);
		expect(modesOf(CATALOG[2]!)).toEqual(["serial", "parallel", "volume"]);
	});
});

describe("the workload and its month", () => {
	test("the rows add up, and a month is 730 hours of the rate", () => {
		const w = PRESETS[0]!.workload;
		const r = workloadResult(w, CATALOG);
		const rows = w.rows.map((row) => rowResult(row, CATALOG));
		expect(r.p50).toBeCloseTo(rows.reduce((s, x) => s + x.p50!, 0), 6);
		expect(r.p99).toBeCloseTo(rows.reduce((s, x) => s + x.p99!, 0), 6);
		expect(r.p50AtLeast).toBe(true);
		expect(r.requestsPerMonth).toBe(100 * MONTH_SECONDS);
		expect(r.monthly).toBeCloseTo(r.cost * 100 * 730 * 3600, 6);
		expect(r.costed).toBe(2);
		expect(requestsPerMonth({ value: 10_000, per: "month" })).toBe(10_000);
	});
	test("a fan-out uses the histogram the page holds for its operation", () => {
		const t = tally(sample(20_000, 22_937_600));
		const r = workloadResult(PRESETS[0]!.workload, CATALOG, (o) => (o.key === "s3-get" ? t : null));
		expect(r.rows[0]!.basis).toBe("histogram");
	});
	test("estimates: every row's texts and the totals, as the page renders them", () => {
		const w = PRESETS[1]!.workload;
		const e = estimates(w, workloadResult(w, CATALOG));
		expect(Object.keys(e).sort()).toEqual(["cost", "costed", "monthly", "p50", "p99", "r0-cost", "r0-costhow", "r0-how", "r0-month", "r0-p50", "r0-p99", "r1-cost", "r1-costhow", "r1-how", "r1-month", "r1-p50", "r1-p99", "requests"].sort());
		expect(e["r0-p50"]).toBe("≥ 4.49 ms");
		expect(e["r1-p50"]).toBe("310 µs");
		expect(e.requests).toBe("2,628,000,000");
		expect(e.p50).toBe("≥ 4.80 ms");
		expect(e["r1-cost"]).toBe("$0");
		expect(e["r1-costhow"]).toBe("$0/GB moved: AWS charges nothing for these bytes");
		expect(estimates({ ...w, rows: [] }, workloadResult({ ...w, rows: [] }, CATALOG)).p50).toBe("—");
	});
});

describe("saying a computed figure", () => {
	test("durations to three significant digits", () => {
		expect(sayNs(22_937_600)).toBe("22.9 ms");
		expect(sayNs(76.7)).toBe("76.7 ns");
		expect(sayNs(1_500_000_000)).toBe("1.5 s");
		expect(sayNs(0)).toBe("0 ns");
	});
	test("dollars: three significant digits below $1, cents to $1,000, whole dollars grouped above", () => {
		expect(sayUsd(0)).toBe("$0");
		expect(sayUsd(0.0000064)).toBe("$0.0000064");
		expect(sayUsd(0.123456)).toBe("$0.123");
		expect(sayUsd(12.345)).toBe("$12.35");
		expect(sayUsd(1234567.8)).toBe("$1,234,568");
		expect(sayUsd(Number.POSITIVE_INFINITY)).toBe("—");
	});
	test("counts", () => {
		expect(sayCount(262_800_000)).toBe("262,800,000");
		expect(sayCount(1.073741824)).toBe("1.07");
	});
	test("the catalog's figures, as the home timetable says them", () => {
		const c = catalogCells(CATALOG[0]!);
		expect(c.p50).toEqual({ text: "22.94 ms", title: "22.9376 ms (the data: 22937600 ns)" });
		expect(c.cost).toEqual({ text: "$0.4 /1M req", title: "$0.39999999999999997 USD per 10^6 requests" });
		expect(c.rate).toBeNull();
		expect(catalogCells(CATALOG[2]!).rate?.text).toBe("1.148 GB/s");
		expect(catalogCells(CATALOG.at(-1)!)).toEqual({ p50: null, p99: null, tail: null, rate: null, cost: null });
	});
	test("the catalog's P99/P50: the timetable's ratio wherever both percentiles are, else a dash saying why", () => {
		expect(catalogCells(CATALOG[0]!).tail).toEqual({ text: "×1.5", title: "P99/P50 = 1.46" });
		expect(catalogCells(CATALOG[2]!).tail).toBeNull();
		expect(catalogDash(CATALOG[2]!).tail).toBe("runs v1 publishes no P99: it times a loop, not single operations");
		expect(catalogCells({ ...CATALOG[0]!, p50: 0 }).tail).toBeNull();
		expect(catalogDash({ ...CATALOG[0]!, p50: 0 }).tail).toBe("no P99/P50: its P50 and P99 give no finite ratio above zero");
		expect(catalogDash({ ...CATALOG[0]!, absent: "no Series yet" }).tail).toBe("no Series yet");
	});
	test("the catalog sorts by any column: the best first, a dash last both ways, ties in the catalog's order", () => {
		const keys = (o: Order<CatalogSort> | null) => sortRows(CATALOG, o, catalogSortValue).map((x) => x.key);
		expect(keys(null)).toEqual(CATALOG.map((o) => o.key));
		expect(keys({ key: "p50", dir: "ascending" })[0]).toBe("hash-sha256");
		const tails = keys({ key: "tail", dir: "ascending" });
		const noTail = CATALOG.filter((o) => catalogCells(o).tail === null).map((o) => o.key);
		expect(tails.slice(-noTail.length)).toEqual(noTail);
		expect(keys({ key: "tail", dir: "descending" }).slice(-noTail.length)).toEqual(noTail);
		expect(keys({ key: "tail", dir: "descending" })[0]).toBe("s3-throughput-64");
		expect(CATALOG_SORTS.map((s) => s.head)).toEqual(["Operation", "Machine", "P50", "P99", "P99/P50", "Rate", "Unit cost"]);
	});
	test("two finite percentiles whose quotient overflows: a dash in the cell and in the sort, never ×Infinity", () => {
		const overflow = { ...CATALOG[0]!, p50: Number.MIN_VALUE, p99: Number.MAX_VALUE };
		expect(catalogCells(overflow).tail).toBeNull();
		expect(catalogDash(overflow).tail).toBe("no P99/P50: its P50 and P99 give no finite ratio above zero");
		expect(catalogSortValue(overflow, "tail")).toBeNull();
		expect(JSON.stringify(catalogCells(overflow))).not.toContain("Infinity");
		const keys = (dir: "ascending" | "descending") => sortRows([overflow, ...CATALOG.slice(1)], { key: "tail", dir }, catalogSortValue).map((x) => x.key);
		expect(keys("ascending").at(-1)).not.toBe(overflow.key);
		for (const dir of ["ascending", "descending"] as const) expect(keys(dir).indexOf(overflow.key)).toBeGreaterThan(keys(dir).indexOf("s3-throughput-64"));
	});
	test("Unit cost sorts within each unit, the units never interleaved, a dash last both ways", () => {
		const unitOf = (key: string) => CATALOG.find((o) => o.key === key)!.costUnit?.short ?? null;
		for (const dir of ["ascending", "descending"] as const) {
			const order = sortRows(CATALOG, { key: "cost", dir }, catalogSortValue);
			const units = order.map((o) => unitOf(o.key));
			const priced = order.filter((o) => catalogCells(o).cost !== null);
			expect(order.slice(priced.length).every((o) => catalogCells(o).cost === null)).toBe(true);
			// Each unit's rows are contiguous, in the order the catalog first shows the unit.
			const runs = units.slice(0, priced.length).filter((u, i, all) => i === 0 || all[i - 1] !== u);
			expect(runs).toEqual([...new Set(CATALOG.filter((o) => catalogCells(o).cost !== null).map((o) => o.costUnit!.short))]);
			// Within a unit, by price.
			for (const unit of runs) {
				const prices = priced.filter((o) => o.costUnit!.short === unit).map((o) => o.cost!);
				expect(prices).toEqual([...prices].sort((a, b) => (dir === "ascending" ? a - b : b - a)));
			}
		}
		expect(Object.fromEntries(CATALOG_SORTS.map((s) => [s.key, s.first]))).toEqual({ op: "ascending", machine: "ascending", p50: "ascending", p99: "ascending", tail: "ascending", rate: "descending", cost: "ascending" });
	});
});

describe("the address", () => {
	const keys = CATALOG.map((o) => ({ key: o.key, rate: o.rate }));
	test("every preset reads back as itself", () => {
		for (const p of PRESETS) expect(decodeWorkload(`#${encodeWorkload(p.workload)}`, keys)).toEqual(p.workload);
		expect(encodeWorkload(DEFAULT_WORKLOAD)).toBe("rows=p.s3-get.16~v.nvme-sequential.64MiB~s.net-rtt-cross-az.2&rate=100&per=s");
	});
	test("a decimal traffic figure reads back", () => {
		const w = { rows: [{ op: "s3-get", mode: "serial" as const, n: 2, unit: "MiB" as const }], traffic: { value: 0.5, per: "s" as const } };
		expect(decodeWorkload(encodeWorkload(w), keys)).toEqual(w);
	});
	test("nothing to read: null", () => {
		for (const bad of ["", "#", "#foo=bar", "#rate=100&per=s", "#rows=x.s3-get.1", `#rows=${"s.s3-get.1~".repeat(200)}`]) expect(decodeWorkload(bad, keys)).toBeNull();
		expect(decodeWorkload(`#rows=s.s3-get.1&pad=${"a".repeat(MAX_FRAGMENT)}`, keys)).toBeNull();
		expect(decodeWorkload(undefined as unknown as string, keys)).toBeNull();
	});
	test("each bad row is dropped, the good ones kept", () => {
		const w = decodeWorkload(
			"#rows=s.<script>alert(1)</script>.1~s.__proto__.1~s.constructor.2~s.s3-get.0~s.s3-get.01~s.s3-get.99999999~p.s3-get.100001~v.s3-get.1MiB~s.s3-get.1GiB~v.nvme-sequential.64~v.nvme-sequential.64KiB~s.javascript:alert(1).1~s.S3-GET.1~s.s3-get.1e3~s.s3-get.-1~s.s3-get.1.5~p.s3x-get.8&rate=100&per=s",
			keys,
		);
		expect(w).toEqual({ rows: [{ op: "s3x-get", mode: "parallel", n: 8, unit: "MiB" }], traffic: { value: 100, per: "s" } });
	});
	test("at most MAX_ROWS rows", () => {
		const w = decodeWorkload(`rows=${Array.from({ length: 40 }, () => "s.s3-get.1").join("~")}&rate=1&per=s`, keys);
		expect(w?.rows.length).toBe(MAX_ROWS);
	});
	test("a traffic figure or period it cannot read gives the default traffic", () => {
		for (const t of ["rate=-1&per=s", "rate=1e999&per=s", "rate=1e13&per=s", "rate=Infinity&per=s", "rate=NaN&per=s", "rate=100&per=year", "rate=0x10&per=s", "rate=10000000000000&per=s", "per=s", "rate=100"]) {
			expect(decodeWorkload(`rows=s.s3-get.1&${t}`, keys)?.traffic).toEqual(DEFAULT_WORKLOAD.traffic);
		}
		expect(decodeWorkload("rows=s.s3-get.1&rate=0&per=month", keys)?.traffic).toEqual({ value: 0, per: "month" });
	});
	test("an empty row list is a workload of no rows, and reads back as one", () => {
		expect(decodeWorkload("#rows=", keys)).toEqual({ rows: [], traffic: DEFAULT_WORKLOAD.traffic });
		const none = { rows: [], traffic: { value: 7, per: "month" as const } };
		expect(encodeWorkload(none)).toBe("rows=&rate=7&per=month");
		expect(decodeWorkload(`#${encodeWorkload(none)}`, keys)).toEqual(none);
		// A list that names rows, none of which reads, is not an empty one.
		expect(decodeWorkload("#rows=s.nope.1", keys)).toBeNull();
	});
	test("any traffic figure the input takes reads back as the input holds it", () => {
		const row = [{ op: "s3-get", mode: "serial" as const, n: 1, unit: "MiB" as const }];
		for (const typed of [0, 0.5, 1, 100, 123.4567891234, 0.000000123456789, 1e-9, 5e-324, 2.5e6, 999_999_999_999.5, 1e12, 3e12, 12_345_678_901.234]) {
			const value = trafficValue(typed)!;
			expect(value).toBeLessThanOrEqual(1e12);
			for (const per of ["s", "month"] as const) {
				const w = { rows: row, traffic: { value, per } };
				expect(decodeWorkload(encodeWorkload(w), keys)?.traffic).toEqual({ value, per });
			}
		}
		expect(trafficValue(123.4567891234)).toBe(123.456789);
		expect(trafficValue(3e12)).toBe(1e12);
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(trafficValue(bad)).toBeNull();
		expect(decodeWorkload("rows=s.s3-get.1&rate=1e5&per=s", keys)?.traffic).toEqual({ value: 100_000, per: "s" });
		expect(decodeWorkload("rows=s.s3-get.1&rate=0.1234567891&per=s", keys)?.traffic).toEqual({ value: 0.123456789, per: "s" });
	});
	test("an operation the catalog does not have is dropped", () => {
		expect(decodeWorkload("rows=s.hash-sha256-1mib.1", keys)).toBeNull();
	});
});
