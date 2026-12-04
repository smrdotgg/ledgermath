// What a race chart (./RaceChart.tsx) races, and every word it may say: its lanes, each a Series'
// figure said as the page beside it says it (../op/said's time and rate, every digit in its title),
// which race an operation page shows for its checked rows, how long each lane's crossing takes on
// screen, and the race's caption. Plain TypeScript with no DOM, so that the pages, the build's check
// of the figures (scripts/check-figures.ts) and the tests read the same words.
import type { OpData, OpRow } from "../data/ops";
import { exactly, rate, said } from "../home/format";
import { tailTitle, time } from "../op/said";
import { chunkFor, chunkSaid, offersRealTime, slowMotion, speedSaid, tempoSaid } from "./math";

type Loose = Record<string, any>;

/** A latency race (each crossing one operation, slowed) or a throughput race (each crossing a chunk, in real time). */
export type RaceKind = "latency" | "throughput";

/** One figure a lane races at: nanoseconds (latency) or bytes per second (throughput), its words, and its title with every digit. */
export type RaceFigure = { v: number; text: string; title: string };

/**
 * One lane: its key (stable while the page shows it), its name, exactly as the page says it
 * elsewhere (the chart clips it; it never cuts its text), its colour, the figure it races at, and
 * where the race offers a second percentile, that one (ALT: the P99). MEDIAN is the P50 a live tail's
 * draws are judged against (a draw of twice it or more is of the tail); ARIA what an interactive lane
 * is named (default its title).
 */
export type RaceLane = { key: string; label: string; color: string; main: RaceFigure; alt?: RaceFigure; median?: number | null; aria?: string };

/**
 * A race: its kind and lanes, and SPAN, every other figure (nanoseconds) the race may show behind a
 * switch outside the chart (/regions' percentile pills: each lane's P50, P99 and P99.9), so that its
 * one slow-motion factor is chosen for all of them and a slower figure is always slower on screen.
 */
export type Race = { kind: RaceKind; lanes: RaceLane[]; span?: readonly number[] };

/** The colour of the Nth lane, or of an operation page's Nth checked row: the timetable's machine palette and a ninth, which only charts use. */
export const colorOf = (n: number) => `var(--mc-${n % 9})`;

/** The figure a lane races at in MODE: its P99 where the mode asks for it and the lane has one. */
export const figureOf = (lane: RaceLane, mode: "main" | "alt"): RaceFigure => (mode === "alt" && lane.alt ? lane.alt : lane.main);

// ---------------------------------------------------------------- lanes from an operation's rows

/** A latency figure's words in a lane: the row's own time, three significant digits ("61.2 µs"). */
const timeText = (op: Pick<OpData, "perCount">, ns: number) => said(time(op, ns, 3));

/** A row's latency lane: its P50 per operation, and its P99; null without a positive P50. */
export function latencyLane(op: Pick<OpData, "perCount">, row: OpRow, key: string, label: string, color: string): RaceLane | null {
	const p50 = row.q?.[0] ?? null;
	if (p50 === null || !(p50 > 0)) return null;
	const p99 = row.q?.[3] ?? null;
	return {
		key,
		label,
		color,
		main: { v: p50, text: timeText(op, p50), title: tailTitle(op, label, "P50", p50) },
		...(p99 !== null && p99 > 0 ? { alt: { v: p99, text: timeText(op, p99), title: tailTitle(op, label, "P99", p99) } } : {}),
		median: p50,
	};
}

/** A rate lane's title: the row's median throughput, every digit. */
export const rateTitle = (label: string, bps: number) => `${label}: median ${exactly(rate(bps))}`;

/** A row's throughput lane: its median rate; null without a positive rate. */
export function rateLane(row: OpRow, key: string, label: string, color: string): RaceLane | null {
	if (row.rate === null || !(row.rate > 0)) return null;
	return { key, label, color, main: { v: row.rate, text: said(rate(row.rate)), title: rateTitle(label, row.rate) } };
}

/** The most one lane's figure may be of another's for an operation page to race them: past it, a linear track reads as a blur and a crawl. */
export const MAX_SPREAD = 250;

/** The machine-type pages that race their checked rows: an idle disk's latency, a few clean figures apart. */
const LATENCY_PAGES = new Set(["disk_read_latency", "disk_write_latency"]);

/**
 * The race an operation page shows for ROWS, or null: a throughput race on net_throughput, and on a
 * sweep page where every row has a rate; a latency race on any other sweep or Service page and on
 * an idle disk's; none on the other machine-type pages.
 */
export function opRaceKind(op: Pick<OpData, "benchmark" | "kind">, rows: readonly OpRow[]): RaceKind | null {
	if (op.benchmark === "net_throughput") return "throughput";
	if (op.kind === "sweep") return rows.length > 0 && rows.every((row) => row.rate !== null && row.rate > 0) ? "throughput" : "latency";
	if (op.kind === "service" || LATENCY_PAGES.has(op.benchmark)) return "latency";
	return null;
}

/**
 * An operation page's race of its checked ROWS, each named LABEL and coloured COLOR as the page's
 * other charts name and colour it: shown only where two rows or more have a positive figure, no
 * more than MAX_SPREAD apart.
 */
