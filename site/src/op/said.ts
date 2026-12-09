// How an operation page (./Page.tsx) says its rows: each figure through ../home/format's helpers
// (a change of unit at most, with every digit in the title), each param's value in a few words.
// scripts/check-figures.ts says the same things the same way and holds the page to them.
import { COST_UNITS, formatBytes, formatCount, formatDuration, formatUsd, type Shown } from "../data";
import { dimValue, millis, type OpData, type OpRow } from "../data/ops";
import { costShown, duration, exactly, type PerTb, perTbSaid, rate, said, tail } from "../home/format";
import { type Direction, grouped, runsSortValue, type SortValue } from "../tables/sort";

type Scalar = string | number | boolean;

/** A figure in a cell: its rounded form and unit, and its title with every digit. */
export type Fig = { short: string; unit: string; title: string };
/** A cell with no figure, and why. */
export type Dash = { why: string };
export type Cell = Fig | Dash;
export const isFig = (c: Cell | null): c is Fig => !!c && "short" in c;

export const PERCENTILES = ["P50", "P90", "P95", "P99", "P99.9"] as const;
export const SPREAD = ["P5", "P50", "P95"] as const;

/**
 * What a time of runs v1 is per, after "per": one of a repetition's parts where `time` divides by
 * them (mutex: a critical section), else what the repetition is: the row's own where its params
 * say (a 16 GiB pass, a byte of a timed net_throughput sample), else the page's.
 */
export const repetitionLabel = (op: Pick<OpData, "per" | "perCount">, row?: Pick<OpRow, "per">) => (op.perCount ? op.perCount.of : (row?.per ?? op.per ?? "repetition"));

/** What ROWS' runs v1 times are per, where they agree; else the page's word for any of them ("pass"). */
const sharedRepetition = (op: Pick<OpData, "per" | "perCount">, rows: readonly Pick<OpRow, "per">[]) => {
	const all = new Set(rows.map((row) => repetitionLabel(op, row)));
	return all.size === 1 ? [...all][0]! : repetitionLabel(op);
};

/** The run-to-run spread chart's subtitle, for the ROWS it draws. */
export const spreadSubtitle = (op: Pick<OpData, "per" | "perCount">, rows: readonly Pick<OpRow, "per">[] = []) => `time per ${sharedRepetition(op, rows)} across counted Runs`;

/** The daily history chart's subtitle, for ROWS, the first of METHOD. */
export const historySubtitle = (op: Pick<OpData, "per" | "perCount">, method: OpRow["method"] | undefined, rows: readonly Pick<OpRow, "per">[] = []) =>
	`newest counted Runs, ${method === "runs_v1" ? `time per ${sharedRepetition(op, rows)}` : "each Run's P50"}`;

/** What one repetition or operation is, after "per". */
export const perLabel = (op: Pick<OpData, "per" | "perCount">, row: OpRow) =>
	op.perCount || row.method === "runs_v1" ? repetitionLabel(op, row) : row.method === "ops_v1" ? "op" : "request";

/** A duration the way the row's benchmark says it: per operation, or per one of a repetition's parts (mutex). */
export const time = (op: Pick<OpData, "perCount">, ns: number, significant = 4): Shown => duration(ns, { perCount: op.perCount ?? undefined }, significant);

/** The time a row's P50 cell shows, in nanoseconds: the P50 per operation, else (runs v1) the median Run's time per repetition. */
const p50Of = (row: OpRow) => row.q?.[0] ?? (row.method === "runs_v1" ? (row.runs?.[1] ?? null) : null);

/**
 * P99 ÷ P50 as the home timetable says it ("×2.3", every digit in its title), of the two percentiles
 * one Method published for the same Series, both finite and above zero; else a dash, saying why:
 * the P99's reason, else the P50's.
 */
export function tailCell(row: Pick<OpRow, "q">, p50: Cell, p99: Cell): Cell {
	const t = tail(row.q?.[0] ?? null, row.q?.[3] ?? null);
	return t ? { short: t.text, unit: "", title: `P99/P50 = ${t.ratio.toFixed(2)}` } : { why: !isFig(p99) ? p99.why : !isFig(p50) ? p50.why : "no P99/P50" };
}

