import { describe, expect, test } from "bun:test";
import { opData } from "../data/ops";
import type { SeriesRow } from "../data/tree";
import { rate, said } from "../home/format";
import { sweepFilter } from "../compare/said";
import { time } from "./said";
import {
	buildSaturationModel,
	formatIops,
	formatSlopeUs,
	readoutAt,
	SATURATION_HEADING,
	saturationHeading,
	saturationKnownTexts,
	saturationKnownTitles,
	sweepShortLabel,
} from "./saturation";

const BLOCK_4K = 4096;

/** Builds a synthetic ops_v1 SeriesRow matching the Series list shape. */
function makeSeries(opts: {
	id: string;
	benchmark: string;
	type: string;
	service?: string | null;
	params: Record<string, string | number | boolean>;
	metric: string;
	rate: number;
	p50: number;
	p99: number;
	p999?: number | null;
}): SeriesRow {
	return {
		id: opts.id,
		url: `https://api.ledgermath.com/v1/series/${opts.id}.json`,
		benchmark: opts.benchmark,
		build: "static",
		service: opts.service ?? null,
		params: opts.params,
		target: { provider: "aws", instance_type: opts.type, availability_zone_id: "use2-az3" },
		newest_run_started_at: "2026-12-08T12:00:00Z",
		derivations: {
			ops_v1: {
				method: { name: "ops", version: 1 },
				counted_runs: 6,
				failed_runs: 0,
				groups: 6,
				pool: {
					runs: 6,
					bytes_per_second: { runs: 6, min: opts.rate, p50: opts.rate, max: opts.rate },
					metrics: {
						[opts.metric]: {
							runs: 6,
							count: 100000,
							overflow: 0,
							p50_ns: opts.p50,
							p90_ns: Math.round((opts.p50 + opts.p99) / 2),
							p95_ns: Math.round((opts.p50 + opts.p99 * 3) / 4),
							p99_ns: opts.p99,
							p99_9_ns: opts.p999 ?? Math.round(opts.p99 * 1.25),
						},
					},
				},
			},
		},
	} as unknown as SeriesRow;
}

/** Realistic 5-disk m6id.2xlarge disk_read_io_uring dataset (4 KiB random reads, O_DIRECT). */
function m6idDataset(): SeriesRow[] {
	const diskSweep = (
		disk: string,
		points: readonly [qd: number, iops: number, p50Ns: number, p99Ns: number, p999Ns: number][],
	): SeriesRow[] =>
		points.map(([qd, iops, p50, p99, p999]) =>
			makeSeries({
				id: `m6id-${disk}-qd${qd}`,
				benchmark: "disk_read_io_uring",
				type: "m6id.2xlarge",
				params: { access: "random", disk, queue_depth: qd, request_bytes: BLOCK_4K },
				metric: "io_uring_read_latency",
				rate: iops * BLOCK_4K,
				p50,
				p99,
				p999,
			}),
		);

	return [
		...diskSweep("gp3_16k", [
			[1, 1_747, 572_000, 980_000, 1_450_000],
			[4, 6_850, 584_000, 1_050_000, 1_600_000],
			[16, 15_960, 1_002_000, 1_720_000, 2_450_000],
			[64, 16_010, 3_997_000, 5_250_000, 6_800_000],
			[256, 15_995, 16_005_000, 19_200_000, 23_100_000],
		]),
		...diskSweep("io2_16k", [
			[1, 2_850, 350_000, 600_000, 900_000],
			[4, 10_900, 366_000, 690_000, 1_050_000],
			[16, 15_950, 1_003_000, 1_650_000, 2_300_000],
			[64, 16_000, 4_000_000, 5_100_000, 6_400_000],
			[256, 15_990, 16_010_000, 18_900_000, 22_500_000],
		]),
		...diskSweep("io2_32k", [
			[1, 3_030, 330_000, 560_000, 820_000],
			[4, 11_800, 338_000, 620_000, 950_000],
			[16, 31_900, 501_000, 980_000, 1_450_000],
			[64, 32_020, 1_999_000, 2_850_000, 3_900_000],
			[256, 32_000, 8_000_000, 10_200_000, 13_500_000],
		]),
		...diskSweep("instance_store", [
			[1, 12_820, 78_000, 125_000, 190_000],
			[4, 50_000, 80_000, 140_000, 210_000],
			[16, 132_500, 120_000, 240_000, 380_000],
			[64, 134_200, 476_000, 780_000, 1_150_000],
			[256, 134_100, 1_908_000, 2_650_000, 3_400_000],
		]),
		...diskSweep("root_volume", [[64, 3_000, 21_330_000, 23_500_000, 25_100_000]]),
	];
}

