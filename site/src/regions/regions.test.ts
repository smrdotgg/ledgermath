import { describe, expect, test } from "bun:test";
import { MATRICES, regionMatrices } from "../data/regions";
import { AWS_REGIONS, cellOf, type TimetableCell } from "../data/timetable";
import type { SeriesRow } from "../data/tree";
import { azNote, azRows, caption, cellShown, cellTitle, matrixKey, MEASURES } from "./said";

const AZ: Record<string, string> = { "us-east-2": "use2-az1", "eu-west-1": "euw1-az1" };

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

const tally = (p50: number, p99: number, p999: number | null) => ({ count: 2000, p50_ns: p50, p99_ns: p99, p99_9_ns: p999 });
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
});

describe("the Same AZ vs cross AZ card", () => {
	const rtt = (scope: string, p50: number, p99: number, transfer: number) =>
		series("net_rtt", { scope, protocol: "tcp_echo", size_bytes: 64 }, { ops_v1: { counted_runs: 2, failed_runs: 0, pool: { metrics: { rtt: tally(p50, p99, null) } } }, economics_v1: { covered: true, figures: { transfer_usd_per_gb: transfer, total_usd_per_hour: 0.3 } } }, { service: `net_peer_${scope}`, type: "c8g.2xlarge" });
	const tput = (scope: string, streams: number) => series("net_throughput", { scope, streams }, {}, { service: `net_peer_${scope}`, type: "c8g.2xlarge" });

	test("every figure from its Series, the transfer price economics v1's, each row linking to its operation page", () => {
		const card = regionMatrices([rtt("same_az", 77440, 111104, 0), rtt("cross_az", 203776, 214036, 0.02), tput("same_az", 1), tput("same_az", 4), tput("cross_az", 4)], "us-east-2").az;
		const rows = azRows(card);
		const text = (r: (typeof rows)[number]) => [r.label, r.href, ...(["same", "cross"] as const).map((at) => ("text" in r.by[at] ? (r.by[at] as { text: string }).text : "—"))];
		expect(rows.map(text)).toEqual([
			["RTT P50", "/op/net_rtt", "77.44 µs", "203.8 µs"],
			["RTT P99", "/op/net_rtt", "111.1 µs", "214.0 µs"],
			["Throughput, 1 stream", "/op/net_throughput", "200 MB/s", "—"],
			["Throughput, 4 streams", "/op/net_throughput", "200 MB/s", "200 MB/s"],
			["Transfer", "/op/net_rtt", "$0 /GB", "$0.02 /GB"],
		]);
		expect(azNote(card)).toBe("EC2 to EC2 in us-east-2 · c8g.2xlarge");
	});

	test("with no Series, dashes that say why, and no link to a page the site lacks", () => {
		const rows = azRows(regionMatrices([], "us-east-2").az);
		for (const r of rows) {
			expect(r.href).toBeNull();
			expect("dash" in r.by.same && "dash" in r.by.cross).toBe(true);
		}
	});
});