/** The cells of a row: P50, P99, P99/P50, rate, unit cost, Runs. */
export function rowCells(op: Pick<OpData, "cost" | "per" | "perCount"> & Partial<Pick<OpData, "benchmark">>, row: OpRow): { p50: Cell; p99: Cell; tail: Cell; rate: Cell; cost: Cell; perTb: PerTb | null; runs: Fig } {
	const per = perLabel(op, row);
	const p50ns = p50Of(row);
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
					const s = costShown(op.cost, row.cost, row.core);
					return { short: s.short, unit: s.unit, title: s.title };
				})()
			: { why: !op.cost ? "No unit cost for this benchmark" : "Not covered by pricing" };
	const runs: Fig = {
		short: formatCount(row.counted).full,
		unit: row.failed > 0 ? `+${formatCount(row.failed).full} failed` : "",
		title: `${formatCount(row.counted).full} counted Runs, ${formatCount(row.failed).full} failed (${row.method.replace("_v", " v")})`,
	};
	// Beneath a throughput row's machine-time cost: what a TB moved costs, with any S3 Express or transfer fee (../home/format's perTbSaid).
	const perTb = op.benchmark ? perTbSaid(op.benchmark, row.service, op.cost, row.cost, row.fee) : null;
	return { p50, p99, tail: tailCell(row, p50, p99), rate: r, cost: c, perTb, runs };
}

/** A figure column of a table of Series (an operation page's, a showdown's) that sorts. */
export type FigureSort = "p50" | "p99" | "tail" | "rate" | "cost" | "runs";

/** Each figure column's first direction: the best first (the fastest, the narrowest tail, the most throughput, the cheapest, the most Runs and the fewest failed). */
export const FIGURE_FIRST: Record<FigureSort, Direction> = { p50: "ascending", p99: "ascending", tail: "ascending", rate: "descending", cost: "ascending", runs: "descending" };

/**
 * The value a row sorts by in a figure column: what the cell shows, a time per operation (or per
 * one of a repetition's parts, as it is shown), the ratio, the rate, the cost (grouped by its unit)
 * or the count; null
 * where the cell shows a dash, which sorts last.
 */
export function figureSortValue(op: Pick<OpData, "cost" | "per" | "perCount">, row: OpRow, key: FigureSort, cells = rowCells(op, row)): SortValue {
	if (key === "runs") return runsSortValue(row.counted, row.failed);
	if (!isFig(cells[key])) return null;
	const per = op.perCount?.count ?? 1;
	switch (key) {
		case "p50":
			return (p50Of(row) ?? Number.NaN) / per;
		case "p99":
			return (row.q?.[3] ?? Number.NaN) / per;
		case "tail":
			return tail(row.q?.[0] ?? null, row.q?.[3] ?? null)?.ratio ?? null;
		case "rate":
			return row.rate;
		case "cost":
			// Among the unit costs of its unit and basis only (the unit the cell shows: "/1M ops·core" is
			// not "/1M ops"): a showdown's rows may be of benchmarks priced in different units.
			return op.cost && isFig(cells.cost) ? grouped(cells.cost.unit, row.cost) : null;
	}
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
	const remoteEc2 = /^ec2_api_([a-z]+)_([a-z]+)_(\d+)$/.exec(service);
	if (remoteEc2) return `EC2 API ${remoteEc2[1]}-${remoteEc2[2]}-${remoteEc2[3]}`;
	return service.replace(/_/g, " ");
}

/** The words for a param's named values, where its own name does not read (s3_throughput's key_mode "spread_prefix"). */
const WORDS: Record<string, Record<string, string>> = {
	key_mode: { single: "single key", single_prefix: "one prefix", spread_prefix: "spread prefixes" },
	scheme: { https: "HTTPS", http: "HTTP" },
	checksum: { sha256: "SHA-256", crc32c: "CRC32C" },
	payload_hash: { unsigned: "unsigned payload", sha256: "SHA-256 payload", crc32c: "CRC32C payload" },
	mode: { put: "PUT", mpu: "multipart upload" },
};

const BYTES = new Set(["size_bytes", "object_bytes", "request_bytes", "file_bytes", "span_bytes", "bytes_per_sample", "max_total_bytes", "chunk_bytes"]);