describe("m6id.2xlarge 5-disk saturation sweep", () => {
	const op = opData("disk_read_io_uring", m6idDataset(), "us-east-2");
	const filter = sweepFilter(op);
	const model = buildSaturationModel(op, op.rows, filter, op.checked);
	const curveFor = (diskLabel: string) => model.curves.find((c) => c.label.startsWith(diskLabel))!;

	test("detects queue depth model, shared request size, and shared wall at QD 16 across all 4 swept disks", () => {
		expect(model.sweep).toBe("queue_depth");
		expect(model.isQueueDepth).toBe(true);
		expect(model.requestBytes).toBe(4096);
		expect(model.sweepValues).toEqual([1, 4, 16, 64, 256]);
		expect(model.hasQueueModel).toBe(true);
		expect(model.curves).toHaveLength(5);
		expect(model.total).toBe(5);
		expect(model.sharedWallSweep).toBe(16);
		expect(model.defaultSweep).toBe(16);

		for (const label of ["gp3 16k", "io2 16k", "io2 32k", "instance store"]) {
			const c = curveFor(label);
			expect(c.singlePoint).toBe(false);
			expect(c.wallSweep).toBe(16);
			expect(c.points.map((p) => p.sweep)).toEqual([1, 4, 16, 64, 256]);
		}
	});

	test("marks the second 16k curve dashed when ceilings overlap within 2%, leaving io2_32k and instance_store solid", () => {
		const gp3 = curveFor("gp3 16k");
		const io2_16k = curveFor("io2 16k");
		const io2_32k = curveFor("io2 32k");
		const nvme = curveFor("instance store");
		const root = curveFor("root volume");

		// opData sorts dims alphabetically: gp3_16k < instance_store < io2_16k < io2_32k < root_volume.
		expect(gp3.colorIndex).toBeLessThan(io2_16k.colorIndex);
		expect(gp3.dashed).toBe(false);
		expect(io2_16k.dashed).toBe(true);
		expect(io2_32k.dashed).toBe(false);
		expect(nvme.dashed).toBe(false);
		expect(root.dashed).toBe(false);
	});

	test("handles single-point root_volume: no wall, no idleP50, slope ~333.3 µs, never estimated", () => {
		const root = curveFor("root volume");
		expect(root.singlePoint).toBe(true);
		expect(root.wallSweep).toBeNull();
		expect(root.idleP50).toBeNull();
		expect(root.ceilingIops).toBeCloseTo(3_000, 6);
		expect(root.slopeUsPerIo).toBeCloseTo(1e6 / 3_000, 4);
		expect(formatSlopeUs(root.slopeUsPerIo!)).toBe("+333 µs");

		// At defaultSweep (QD 16), root_volume was not run and is not estimated even when allowEstimate is true.
		for (const allowEstimate of [false, true]) {
			const row = readoutAt(model, 16, allowEstimate).find((r) => r.curve === root)!;
			expect(row.point).toBeNull();
			expect(row.estimated).toBe(false);
			expect(row.rate).toBeNull();
			expect(row.p50).toBeNull();
			expect(row.p99).toBeNull();
			expect(row.serviceNs).toBeNull();
			expect(row.waitNs).toBeNull();
			expect(row.waitPct).toBeNull();
			expect(row.stateText).toBe("not run at QD 16");
		}

		// At QD 64, root_volume has its exact single point.
		const at64 = readoutAt(model, 64, false).find((r) => r.curve === root)!;
		expect(at64.point).not.toBeNull();
		expect(at64.estimated).toBe(false);
		expect(at64.iops).toBeCloseTo(3_000, 6);
		expect(at64.serviceNs).toBeNull();
		expect(at64.waitNs).toBeNull();
		expect(at64.waitPct).toBeNull();
		expect(at64.stateText).toBe("single point");
	});

	test("computes Little's Law slopes and QD=64 service-vs-waiting breakdown", () => {
		const nvme = curveFor("instance store");
		const io2_32k = curveFor("io2 32k");
		const io2_16k = curveFor("io2 16k");
		const gp3 = curveFor("gp3 16k");
		const root = curveFor("root volume");

		expect(nvme.slopeUsPerIo).toBeCloseTo(7.45, 2);
		expect(io2_32k.slopeUsPerIo).toBeCloseTo(31.23, 2);
		expect(io2_16k.slopeUsPerIo).toBeCloseTo(62.5, 2);
		expect(gp3.slopeUsPerIo).toBeCloseTo(62.46, 2);
		expect(root.slopeUsPerIo).toBeCloseTo(333.33, 2);

		expect(formatSlopeUs(nvme.slopeUsPerIo!)).toBe("+7.5 µs");
		expect(formatSlopeUs(io2_32k.slopeUsPerIo!)).toBe("+31.2 µs");
		expect(formatSlopeUs(io2_16k.slopeUsPerIo!)).toBe("+62.5 µs");
		expect(formatSlopeUs(gp3.slopeUsPerIo!)).toBe("+62.5 µs");
		expect(formatSlopeUs(root.slopeUsPerIo!)).toBe("+333 µs");

		const rows64 = readoutAt(model, 64, false);
		for (const label of ["gp3 16k", "io2 16k", "io2 32k", "instance store"]) {
			const row = rows64.find((r) => r.curve.label.startsWith(label))!;
			expect(row.point).not.toBeNull();
			expect(row.estimated).toBe(false);
			expect(row.stateText).toBe("queueing");
			expect(row.serviceNs).toBe(row.curve.idleP50);
			expect(row.waitNs).toBe(row.p50! - row.curve.idleP50!);
			expect(row.waitPct).toBeGreaterThanOrEqual(83);
			expect(row.waitPct).toBeLessThanOrEqual(91);
		}

		// Below the wall (QD 4): reports "% of ceiling".
		const gp3At4 = readoutAt(model, 4, false).find((r) => r.curve === gp3)!;
		expect(gp3At4.stateText).toBe("43% of ceiling");

		// At the wall (QD 16): reports "at the wall".
		const gp3At16 = readoutAt(model, 16, false).find((r) => r.curve === gp3)!;
		expect(gp3At16.stateText).toBe("at the wall");
	});

	test("estimates intermediate queue depths via Little's Law only when allowEstimate is true", () => {
		const noEst = readoutAt(model, 128, false);
		for (const r of noEst) {
			expect(r.point).toBeNull();
			expect(r.estimated).toBe(false);
			expect(r.p50).toBeNull();
			expect(r.stateText).toBe("not run at QD 128");
		}

		const est = readoutAt(model, 128, true);
		const io2_16k = est.find((r) => r.curve.label.startsWith("io2 16k"))!;
		expect(io2_16k.point).toBeNull();
		expect(io2_16k.estimated).toBe(true);
		// Little's Law: max(350_000, (128 / 16_000) * 1e9) = 8_000_000 ns (8 ms).
		expect(io2_16k.p50).toBeCloseTo(8_000_000, 1);
		expect(io2_16k.iops).toBeCloseTo(16_000, 1);
		expect(io2_16k.p99).toBeNull();
		expect(io2_16k.p999).toBeNull();
		expect(io2_16k.serviceNs).toBe(350_000);
		expect(io2_16k.waitNs).toBeCloseTo(7_650_000, 1);
		expect(io2_16k.waitPct).toBe(96);

		// root_volume is still never estimated.
		const root = est.find((r) => r.curve.label.startsWith("root volume"))!;
		expect(root.estimated).toBe(false);
		expect(root.p50).toBeNull();
		expect(root.stateText).toBe("not run at QD 128");
	});

	test("saturationKnownTexts and saturationKnownTitles cover every default-sweep SSR string", () => {
		const known = new Set(saturationKnownTexts(model, op));
		const titles = new Set(saturationKnownTitles(model, op));

		expect(known.has(SATURATION_HEADING)).toBe(true);
		expect(known.has(saturationHeading("queue_depth"))).toBe(true);
		expect(known.has("Saturation: throughput against P99")).toBe(true);
		expect(known.has("4 KiB")).toBe(true);
		expect(known.has("QD 16")).toBe(true);
		expect(known.has("At QD 16")).toBe(true);
		expect(known.has("saturated (QD 16+)")).toBe(true);
		expect(known.has("not run at QD 16")).toBe(true);

		for (const v of model.sweepValues) {
			expect(known.has(String(v))).toBe(true);
			expect(known.has(`QD ${v}`)).toBe(true);
		}

		for (const c of model.curves) {
			expect(known.has(c.label)).toBe(true);
			expect(known.has(formatIops(c.ceilingIops!))).toBe(true);
			expect(known.has(`${formatIops(c.ceilingIops!)} IOPS`)).toBe(true);
			expect(known.has(formatSlopeUs(c.slopeUsPerIo!))).toBe(true);
			expect(known.has(said(rate(c.ceilingRate)))).toBe(true);
		}

		for (const row of readoutAt(model, model.defaultSweep, false)) {
			expect(known.has(row.stateText)).toBe(true);
			if (row.rate !== null) expect(known.has(said(rate(row.rate)))).toBe(true);
			if (row.p50 !== null) expect(known.has(said(time(op, row.p50)))).toBe(true);
			if (row.p99 !== null) expect(known.has(said(time(op, row.p99)))).toBe(true);
			if (row.waitPct !== null) {
				expect(known.has(`${row.waitPct}%`)).toBe(true);
				expect(known.has(`${row.waitPct}% waiting`)).toBe(true);
			}
		}

		expect(titles.size).toBeGreaterThan(10);
	});
});

