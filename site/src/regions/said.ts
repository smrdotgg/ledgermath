// How /regions says its figures, in one place, so that the page (./Page.tsx) and the build's check
// of its figures (scripts/check-figures.ts) say them alike: which matrix a choice of the controls
// shows, the figure a cell shows for the chosen percentile, its title, the caption, and the
// Same-AZ vs Cross-AZ card's rows. Nothing here computes a figure but the card's P99/P50 (as the
// home timetable says it, of the two percentiles one Method published for the same Series): every
// other is a cell's, said in another unit at most.
import type { AzCard, AzFigure, AzKey, Cells, MatrixKey, Shown, TimetableCell, TimetableRow } from "../data";
import { opPath } from "../data/ops";
import { type SiteWindow, WINDOW_LABELS } from "../data/windows";
import { costSaid, duration, exactly, rate, tail } from "../home/format";

export type Measure = "throughput" | "warm" | "aged" | "tcp" | "tls";
export type Pct = "p50" | "p99" | "p99_9";

/** The measures, as their pills say them. */
export const MEASURES: readonly { id: Measure; pill: string }[] = [
	{ id: "throughput", pill: "S3 Throughput" },
	{ id: "warm", pill: "S3 Repeated-key GET" },
	{ id: "aged", pill: "S3 Aged Read-once GET" },
	{ id: "tcp", pill: "TCP RTT" },
	{ id: "tls", pill: "TLS 1.3 Handshake" },
];

/** The percentiles a latency matrix offers, as their pills say them. */
export const PCTS: readonly { id: Pct; pill: string }[] = [
	{ id: "p50", pill: "P50" },
	{ id: "p99", pill: "P99" },
	{ id: "p99_9", pill: "P99.9" },
];

export type View = "heatmap" | "reciprocity" | "given" | "diagonal" | "race";

/** The views of the matrix, as their pills say them: the heatmap first, and the default. */
export const VIEWS: readonly { id: View; pill: string }[] = [
	{ id: "heatmap", pill: "Heatmap" },
	{ id: "reciprocity", pill: "Reciprocity" },
	{ id: "given", pill: "Given vs received" },
	{ id: "diagonal", pill: "Same vs cross" },
	{ id: "race", pill: "Race" },
];

/** Every word of the controls: what check-figures holds to be the page's own. */
export const CONTROL_WORDS = [...MEASURES.map((m) => m.pill), ...PCTS.map((p) => p.pill), "16", "64", "reused", "new"];

/** The matrix the controls choose. */
export function matrixKey(measure: Measure, conns: 16 | 64, connection: "reused" | "new"): MatrixKey {
	switch (measure) {
		case "throughput":
			return conns === 16 ? "s3-throughput-16" : "s3-throughput-64";
		case "warm":
			return `s3-get-${connection}`;
		case "aged":
			return `s3-get-aged-${connection}`;
		case "tcp":
			return "tcp-rtt";
		case "tls":
			return "tls-rtt";
	}
}

const pctPill = (pct: Pct) => PCTS.find((p) => p.id === pct)!.pill;

/** The figure a cell shows: its median rate for throughput, else the chosen percentile, in nanoseconds. */
export const cellValue = (measure: Measure, c: TimetableCell | null, pct: Pct): number | null => (!c ? null : measure === "throughput" ? c.rate : c[pct]);

/** A figure of MEASURE as a cell says it: a rate, or a time in nanoseconds. */
export const shownOf = (measure: Measure, row: Pick<TimetableRow, "perCount">, v: number): Shown => (measure === "throughput" ? rate(v) : duration(v, row, 3));

/** The cell's figure as the page says it, or null for a dash. */
export function cellShown(measure: Measure, row: Pick<TimetableRow, "perCount">, c: TimetableCell | null, pct: Pct): Shown | null {
	const v = cellValue(measure, c, pct);
	return v === null ? null : shownOf(measure, row, v);
}

