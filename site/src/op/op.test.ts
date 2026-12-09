import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { metricOf, opData } from "../data/ops";
import { historyPlot, tailPlot, tickDuration } from "./axes";
import { historyOf, tallyOf } from "./files";
import { readTree, type SeriesRow } from "../data/tree";
import { grouped, isMissing, runsSortValue, sortRows } from "../tables/sort";
import { badgeDims, differing, FIGURE_FIRST, figureSortValue, groupName, historyTitle, isFig, MAX_CURVES, OP_FIRST, omittedNote, opSortValue, perLabel, rowBadges, rowCells, seriesLabel, spreadSubtitle, spreadTitle, sweepCurves, tailCell, valueLabel } from "./said";

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const series = tree.seriesList.series;
const copy = (row: SeriesRow): SeriesRow => structuredClone(row);

/** A disk_read_io_uring Series of the fixture, with ops v1 derived beside runs v1 as the live tree has it. */
function withOps(row: SeriesRow, opsRate: number | null | undefined): SeriesRow {
	const out = copy(row);
	const pool: Record<string, unknown> = {
		runs: 4,
		metrics: { io_uring_read_latency: { runs: 4, count: 163840, overflow: 0, p50_ns: 21102592, p90_ns: 23199744, p95_ns: 23461888, p99_ns: 23461888, p99_9_ns: 24510464 } },
	};
	if (opsRate !== undefined) pool.bytes_per_second = opsRate === null ? { runs: 0, min: null, p50: null, max: null } : { runs: 4, min: opsRate, p50: opsRate, max: opsRate };
	(out.derivations as Record<string, unknown>).ops_v1 = { method: { name: "ops", version: 1 }, counted_runs: 4, failed_runs: 83, groups: 4, pool };
	return out;
}

describe("an ops v1 row's rate", () => {
	const disk = series.find((r) => r.benchmark === "disk_read_io_uring")!;
	const runsRate = (disk.derivations as any).runs_v1.percentiles.bytes_per_second.p50 as number;

	test("is ops v1's own pooled rate where ops v1 publishes one, so it pairs with ops v1's P99", () => {
		const op = opData("disk_read_io_uring", [withOps(disk, 12288046.936267715)], "us-east-2");
		const row = op.rows[0]!;
		expect(row.method).toBe("ops_v1");
		expect(row.rate).toBe(12288046.936267715);
		expect(row.rate).not.toBe(runsRate);
		expect(row.q?.[3]).toBe(23461888);
	});

	test("stays ops v1's (none) when ops v1 publishes a rate with no median, even where runs v1 has one", () => {
		const row = opData("disk_read_io_uring", [withOps(disk, null)], "us-east-2").rows[0]!;
		expect(row.rate).toBeNull();
	});

	test("falls back to runs v1's only where ops v1 publishes no bytes per second", () => {
		const row = opData("disk_read_io_uring", [withOps(disk, undefined)], "us-east-2").rows[0]!;
		expect(row.method).toBe("ops_v1");
		expect(row.rate).toBe(runsRate);
	});

	test("is ops v1's where runs v1 failed every Run (a saturation point the chart used to lose)", () => {
		const lost = withOps(disk, 12288046.936267715);
		delete (lost.derivations as Record<string, unknown>).runs_v1;
		const row = opData("disk_read_io_uring", [lost], "us-east-2").rows[0]!;
		expect(row.rate).toBe(12288046.936267715);
		expect(row.q?.[3]).toBe(23461888);
	});
});

