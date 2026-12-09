// How the showdowns (./Page.tsx) say their figures: each through ../op/said's cells, which change a
// figure's unit at most and give every digit in the title; and every other word with a digit the
// pages show (labels, badges, notes, the charts' titles), listed by knownWords, which
// scripts/check-figures.ts holds the pages to. Plain TypeScript, so the checks import it.
import { formatCount } from "../data";
import { type Column, type CompareEntry, type CompareSection, entryRow, SHOWDOWNS, type ShowdownCard, type ShowdownData, type ShowdownStatus, statusOf } from "../data/compare";
import { opMeta, type OpData, type OpRow, speedOf } from "../data/ops";
import { exactly, type PerTb } from "../home/format";
import { colorOf, latencyLane, type Race, raceTexts, rateLane } from "../race/lanes";
import type { Direction, SortValue } from "../tables/sort";
import { type Cell, type Fig, FIGURE_FIRST, figureSortValue, groupName, hostTitle, isFig, leadLabel, PERCENTILES, phaseTitle, rowCells, SPREAD, spreadTitle, sweepCurves, noP99Note, omittedNote, sweepTitle, tailTitle, time, valueLabel, configLines, spreadSubtitle } from "../op/said";
import { buildSaturationModel, SATURATION_HEADING, saturationKnownTexts, saturationKnownTitles } from "../op/saturation";

export type Units = Pick<OpData, "cost" | "per" | "perCount"> & Partial<Pick<OpData, "benchmark">>;

export const COLUMN_HEAD: Record<Column, string> = { p50: "P50", p99: "P99", tail: "P99/P50", rate: "Rate", cost: "Unit cost" };

/**
 * An entry's cells, one per column, and its Runs: its Series' figures as an operation page says them
 * (rowCells), and P99 ÷ P50 as the home timetable says it (the one figure a page makes, of two
 * percentiles one Method published for the same Series). An entry with no Series has a dash in every
 * column, saying why; an entry whose Series has no figure yet says what it waits for.
 */
export function entryCells(op: Units | undefined, row: OpRow | null, entry: Pick<CompareEntry, "why" | "pending">): { cells: Record<Column, Cell>; perTb: PerTb | null; runs: Fig | null } {
	if (!row || !op) {
		const d: Cell = { why: entry.why ?? "no Series" };
		return { cells: { p50: d, p99: d, tail: d, rate: d, cost: d }, perTb: null, runs: null };
	}
	const c = rowCells(op, row);
	const cells: Record<Column, Cell> = { p50: c.p50, p99: c.p99, tail: c.tail, rate: c.rate, cost: c.cost };
	if (entry.pending && speedOf(row) === null) {
		for (const key of ["p50", "p99", "tail", "rate"] as const) {
			const cell = cells[key];
			if (!isFig(cell)) cells[key] = { why: `${cell.why}: ${entry.pending}` };
		}
	}
	return { cells, perTb: isFig(cells.cost) ? c.perTb : null, runs: c.runs };
}

/** A column a showdown's table sorts by: every one but the colour's. */
export type CompareSort = "setup" | "variant" | "machine" | Column | "runs";

/** Each column's first direction: words A to Z, figures the best first. */
export const COMPARE_FIRST: Record<CompareSort, Direction> = { setup: "ascending", variant: "ascending", machine: "ascending", ...FIGURE_FIRST };

/** An entry of a section's table as the page draws it: its place in the section (which its colour and data-entry keep, whatever the order), its Series and its cells. */
export type EntryItem = { entry: CompareEntry; i: number; op: OpData | undefined; row: OpRow | null } & ReturnType<typeof entryCells>;

/** The entries of SECTION, in its order, each with its Series and cells. */
export function entryItems(show: Pick<ShowdownData, "ops">, section: Pick<CompareSection, "entries">): EntryItem[] {
	return section.entries.map((entry, i) => {
		const op = show.ops[entry.benchmark];
		const row = entry.id ? (op?.rows.find((r) => r.id === entry.id) ?? null) : null;
		return { entry, i, op, row, ...entryCells(op, row, entry) };
	});
}

/** The badges an entry's Variant cell shows. */
export const entryBadges = (entry: Pick<CompareEntry, "badges" | "machine" | "preferred">) => [...entry.badges, ...(entry.machine && entry.machine !== entry.preferred ? [`instead of ${entry.preferred}`] : [])];

/** The value an entry sorts by in KEY's column: its label, its badges, its machine, or what its cell shows; null for a dash (and no badges), which sorts last. */
export function entrySortValue(item: EntryItem, key: CompareSort): SortValue {
	switch (key) {
		case "setup":
			return item.entry.label;
		case "variant":
			return entryBadges(item.entry).join(" ") || null;
		case "machine":
			return item.row?.type ?? item.entry.preferred;
		case "runs":
			return item.runs && item.row ? figureSortValue(item.op!, item.row, "runs") : null;
	}
	if (!item.row || !item.op || !isFig(item.cells[key])) return null;
	return figureSortValue(item.op, item.row, key);
}