describe("non-queue-depth sweep (s3_throughput across concurrency)", () => {
	const s3Rows = [
		// S3 Standard: still climbing all the way to 256 conns (no wall).
		...[
			[1, 120_000_000, 138_000_000, 210_000_000],
			[4, 470_000_000, 142_000_000, 230_000_000],
			[16, 1_850_000_000, 148_000_000, 260_000_000],
			[64, 6_400_000_000, 165_000_000, 320_000_000],
			[256, 12_800_000_000, 330_000_000, 680_000_000],
		].map(([c, bps, p50, p99]) =>
			makeSeries({
				id: `s3-std-c${c}`,
				benchmark: "s3_throughput",
				service: "s3_fixtures",
				type: "c8gn.24xlarge",
				params: { auth: "sigv4", concurrency: c!, object_bytes: 16_777_216 },
				metric: "get_latency",
				rate: bps!,
				p50: p50!,
				p99: p99!,
			}),
		),
		// S3 Express: also climbing sharply at 256 conns (no wall).
		...[
			[1, 210_000_000, 80_000_000, 120_000_000],
			[4, 820_000_000, 82_000_000, 130_000_000],
			[16, 3_100_000_000, 86_000_000, 150_000_000],
			[64, 11_200_000_000, 95_000_000, 180_000_000],
			[256, 22_000_000_000, 195_000_000, 410_000_000],
		].map(([c, bps, p50, p99]) =>
			makeSeries({
				id: `s3-exp-c${c}`,
				benchmark: "s3_throughput",
				service: "s3_express",
				type: "c8gn.24xlarge",
				params: { auth: "s3express", concurrency: c!, object_bytes: 16_777_216 },
				metric: "get_latency",
				rate: bps!,
				p50: p50!,
				p99: p99!,
			}),
		),
	];

	const op = opData("s3_throughput", s3Rows, "us-east-2");
	const filter = sweepFilter(op);
	const model = buildSaturationModel(op, op.rows, filter, ["s3-std-c64"]);

	test("disables queue depth model while building valid curves, defaultSweep, and readoutAt", () => {
		expect(model.sweep).toBe("concurrency");
		expect(model.isQueueDepth).toBe(false);
		expect(model.requestBytes).toBeNull();
		expect(model.hasQueueModel).toBe(false);
		expect(model.sharedWallSweep).toBeNull();
		expect(model.defaultSweep).toBe(64); // falls back to checked point's sweep
		expect(model.curves).toHaveLength(2);
		for (const c of model.curves) {
			expect(c.wallSweep).toBeNull();
			expect(c.ceilingIops).toBeNull();
			expect(c.slopeUsPerIo).toBeNull();
			expect(c.dashed).toBe(false);
		}

		const rows = readoutAt(model, 64, true);
		expect(rows).toHaveLength(2);
		for (const r of rows) {
			expect(r.point).not.toBeNull();
			expect(r.iops).toBeNull();
			expect(r.estimated).toBe(false);
			expect(r.stateText).toMatch(/% of ceiling$/);
		}

		// Missing concurrency step is never estimated on a non-queue-depth sweep.
		const at32 = readoutAt(model, 32, true);
		for (const r of at32) {
			expect(r.estimated).toBe(false);
			expect(r.stateText).toBe("not run at 32 conns");
		}

		const known = new Set(saturationKnownTexts(model, op));
		expect(known.has(saturationHeading("concurrency"))).toBe(true);
		expect(known.has("64 conns")).toBe(true);
		expect(known.has("At 64 conns")).toBe(true);
	});
});

