import { describe, expect, test } from "bun:test";
import { MATRIX_MACHINE, MATRIX_MACHINES, MATRICES, pickMatrixMachine, regionMatrices } from "../data/regions";
import { AWS_REGIONS, cellOf, s3FixturesService, type TimetableCell } from "../data/timetable";
import type { SeriesRow } from "../data/tree";
import { azNote, azRows, caption, cellShown, cellTitle, collecting, etaSaid, matrixKey, MEASURES, type Pct } from "./said";
import { cellColours, contrast, COOL, css, ramp, speedScale, TEXT, toSrgb, WARM } from "./scale";
import { asymmetry, diagonal, givenReceived, logDomain, logScale, logTicks, nearest, pairAt, pairs, penalty, placeLabels, placeNames, ratioSaid, tier, times } from "./stats";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Cadence, matrixCadence, type ScheduleFile } from "../data/cadence";
import type { Cells } from "../data/timetable";
import { type Shown, shownIn } from "../data/windows";

const AZ: Record<string, string> = {
	"us-east-2": "use2-az1",
	"us-east-1": "use1-az1",
	"us-west-2": "usw2-az2",
	"eu-west-1": "euw1-az1",
	"eu-central-1": "euc1-az2",
	"ap-northeast-1": "apne1-az4",
	"ap-southeast-1": "apse1-az2",
};

let n = 0;
function series(benchmark: string, params: SeriesRow["params"], derivations: Record<string, unknown>, opts: { service?: string | null; type?: string; region?: string } = {}): SeriesRow {
	const id = `s${(n++).toString().padStart(11, "0")}`;
	return {
		id,
		url: `https://api.ledgermath.com/v1/series/${id}.json`,
		benchmark,
		params,
		build: "static",
		target: { provider: "aws", instance_type: opts.type ?? "c8i.2xlarge", availability_zone_id: AZ[opts.region ?? "us-east-2"] },
		service: opts.service ?? null,
		runs: 3,
		newest_run_started_at: "2026-12-02T00:00:00Z",
		derivations: { runs_v1: { counted_runs: 3, failed_runs: 0, groups: 1, percentiles: { time_per_repetition_ns: { count: 3, p5: 1, p50: 2, p95: 3 }, bytes_per_second: { count: 3, p5: 1e8, p50: 2e8, p95: 3e8 } } }, ...derivations },
	} as SeriesRow;
}

const tally = (p50: number, p99: number | null, p999: number | null) => ({ count: 2000, p50_ns: p50, p99_ns: p99, p99_9_ns: p999 });
const def = (key: string) => MATRICES.find((m) => m.key === key)!.def;

describe("cells carry P99.9 and ops v1's own rate", () => {
	test("ops v1: P99.9 from p99_9_ns, and the pooled bytes per second over runs v1's", () => {
		const row = series("s3_throughput", {}, { ops_v1: { counted_runs: 3, failed_runs: 0, pool: { metrics: { get_latency: tally(10, 20, 30) }, bytes_per_second: { runs: 3, p50: 5e9 } } } });
		const c = cellOf(def("s3-throughput-16"), row);
		expect([c.p50, c.p99, c.p99_9, c.rate]).toEqual([10, 20, 30, 5e9]);
	});

	test("ops v1 without a pooled rate: runs v1's median rate", () => {
		const row = series("s3_throughput", {}, { ops_v1: { counted_runs: 3, failed_runs: 0, pool: { metrics: { get_latency: tally(10, 20, null) } } } });
		const c = cellOf(def("s3-throughput-16"), row);
		expect([c.p99_9, c.rate]).toEqual([null, 2e8]);
	});

	test("requests v1: P99.9 from the total's p99.9", () => {
		const row = series("http_get", {}, { requests_v1: { counted_runs: 3, failed_runs: 0, pool: { phases: { total: { count: 2000, p50: 4e6, p99: 5e6, "p99.9": 6e6 } } } } });
		const c = cellOf(def("s3-get-reused"), row);
		expect([c.method, c.p50, c.p99, c.p99_9]).toEqual(["requests_v1", 4e6, 5e6, 6e6]);
	});
});