/** The figure a ladder's bar stands for: the P50 per operation, else the median time per repetition; and the P99 where there is one. */
export const ladderValues = (row: OpRow): { p50: number | null; p99: number | null } => ({ p50: row.q?.[0] ?? (row.method === "runs_v1" ? (row.runs?.[1] ?? null) : null), p99: row.q?.[3] ?? null });

/** The ladder's subtitle. */
export const LADDER_SUBTITLE = "P50 bar, P99 tick; log scale";

/**
 * What a ladder's bars are, entry by entry, in a line under it: a runs v1 Series' bar is the median
 * Run's time per repetition, with no P99; the others' the P50 and P99 of every operation, pooled.
 * Each entry is named with its last badge (what it echoes, or the handshake).
 */
export function ladderCaption(items: readonly { label: string; badges: readonly string[]; row: OpRow }[]): string | null {
	const name = (it: (typeof items)[number]) => (it.badges.length ? `${it.label} (${it.badges.at(-1)})` : it.label);
	const median = items.filter((it) => it.row.q?.[0] == null && it.row.method === "runs_v1");
	const pooled = items.filter((it) => it.row.q?.[0] != null);
	if (median.length === 0) return null;
	const parts = [`${median.map(name).join(", ")}: the median Run's time per repetition (runs v1), with no P99`];
	if (pooled.length) parts.push(`${pooled.map(name).join(", ")}: P50 and P99 of every operation, pooled across Runs`);
	return `${parts.join(". ")}.`;
}

/** A ladder mark's title. */
export const ladderTitle = (op: Units, label: string, which: "P50" | "P99", ns: number) => `${label}: ${which} ${exactly(time(op, ns))}`;

/** The words of a showdown's state, on its card and its page. */
export function statusWords(status: ShowdownStatus): { badge: string; line: string; notes: string[] } {
	const all = status.live === status.total;
	return {
		badge: all ? "live" : status.live === 0 ? "pending" : "partial",
		line: `${formatCount(status.live).full} of ${formatCount(status.total).full} figures live`,
		notes: [...status.fallbacks.map((f) => `${f.preferred} pending: shown on ${f.used.join(", ")}`), ...status.pending.map((p) => `No figure: ${p}`)],
	};
}

/** A row's own benchmark, as an OpData: the showdown's, or a section's sweep's. */
export const opOfRow = (show: Pick<ShowdownData, "ops">, row: OpRow): OpData | undefined => Object.values(show.ops).find((op) => op.rows.includes(row));

/** The entries of a section with a Series, with their rows. */
export function sectionRows(show: Pick<ShowdownData, "ops">, section: CompareSection): { entry: CompareEntry; row: OpRow; op: OpData }[] {
	return section.entries.flatMap((entry) => {
		const row = entryRow(show, entry);
		const op = show.ops[entry.benchmark];
		return row && op ? [{ entry, row, op }] : [];
	});
}

/**
 * A section's race (src/race): each entry with a Series as a lane, named by its label and coloured
 * as its row's swatch, at its P50 and P99 (a latency race) or its median rate (a throughput race);
 * null for a section that races nothing, or has fewer than two entries with the figure.
 */
export function sectionRace(show: Pick<ShowdownData, "ops">, section: Pick<CompareSection, "entries" | "race">): Race | null {
	const kind = section.race;
	if (!kind) return null;
	const lanes = section.entries.flatMap((entry, i) => {
		const row = entryRow(show, entry);
		const op = show.ops[entry.benchmark];
		if (!row || !op) return [];
		const lane = kind === "throughput" ? rateLane(row, String(i), entry.label, colorOf(i)) : latencyLane(op, row, String(i), entry.label, colorOf(i));
		return lane ? [lane] : [];
	});
	return lanes.length >= 2 ? { kind, lanes } : null;
}

/** The entry a showdown's Code & config shows: the first of its first section with a Series. */
export function primaryOf(show: Pick<ShowdownData, "ops" | "sections">): { entry: CompareEntry; row: OpRow; op: OpData } | null {
	for (const section of show.sections) {
		const first = sectionRows(show, section)[0];
		if (first) return first;
	}
	return null;
}

/** An operation page's name and benchmark, as a showdown's Code & config lists it. */
export const opLinkText = (benchmark: string) => `${opMeta(benchmark).title} (${benchmark}) →`;

/**
 * Every word with a digit a showdown's page may show beside its tables' figures (texts), and every
 * title (titles): its fixed words, its entries' labels and badges, its machines' facts, and the
 * titles of every mark its charts draw on load. MACHINES are the page's (PageData's).
 */