describe("mutex says its times per critical section", () => {
	const op = opData("mutex", series, "us-east-2");
	const row = op.rows.find((r) => r.runs !== null)!;

	test("its table, its spread and its history", () => {
		expect(op.perCount?.of).toBe("critical section");
		expect(perLabel(op, row)).toBe("critical section");
		const cells = rowCells(op, row);
		expect("title" in cells.p50 && cells.p50.title).toContain("/ critical section");
		const spread = spreadTitle(op, "c6i.8xlarge", "P50", row.runs![1]!);
		expect(spread).toEndWith(" per critical section");
		expect(spread).not.toContain("per repetition");
		const history = historyTitle(op, row, "c6i.8xlarge", "19 Nov 2026, 16:18 UTC", row.runs![1]!);
		expect(history).toEndWith(" per critical section");
	});

	// Series daf180637ec1 (m5.large): 175,036 ns a repetition of 10,000 critical sections, 17.5 ns each.
	const m5 = op.rows.find((r) => r.id === "daf180637ec1")!;
	const nsTicks = (labels: string[]) => {
		expect(labels.length).toBeGreaterThan(1);
		for (const t of labels) expect(t).toMatch(/^\d+(\.\d+)? ns$/);
	};

	test("its spread chart plots and ticks per critical section (about 17.5 ns), never per repetition (about 175 µs)", () => {
		const plot = tailPlot(op, [m5]);
		expect(plot.spread).toBe(true);
		const p50 = plot.lines[0]!.points.find((p) => p.name === "P50")!;
		expect(p50.ns).toBe(m5.runs![1]!);
		expect(p50.v).toBeCloseTo(17.5, 1);
		const ticks = plot.axis!.ticks.map(tickDuration);
		nsTicks(ticks);
		expect(ticks).toEqual(["16 ns", "18 ns"]);
		expect(ticks.some((t) => t.includes("µs"))).toBe(false);
		// Every point within the axis's ticks' reach, its title still saying the table's figure.
		for (const p of plot.lines[0]!.points) expect(plot.axis!.at(p.v)).toBeGreaterThan(0);
		expect(spreadTitle(op, "m5.large", "P50", p50.ns)).toContain("17.5");
	});

	test("its history chart plots and ticks per critical section, each title the Run's own figure", () => {
		const points = [175081.79, 172900.12, 177300.5].map((ns, i) => ({ counted: true, started_at: `2026-12-0${i + 1}T00:00:00Z`, time_per_repetition_ns: ns }));
		const file = { derivations: { runs_v1: { newest_points: points } } };
		const plot = historyPlot(op, [{ row: m5, points: historyOf(op, m5, file) }]);
		const ticks = plot.bounds!.y.ticks.map(tickDuration);
		nsTicks(ticks);
		expect(ticks.some((t) => t.includes("µs"))).toBe(false);
		const first = plot.lines[0]!.points[0]!;
		expect(first.ns).toBe(175081.79);
		expect(first.v).toBeCloseTo(17.508, 3);
		expect(historyTitle(op, m5, "m5.large", "1 Dec 2026, 00:00 UTC", first.ns)).toContain("17.508179 ns (the data: 175081.79 ns) per critical section");
	});

	test("a showdown's spread of rows of several benchmarks plots each per what its own table says", () => {
		const sort = opData("sort", series, "us-east-2");
		const s = sort.rows.find((x) => x.runs !== null)!;
		const plot = tailPlot(op, [m5, s], (row) => (row === s ? sort : op));
		const v = (row: typeof m5) => plot.lines.find((l) => l.row === row)!.points.find((p) => p.name === "P50")!.v;
		expect(v(m5)).toBeCloseTo(m5.runs![1]! / 10_000, 6);
		expect(v(s)).toBe(s.runs![1]!);
	});

	test("while a loop with no parts says per repetition", () => {
		const sort = opData("sort", series, "us-east-2");
		const r = sort.rows.find((x) => x.runs !== null)!;
		expect(spreadTitle(sort, "x", "P50", r.runs![1]!)).toEndWith(` per ${sort.per ?? "repetition"}`);
	});
});

describe("the saturation chart's curves", () => {
	const disk = series.filter((r) => r.benchmark === "disk_read_io_uring");
	// Twelve groups: each fixture Series as its own machine type, with ops v1's rate and P99.
	const many = Array.from({ length: 12 }, (_, i) => {
		const row = withOps(disk[i % disk.length]!, 1e7 + i);
		row.id = `g${i}`;
		row.target.instance_type = `c9x${i}.large`;
		return row;
	});
	const op = opData("disk_read_io_uring", many, "us-east-2");

	test("draw at most eight, those holding a checked row first, and say how many were left out", () => {
		const late = op.rows.at(-1)!;
		const { curves, total } = sweepCurves(op, op.rows, [late.id]);
		expect(total).toBe(12);
		expect(curves).toHaveLength(MAX_CURVES);
		expect(curves.some((c) => c.points.some((p) => p.id === late.id))).toBe(true);
		expect(omittedNote(curves.length, total)).toBe("Showing 8 of 12 groups — filter above to narrow");
	});
});