describe("the /regions matrices", () => {
	test("five measures, every matrix a choice of the controls can reach", () => {
		expect(MEASURES.map((m) => m.pill)).toEqual(["S3 Throughput", "S3 Repeated-key GET", "S3 Aged Read-once GET", "TCP RTT", "TLS 1.3 Handshake"]);
		const reached = new Set(MEASURES.flatMap((m) => ([16, 64] as const).flatMap((conns) => (["reused", "new"] as const).map((c) => matrixKey(m.id, conns, c)))));
		expect([...reached].sort()).toEqual(MATRICES.map((m) => m.key).sort());
	});

	test("TLS 1.3 and TCP from one net_region_mesh Series: each its own metric", () => {
		const mesh = series("net_region_mesh", { target_region: "eu-west-1" }, { ops_v1: { counted_runs: 2, failed_runs: 0, pool: { metrics: { tcp_rtt: tally(70e6, 72e6, null), tls_rtt: tally(75e6, 80e6, null) } } } });
		const data = regionMatrices([mesh]);
		const at = AWS_REGIONS.indexOf("eu-west-1");
		const tcp = data.matrices.find((m) => m.key === "tcp-rtt")!.cells[0]![at] as TimetableCell;
		const tls = data.matrices.find((m) => m.key === "tls-rtt")!.cells[0]![at] as TimetableCell;
		expect(tcp.id).toBe(tls.id);
		expect([tcp.p50, tls.p50]).toEqual([70e6, 75e6]);
	});

	test("a P99.9 the Method gives is shown, its title every digit of it", () => {
		const mesh = series("net_region_mesh", { target_region: "eu-west-1" }, { ops_v1: { counted_runs: 2, failed_runs: 0, pool: { metrics: { tcp_rtt: tally(70e6, 72e6, 74e6), tls_rtt: tally(75e6, 80e6, 91.5e6) } } } });
		const m = regionMatrices([mesh]).matrices.find((x) => x.key === "tls-rtt")!;
		const c = m.cells[0]![AWS_REGIONS.indexOf("eu-west-1")] as TimetableCell;
		expect(c.p99_9).toBe(91.5e6);
		expect(cellShown("tls", m.row, c, "p99_9")).not.toBeNull();
		expect(cellTitle("tls", m.row, "us-east-2", "eu-west-1", c, "p99_9")).toBe("us-east-2 → eu-west-1: 91.5 ms (the data: 91500000 ns)");
	});

	test("a P99.9 the Method does not give yet is a dash, and its title says why", () => {
		const mesh = series("net_region_mesh", { target_region: "eu-west-1" }, { ops_v1: { counted_runs: 2, failed_runs: 0, pool: { metrics: { tcp_rtt: tally(70e6, 72e6, null), tls_rtt: tally(75e6, 80e6, null) } } } });
		const m = regionMatrices([mesh]).matrices.find((x) => x.key === "tls-rtt")!;
		const c = m.cells[0]![AWS_REGIONS.indexOf("eu-west-1")] as TimetableCell;
		expect(cellShown("tls", m.row, c, "p99_9")).toBeNull();
		expect(cellTitle("tls", m.row, "us-east-2", "eu-west-1", c, "p99_9")).toBe("us-east-2 → eu-west-1: no P99.9 yet: too few operations for it so far");
		expect(cellTitle("tls", m.row, "us-east-2", "eu-west-1", c, "p99")).toBe("us-east-2 → eu-west-1: 80 ms (the data: 80000000 ns)");
		expect(caption("tls", m.row, "p99_9")).toBe("TLS 1.3 handshake · P99.9");
	});

	test("aged read-once GETs: the aged Series and no other, and a dash that says why until a Run counts", () => {
		const params = { auth: "sigv4", connection: "reused", object_bytes: 4096, key: "http_get/v1/aged/4096", key_pool_size: 51, aged_days: 2 };
		const aged = series("http_get", params, { requests_v1: { counted_runs: 1, failed_runs: 0, pool: { phases: { total: null } } } }, { service: "s3_fixtures" });
		const warm = series("http_get", { auth: "sigv4", connection: "reused", object_bytes: 4096, key: "http_get/v1/4096", gap_mean_ms: 100 }, {}, { service: "s3_fixtures" });
		const data = regionMatrices([aged, warm]);
		const m = data.matrices.find((x) => x.key === "s3-get-aged-reused")!;
		const c = m.cells[0]![0] as TimetableCell;
		expect(c.id).toBe(aged.id);
		expect(cellTitle("aged", m.row, "us-east-2", "us-east-2", c, "p50")).toBe("us-east-2 → us-east-2: no counted Run gave a request yet: aged Runs count once objects seeded two days earlier exist");
		expect((data.matrices.find((x) => x.key === "s3-get-reused")!.cells[0]![0] as TimetableCell).id).toBe(warm.id);
		const none = m.cells[1]![0] as { absent: string };
		expect(cellTitle("aged", m.row, "us-east-1", "us-east-2", null, "p50", none.absent)).toBe("us-east-1 → us-east-2: not measured from us-east-1 to us-east-2");
	});

	test("pickMatrixMachine flips from c8i.2xlarge to c8gn.8xlarge once a majority of origin Regions (4/7) have counted figures across all 4 core matrices", () => {
		expect(MATRIX_MACHINE).toBe("c8gn.8xlarge");
		expect(MATRIX_MACHINES).toEqual(["c8gn.8xlarge", "c8i.2xlarge"]);

		const allPairs: Array<[string, string]> = AWS_REGIONS.flatMap((origin) => AWS_REGIONS.map((destination): [string, string] => [origin, destination]));
		const diagonalPairs: Array<[string, string]> = AWS_REGIONS.map((region) => [region, region]);
		const pairsForOrigins = (origins: readonly string[]): Array<[string, string]> => origins.flatMap((origin) => AWS_REGIONS.map((destination): [string, string] => [origin, destination]));

		const coreSeriesForPairs = (type: string, cellPairs: ReadonlyArray<readonly [string, string]>, countedRuns = 3, opts: { absent?: boolean } = {}): SeriesRow[] =>
			cellPairs.flatMap(([origin, destination]) => [
				series(
					"s3_throughput",
					{ auth: "sigv4", concurrency: 16, object_bytes: 16777216, duration_ms: 2000 },
					{ ops_v1: { counted_runs: countedRuns, failed_runs: 0, pool: { metrics: opts.absent ? {} : { get_latency: tally(10e6, 20e6, null) }, bytes_per_second: { runs: countedRuns, p50: 4e9 } } } },
					{ service: s3FixturesService(destination), type, region: origin },
				),
				series(
					"s3_throughput",
					{ auth: "sigv4", concurrency: 64, object_bytes: 16777216, duration_ms: 2000 },
					{ ops_v1: { counted_runs: countedRuns, failed_runs: 0, pool: { metrics: opts.absent ? {} : { get_latency: tally(12e6, 24e6, null) }, bytes_per_second: { runs: countedRuns, p50: 8e9 } } } },
					{ service: s3FixturesService(destination), type, region: origin },
				),
				series(
					"http_get",
					{ auth: "sigv4", connection: "reused", object_bytes: 4096, key: "http_get/v1/4096", gap_mean_ms: 100 },
					{ requests_v1: { counted_runs: countedRuns, failed_runs: 0, pool: { phases: { total: opts.absent ? null : { count: 50, p50: 5e6, p99: 9e6, "p99.9": null } } } } },
					{ service: s3FixturesService(destination), type, region: origin },
				),
				series(
					"net_region_mesh",
					{ target_region: destination },
					{ ops_v1: { counted_runs: countedRuns, failed_runs: 0, pool: { metrics: opts.absent ? {} : { tcp_rtt: tally(1e6, 2e6, null), tls_rtt: tally(2e6, 3e6, null) } } } },
					{ type, region: origin },
				),
			]);

		const fullC8i = coreSeriesForPairs("c8i.2xlarge", allPairs);

		// Empty series defaults to MATRIX_MACHINE ("c8gn.8xlarge").
		expect(pickMatrixMachine([])).toBe("c8gn.8xlarge");
		expect(regionMatrices([]).machine).toBe("c8gn.8xlarge");
		expect(regionMatrices([]).matrices.every((m) => m.row.ref.length === 1 && m.row.ref[0] === "c8gn.8xlarge")).toBe(true);

		// 7/49 c8gn.8xlarge (diagonal only: 0 complete origins) vs 49/49 c8i.2xlarge stays on c8i.2xlarge.
		const sevenOf49 = [...coreSeriesForPairs("c8gn.8xlarge", diagonalPairs), ...fullC8i];
		expect(pickMatrixMachine(sevenOf49)).toBe("c8i.2xlarge");
		const sevenData = regionMatrices(sevenOf49);
		expect(sevenData.machine).toBe("c8i.2xlarge");
		expect(sevenData.matrices.every((m) => m.row.ref.length === 1 && m.row.ref[0] === "c8i.2xlarge")).toBe(true);

		// 3/7 complete origins (below majority) vs 7/7 c8i.2xlarge stays on c8i.2xlarge.
		const threeOrigins = [...coreSeriesForPairs("c8gn.8xlarge", pairsForOrigins(AWS_REGIONS.slice(0, 3))), ...fullC8i];
		expect(pickMatrixMachine(threeOrigins)).toBe("c8i.2xlarge");

		// 4th origin with an uncounted or absent cell does not count as complete, staying on c8i.2xlarge.
		const fourthOriginPairs = pairsForOrigins([AWS_REGIONS[3]!]);
		const uncounted4th = [...threeOrigins, ...coreSeriesForPairs("c8gn.8xlarge", fourthOriginPairs.slice(0, 6), 3), ...coreSeriesForPairs("c8gn.8xlarge", [fourthOriginPairs[6]!], 0)];
		expect(pickMatrixMachine(uncounted4th)).toBe("c8i.2xlarge");
		const absent4th = [...threeOrigins, ...coreSeriesForPairs("c8gn.8xlarge", fourthOriginPairs.slice(0, 6), 3), ...coreSeriesForPairs("c8gn.8xlarge", [fourthOriginPairs[6]!], 1, { absent: true })];
		expect(pickMatrixMachine(absent4th)).toBe("c8i.2xlarge");

		// 6/7 complete origins (e.g. ap-northeast-1 missing capacity) flips to c8gn.8xlarge and renders the missing Region's row as absent dashes.
		const withoutTokyo = [...coreSeriesForPairs("c8gn.8xlarge", pairsForOrigins(AWS_REGIONS.filter((r) => r !== "ap-northeast-1"))), ...fullC8i];
		expect(pickMatrixMachine(withoutTokyo)).toBe("c8gn.8xlarge");
		const withoutTokyoData = regionMatrices(withoutTokyo);
		expect(withoutTokyoData.machine).toBe("c8gn.8xlarge");
		const tokyoIdx = AWS_REGIONS.indexOf("ap-northeast-1");
		const tp16NoTokyo = withoutTokyoData.matrices.find((m) => m.key === "s3-throughput-16")!;
		expect(tp16NoTokyo.cells[tokyoIdx]!.every((c) => "absent" in c && c.absent !== null)).toBe(true);
		expect((tp16NoTokyo.cells[0]![tokyoIdx] as TimetableCell).rate).toBe(4e9);

		// Partial grids below majority (neither has 4/7): picks the fuller grid; ties prefer c8gn.8xlarge.
		const threeC8gnOnly = coreSeriesForPairs("c8gn.8xlarge", pairsForOrigins(AWS_REGIONS.slice(0, 3)));
		expect(pickMatrixMachine(threeC8gnOnly)).toBe("c8gn.8xlarge");
		const sparserC8gnVsFullerC8i = [...coreSeriesForPairs("c8gn.8xlarge", diagonalPairs), ...coreSeriesForPairs("c8i.2xlarge", pairsForOrigins(AWS_REGIONS.slice(0, 3)))];
		expect(pickMatrixMachine(sparserC8gnVsFullerC8i)).toBe("c8i.2xlarge");
		const tiedPartialGrids = [...threeC8gnOnly, ...coreSeriesForPairs("c8i.2xlarge", pairsForOrigins(AWS_REGIONS.slice(0, 3)))];
		expect(pickMatrixMachine(tiedPartialGrids)).toBe("c8gn.8xlarge");

		// 7/7 c8gn.8xlarge vs 7/7 c8i.2xlarge flips to c8gn.8xlarge.
		const completeRollout = [...fullC8i, ...coreSeriesForPairs("c8gn.8xlarge", allPairs)];
		expect(pickMatrixMachine(completeRollout)).toBe("c8gn.8xlarge");
		const completeData = regionMatrices(completeRollout);
		expect(completeData.machine).toBe("c8gn.8xlarge");
		expect(completeData.matrices.every((m) => m.row.ref.length === 1 && m.row.ref[0] === "c8gn.8xlarge")).toBe(true);
		const tp16 = completeData.matrices.find((m) => m.key === "s3-throughput-16")!;
		expect((tp16.cells[0]![0] as TimetableCell).rate).toBe(4e9);
	});
});