export function knownWords(show: ShowdownData, machines: readonly Parameters<typeof hostTitle>[0][]): { texts: Set<string>; titles: Set<string> } {
	const def = SHOWDOWNS.find((s) => s.slug === show.slug)!;
	const texts = new Set<string>([show.title, show.lede, ...Object.values(COLUMN_HEAD), ...PERCENTILES, ...SPREAD, "Tail: P50 → P99.9", "Saturation: throughput against P99", SATURATION_HEADING, "each phase's own P50, one scale", "No Series in this filter has both a rate and a P99.", LADDER_SUBTITLE]);
	const titles = new Set<string>(["Each phase's own P50 median"]);
	const words = statusWords(statusOf(show));
	texts.add(words.line);
	for (const n of words.notes) texts.add(n);
	for (const t of show.tradeoffs) {
		texts.add(t.who);
		for (const p of t.points) texts.add(p);
	}
	for (const m of show.more) texts.add(m.text);
	for (const section of def.sections) {
		texts.add(section.title);
		texts.add(section.note);
		if (section.sweep) texts.add(section.sweep.title);
	}
	for (const section of show.sections) {
		for (const entry of section.entries) {
			texts.add(entry.label);
			for (const b of entry.badges) texts.add(b);
			if (entry.machine) texts.add(entry.machine);
			texts.add(entry.preferred);
			if (entry.machine && entry.machine !== entry.preferred) texts.add(`instead of ${entry.preferred}`);
			texts.add(opLinkText(entry.benchmark));
		}
		const rows = sectionRows(show, section);
		for (const { entry, row, op } of rows) {
			for (const m of machines) if (m.instanceType === row.type) titles.add(hostTitle(m, row.az));
			if (section.charts.includes("tail")) {
				for (const [i, ns] of (row.q ?? []).entries()) if (ns !== null) titles.add(tailTitle(op, entry.label, PERCENTILES[i]!, ns));
				for (const [i, ns] of (row.runs?.slice(0, 3) ?? []).entries()) if (typeof ns === "number") titles.add(spreadTitle(op, entry.label, SPREAD[i]!, ns, row));
				texts.add(spreadSubtitle(rows[0]!.op, rows.map((r) => r.row)));
			}
			if (section.charts.includes("phases")) for (const [phase, ns] of Object.entries(row.phases ?? {})) titles.add(phaseTitle(entry.label, phase, ns));
			if (section.charts.includes("ladder")) {
				const v = ladderValues(row);
				if (v.p50 !== null) titles.add(ladderTitle(op, entry.label, "P50", v.p50));
				if (v.p99 !== null) titles.add(ladderTitle(op, entry.label, "P99", v.p99));
			}
		}
		const race = sectionRace(show, section);
		if (race) for (const t of raceTexts(race)) texts.add(t);
		if (section.charts.includes("ladder")) {
			const caption = ladderCaption(rows.filter(({ row }) => (ladderValues(row).p50 ?? 0) > 0).map(({ entry, row }) => ({ label: entry.label, badges: entry.badges, row })));
			if (caption) texts.add(caption);
		}
		if (section.sweep) {
			const op = section.sweep.op;
			const filter = sweepFilter(op);
			const checked = sweepChecked(show, section);
			const { curves, total } = sweepCurves(op, op.rows, checked);
			if (total > curves.length) texts.add(omittedNote(curves.length, total));
			const missing = noP99Note(op, op.rows, filter);
			if (missing) texts.add(missing);
			const model = buildSaturationModel(op, op.rows, filter, checked);
			for (const t of saturationKnownTexts(model, op)) texts.add(t);
			for (const t of saturationKnownTitles(model, op)) titles.add(t);
			for (const row of op.rows) {
				titles.add(sweepTitle(op, row, filter));
				texts.add(groupName(op, row, filter));
				texts.add(leadLabel(op, row));
			}
			for (const dim of op.dims) for (const v of dim.values) texts.add(valueLabel(dim.key, v));
		}
	}
	const primary = primaryOf(show);
	if (primary) {
		texts.add(`${primary.entry.label} · ${primary.row.type ?? "unknown machine"}`);
		for (const [k, v] of configLines(primary.op, primary.row)) {
			texts.add(k);
			texts.add(v);
		}
	}
	return { texts, titles };
}

/** A sweep chart's filter: every value of every dim (the chart draws all the sweep's Series). */
export const sweepFilter = (op: OpData) => Object.fromEntries(op.dims.map((dim) => [dim.key, "*" as const]));

/** The sweep's points checked on load: the section's own entries' Series, where the sweep holds them. */
export const sweepChecked = (show: Pick<ShowdownData, "ops">, section: CompareSection): string[] => {
	const ids = new Set(section.sweep?.op.rows.map((row) => row.id) ?? []);
	return section.entries.flatMap((entry) => (entry.id && ids.has(entry.id) ? [entry.id] : []));
};

/** The words with a digit the index may show beside its figures: each card's title and its headlines' labels. */
export function knownIndexWords(cards: readonly ShowdownCard[]): Set<string> {
	const texts = new Set<string>();
	for (const card of cards) {
		texts.add(card.title);
		for (const h of card.headlines) {
			texts.add(h.label);
			texts.add(h.section);
			if (h.row?.type) texts.add(h.row.type);
		}
	}
	return texts;
}