/** Why a cell that has a Series shows a dash: its own reason, or that the Method gives no such percentile yet. */
function whyNone(measure: Measure, c: TimetableCell, pct: Pct): string {
	if (measure === "throughput") return c.absent ?? "no median rate yet";
	if (c.p50 === null) return c.absent ?? "no median yet";
	const of = c.method === "ops_v1" ? "operations" : "requests";
	return `no ${pctPill(pct)} yet: too few ${of} for it so far`;
}

/** A cell's title: every digit of its figure, or why it shows none. ABSENT is the matrix's word for a pair it has no Series of. */
export function cellTitle(measure: Measure, row: Pick<TimetableRow, "perCount">, from: string, to: string, c: TimetableCell | null, pct: Pct, absent?: string): string {
	const s = cellShown(measure, row, c, pct);
	if (s) return `${from} → ${to}: ${exactly(s)}`;
	if (!c) return `${from} → ${to}: ${absent ?? "not measured"}`;
	return `${from} → ${to}: ${whyNone(measure, c, pct)}`;
}

/** The line above the matrix: what it measures, and which figure it shows. */
export const caption = (measure: Measure, row: Pick<TimetableRow, "label">, pct: Pct) => `${row.label} · ${measure === "throughput" ? "16 MiB objects · median rate" : pctPill(pct)}`;

// ---------------------------------------------------------------- still collecting

/** The matrices' schedule: every Region boots once every 12 hours, and each boot gives a latency Series 50 operations. */
export const BOOT_HOURS = 12;
export const OPS_PER_BOOT = 50;
/** More dashes than this of the 49, and the line above the matrix says it is still collecting. */
export const COLLECTING_ABOVE = 8;
/** The operations a figure needs: a median two, P99 a hundred, P99.9 a thousand. */
const NEEDS: Record<Pct, number> = { p50: 2, p99: 100, p99_9: 1000 };
/** An aged Run counts only once objects seeded two days earlier exist. */
const AGED_WAIT_HOURS = 48;
const WINDOW_DAYS: Record<SiteWindow, number> = { "1d": 1, "7d": 7, "30d": 30, "365d": 365, all: Number.POSITIVE_INFINITY };
/** The most operations window W can hold of one Series. */
const capacity = (w: SiteWindow) => WINDOW_DAYS[w] * (24 / BOOT_HOURS) * OPS_PER_BOOT;

/** A wait said in hours up to three days, else in days. */
export const etaSaid = (hours: number) => (hours <= 72 ? `~${hours} hours` : `~${Math.round(hours / 24)} days`);

/** The hours until cell C has a figure at NEED operations, at the schedule's pace. */
function hoursFor(measure: Measure, c: TimetableCell | null, need: number): number {
	const counted = c?.counted ?? 0;
	const boots = Math.max(1, Math.ceil((need - counted * OPS_PER_BOOT) / OPS_PER_BOOT));
	const wait = measure === "aged" && counted === 0 ? AGED_WAIT_HOURS - BOOT_HOURS : 0;
	return wait + boots * BOOT_HOURS;
}

/**
 * The few words beside the caption while more than COLLECTING_ABOVE cells of the matrix shown are
 * dashes: when the slowest of them should have its figure, or the window it needs when WINDOW
 * cannot hold enough operations for it (P99.9 in a day or a week). Null when the matrix is filled.
 */
export function collecting(measure: Measure, cells: readonly Cells[], pct: Pct, window: SiteWindow, available: readonly SiteWindow[]): string | null {
	const missing = cells.flat().map((c) => ("id" in c ? c : null)).filter((c) => cellValue(measure, c, pct) === null);
	if (missing.length <= COLLECTING_ABOVE) return null;
	const need = measure === "throughput" ? NEEDS.p50 : NEEDS[pct];
	if (need > capacity(window)) {
		const longer = available.find((w) => need <= capacity(w));
		if (longer) return `${pctPill(pct)} needs the ${WINDOW_LABELS[longer].short} window`;
	}
	return `Collecting data · ${etaSaid(Math.max(...missing.map((c) => hoursFor(measure, c, need))))}`;
}

