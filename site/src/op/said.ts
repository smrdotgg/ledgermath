// How an operation page (./Page.tsx) says its rows: each figure through ../home/format's helpers
// (a change of unit at most, with every digit in the title), each param's value in a few words.
// scripts/check-figures.ts says the same things the same way and holds the page to them.
import { COST_UNITS, formatBytes, formatCount, formatDuration, formatUsd, type Shown } from "../data";
import { dimValue, type OpData, type OpRow } from "../data/ops";
import { costSaid, duration, exactly, rate, said } from "../home/format";

type Scalar = string | number | boolean;

/** A figure in a cell: its rounded form and unit, and its title with every digit. */
export type Fig = { short: string; unit: string; title: string };
/** A cell with no figure, and why. */
export type Dash = { why: string };
export type Cell = Fig | Dash;
export const isFig = (c: Cell | null): c is Fig => !!c && "short" in c;

export const PERCENTILES = ["P50", "P90", "P95", "P99", "P99.9"] as const;
export const SPREAD = ["P5", "P50", "P95"] as const;

/** What one repetition or operation is, after "per". */
export const perLabel = (op: Pick<OpData, "per" | "perCount">, row: OpRow) =>
	op.perCount ? op.perCount.of : row.method === "runs_v1" ? (op.per ?? "repetition") : row.method === "ops_v1" ? "op" : "request";

/** A duration the way the row's benchmark says it: per operation, or per one of a repetition's parts (mutex). */
export const time = (op: Pick<OpData, "perCount">, ns: number, significant = 4): Shown => duration(ns, { perCount: op.perCount ?? undefined }, significant);

/** The cells of a row: P50, P99, rate, unit cost, Runs. */
export function rowCells(op: OpData, row: OpRow): { p50: Cell; p99: Cell; rate: Cell; cost: Cell; runs: Fig } {
	const per = perLabel(op, row);
	const p50ns = row.q?.[0] ?? (row.method === "runs_v1" ? (row.runs?.[1] ?? null) : null);
	const noRun = row.counted === 0 ? "no Run of this Series counts yet" : null;
	const p50: Cell =
		p50ns !== null
			? (() => {
					const d = time(op, p50ns);
					const across = row.method === "runs_v1" ? ` (median across ${formatCount(row.runs?.[3] ?? 0).full} runs)` : "";
					return { short: d.short, unit: d.unit, title: `P50 ${exactly(d)} / ${per}${across}` };
				})()
			: { why: noRun ?? (row.method === "runs_v1" ? "the median is given as null: infinite or undefined" : "too few operations for a median") };
	const p99ns = row.q?.[3] ?? null;
	const p99: Cell =
		p99ns !== null
			? (() => {
					const d = time(op, p99ns);
					return { short: d.short, unit: d.unit, title: `P99 ${exactly(d)} / ${per}` };
				})()
			: { why: row.method === "runs_v1" ? "Timed as a loop, so no per-operation tail is recorded" : (noRun ?? "Too few operations for P99 (needs 100)") };
	const r: Cell = row.rate !== null ? (() => {
		const s = rate(row.rate);
		return { short: s.short, unit: s.unit, title: `Median throughput: ${exactly(s)}` };
	})() : { why: noRun ?? "No throughput observed" };
	const c: Cell =
		op.cost && row.cost !== null
			? (() => {
					const s = costSaid(op.cost, row.cost);
					return { short: s.short, unit: s.unit, title: s.title };
				})()
			: { why: !op.cost ? "No unit cost for this benchmark" : "Not covered by pricing" };
	const runs: Fig = {
		short: formatCount(row.counted).full,
		unit: row.failed > 0 ? `+${formatCount(row.failed).full} failed` : "",
		title: `${formatCount(row.counted).full} counted Runs, ${formatCount(row.failed).full} failed (${row.method.replace("_v", " v")})`,
	};
	return { p50, p99, rate: r, cost: c, runs };
}

