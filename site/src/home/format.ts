// How the timetable says its figures: through ../data's helpers, which change a figure's unit
// exactly on its decimal text and give every digit beside the rounded form (`full`, for a title).
// The one figure the page makes itself is P99 ÷ P50 of two percentiles one Method published for
// the same Series, shown beside them; everything else is a change of unit. Below them, how "Latest
// runs" (./Page.tsx) says a round: its counts and pass rate, and its age.
import { type CostKey, COST_UNITS, formatCount, formatDuration, formatDurationPerUnit, formatRate, plain, roundSignificant, type Shown, type TimetableRow, trim } from "../data";

/** A time in nanoseconds as the row says it: per operation, or per one of a repetition's power-of-ten parts (mutex). */
export function duration(ns: number, row: Pick<TimetableRow, "perCount">, significant = 4): Shown {
	return row.perCount ? formatDurationPerUnit(ns, row.perCount, { significant }) : formatDuration(ns, { significant });
}

/** "4.181 ms", and its title: every digit, and the figure as the data give it. */
export const said = (s: Shown) => `${s.short} ${s.unit}`;
export const exactly = (s: Shown) => `${s.full} ${s.unit} (the data: ${s.source})`;

export const rate = (bps: number) => formatRate(bps);

/** A dollar figure economics v1 gives as a number, to three significant digits, and every digit. */
export function usd(value: number): { short: string; full: string } {
	const full = plain(value);
	return { short: trim(roundSignificant(full, 3)), full };
}

export function costSaid(key: CostKey, value: number) {
	const u = usd(value);
	return { short: `$${u.short}`, unit: COST_UNITS[key].short, title: `$${u.full} ${COST_UNITS[key].long}` };
}

/** P99 ÷ P50, to one decimal, for the tail's badge and the P99/P50 columns; null unless both are finite and above zero. */
export function tail(p50: number | null | undefined, p99: number | null | undefined): { ratio: number; text: string } | null {
	if (typeof p50 !== "number" || typeof p99 !== "number" || !Number.isFinite(p50) || !Number.isFinite(p99) || p50 <= 0 || p99 <= 0) return null;
	const ratio = p99 / p50;
	return { ratio, text: `×${ratio.toFixed(1)}` };
}

/** Where a time lands on a log10 axis from 10^lo to 10^hi nanoseconds, as a share from 0 to 1 (drawing only). */
export const logShare = (ns: number, lo: number, hi: number) => Math.min(1, Math.max(0, (Math.log10(Math.max(ns, 1e-3)) - lo) / (hi - lo)));

/**
 * A round's pass rate, the share of its Runs that did not fail: "100%" when none failed, else to
 * one decimal rounded down, so that a round with a failed Run never says 100%; null for a round
 * that made no Run.
 */
export function passRate(runs: number, failed: number): string | null {
	if (runs <= 0) return null;
	if (failed <= 0) return "100%";
	return `${(Math.floor(((runs - failed) * 1000) / runs) / 10).toFixed(1)}%`;
}

/** "a minute" or "4 minutes", said of N units of time. */
const units = (n: number, unit: string, one: string) => (n === 1 ? `${one} ${unit}` : `${n} ${unit}s`);

/**
 * How long ago THEN was at NOW (both in milliseconds since the epoch), as a person says it:
 * "just now", minutes up to an hour, hours up to a day, then days, months and years. A moment
 * after NOW (a clock behind the server's) is "just now". Either not a moment (NaN, from a date
 * that is not one) says nothing: "".
 */
export function ago(then: number, now: number): string {
	if (!Number.isFinite(then) || !Number.isFinite(now)) return "";
	const minutes = Math.floor(Math.max(0, now - then) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${units(minutes, "minute", "a")} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${units(hours, "hour", "an")} ago`;
	const days = Math.floor(hours / 24);
	if (days < 45) return `${units(days, "day", "a")} ago`;
	if (days < 365) return `${units(Math.round(days / 30.4375), "month", "a")} ago`;
	return `${units(Math.max(1, Math.floor(days / 365.25)), "year", "a")} ago`;
}

/** "1 machine" or "1,234 machines": N of a thing, its noun agreeing with N. */
const counted = (n: number, noun: string) => `${formatCount(n).full} ${n === 1 ? noun : `${noun}s`}`;

/** A round's counts: its machines, its Runs, and the share of them that passed, which the title says exactly. */
export function roundCounts(round: { boots: number; runs: number; failedRuns: number }): { text: string; title: string } {
	const pass = passRate(round.runs, round.failedRuns);
	const runs = `${counted(round.boots, "machine")} · ${counted(round.runs, "Run")}`;
	return {
		text: pass ? `${runs} · ${pass} pass` : runs,
		title: `${formatCount(round.runs - round.failedRuns).full} of ${counted(round.runs, "Run")} passed; ${formatCount(round.failedRuns).full} failed`,
	};
}
