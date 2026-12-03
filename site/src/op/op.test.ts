import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { opData } from "../data/ops";
import { readTree, type SeriesRow } from "../data/tree";
import { historyTitle, MAX_CURVES, omittedNote, perLabel, rowCells, spreadTitle, sweepCurves } from "./said";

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