describe("the Same AZ vs cross AZ card", () => {
	const rtt = (scope: string, p50: number, p99: number | null, transfer: number) =>
		series("net_rtt", { scope, protocol: "tcp_echo", size_bytes: 64 }, { ops_v1: { counted_runs: 2, failed_runs: 0, pool: { metrics: { rtt: tally(p50, p99, null) } } }, economics_v1: { covered: true, figures: { transfer_usd_per_gb: transfer, total_usd_per_hour: 0.3 } } }, { service: `net_peer_${scope}`, type: "c8g.2xlarge" });
	const tput = (scope: string, streams: number) => series("net_throughput", { scope, streams }, {}, { service: `net_peer_${scope}`, type: "c8g.2xlarge" });

	test("every figure from its Series, the transfer price economics v1's, each row linking to its operation page", () => {
		const card = regionMatrices([rtt("same_az", 77440, 111104, 0), rtt("cross_az", 203776, 214036, 0.02), tput("same_az", 1), tput("same_az", 4), tput("cross_az", 4)], "us-east-2").az;
		const rows = azRows(card);
		const text = (r: (typeof rows)[number]) => [r.label, r.href, ...(["same", "cross"] as const).map((at) => ("text" in r.by[at] ? (r.by[at] as { text: string }).text : "—"))];
		expect(rows.map(text)).toEqual([
			["RTT P50", "/op/net_rtt", "77.44 µs", "203.8 µs"],
			["RTT P99", "/op/net_rtt", "111.1 µs", "214.0 µs"],
			["RTT P99/P50", "/op/net_rtt", "×1.4", "×1.1"],
			["Throughput, 1 stream", "/op/net_throughput", "200 MB/s", "—"],
			["Throughput, 4 streams", "/op/net_throughput", "200 MB/s", "200 MB/s"],
			["Transfer", "/op/net_rtt", "$0 /GB", "$0.02 /GB"],
		]);
		expect(azNote(card)).toBe("EC2 to EC2 in us-east-2 · c8g.2xlarge");
		const ratio = rows.find((r) => r.label === "RTT P99/P50")!;
		expect(ratio.by.same).toEqual({ text: "×1.4", title: "same AZ, TCP round trip P99/P50: P99/P50 = 1.43 · c8g.2xlarge, use2-az1" });
	});

	test("the RTT P99/P50 is a dash, saying why, where either percentile is missing", () => {
		const card = regionMatrices([rtt("same_az", 77440, null, 0)], "us-east-2").az;
		const ratio = azRows(card).find((r) => r.label === "RTT P99/P50")!;
		expect("dash" in ratio.by.same).toBe(true);
		expect("dash" in ratio.by.cross).toBe(true);
	});

	test("with no Series, dashes that say why, and no link to a page the site lacks", () => {
		const rows = azRows(regionMatrices([], "us-east-2").az);
		for (const r of rows) {
			expect(r.href).toBeNull();
			expect("dash" in r.by.same && "dash" in r.by.cross).toBe(true);
		}
	});
});