const SERVICES: Record<string, string> = {
	s3_fixtures: "S3 Standard",
	s3_express: "S3 Express One Zone",
	s3_scratch: "S3 Standard, scratch",
	net_peer_same_az: "Peer, same AZ",
	net_peer_cross_az: "Peer, cross AZ",
	ec2_api: "EC2 API",
};

/** A Service as a reader says it: s3_fixtures_eu_west_1 is "S3 Standard eu-west-1". */
export function serviceLabel(service: string | null): string {
	if (service === null) return "none";
	if (SERVICES[service]) return SERVICES[service]!;
	const remote = /^s3_fixtures_([a-z]+)_([a-z]+)_(\d+)$/.exec(service);
	if (remote) return `S3 Standard ${remote[1]}-${remote[2]}-${remote[3]}`;
	return service.replace(/_/g, " ");
}

const BYTES = new Set(["size_bytes", "object_bytes", "request_bytes", "file_bytes", "span_bytes", "bytes_per_sample", "max_total_bytes", "chunk_bytes"]);

/** A dim's value in a few words, as its pill and its badge say it. */
export function valueLabel(key: string, value: Scalar | null): string {
	if (key === "service") return serviceLabel(value as string | null);
	if (value === null) {
		if (key === "aged_days") return "not aged";
		if (key === "key_pool_size") return "one key";
		if (key === "from") return "unknown Region";
		return "none";
	}
	if (BYTES.has(key) && typeof value === "number") {
		const b = formatBytes(value);
		return `${b.full} ${b.unit}`;
	}
	switch (key) {
		case "threads":
			return value === "all" ? "all threads" : `${value} thread${value === 1 ? "" : "s"}`;
		case "queue_depth":
			return `QD ${value}`;
		case "concurrency":
			return `${value} conn${value === 1 ? "" : "s"}`;
		case "aged_days":
			return `aged ${value} d`;
		case "key_pool_size":
			return `pool of ${value}`;
		case "streams":
			return `${value} stream${value === 1 ? "" : "s"}`;
		case "idle_threads":
			return `+${value} idle`;
		case "critical_section_lines":
			return `${value} line${value === 1 ? "" : "s"}`;
		case "bits":
			return `${value} bits`;
		case "from":
			return `from ${value}`;
		case "target_region":
			return `to ${value}`;
		default:
			return String(value).replace(/_/g, " ");
	}
}

/** The dims a row's badges say: every one the filter leaves open but those the row's lead and the sweep say. */
export function badgeDims(op: OpData, filter: Record<string, Scalar | null>): string[] {
	return op.dims.map((d) => d.key).filter((key) => filter[key] === "*" && key !== "arch" && key !== op.sweep && !(op.kind === "service" && key === "service"));
}

/** A row's badges: its value of each dim BADGES names, and its note. */
export function rowBadges(op: OpData, row: OpRow, badges: readonly string[]): string[] {
	return [...badges.map((key) => valueLabel(key, dimValue(op, row, key))), ...(row.note ? [row.note] : [])];
}

/** The row's name in its first column: its machine type, its Service, or its sweep value. */
export function leadLabel(op: OpData, row: OpRow): string {
	if (op.kind === "sweep" && op.sweep) return valueLabel(op.sweep, dimValue(op, row, op.sweep));
	if (op.kind === "service") {
		if (row.service !== null) return serviceLabel(row.service);
		const to = dimValue(op, row, "target_region");
		if (to !== null) return `${row.region ?? "?"} → ${to}`;
	}
	return row.type ?? "unknown machine";
}

/** The dims that tell ROWS apart (the CPU aside, which the machine type says), for their labels. */
export function differing(op: OpData, rows: readonly OpRow[]): string[] {
	return op.dims
		.filter((dim) => dim.key !== "arch" && !(op.kind === "service" && dim.key === "service"))
		.filter((dim) => new Set(rows.map((row) => JSON.stringify(dimValue(op, row, dim.key)))).size > 1)
		.map((dim) => dim.key);
}