describe("P99/P50 on a table of Series", () => {
	const disk = series.find((r) => r.benchmark === "disk_read_io_uring")!;

	test("is the timetable's ratio of the row's own P50 and P99, every digit in its title", () => {
		const op = opData("disk_read_io_uring", [withOps(disk, 12288046.936267715)], "us-east-2");
		const cells = rowCells(op, op.rows[0]!);
		expect(cells.tail).toEqual({ short: "×1.1", unit: "", title: "P99/P50 = 1.11" });
		expect(figureSortValue(op, op.rows[0]!, "tail")).toBeCloseTo(23461888 / 21102592, 12);
	});

	test("is a dash where runs v1 times a loop (no P99), saying the P99's reason, and sorts last", () => {
		const op = opData("mutex", series, "us-east-2");
		const row = op.rows.find((r) => r.method === "runs_v1")!;
		const cells = rowCells(op, row);
		expect(cells.tail).toEqual({ why: "Timed as a loop, so no per-operation tail is recorded" });
		expect(figureSortValue(op, row, "tail")).toBeNull();
		expect(figureSortValue(op, row, "p99")).toBeNull();
	});

	test("needs both percentiles finite and above zero: else the P99's reason, then the P50's", () => {
		const fig = { short: "1", unit: "ms", title: "t" };
		expect(tailCell({ q: [0, null, null, 5, null] }, fig, fig)).toEqual({ why: "no P99/P50" });
		expect(tailCell({ q: [1, null, null, 0, null] }, fig, fig)).toEqual({ why: "no P99/P50" });
		expect(tailCell({ q: [Number.NaN, null, null, 5, null] }, fig, fig)).toEqual({ why: "no P99/P50" });
		expect(tailCell({ q: [1, null, null, null, null] }, fig, { why: "too few" })).toEqual({ why: "too few" });
		expect(tailCell({ q: null }, { why: "none yet" }, fig)).toEqual({ why: "none yet" });
		expect(tailCell({ q: [2, null, null, 5, null] }, fig, fig)).toEqual({ short: "×2.5", unit: "", title: "P99/P50 = 2.50" });
	});

	test("two finite percentiles whose quotient overflows: a dash in the cell and in the sort, never ×Infinity", () => {
		const fig = { short: "1", unit: "ms", title: "t" };
		expect(tailCell({ q: [Number.MIN_VALUE, null, null, Number.MAX_VALUE, null] }, fig, fig)).toEqual({ why: "no P99/P50" });
		const op = opData("disk_read_io_uring", [withOps(disk, 12288046.936267715)], "us-east-2");
		const row = { ...op.rows[0]!, q: [Number.MIN_VALUE, null, null, Number.MAX_VALUE, null] as typeof op.rows[0]["q"] };
		expect(rowCells(op, row).tail).toEqual({ why: "no P99/P50" });
		expect(isMissing(figureSortValue(op, row, "tail"))).toBe(true);
	});
});

describe("an operation page's table sorts", () => {
	test("each figure column by what its cell shows: per critical section where the page says so, a dash null", () => {
		const op = opData("mutex", series, "us-east-2");
		const row = op.rows.find((r) => r.runs !== null && r.runs[1] !== null)!;
		expect(figureSortValue(op, row, "p50")).toBe(row.runs![1]! / op.perCount!.count);
		expect(figureSortValue(op, row, "runs")).toBe(runsSortValue(row.counted, row.failed));
		for (const key of ["p50", "p99", "tail", "rate", "cost"] as const) {
			const value = figureSortValue(op, row, key);
			expect(isMissing(value)).toBe(!isFig(rowCells(op, row)[key]));
		}
	});

	test("a unit cost among those of its unit only (a showdown's rows may be priced in different units)", () => {
		const op = opData("memory_read", series, "us-east-2");
		const row = { ...op.rows[0]!, cost: 0.5 };
		expect(figureSortValue(op, row, "cost")).toEqual(grouped("/GB/s·h", 0.5));
		expect(isMissing(figureSortValue({ ...op, cost: null }, row, "cost"))).toBe(true);
	});

	test("the best first: the fastest, the narrowest tail, the most throughput, the cheapest, the most Runs; words from A", () => {
		expect(FIGURE_FIRST).toEqual({ p50: "ascending", p99: "ascending", tail: "ascending", rate: "descending", cost: "ascending", runs: "descending" });
		expect(OP_FIRST.lead).toBe("ascending");
		expect(OP_FIRST.variant).toBe("ascending");
		expect(OP_FIRST.machine).toBe("ascending");
	});

	test("a sweep's steps by number, not as words", () => {
		const disk = series.filter((r) => r.benchmark === "disk_read_io_uring");
		const depths = [1, 64, 8, 16].map((qd, i) => {
			const row = withOps(disk[0]!, 1e7 + i);
			row.id = `qd${qd}`;
			row.params = { ...row.params, queue_depth: qd };
			return row;
		});
		const op = opData("disk_read_io_uring", depths, "us-east-2");
		if (op.kind !== "sweep") return;
		const sorted = sortRows(op.rows, { key: "lead", dir: "ascending" }, (row, key) => opSortValue(op, row, key, []));
		expect(sorted.map((r) => r.id)).toEqual(["qd1", "qd8", "qd16", "qd64"]);
	});

	test("its badges as words, no badges last", () => {
		const op = opData("mutex", series, "us-east-2");
		const row = op.rows[0]!;
		expect(opSortValue(op, row, "variant", [])).toBe(row.note ?? null);
		expect(opSortValue(op, row, "machine", [])).toBe(row.type);
	});
});