describe("edge cases and formatting helpers", () => {
	test("formatIops matches compact conventions", () => {
		expect(formatIops(134_200)).toBe("134k");
		expect(formatIops(32_000)).toBe("32.0k");
		expect(formatIops(16_000)).toBe("16.0k");
		expect(formatIops(3_000)).toBe("3.0k");
		expect(formatIops(2_999.4)).toBe("3.0k");
		expect(formatIops(1_747)).toBe("1,747");
		expect(formatIops(1_250_000)).toBe("1.25M");
	});

	test("formatSlopeUs formats sub-µs, µs, and ms slopes cleanly", () => {
		expect(formatSlopeUs(0.85)).toBe("+850 ns");
		expect(formatSlopeUs(7.4515)).toBe("+7.5 µs");
		expect(formatSlopeUs(31.23)).toBe("+31.2 µs");
		expect(formatSlopeUs(62.5)).toBe("+62.5 µs");
		expect(formatSlopeUs(333.333)).toBe("+333 µs");
		expect(formatSlopeUs(1250)).toBe("+1.25 ms");
	});

	test("sweepShortLabel and saturationHeading", () => {
		expect(sweepShortLabel("queue_depth", 16)).toBe("QD 16");
		expect(sweepShortLabel("concurrency", 1)).toBe("1 conn");
		expect(sweepShortLabel("concurrency", 64)).toBe("64 conns");
		expect(sweepShortLabel("threads", 8)).toBe("8");
		expect(saturationHeading("queue_depth")).toBe("Saturation: throughput and latency across queue depth");
		expect(saturationHeading("concurrency")).toBe("Saturation: throughput and latency across connections");
	});

	test("sharedWallSweep is null when any multi-point curve has no wall (e.g. still climbing)", () => {
		const mixedRows: SeriesRow[] = [
			// Curve 1 flattens at 64 conns
			...[
				[1, 100e6, 50e6, 80e6],
				[64, 1_000e6, 70e6, 120e6],
				[256, 1_000e6, 250e6, 400e6],
			].map(([c, bps, p50, p99]) => makeSeries({ id: `flat-${c}`, benchmark: "s3_throughput", service: "s3_fixtures", type: "c8i.2xlarge", params: { auth: "sigv4", concurrency: c!, object_bytes: 16_777_216 }, metric: "get_latency", rate: bps!, p50: p50!, p99: p99! })),
			// Curve 2 keeps climbing steeply from 64 to 256 conns
			...[
				[1, 200e6, 50e6, 80e6],
				[64, 6_280e6, 75e6, 140e6],
				[256, 24_350e6, 190e6, 390e6],
			].map(([c, bps, p50, p99]) => makeSeries({ id: `climb-${c}`, benchmark: "s3_throughput", service: "s3_fixtures", type: "c8gn.24xlarge", params: { auth: "sigv4", concurrency: c!, object_bytes: 16_777_216 }, metric: "get_latency", rate: bps!, p50: p50!, p99: p99! })),
		];
		const op = opData("s3_throughput", mixedRows, "us-east-2");
		const m = buildSaturationModel(op, op.rows, sweepFilter(op), []);
		expect(m.curves.map((c) => c.wallSweep).sort((a, b) => (a ?? -1) - (b ?? -1))).toEqual([null, 64]);
		expect(m.sharedWallSweep).toBeNull();
	});

	test("clamps serviceNs to measured P50 when a higher QD is slightly faster than QD 1", () => {
		const rows: SeriesRow[] = [
			makeSeries({ id: "nv1", benchmark: "disk_read_io_uring", service: null, type: "i7i.4xlarge", params: { disk: "instance_store", access: "random", request_bytes: 4096, queue_depth: 1 }, metric: "io_uring_read_latency", rate: 50e6, p50: 79_360, p99: 110_000 }),
			makeSeries({ id: "nv4", benchmark: "disk_read_io_uring", service: null, type: "i7i.4xlarge", params: { disk: "instance_store", access: "random", request_bytes: 4096, queue_depth: 4 }, metric: "io_uring_read_latency", rate: 200e6, p50: 77_312, p99: 105_000 }),
		];
		const op = opData("disk_read_io_uring", rows, "us-east-2");
		const m = buildSaturationModel(op, op.rows, sweepFilter(op), []);
		const at4 = readoutAt(m, 4)[0]!;
		expect(at4.serviceNs).toBe(77_312);
		expect(at4.waitNs).toBe(0);
		expect(at4.waitPct).toBe(0);
	});

	test("mixed request_bytes across plotted curves disables shared IOPS and queue model", () => {
		const mixed = [
			makeSeries({
				id: "d-4k-1",
				benchmark: "disk_read_io_uring",
				type: "m6id.2xlarge",
				params: { access: "random", disk: "gp3_16k", queue_depth: 1, request_bytes: 4096 },
				metric: "io_uring_read_latency",
				rate: 10_000_000,
				p50: 400_000,
				p99: 800_000,
			}),
			makeSeries({
				id: "d-4k-16",
				benchmark: "disk_read_io_uring",
				type: "m6id.2xlarge",
				params: { access: "random", disk: "gp3_16k", queue_depth: 16, request_bytes: 4096 },
				metric: "io_uring_read_latency",
				rate: 65_000_000,
				p50: 1_000_000,
				p99: 1_800_000,
			}),
			makeSeries({
				id: "d-32k-1",
				benchmark: "disk_read_io_uring",
				type: "m6id.2xlarge",
				params: { access: "sequential", disk: "gp3_16k", queue_depth: 1, request_bytes: 32768 },
				metric: "io_uring_read_latency",
				rate: 80_000_000,
				p50: 400_000,
				p99: 800_000,
			}),
			makeSeries({
				id: "d-32k-16",
				benchmark: "disk_read_io_uring",
				type: "m6id.2xlarge",
				params: { access: "sequential", disk: "gp3_16k", queue_depth: 16, request_bytes: 32768 },
				metric: "io_uring_read_latency",
				rate: 250_000_000,
				p50: 2_000_000,
				p99: 3_500_000,
			}),
		];
		const op = opData("disk_read_io_uring", mixed, "us-east-2");
		const model = buildSaturationModel(op, op.rows, sweepFilter(op), []);
		expect(model.requestBytes).toBeNull();
		expect(model.hasQueueModel).toBe(false);
		for (const c of model.curves) {
			expect(c.ceilingIops).toBeNull();
			expect(c.slopeUsPerIo).toBeNull();
		}
	});
});
