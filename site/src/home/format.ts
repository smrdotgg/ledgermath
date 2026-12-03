// How the timetable says its figures: through ../data's helpers, which change a figure's unit
// exactly on its decimal text and give every digit beside the rounded form (`full`, for a title).
// The one figure the page makes itself is P99 ÷ P50 of two percentiles one Method published for
// the same Series, shown beside them; everything else is a change of unit.
import { type CostKey, COST_UNITS, formatDuration, formatDurationPerUnit, formatRate, plain, roundSignificant, type Shown, type TimetableRow, trim } from "../data";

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

/** P99 ÷ P50, to one decimal, for the tail's badge; null when either is missing. */
export function tail(p50: number | null, p99: number | null): { ratio: number; text: string } | null {
	if (p50 === null || p99 === null || p50 <= 0) return null;
	const ratio = p99 / p50;
	return { ratio, text: `×${ratio.toFixed(1)}` };
}

/** Where a time lands on a log10 axis from 10^lo to 10^hi nanoseconds, as a share from 0 to 1 (drawing only). */
export const logShare = (ns: number, lo: number, hi: number) => Math.min(1, Math.max(0, (Math.log10(Math.max(ns, 1e-3)) - lo) / (hi - lo)));