// ---------------------------------------------------------------- the Same-AZ vs Cross-AZ card

export type AzSaid = { text: string; title: string } | { dash: string };

/** One row of the card: its label, the operation page it links to (null when the tree has no Series of it, so no such page), and each scope's figure. */
export type AzRow = { label: string; href: string | null; by: Record<AzKey, AzSaid> };

const AZ_WORDS: Record<AzKey, string> = { same: "same AZ", cross: "cross AZ" };

function figure(f: AzFigure, at: AzKey, what: string, value: (c: TimetableCell) => Shown | { short: string; unit: string; title: string } | null): AzSaid {
	if (!f.cell) return { dash: `${AZ_WORDS[at]}, ${what}: ${f.absent ?? "not measured"}` };
	const v = value(f.cell);
	if (!v) return { dash: `${AZ_WORDS[at]}, ${what}: ${f.cell.absent ?? "no figure yet"}` };
	const detail = "title" in v ? v.title : exactly(v);
	return { text: v.unit ? `${v.short} ${v.unit}` : v.short, title: `${AZ_WORDS[at]}, ${what}: ${detail} · ${f.machine}${f.cell.az ? `, ${f.cell.az}` : ""}` };
}

const both = (f: (at: AzKey) => AzSaid): Record<AzKey, AzSaid> => ({ same: f("same"), cross: f("cross") });
/** The operation page of BENCHMARK when either figure has a Series of it: the build makes one for each benchmark of the tree. */
const page = (benchmark: string, by: Record<AzKey, AzFigure>) => (by.same.cell || by.cross.cell ? opPath(benchmark) : null);

/** The card's rows, in order: RTT P50 and P99 and their ratio, throughput by streams, the transfer price. */
export function azRows(card: AzCard): AzRow[] {
	const ns = (v: number | null) => (v === null ? null : duration(v, {}, 4));
	const rows: AzRow[] = [
		{ label: "RTT P50", href: page("net_rtt", card.rtt), by: both((at) => figure(card.rtt[at], at, "TCP round trip P50", (c) => ns(c.p50))) },
		{ label: "RTT P99", href: page("net_rtt", card.rtt), by: both((at) => figure(card.rtt[at], at, "TCP round trip P99", (c) => ns(c.p99))) },
		{
			label: "RTT P99/P50",
			href: page("net_rtt", card.rtt),
			by: both((at) =>
				figure(card.rtt[at], at, "TCP round trip P99/P50", (c) => {
					const t = tail(c.p50, c.p99);
					return t ? { short: t.text, unit: "", title: `P99/P50 = ${t.ratio.toFixed(2)}` } : null;
				}),
			),
		},
	];
	for (const t of card.throughput) {
		const what = `${t.streams} stream${t.streams === 1 ? "" : "s"}`;
		rows.push({ label: `Throughput, ${what}`, href: page("net_throughput", t.by), by: both((at) => figure(t.by[at], at, `TCP throughput, ${what}`, (c) => (c.rate === null ? null : rate(c.rate)))) });
	}
	rows.push({
		label: "Transfer",
		href: page("net_rtt", card.rtt),
		by: both((at) => figure(card.rtt[at], at, "transfer price", (c) => (c.cost === null ? null : { ...costSaid("transfer_usd_per_gb", c.cost), unit: "/GB" }))),
	});
	return rows;
}

/** The machine types the card's figures are of, in the order the peers' list prefers them. */
export function azMachines(card: AzCard): string[] {
	const all = [card.rtt.same, card.rtt.cross, ...card.throughput.flatMap((t) => [t.by.same, t.by.cross])];
	return [...new Set(all.filter((f) => f.cell).map((f) => f.machine!))];
}

/** The card's note: where and on what. */
export const azNote = (card: AzCard) => {
	const machines = azMachines(card);
	return `EC2 to EC2 in ${card.region}${machines.length ? ` · ${machines.join(", ")}` : ""}`;
};
