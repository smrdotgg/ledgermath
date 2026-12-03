// A stand-in list of findings (v1/findings.json) for the fixture tree, which was written before the
// API gave findings (README.md): one finding of each kind, on real Series of the fixture's list,
// with figures of the shape findings.schema.json gives, and one on a Series the list does not
// hold. Made up, so no page publishes them: for the tests of the readers (site/scripts/
// fetch-tree.test.ts, tests/read-api-tree.test.ts), of src/data/findings.ts and of /findings
// (site/scripts/check-figures.test.ts).

import { drawerFiles } from "../src/data/drawers";
import { type FindingsFile, type IndexFinding, readTree, type SeriesRow } from "../src/data/tree";
import { FIXTURE_TREE } from "./series-files";

const BASE = "https://api.ledgermath.com/";
export const FINDINGS_URL = `${BASE}v1/findings.json`;

const identity = (row: SeriesRow) => ({ series_id: row.id, url: row.url, benchmark: row.benchmark, params: row.params, build: row.build, service: row.service, target: row.target });

/**
 * The list of findings for the fixture tree, and the table of contents' findings entry that links
 * it (listing the first LISTED of them, as the API's lists the first few).
 */
export function fixtureFindings(listed = 3): { file: FindingsFile; entry: Record<string, unknown> } {
	const tree = readTree(FIXTURE_TREE);
	const rows = tree.seriesList.series;
	const hash = (type: string) => rows.find((r) => r.benchmark === "hash" && r.target.instance_type === type && r.params.algorithm === "sha256" && r.params.size_bytes === 64 && r.build === "static")!;
	const sort = rows.find((r) => r.benchmark === "sort" && r.build === "static")!;
	// A Series whose file the readers' stand-ins hold (fixtures/series-files.ts), so its Runs resolve.
	const opened = drawerFiles(tree)[0]!.row;
	const findings = [
		{
			id: "aaaaaaaaaaa1",
			kind: "cloud_drift",
			severity: "high",
			...identity(hash("c8i.2xlarge")),
			summary: "hash (algorithm sha256, size_bytes 64), static build, on c8i.2xlarge: the newest 4 Runs of group A moved 21.37% slower than the 12 before them.",
			group: "A",
			window: "tail",
			direction: "slower",
			pct_change: 21.371234,
			z_score: 7.25,
			robust_z_score: 9.1234567,
			recent: { runs: 4, median_ns: 1234.5678, run_ids: ["01a00000-0000-7000-8000-000000000001", "01a00000-0000-7000-8000-000000000002"] },
			baseline: { runs: 12, median_ns: 1017.25, mad_ns: 3.5, stddev_ns: 4.25, first_run: "01a00000-0000-7000-8000-0000000000f1", last_run: "01a00000-0000-7000-8000-0000000000f2" },
		},
		{
			id: "aaaaaaaaaaa2",
			kind: "multimodal_levels",
			severity: "medium",
			...identity(opened),
			summary: `${opened.benchmark}, static build: the 9 Runs of group A sit at 2 levels of time per repetition.`,
			group: "A",
			runs: 9,
			k: 2,
			levels: [
				{ median_ns: 100.5, min_ns: 100, max_ns: 101, runs: 5, share: 0.5555, mad_ns: 0.25, run_ids: ["r-1", "r-2", "r-3", "r-4", `run-${opened.id}-2`] },
				{ median_ns: 150.25, min_ns: 150, max_ns: 151, runs: 4, share: 0.4444, mad_ns: 0.25, run_ids: ["r-6", "r-7", "r-8", "r-9"] },
			],
			variance_explained: 0.97531,
			variance_explained_two: 0.97531,
			interleaved: true,
		},
		{
			id: "aaaaaaaaaaa3",
			kind: "best_value",
			severity: "high",
			...identity(hash("m5.large")),
			summary: "hash (algorithm sha256, size_bytes 64), static build: of 2 instance types priced, m5.large has the lowest cost of the box's time per million operations, $0.001234, 2.50 times less than c8i.2xlarge at $0.003085.",
			metric: "compute_usd_per_1m_ops",
			unit: "USD per 10^6 operations",
			leader: { series_id: hash("m5.large").id, instance_type: "m5.large", availability_zone_id: "use2-az3", value: 0.0012345678, group_id: "A", series_run_count: 3, group_run_count: 3, formula: "x", citations: [] },
			runner_up: { series_id: hash("c8i.2xlarge").id, instance_type: "c8i.2xlarge", availability_zone_id: "use2-az3", value: 0.003085, group_id: "A", series_run_count: 3, group_run_count: 3, formula: "y", citations: [] },
			advantage: 2.4989,
			candidates: 2,
			instance_types: ["c8i.2xlarge", "m5.large"],
		},
		{
			id: "aaaaaaaaaaa4",
			kind: "code_or_kernel_shift",
			severity: "info",
			...identity(sort),
			summary: "sort, static build: the median moved 6.2% faster when the binary changed.",
			cause: "binary",
			direction: "faster",
			pct_change: -6.25,
			before: { group: "A", runs: 5, median_ns: 2000000, mad_ns: 1000 },
			after: { group: "B", runs: 4, median_ns: 1875000, mad_ns: 1000 },
			changed_facts: ["binary"],
		},
		{
			id: "aaaaaaaaaaa5",
			kind: "code_or_kernel_shift",
			severity: "info",
			series_id: "000000000000",
			url: `${BASE}v1/series/000000000000.json`,
			benchmark: "no_such_benchmark",
			params: {},
			build: "static",
			service: null,
			target: { provider: "aws", instance_type: "m5.large", availability_zone_id: "use2-az3" },
			summary: "no_such_benchmark, static build: the median moved 5.5% slower when the kernel changed.",
			cause: "kernel",
			direction: "slower",
			pct_change: 5.5,
			before: { group: "A", runs: 3, median_ns: 10, mad_ns: 0.1 },
			after: { group: "B", runs: 3, median_ns: 10.55, mad_ns: 0.1 },
			changed_facts: ["kernel"],
		},
	];
	const count = (key: "kind" | "severity", value: string) => findings.filter((f) => f[key] === value).length;
	const file = {
		schema: "ledgermath.api.findings/1",
		schema_url: `${BASE}v1/schemas/findings.schema.json`,
		index: `${BASE}v1/index.json`,
		url: FINDINGS_URL,
		method: { name: "findings", version: 1 },
		definitions: {},
		thresholds: {},
		inputs: [],
		count: findings.length,
		left_out: 0,
		by_severity: { high: count("severity", "high"), medium: count("severity", "medium"), info: count("severity", "info") },
		by_kind: Object.fromEntries(["code_or_kernel_shift", "cloud_drift", "multimodal_levels", "best_value"].map((k) => [k, count("kind", k)])),
		findings,
	} as unknown as FindingsFile;
	const entry = {
		about: "Stand-in.",
		url: FINDINGS_URL,
		schema_url: `${BASE}v1/schemas/findings.schema.json`,
		count: findings.length,
		unlisted: findings.length - listed,
		list: findings.slice(0, listed).map((f): IndexFinding => ({ id: f.id, kind: f.kind, severity: f.severity, series_id: f.series_id, url: f.url, summary: f.summary }) as IndexFinding),
	};
	return { file, entry };
}