// ---------------------------------------------------------------- the colour scale (./scale.ts)

const N = 101;
const samples = Array.from({ length: N }, (_, i) => i / (N - 1));
/** OKLCH to OKLab. */
const lab = (o: { l: number; c: number; h: number }) => [o.l, o.c * Math.cos((o.h * Math.PI) / 180), o.c * Math.sin((o.h * Math.PI) / 180)];
const dist = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);

describe("the heatmap's colour scale: by speed, on a log scale", () => {
	test("throughput: the highest figure is the fastest (0), the lowest the slowest (1), the geometric mean the midpoint", () => {
		const s = speedScale([1e9, 1e8, 1e7, null], "throughput")!;
		expect([s.fast, s.slow]).toEqual([1e9, 1e7]);
		expect(s.mid).toBeCloseTo(1e8, 3);
		expect([s.t(1e9), s.t(1e7)]).toEqual([0, 1]);
		expect(s.t(1e8)).toBeCloseTo(0.5, 12);
	});

	test("a latency: the lowest figure is the fastest (0), the highest the slowest (1)", () => {
		const s = speedScale([1e6, 1e8, 1e7], "tcp")!;
		expect([s.fast, s.slow]).toEqual([1e6, 1e8]);
		expect([s.t(1e6), s.t(1e8)]).toEqual([0, 1]);
		expect(s.t(1e7)).toBeCloseTo(0.5, 12);
		for (const m of ["warm", "aged", "tls"] as const) expect(speedScale([1, 100], m)!.t(1)).toBe(0);
	});

	test("so a fast pair is the same colour whichever measure is shown", () => {
		const rates = [2e9, 5e8, 1e8, 4e7];
		const rtts = rates.map((r) => 1e18 / r);
		const a = speedScale(rates, "throughput")!;
		const b = speedScale(rtts, "tcp")!;
		rates.forEach((r, i) => expect(a.t(r)!).toBeCloseTo(b.t(rtts[i]!)!, 12));
		expect(cellColours(a.t(2e9))).toEqual(cellColours(b.t(1e18 / 2e9)));
	});

	test("a dash, a zero, a negative or a non-number has no colour; one figure alone sits at the midpoint; none, no scale", () => {
		const s = speedScale([0, -5, Number.NaN, null, 300], "throughput")!;
		expect([s.fast, s.slow]).toEqual([300, 300]);
		expect([s.t(null), s.t(0), s.t(-1), s.t(Number.NaN)]).toEqual([null, null, null, null]);
		expect(s.t(300)).toBe(0.5);
		expect(speedScale([null, 0], "tcp")).toBeNull();
		expect(cellColours(null)).toBeUndefined();
	});

	test("the ramp: blue-teal for faster, amber for slower, neutral grey at the midpoint; no other hue, no red or green", () => {
		for (const theme of ["light", "dark"] as const) {
			expect(ramp(0, theme).h).toBe(COOL);
			expect(ramp(1, theme).h).toBe(WARM);
			expect(ramp(0.5, theme).c).toBe(0);
			for (const t of samples) expect([COOL, WARM]).toContain(ramp(t, theme).h);
		}
		// Blue-teal and amber: far from red (≈ 25–30) and from green (≈ 140–150) in OKLCH.
		expect(COOL).toBeGreaterThan(200);
		expect(COOL).toBeLessThan(260);
		expect(WARM).toBeGreaterThan(50);
		expect(WARM).toBeLessThan(90);
	});

	test("the ramp is perceptually uniform: equal steps of the scale are equal steps of OKLab distance", () => {
		for (const theme of ["light", "dark"] as const) {
			const steps = samples.slice(1).map((t, i) => dist(lab(ramp(samples[i]!, theme)), lab(ramp(t, theme))));
			const [lo, hi] = [Math.min(...steps), Math.max(...steps)];
			expect(lo).toBeGreaterThan(0);
			expect(hi / lo).toBeLessThan(1.0001);
		}
	});

	test("every colour of both ramps is in the sRGB gamut", () => {
		for (const theme of ["light", "dark"] as const)
			for (const t of samples) for (const ch of toSrgb(ramp(t, theme))) expect(ch >= -1e-9 && ch <= 1 + 1e-9).toBe(true);
	});

	test("WCAG AA: the figure and its unit are at least 4.5:1 against every colour of the ramp, in both schemes", () => {
		for (const theme of ["light", "dark"] as const) {
			const worst = { fg: Infinity, unit: Infinity };
			for (const t of samples) {
				const bg = toSrgb(ramp(t, theme));
				worst.fg = Math.min(worst.fg, contrast(bg, TEXT[theme].fg));
				worst.unit = Math.min(worst.unit, contrast(bg, TEXT[theme].unit));
			}
			expect(worst.fg).toBeGreaterThanOrEqual(4.5);
			expect(worst.unit).toBeGreaterThanOrEqual(4.5);
		}
		// The page's own scheme colours behind a cell with no figure.
		expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 6);
		expect(contrast(TEXT.dark.unit, "#000000")).toBeGreaterThanOrEqual(4.5);
		expect(contrast(TEXT.light.unit, "#ffffff")).toBeGreaterThanOrEqual(4.5);
	});

	test("a single distinct value sits on the neutral midpoint", () => {
		expect(speedScale([12.6e6, 12.6e6], "tcp")!.t(12.6e6)).toBe(0.5);
	});
});