/** The row as a chart's legend names it: its Service (on a Service page), its machine type, its value of each dim KEYS names (default every one), and its note. */
export function seriesLabel(op: OpData, row: OpRow, keys?: readonly string[]): string {
	const parts = [row.type ?? "unknown machine"];
	if (op.kind === "service") parts.unshift(leadLabel(op, row));
	for (const dim of op.dims) {
		if (dim.key === "arch" || (op.kind === "service" && dim.key === "service")) continue;
		if (keys && !keys.includes(dim.key)) continue;
		parts.push(valueLabel(dim.key, dimValue(op, row, dim.key)));
	}
	if (row.note) parts.push(row.note);
	return parts.join(" · ");
}

/** The group a sweep row is a point of: every dim but the sweep, and its machine type. */
export function groupLabel(op: OpData, row: OpRow): string {
	const parts: string[] = [];
	for (const dim of op.dims) {
		if (dim.key === op.sweep || dim.key === "arch") continue;
		parts.push(valueLabel(dim.key, dimValue(op, row, dim.key)));
	}
	parts.push(row.type ?? "unknown machine");
	return parts.join(" · ");
}

/** A sweep group as its heading and legend say it: its value of each dim the filter leaves open (FILTER), and its machine type. */
export function groupName(op: OpData, row: OpRow, filter: Record<string, Scalar | null>): string {
	const parts: string[] = [];
	for (const dim of op.dims) {
		if (dim.key === op.sweep || dim.key === "arch" || filter[dim.key] !== "*") continue;
		parts.push(valueLabel(dim.key, dimValue(op, row, dim.key)));
	}
	parts.push(row.type ?? "unknown machine");
	return parts.join(" · ");
}

/** A percentile point's title on the tail chart. */
export const tailTitle = (op: OpData, label: string, name: string, ns: number) => `${label}: ${name} ${exactly(time(op, ns))}`;

/** A run-to-run spread point's title, for a benchmark that times a loop. */
export const spreadTitle = (op: OpData, label: string, name: string, ns: number) => `${label}: ${name} ${exactly(time(op, ns))} per repetition`;

/** A sweep point's title. */
export function sweepTitle(op: OpData, row: OpRow, filter: Record<string, Scalar | null>): string {
	const parts = [`${groupName(op, row, filter)}, ${leadLabel(op, row)}`];
	if (row.rate !== null) parts.push(`median ${exactly(rate(row.rate))}`);
	if (row.q?.[3] != null) parts.push(`P99 ${exactly(time(op, row.q[3]))}`);
	return parts.join(" · ");
}

/** A request phase's P50 in a stacked bar's title. */
export const phaseTitle = (label: string, phase: string, ns: number) => `${label}: ${phase.replace(/_/g, " ")} P50 ${exactly(formatDuration(ns))}`;

/** A machine type's facts, as its tooltip says them (the home timetable's words). */
export const hostTitle = (m: { instanceType: string; vcpu: string; memory: string; processor: string; price: { usdPerHour: string; description: string } }, az: string | null) =>
	`${m.instanceType}: ${m.vcpu} vCPU, ${m.memory}, ${m.processor}. ${m.price.description} ($${formatUsd(m.price.usdPerHour).full}/h).${az ? ` Ran in ${az}.` : ""}`;

/** What a row's Series fixed, by the Series list's own names: its params under params. */
export function configLines(op: OpData, row: OpRow): [string, string][] {
	const lines: [string, string][] = [
		["benchmark", op.benchmark],
		["build", row.build],
	];
	if (row.type) lines.push(["instance", row.type]);
	if (row.region) lines.push(["region", row.region]);
	if (row.az) lines.push(["az", row.az]);
	if (row.service) lines.push(["service", row.service]);
	const params = { ...op.fixed, ...row.p };
	for (const key of Object.keys(params).sort()) lines.push([`params.${key}`, typeof params[key] === "string" ? (params[key] as string) : JSON.stringify(params[key])]);
	return lines;
}

export { COST_UNITS, said };