/** A dim's value in a few words, as its pill and its badge say it. */
export function valueLabel(key: string, value: Scalar | null): string {
	if (key === "service") return serviceLabel(value as string | null);
	if (value === null) {
		if (key === "aged_days") return "not aged";
		if (key === "key_pool_size") return "one key";
		if (key === "from") return "unknown Region";
		if (key === "az") return "unknown AZ";
		if (key === "part_bytes") return "one PUT";
		// s3_throughput's Range GET: one full object per sample, no timed window (its row's note says its deadline).
		if (key === "duration_ms") return "one full object";
		return "none";
	}
	if (key === "range_bytes" && typeof value === "number") {
		if (value === 0) return "whole object";
		const b = formatBytes(value);
		return `${b.full} ${b.unit} ranges`;
	}
	if (key === "part_bytes" && typeof value === "number") {
		const b = formatBytes(value);
		return `${b.full} ${b.unit} parts`;
	}
	if (key === "duration_ms" && typeof value === "number") return `${millis(value)} window`;
	if (WORDS[key]?.[String(value)]) return WORDS[key]![String(value)]!;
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
			return `${value}-day aged`;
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
		case "az":
			return String(value);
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
export const tailTitle = (op: Pick<OpData, "perCount">, label: string, name: string, ns: number) => `${label}: ${name} ${exactly(time(op, ns))}`;

/** A run-to-run spread point's title, for a benchmark that times a loop. */
export const spreadTitle = (op: Pick<OpData, "per" | "perCount">, label: string, name: string, ns: number, row?: Pick<OpRow, "per">) => `${label}: ${name} ${exactly(time(op, ns))} per ${repetitionLabel(op, row)}`;

/** A daily history point's title: the row's figure of one Run, per what the row times. */
export const historyTitle = (op: OpData, row: OpRow, label: string, moment: string, ns: number) => `${label} · ${moment} · ${exactly(time(op, ns))} per ${perLabel(op, row)}`;

/** The most curves the saturation chart draws: as many as the palette has colours. */
export const MAX_CURVES = 8;

/**
 * A sweep page's curves among ROWS: each group of Series that differ only in the sweep and have both
 * a rate and a P99, one point per sweep value (the row with the most counted Runs, as the timetable
 * chooses), walked in order. At most MAX_CURVES, those holding a CHECKED row first; `total` is how
 * many groups there were.
 */
export function sweepCurves(op: OpData, rows: readonly OpRow[], checked: readonly string[]): { curves: { key: string; points: OpRow[] }[]; total: number } {
	const sweep = op.sweep!;
	const groups = new Map<string, OpRow[]>();
	for (const row of rows) {
		if (row.rate === null || row.q?.[3] == null) continue;
		const key = groupLabel(op, row);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	const all = [...groups.entries()];
	const holds = (members: OpRow[]) => members.some((row) => checked.includes(row.id));
	const picked = [...all.filter(([, m]) => holds(m)), ...all.filter(([, m]) => !holds(m))].slice(0, MAX_CURVES);
	// Kept in the page's order, so a curve's colour does not move when a row is checked.
	const order = new Map(all.map(([key], i) => [key, i]));
	picked.sort((a, b) => order.get(a[0])! - order.get(b[0])!);
	const curves = picked.map(([key, members]) => {
		const at = new Map<string, OpRow>();
		for (const row of members) {
			const v = JSON.stringify(row.p[sweep] ?? op.fixed[sweep]);
			const had = at.get(v);
			if (!had || row.counted > had.counted) at.set(v, row);
		}
		return { key, points: [...at.values()].sort((a, b) => Number(a.p[sweep] ?? 0) - Number(b.p[sweep] ?? 0)) };
	});
	return { curves, total: all.length };
}

/** What the saturation chart says when it leaves groups out. */
export const omittedNote = (shown: number, total: number) => `Showing ${shown} of ${total} groups — filter above to narrow`;

/** The sweep's points with a rate but no P99, which the chart cannot place: named, or null when there are none. */
export function noP99Note(op: OpData, rows: readonly OpRow[], filter: Record<string, Scalar | null>): string | null {
	const missing = rows.filter((row) => row.rate !== null && row.q?.[3] == null);
	if (missing.length === 0) return null;
	return `Not plotted, no P99: ${missing.map((row) => `${groupName(op, row, filter)}, ${leadLabel(op, row)}`).join("; ")}`;
}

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

/** A column of an operation page's table that sorts: every one but the checkbox's. */
export type OpSort = "lead" | "variant" | "machine" | FigureSort;

/** Each column's first direction: words (and a sweep's steps) from the first, figures the best first. */
export const OP_FIRST: Record<OpSort, Direction> = { lead: "ascending", variant: "ascending", machine: "ascending", ...FIGURE_FIRST };

/**
 * The value a row sorts by in KEY's column: its machine type, its Service or its step of the sweep
 * (a number); its badges (BADGES as the filter names them); or what its figure cell shows. Null for
 * a dash, or no badges, which sorts last.
 */
export function opSortValue(op: OpData, row: OpRow, key: OpSort, badges: readonly string[]): SortValue {
	switch (key) {
		case "lead": {
			if (op.kind === "machine") return row.type;
			if (op.kind === "sweep" && op.sweep) {
				const v = Number(row.p[op.sweep] ?? op.fixed[op.sweep]);
				return Number.isFinite(v) ? v : leadLabel(op, row);
			}
			return leadLabel(op, row);
		}
		case "variant":
			return rowBadges(op, row, badges).join(" ") || null;
		case "machine":
			return row.type;
	}
	return figureSortValue(op, row, key);
}