// ---------------------------------------------------------------- the diagnostic views (./stats.ts)

/** A 7×7 grid where from→to is BASE·(1 + from) + 10·to, the diagonal 10× faster: every figure distinct. */
const full = (base = 100): (number | null)[][] => Array.from({ length: 7 }, (_, i) => Array.from({ length: 7 }, (_, j) => (i === j ? 10_000 : base * (1 + i) + 10 * j)));

describe("Reciprocity: each pair of Regions, A → B against B → A", () => {
	test("a full matrix gives all 21 pairs, A before B, with each way's figure and their asymmetry", () => {
		const { pairs: ps, total } = pairs(full());
		expect([ps.length, total]).toEqual([21, 21]);
		expect(ps.every((p) => p.a < p.b)).toBe(true);
		const p = ps.find((x) => x.a === 0 && x.b === 6)!;
		expect([p.ab, p.ba]).toEqual([160, 700]);
		expect(p.ratio).toBeCloseTo(700 / 160, 12);
		expect(asymmetry(2, 1)).toBe(2);
		expect(asymmetry(1, 2)).toBe(2);
	});

	test("a pair missing either way, or with a zero, is left out, and the total still says 21", () => {
		const g = full();
		g[0]![1] = null;
		g[3]![2] = 0;
		const { pairs: ps, total } = pairs(g);
		expect([ps.length, total]).toEqual([19, 21]);
		expect(ps.some((p) => (p.a === 0 && p.b === 1) || (p.a === 2 && p.b === 3))).toBe(false);
		expect(pairs([]).pairs).toEqual([]);
	});

	test("the pair pointed at is found again in the matrix shown, by its Regions alone: another measure's figures, or none", () => {
		const tcp = full(1e6);
		const held = { a: 0, b: 6 };
		expect(pairAt(pairs(tcp).pairs, held)!.ab).toBe(1e6 + 60);
		// Switched to throughput: the same pair, with throughput's figures, not TCP's.
		const rate = full(50e6);
		expect(pairAt(pairs(rate).pairs, held)!.ab).toBe(50e6 + 60);
		// A matrix without that pair, or with none: nothing to say.
		rate[6]![0] = null;
		expect(pairAt(pairs(rate).pairs, held)).toBeNull();
		expect(pairAt(pairs([]).pairs, held)).toBeNull();
		expect(pairAt(pairs(tcp).pairs, null)).toBeNull();
	});

	test("where marks overlap, a pointer means the nearest within reach, or none", () => {
		const pts = [
			[100, 100],
			[104, 101],
			[200, 50],
		] as const;
		expect(nearest(pts, 103, 101)).toBe(1);
		expect(nearest(pts, 101, 100)).toBe(0);
		expect(nearest(pts, 150, 150)).toBe(-1);
		expect(nearest(pts, 205, 55, 8)).toBe(2);
	});

	test("accents by the asymmetry as the page says it, and the ratio said to two places", () => {
		expect([tier(1.24), tier(1.2499), tier(1.25), tier(1.4997), tier(1.6)]).toEqual(["lo", "mid", "mid", "hi", "hi"]);
		expect(ratioSaid(1.4997)).toBe("×1.50");
	});
});

describe("Given vs received: each Region's cross-region row and column means, itself left out", () => {
	test("the row mean is the Region as the origin, the column mean as the destination, the diagonal never counted", () => {
		const g = full();
		const sides = givenReceived(g);
		expect(sides).toHaveLength(7);
		// Row 0: 100 + 10·j for j = 1..6 → mean 135. Column 0: 100·(1 + i) for i = 1..6 → mean 450.
		expect(sides[0]).toEqual({ region: 0, row: 135, rowN: 6, col: 450, colN: 6, ratio: 135 / 450 });
		for (const s of sides) expect(s.row).toBeLessThan(10_000);
	});

	test("a partial row or column: the mean of what there is, and how many", () => {
		const g = full();
		g[0]![1] = null;
		g[0]![2] = null;
		g[5]![0] = null;
		const s = givenReceived(g)[0]!;
		expect([s.row, s.rowN]).toEqual([(130 + 140 + 150 + 160) / 4, 4]);
		expect([s.col, s.colN]).toEqual([(200 + 300 + 400 + 500 + 700) / 5, 5]);
		const empty = givenReceived([[1, null], [null, 1]]);
		expect(empty[0]).toEqual({ region: 0, row: null, rowN: 0, col: null, colN: 0, ratio: null });
	});
});

describe("Same vs cross: the diagonal pulled out", () => {
	test("same Region against the cross-region mean, least and greatest, and how many times slower", () => {
		const d = diagonal(full(), "throughput")[0]!;
		expect(d).toEqual({ region: 0, same: 10_000, mean: 135, min: 110, max: 160, n: 6, penalty: 10_000 / 135 });
		expect(times(d.penalty!)).toBe("74× slower");
	});

	test("for a latency the penalty is cross ÷ same, so slower reads the same way round", () => {
		const g = [
			[1e6, 4e6, 5e6],
			[3e6, 2e6, null],
			[7e6, 8e6, null],
		];
		const [a, b, c] = diagonal(g, "tcp");
		expect(a!.penalty).toBe(4.5);
		expect(times(a!.penalty!)).toBe("4.5× slower");
		expect([b!.mean, b!.n, b!.penalty]).toEqual([3e6, 1, 1.5]);
		expect([c!.same, c!.mean, c!.min, c!.max, c!.penalty]).toEqual([null, 7.5e6, 7e6, 8e6, null]);
		expect(penalty("throughput", 400, 100)).toBe(4);
		expect(penalty("tls", 100, 400)).toBe(4);
	});

	test("multipliers: one place below 10, whole above, faster when below 1, and same within 5%", () => {
		expect([times(4.24), times(14.2), times(1.02), times(0.5), times(1 / 1.04)]).toEqual(["4.2× slower", "14× slower", "same", "2.0× faster", "same"]);
	});
});