export function opRace(op: Pick<OpData, "benchmark" | "kind" | "perCount">, rows: readonly OpRow[], label: (row: OpRow) => string, color: (row: OpRow) => string): Race | null {
	const kind = opRaceKind(op, rows);
	if (!kind) return null;
	const lanes = rows.flatMap((row) => {
		const lane = kind === "throughput" ? rateLane(row, row.id, label(row), color(row)) : latencyLane(op, row, row.id, label(row), color(row));
		return lane ? [lane] : [];
	});
	if (lanes.length < 2) return null;
	const vs = lanes.map((l) => l.main.v);
	if (Math.max(...vs) / Math.min(...vs) > MAX_SPREAD) return null;
	return { kind, lanes };
}

/** The tally a Series file pools for a figure of METHOD, with its histogram: ops v1's METRIC (else its first), or the requests Methods' total. */
export function tallyOf(method: string, metric: string | null | undefined, file: Loose | null | undefined): Loose | null {
	const d = file?.derivations?.[method] as Loose | undefined;
	const metrics = (d?.pool?.metrics ?? {}) as Record<string, Loose>;
	const t = (method === "ops_v1" ? metrics[metric ?? Object.keys(metrics).sort()[0] ?? ""] : d?.pool?.phases?.total) as Loose | undefined;
	return Array.isArray(t?.histogram) && t.histogram.length ? t : null;
}

// ---------------------------------------------------------------- the race's timing and words

/** The speed switch's two words. */
export const SLOW_MO = "Slow-mo";
export const REAL_TIME = "1× real time";

/**
 * How long each lane's crossing takes on screen, in seconds, in MODE: a latency race slowed by one
 * clean factor for every lane and both percentiles, and every figure of the race's SPAN (so that
 * the P99s are visibly slower than the P50s), or by none where REAL asks for real time; a throughput race moving one clean chunk a
 * crossing, always in real time. AUTO is the factor the race would choose; OFFER whether it offers
 * real time.
 */
export function raceTiming(race: Race, mode: "main" | "alt", real: boolean): { s: number; auto: number; chunk: number; periods: number[]; offer: boolean } {
	const values = race.lanes.map((l) => figureOf(l, mode).v);
	if (race.kind === "throughput") {
		const chunk = chunkFor(race.lanes.map((l) => l.main.v));
		return { s: 1, auto: 1, chunk, periods: values.map((v) => chunk / v), offer: false };
	}
	const all = [...race.lanes.flatMap((l) => [l.main.v, ...(l.alt ? [l.alt.v] : [])]), ...(race.span ?? []).filter((v) => v > 0 && Number.isFinite(v))];
	const auto = slowMotion(all);
	const offer = offersRealTime(auto, Math.max(...all));
	const s = real && offer ? 1 : auto;
	return { s, auto, chunk: 0, periods: values.map((v) => v * 1e-9 * s), offer };
}

/**
 * The line under a race's controls: what a crossing is, and at what speed it plays. WHICH names the
 * figure ("P50"); LIVE says the crossings are draws from the histogram; SPEED is the reader's slider
 * (default 1×), so that the line says the pace the balls truly run at: the race's slow motion
 * divided by it ("2,000× slow motion" for a 10,000× race at 5×), or how much faster than real time.
 */
export function raceCaption(kind: RaceKind, o: { which: string; s: number; chunk: number; live: boolean; speed?: number }): string {
	const tempo = tempoSaid(kind === "throughput" ? 1 : o.s, o.speed ?? 1);
	if (kind === "throughput") return `${chunkSaid(o.chunk)} per crossing · ${tempo}`;
	const what = o.live ? "each crossing one operation drawn from the pooled histogram" : `each crossing one operation at its ${o.which}`;
	return `${what} · ${tempo}`;
}

/** The speed slider's name, and its readout as the built page shows it (the race's own pace). */
export const SPEED = "Speed";
export const SPEED_HOME = speedSaid(1);

/**
 * The note a live tail adds to its caption while lanes lack a histogram: HELD of ALL lanes hold one,
 * WAITING says the rest are on their way, and WHICH names the figure the rest race at meanwhile (the
 * P50, or /regions' percentile): none once every lane holds one.
 */
export function liveNote(held: number, all: number, waiting: boolean, which: string): string {
	if (held >= all) return "";
	if (waiting) return "loading the histograms…";
	return held === 0 ? `no histogram held yet: every lane at its ${which}` : `lanes without a histogram at their ${which}`;
}

/** The credit under every race, in plain words. */
export const RACE_CREDIT = "After Ben Dicken's bouncing latency balls.";

/**
 * Every word with a digit a race of RACE may show, on load or once the reader has pressed its
 * controls (the names WHICH and ALT give its two figures): each lane's name, figures and titles,
 * every caption at the race's own pace, the speed switch and the slider's readout at 1×. What
 * scripts/check-figures.ts holds a page's race to.
 */
export function raceTexts(race: Race, which = "P50", alt = "P99"): string[] {
	const out = new Set<string>([REAL_TIME, SPEED_HOME]);
	for (const l of race.lanes) {
		out.add(l.label);
		for (const f of [l.main, ...(l.alt ? [l.alt] : [])]) {
			out.add(f.text);
			out.add(f.title);
		}
	}
	for (const mode of ["main", "alt"] as const)
		for (const real of [false, true]) {
			const t = raceTiming(race, mode, real);
			for (const live of [false, true]) out.add(raceCaption(race.kind, { which: mode === "alt" ? alt : which, s: t.s, chunk: t.chunk, live }));
		}
	return [...out];
}