describe("multi-AZ support on operation pages", () => {
	const baseGet = series.find((r) => r.benchmark === "http_get" && r.target.instance_type === "c8i.2xlarge")!;
	const inAz = (id: string, az: string): SeriesRow => {
		const row = copy(baseGet);
		row.id = id;
		row.url = `https://api.ledgermath.com/v1/series/${id}.json`;
		row.target = { provider: "aws", instance_type: "c8i.2xlarge", availability_zone_id: az };
		return row;
	};

	test("exposes an AZ dim, pills, badges and legend differentiation when one Region has multiple AZs", () => {
		const rows = [inAz("g-az1", "use2-az1"), inAz("g-az2", "use2-az2"), inAz("g-az3", "use2-az3")];
		const op = opData("http_get", rows, "us-east-2");
		const azDim = op.dims.find((d) => d.key === "az");
		expect(azDim).toEqual({ key: "az", label: "AZ", values: ["use2-az1", "use2-az2", "use2-az3"] });
		expect(op.defaults.az).toBe("*");
		expect(valueLabel("az", "use2-az2")).toBe("use2-az2");
		expect(valueLabel("az", null)).toBe("unknown AZ");
		const badges = badgeDims(op, op.defaults);
		expect(badges).toContain("az");
		expect(op.rows.map((r) => rowBadges(op, r, badges))).toEqual([["use2-az1"], ["use2-az2"], ["use2-az3"]]);
		expect(differing(op, op.rows)).toContain("az");
		expect(op.rows.map((r) => seriesLabel(op, r, differing(op, op.rows)))).toEqual([
			"S3 Standard · c8i.2xlarge · use2-az1",
			"S3 Standard · c8i.2xlarge · use2-az2",
			"S3 Standard · c8i.2xlarge · use2-az3",
		]);
	});

	test("includes AZ in sweep group names when a sweep benchmark runs in multiple AZs of one Region", () => {
		const disk = series.find((r) => r.benchmark === "disk_read_io_uring")!;
		const mk = (id: string, az: string) => {
			const row = withOps(disk, 1e8);
			row.id = id;
			row.target = { provider: "aws", instance_type: "c8i.2xlarge", availability_zone_id: az };
			return row;
		};
		const op = opData("disk_read_io_uring", [mk("d1", "use2-az1"), mk("d2", "use2-az2")], "us-east-2");
		expect(op.dims.some((d) => d.key === "az")).toBe(true);
		expect(op.rows.map((r) => groupName(op, r, op.defaults))).toEqual(["use2-az1 · c8i.2xlarge", "use2-az2 · c8i.2xlarge"]);
	});

	test("omits the AZ dim when every Region has only one AZ", () => {
		const rows = [inAz("g-use2", "use2-az3"), inAz("g-euw1", "euw1-az1")];
		const op = opData("http_get", rows, "us-east-2");
		expect(op.dims.some((d) => d.key === "from")).toBe(true);
		expect(op.dims.some((d) => d.key === "az")).toBe(false);
	});
});