describe("the charts' axes and labels", () => {
	test("log ticks: round figures within the domain, at most the number asked for", () => {
		expect(logTicks(60e6, 1.7e9)).toEqual([1e8, 2e8, 5e8, 1e9]);
		const many = logTicks(1, 1e9);
		expect(many.length).toBeLessThanOrEqual(6);
		// Within a factor of 2 (the narrowest domain logDomain gives), finer steps.
		expect(logTicks(100, 200)).toEqual([100, 150, 200]);
		// A narrow domain with no power of ten in it, thinned to 3: never no ticks.
		const narrow = logTicks(3.39, 7.37, 3);
		expect(narrow.length).toBeGreaterThanOrEqual(1);
		expect(narrow.length).toBeLessThanOrEqual(3);
		expect(narrow.every((t) => t >= 3.39 && t <= 7.37)).toBe(true);
		expect(narrow).toEqual([4, 6]);
		for (const [lo, hi] of [[3.39, 7.37], [8, 30], [0.9, 1.9], [47, 99]] as const) for (const max of [1, 2, 3, 4, 6]) expect(logTicks(lo, hi, max).length).toBeGreaterThanOrEqual(1);
	});

	test("a log domain pads both ends and widens to a factor of 2 at least", () => {
		const [lo, hi] = logDomain(100, 100);
		expect(hi / lo).toBeCloseTo(2 * Math.exp(Math.LN2 * 0.12), 9);
		const [a, b] = logDomain(10, 1000);
		expect(a).toBeLessThan(10);
		expect(b).toBeGreaterThan(1000);
		const x = logScale(10, 1000, 0, 100);
		expect(x(100)).toBeCloseTo(50, 12);
	});

	const apart = (ls: readonly { box: { x: number; y: number; w: number; h: number } }[]) => {
		let overlaps = 0;
		for (let i = 0; i < ls.length; i++)
			for (let j = i + 1; j < ls.length; j++) {
				const [p, q] = [ls[i]!.box, ls[j]!.box];
				if (p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h) overlaps++;
			}
		return overlaps;
	};
	const within = (b: { x: number; y: number; w: number; h: number }, o: { x: number; y: number; w: number; h: number }) => b.x >= o.x && b.y >= o.y && b.x + b.w <= o.x + o.w && b.y + b.h <= o.y + o.h;

	test("labels never overlap one another, a point or the plot's edge; one with no room is left out", () => {
		const bounds = { x: 0, y: 0, w: 200, h: 100 };
		const dot = { x: 95, y: 45, w: 10, h: 10 };
		const wants = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, x: 100, y: 50, w: 60, h: 13, rank: i }));
		const placed = placeLabels(wants, bounds, [dot]);
		// The most important first, to the right; the rest round it until there is no room.
		expect(placed[0]).toMatchObject({ key: "k11", anchor: "start" });
		expect(placed.length).toBeGreaterThan(2);
		expect(placed.length).toBeLessThan(12);
		expect(apart(placed)).toBe(0);
		for (const p of placed) {
			expect(within(p.box, bounds)).toBe(true);
			expect(apart([p, { box: dot }])).toBe(0);
		}
		expect(placeLabels([{ key: "edge", x: 2, y: 2, w: 300, h: 13, rank: 1 }], bounds)).toEqual([]);
	});

	test("seven Regions clustered tight on a phone's plot are each named, by a short name if need be, and no two names overlap", () => {
		// The square plot at 390 px wide (358 px of SVG): 70 px in, 272 px a side; Given vs received's label size.
		const bounds = { x: 70, y: 12, w: 272, h: 272 };
		const width = (s: string) => s.length * 7.2 + 6;
		const regions = ["us-east-1", "us-east-2", "us-west-2", "eu-west-1", "eu-central-1", "ap-northeast-1", "ap-southeast-1"];
		const short = ["use1", "use2", "usw2", "euw1", "euc1", "apne1", "apse1"];
		const clusters: [number, number][][] = [
			// All seven within a 40 px square in the middle.
			[[200, 140], [212, 148], [222, 136], [206, 160], [230, 152], [196, 172], [218, 168]],
			// Seven along a short stretch of the diagonal, as near-equal figures fall.
			[[190, 160], [196, 154], [202, 148], [208, 142], [214, 136], [220, 130], [226, 124]],
			// Crowded into the top right corner.
			[[330, 22], [322, 30], [334, 34], [316, 18], [326, 42], [338, 26], [312, 36]],
			// The live tree's S3 Throughput at 16 connections, which once overlapped by 0.3 px.
			[[308, 42], [327, 46], [203, 126], [277, 112], [202, 145], [142, 213], [84, 262]],
		];
		for (const at of clusters) {
			const points = at.map(([x, y], i) => ({ key: String(i), x, y, full: regions[i]!, short: short[i]! }));
			const dots = points.map((p) => ({ x: p.x - 5, y: p.y - 5, w: 10, h: 10 }));
			const placed = placeNames(points, width, 18, bounds, dots);
			expect(placed.map((l) => l.key).sort()).toEqual(points.map((p) => p.key));
			expect(apart(placed)).toBe(0);
			for (const l of placed) {
				expect(within(l.box, bounds)).toBe(true);
				expect([regions[+l.key], short[+l.key]]).toContain(l.text);
				for (const d of dots) expect(apart([l, { box: d }])).toBe(0);
			}
		}
	});

});

