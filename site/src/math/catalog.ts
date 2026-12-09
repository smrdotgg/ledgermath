// The scratchpad's catalog (/math): which operations it offers, each one row of the home timetable,
// and its figures, copied from that row's Reference-stack cell (src/data/timetable.ts) as the
// Methods derived them. Read at build time (scripts/math-page.ts writes the result into the page's
// chunk) and by `bun run check` (scripts/check-figures.ts), never in the browser.
import { COST_UNITS, type SiteData, type TimetableCell, type TimetableRow } from "../data";
import { costShown } from "../home/format";
import type { MathGroup, MathOp, TallyAt } from "./math";

/**
 * The catalog: a timetable row's key, the name the scratchpad gives it, and its group, in order;
 * and, where its price leaves something out, what (MathOp's costExcludes).
 */
export const MATH_OPS: readonly { key: string; label: string; group: MathGroup; costExcludes?: string }[] = [
	{ key: "memory-read-1t", label: "Memory read, sequential, one thread", group: "CPU & memory" },
	{ key: "compressed-memory-read", label: "Decode bit-packed integers", group: "CPU & memory" },
	{ key: "hash-sha256", label: "SHA-256 of 64 B", group: "CPU & memory" },
	{ key: "sort-1mib", label: "Sort 1 MiB", group: "CPU & memory" },
	{ key: "nvme-read", label: "NVMe random read", group: "Storage" },
	{ key: "nvme-sequential", label: "NVMe sequential read", group: "Storage" },
	{ key: "ebs-read", label: "EBS gp3 random read", group: "Storage" },
	{ key: "net-rtt-same-az", label: "Same-AZ RTT", group: "Network" },
	{ key: "net-rtt-cross-az", label: "Cross-AZ RTT", group: "Network" },
	{ key: "net-throughput-cross-az", label: "Cross-AZ transfer", group: "Network" },
	{ key: "net-region-eu-west-1", label: "Cross-Region RTT, to eu-west-1", group: "Network" },
	{ key: "s3-get", label: "S3 Standard GET 4 KiB", group: "Object storage (S3)" },
	{ key: "s3x-get", label: "S3 Express GET 4 KiB", group: "Object storage (S3)", costExcludes: "S3 Express's per-GB data retrieval fee" },
	{ key: "s3-put-cas", label: "S3 Standard PUT 4 KiB", group: "Object storage (S3)" },
	{ key: "s3-throughput-64", label: "S3 Standard GET throughput", group: "Object storage (S3)" },
	{ key: "s3-head", label: "S3 Standard HEAD", group: "Object storage (S3)" },
];

const isCell = (c: TimetableRow["cells"][number] | undefined): c is TimetableCell => !!c && "id" in c;

/** Where the cell's Series file holds its operations' histogram: the row's ops v1 metric, or the requests Method's total. */
export function tallyAt(row: Pick<TimetableRow, "metric">, cell: Pick<TimetableCell, "method">): TallyAt {
	if (cell.method === "ops_v1" && row.metric) return { method: "ops_v1", metric: row.metric };
	if (cell.method === "requests_v1" || cell.method === "requests_v2") return { method: cell.method };
	return null;
}

/** The catalog of DATA: one entry per MATH_OPS, its figures its timetable row's Reference-stack cell's. */
export function mathCatalog(data: Pick<SiteData, "timetable" | "machines">): MathOp[] {
	return MATH_OPS.map(({ key, label, group, costExcludes }): MathOp => {
		const row = data.timetable.find((r) => r.key === key);
		if (!row) throw new Error(`the scratchpad's catalog names ${key}, which is no row of the timetable`);
		if (row.perCount) throw new Error(`the scratchpad's catalog names ${key}, whose P50 is per part of a repetition: it says figures per operation only`);
		const at = row.refIndex;
		const cell = at === null ? undefined : row.cells[at];
		const machine = at === null ? null : (data.machines[at]?.instanceType ?? null);
		const base = { key, label, group, benchmark: row.benchmark, per: row.metric ? null : ((isCell(cell) ? cell.per : undefined) ?? row.per ?? null), machine, costKey: row.cost, costUnit: row.cost ? COST_UNITS[row.cost] : null, costExcludes: costExcludes ?? null };
		if (!isCell(cell)) {
			return { ...base, seriesId: null, url: null, method: null, p50: null, p99: null, rate: null, cost: null, usdPerHour: null, tally: null, absent: cell?.absent ?? "no machine of its Reference stack has a Series" };
		}
		// The cell's cost as the timetable says it: per physical core for a single-threaded CPU operation the API prices on that basis (its unit says so), else the whole box's.
		const shown = row.cost && cell.cost !== null && cell.core ? costShown(row.cost, cell.cost, cell.core) : null;
		const basis = shown && row.cost ? { costUnit: { short: shown.unit, long: COST_UNITS[row.cost].long }, costTitle: shown.title, costBasis: shown.basis } : {};
		// Box time of an operation priced per physical core costs one core's hourly price, not the whole box's (a data volume row).
		const coreHour = shown?.basis === "core" && cell.coreUsdPerHour !== undefined ? cell.coreUsdPerHour : null;
		const hour = coreHour !== null ? { usdPerHour: coreHour, usdPerHourBasis: "core" as const } : { usdPerHour: cell.totalUsdPerHour };
		return {
			...base,
			...basis,
			seriesId: cell.id,
			url: cell.url,
			method: cell.method,
			p50: cell.p50,
			p99: cell.p99,
			rate: cell.rate,
			cost: cell.cost,
			...hour,
			tally: tallyAt(row, cell),
			absent: cell.absent,
		};
	});
}