describe("a mixed 70/30 disk write row's histogram and history", () => {
	// A mixed Run emits read_latency and write_latency, never the page's io_uring_write_latency.
	const tallyFor = (p50: number) => ({ runs: 4, count: 1000, overflow: 0, p50_ns: p50, p90_ns: p50, p95_ns: p50, p99_ns: p50, p99_9_ns: p50, histogram: [[p50, 1000]] });
	const metrics = { read_latency: tallyFor(111000), write_latency: tallyFor(222000) };
	const mixed = (() => {
		const out = copy(series.find((r) => r.benchmark === "disk_read_io_uring")!);
		out.benchmark = "disk_write_io_uring";
		(out.params as Record<string, unknown>).workload = "mixed_70_30";
		(out.derivations as Record<string, unknown>).ops_v1 = { method: { name: "ops", version: 1 }, counted_runs: 4, failed_runs: 0, groups: 4, pool: { runs: 4, metrics } };
		return out;
	})();
	const file = { derivations: { ops_v1: { pool: { runs: 4, metrics }, newest_points: [{ counted: true, started_at: "2026-12-01T00:00:00Z", metrics }] } } };
	const op = opData("disk_write_io_uring", [mixed], "us-east-2");
	const row = op.rows[0]!;

	test("the row carries read_latency while the page's metric stays io_uring_write_latency", () => {
		expect(op.metric).toBe("io_uring_write_latency");
		expect(row.method).toBe("ops_v1");
		expect(row.metric).toBe("read_latency");
		expect(metricOf(op, row)).toBe("read_latency");
		expect(row.q?.[0]).toBe(111000);
	});

	test("the histogram draws read_latency's tally", () => {
		expect(tallyOf(op, row, file)?.p50_ns).toBe(111000);
	});

	test("the history draws each Run's read_latency P50", () => {
		expect(historyOf(op, row, file).map((p) => p.v)).toEqual([111000]);
	});

	test("a row with no metric of its own falls back to the page's", () => {
		expect(metricOf(op, { metric: null })).toBe("io_uring_write_latency");
	});
});

describe("a loop's repetition, from each Series' own params", () => {
	const memory = series.find((r) => r.benchmark === "memory_read")!;
	const sized = (size: number, i: number): SeriesRow => {
		const out = copy(memory);
		out.id = `${out.id.slice(0, -1)}${i}`;
		out.params = { ...out.params, size_bytes: size };
		return out;
	};

	test("a 16 GiB pass is never said as a 1 GiB pass", () => {
		const op = opData("memory_read", [sized(1073741824, 1), sized(17179869184, 2)], "us-east-2");
		const big = op.rows.find((r) => r.p.size_bytes === 17179869184)!;
		const small = op.rows.find((r) => r.p.size_bytes === 1073741824)!;
		expect(perLabel(op, big)).toBe("16 GiB pass");
		expect(perLabel(op, small)).toBe("1 GiB pass");
		const p50 = rowCells(op, big).p50;
		expect(isFig(p50) && p50.title).toContain("/ 16 GiB pass");
		expect(spreadTitle(op, "x", "P50", big.runs![1]!, big)).toEndWith(" per 16 GiB pass");
		// Two sizes on one page: the page's own word is the size-free one.
		expect(op.per).toBe("pass");
		expect(spreadSubtitle(op, [big, small])).toBe("time per pass across counted Runs");
		expect(spreadSubtitle(op, [big])).toBe("time per 16 GiB pass across counted Runs");
	});

	test("a timed net_throughput Series is timed per byte, never per sample", () => {
		const timed = copy(memory);
		timed.benchmark = "net_throughput";
		timed.params = { scope: "same_az", streams: 4, duration_ms: 5000 };
		const op = opData("net_throughput", [timed], "us-east-2");
		const row = op.rows[0]!;
		expect(op.per).toBe("byte");
		expect(perLabel(op, row)).toBe("byte");
		const p50 = rowCells(op, row).p50;
		expect(isFig(p50) && p50.title).toContain("/ byte");
		expect(isFig(p50) && p50.title).not.toContain("sample");
	});

	test("the pages' titles name no one size, and the EC2 probe says what it reads", () => {
		expect(opData("sort", series, "us-east-2").title).toBe("Sort");
		expect(opData("hash", series, "us-east-2").title).toBe("Hash");
		expect(opData("ec2_launch_probe", [], "us-east-2").title).toBe("EC2 Spot price API");
	});
});