describe("the still-collecting words beside the caption", () => {
	const WINDOWS = ["1d", "7d", "30d", "365d", "all"] as const;
	type W = (typeof WINDOWS)[number];
	/** The live schedule's paces: us-east-2 (row 0) boots 4 times a day, 200 operations to its own bucket and 50 elsewhere; the six remote Regions twice, 50. */
	const LIVE: Cadence[][] = AWS_REGIONS.map((_, i) => AWS_REGIONS.map((_, j) => (i === 0 ? [4, j === 0 ? 200 : 50] : [2, 50]) as Cadence));
	/** Every Region twice a day, 50 operations a boot: the c8gn.8xlarge schedule. */
	const TWICE: Cadence[][] = AWS_REGIONS.map(() => AWS_REGIONS.map(() => [2, 50] as Cadence));
	/** A 7×7 matrix whose first FILLED cells have a figure at every percentile, the rest a Series of COUNTED Runs and OPS successful operations with none (or no Series at all, OPS null). */
	function matrixOf(filled: number, counted = 0, ops: number | null = 0): Cells[] {
		const figure = { p50: 1e6, p99: 2e6, p99_9: 3e6, rate: 1e9 };
		return AWS_REGIONS.map((_, i) =>
			AWS_REGIONS.map((_, j) => {
				if (i * 7 + j < filled) return { id: `c${i}${j}`, counted: 40, ops: 2000, ...figure } as unknown as TimetableCell;
				if (ops === null) return { absent: "not measured" };
				return { id: `c${i}${j}`, counted, ops, p50: ops >= 2 ? 1e6 : null, p99: ops >= 100 ? 2e6 : null, p99_9: null, rate: null } as unknown as TimetableCell;
			}),
		);
	}
	const say = (measure: Parameters<typeof collecting>[0], cells: Cells[], pct: Pct, w: W = "30d", cadence: (Cadence | null)[][] = TWICE) => collecting(measure, cells, pct, w, WINDOWS, cadence);

	test("more than eight dashes: it speaks; eight or fewer: silence", () => {
		expect(say("tcp", matrixOf(49 - 9), "p50")).toBe("Collecting data · ~12 hours");
		expect(say("tcp", matrixOf(49 - 8), "p50")).toBeNull();
		expect(say("throughput", matrixOf(49), "p50")).toBeNull();
		expect(say("throughput", matrixOf(0, 0, null), "p50")).toBe("Collecting data · ~12 hours");
	});

	test("the ETA counts the successful operations the cell has, not its Runs", () => {
		// The live 30d remote aged GETs: 12 counted Runs, 450 successful requests; 11 more boots of 50, twice a day.
		expect(say("aged", matrixOf(0, 12, 450), "p99_9")).toBe("Collecting data · ~6 days");
		expect(say("tcp", matrixOf(0, 1, 50), "p99")).toBe("Collecting data · ~12 hours");
		expect(say("tcp", matrixOf(0, 0, 0), "p99")).toBe("Collecting data · ~24 hours");
		expect(say("tcp", matrixOf(0, 0, 0), "p99_9")).toBe("Collecting data · ~10 days");
		// Twelve Runs that gave only 100 successful requests are 18 boots short, not 0.
		expect(say("tcp", matrixOf(0, 12, 100), "p99_9")).toBe("Collecting data · ~9 days");
	});

	test("an aged GET waits no longer than any other GET: its objects are seeded whatever the machine type", () => {
		expect(say("aged", matrixOf(0), "p50")).toBe(say("warm", matrixOf(0), "p50"));
		expect(say("aged", matrixOf(0, 0, null), "p50")).toBe("Collecting data · ~12 hours");
	});

	test("each cell at its own machine's pace: a Region booting 4 times a day fills in half the time", () => {
		const four = AWS_REGIONS.map(() => AWS_REGIONS.map(() => [4, 50] as Cadence));
		expect(say("tcp", matrixOf(0), "p99", "30d", four)).toBe("Collecting data · ~12 hours");
		expect(say("tcp", matrixOf(0), "p99_9", "30d", four)).toBe("Collecting data · ~5 days");
		// The slowest dash says when: the remote rows, at twice a day.
		expect(say("tcp", matrixOf(0), "p99_9", "30d", LIVE)).toBe("Collecting data · ~10 days");
		// A dash the schedule never fills is left out; none left, nothing said.
		const none = AWS_REGIONS.map(() => AWS_REGIONS.map(() => null));
		expect(say("tcp", matrixOf(0), "p50", "30d", none)).toBeNull();
		expect(collecting("tcp", matrixOf(0), "p50", "30d", WINDOWS, undefined)).toBeNull();
	});

	test("a window too short for P99.9 names the one that can, by whether any cell already has it or a shorter window can", () => {
		// The live 7d view: the us-east-2 row has its P99.9 (4 boots a day of 50 or 200), the remote rows cannot (7 × 2 × 50 = 700).
		const partial = matrixOf(7, 14, 1400);
		expect(say("tcp", partial, "p99_9", "7d", LIVE)).toBe("30d for more P99.9 cells");
		// On LIVE, 7d already holds the us-east-2 row (1,400–5,600 ops), so 1d says "for more", not "needs".
		expect(say("tcp", matrixOf(0), "p99_9", "1d", LIVE)).toBe("30d for more P99.9 cells");
		// On c8gn.8xlarge warm GET, the home bucket holds 2,800 ops in 7d (2 boots × 200 × 7), while remotes hold 700.
		const warmC8gn: Cadence[][] = AWS_REGIONS.map((_, i) => AWS_REGIONS.map((_, j) => (i === 0 && j === 0 ? [2, 200] : [2, 50]) as Cadence));
		expect(say("warm", matrixOf(0), "p99_9", "1d", warmC8gn)).toBe("30d for more P99.9 cells");
		// When no intermediate window can hold any cell (all 49 at 2 boots × 50 = 700 in 7d), only 30d shows any.
		expect(say("tcp", matrixOf(0), "p99_9", "1d", TWICE)).toBe("P99.9 needs the 30d window");
		expect(say("tcp", matrixOf(0), "p99_9", "7d", TWICE)).toBe("P99.9 needs the 30d window");
		// None has it yet, but the us-east-2 row can in 7d (4 × 50 × 7 = 1,400): more, not only.
		expect(say("aged", matrixOf(0), "p99_9", "7d", LIVE)).toBe("30d for more P99.9 cells");
		// 1d holds 2 × 50 = 100: P99 fits.
		expect(say("tcp", matrixOf(0), "p99", "1d")).toBe("Collecting data · ~24 hours");
		expect(collecting("tcp", matrixOf(0), "p99_9", "1d", ["1d", "all"], TWICE)).toBe("P99.9 needs the all window");
	});

	test("no longer window that can hold it: no countdown", () => {
		expect(collecting("tcp", matrixOf(0), "p99_9", "7d", ["1d", "7d"], TWICE)).toBe("Window too short for P99.9");
		expect(collecting("tcp", matrixOf(7, 14, 1400), "p99_9", "1d", ["1d"], LIVE)).toBe("Window too short for P99.9");
	});

	test("hours up to three days, days beyond", () => {
		expect([12, 48, 72, 84, 240, 4.8].map(etaSaid)).toEqual(["~12 hours", "~48 hours", "~72 hours", "~4 days", "~10 days", "~5 hours"]);
	});

	test("never more than five words", () => {
		const said = WINDOWS.flatMap((w) => (["throughput", "warm", "aged", "tcp", "tls"] as const).flatMap((m) => (["p50", "p99", "p99_9"] as const).flatMap((p) => [say(m, matrixOf(0), p, w, LIVE), say(m, matrixOf(7, 14, 1400), p, w, LIVE)])));
		for (const s of said) if (s) expect(s.split(/\s+/).filter((word) => word !== "·").length).toBeLessThanOrEqual(5);
	});
});

describe("each matrix cell's pace, from schedule.json", () => {
	const schedule = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "schedule.json"), "utf8")) as ScheduleFile;
	/** The machine type the matrices show. */
	const MATRIX_MACHINE = regionMatrices([]).machine;
	const at = (key: string, i: number, j: number, machine = MATRIX_MACHINE, s = schedule) => matrixCadence(machine, s)[key as keyof ReturnType<typeof matrixCadence>]![i]![j];

	test("the home Region at its target's weekly boots, its own bucket at the primary entry's samples; the remote Regions at theirs", () => {
		const homeTarget = schedule.targets.find((t) => t.instance_type === MATRIX_MACHINE)!;
		const remoteTarget = schedule.remote_targets!.find((t) => t.zone.startsWith(AWS_REGIONS[1]!) && t.instance_type === MATRIX_MACHINE)!;
		const home = homeTarget.boots_utc.length * ((homeTarget.days_of_week_utc?.length ?? 7) / 7);
		const remote = remoteTarget.boots_utc.length * ((remoteTarget.days_of_week_utc?.length ?? 7) / 7);
		expect(home).toBeCloseTo(2 / 7);
		expect(remote).toBeCloseTo(2 / 7);
		expect(at("s3-get-reused", 0, 0)).toEqual([home, 200]);
		expect(at("s3-get-reused", 0, 1)).toEqual([home, 50]);
		expect(at("s3-get-reused", 1, 1)).toEqual([remote, 50]);
		expect(at("s3-get-reused", 1, 0)).toEqual([remote, 50]);
		expect(at("s3-get-aged-new", 3, 5)).toEqual([remote, 50]);
		expect(at("tcp-rtt", 0, 6)).toEqual([home, 50]);
		expect(at("tcp-rtt", 6, 0)).toEqual([remote, 50]);
		expect(at("s3-throughput-16", 2, 4)).not.toBeNull();
	});

	test("every cell of every matrix has a pace on the machine the matrices show", () => {
		const all = matrixCadence(MATRIX_MACHINE, schedule);
		for (const m of MATRICES) for (const row of all[m.key]!) for (const c of row) expect(c).not.toBeNull();
	});

	test("scales bootsPerDay by days_of_week_utc.length / 7, and treats omitted days_of_week_utc as daily (7/7)", () => {
		const moved = structuredClone(schedule);
		for (const t of moved.remote_targets!) {
			t.instance_type = "c8gn.4xlarge";
			t.days_of_week_utc = undefined;
		}
		moved.targets.push({ instance_type: "c8gn.4xlarge", zone: moved.targets[0]!.zone, boots_utc: ["00:55", "12:55"] });
		for (const e of moved.benchmarks) if (e.instance_types?.includes(MATRIX_MACHINE)) e.instance_types.push("c8gn.4xlarge");
		for (let i = 0; i < 7; i++) expect(at("tcp-rtt", i, (i + 1) % 7, "c8gn.4xlarge", moved)![0]).toBe(2);
		expect(at("s3-get-aged-reused", 4, 4, "c8gn.4xlarge", moved)).toEqual([2, 50]);
		// 3 days/week with 2 boots/day -> 6/7 bootsPerDay
		moved.targets.find((t) => t.instance_type === "c8gn.4xlarge")!.days_of_week_utc = ["MON", "WED", "FRI"];
		expect(at("tcp-rtt", 0, 1, "c8gn.4xlarge", moved)).toEqual([6 / 7, 50]);
		expect(at("tcp-rtt", 0, 1, "m9z.nope", moved)).toBeNull();
	});
});

describe("a window-aware page's figures and the window they are of", () => {
	const info = { default: "30d" as const };
	const packs = { "7d": "/w7.json", "1d": "/w1.json" };
	const baked = { of: "30d" };
	const start: Shown<{ of: string }> = { value: baked, window: "30d" };

	test("a window picked whose pack is not in yet: the figures on screen, with their own window", () => {
		const r = shownIn(info, "7d", packs, {}, baked, start);
		expect(r.shown).toBe(start);
		expect(r.load).toBe("/w7.json");
	});

	test("its pack in: its figures and its name together", () => {
		const seven = { of: "7d" };
		const r = shownIn(info, "7d", packs, { "/w7.json": seven }, baked, start);
		expect(r.shown).toEqual({ value: seven, window: "7d" });
		expect(r.load).toBeNull();
		// Then 1d picked, its pack failing: 7d's figures stay, still said to be 7d's.
		const stuck = shownIn(info, "1d", packs, { "/w7.json": seven }, baked, r.shown);
		expect(stuck.shown).toBe(r.shown);
		expect(stuck.shown.window).toBe("7d");
	});

	test("the default window, or one without a pack: the baked figures, of the default window; the same object when nothing changed", () => {
		expect(shownIn(info, "30d", packs, {}, baked, start).shown).toBe(start);
		expect(shownIn(info, "365d", packs, {}, baked, { value: { of: "7d" }, window: "7d" }).shown).toEqual({ value: baked, window: "30d" });
	});
});
