/**
 * Pure formatting helpers for the Speed of Light timetable and Row Inspector.
 * Every numeric conversion goes through `../data/figures` (exact decimal text
 * shifting/halving) — no custom statistics or invented numbers.
 */

import {
	formatCount,
	formatDuration,
	formatDurationPerUnit,
	formatRate,
	formatUsd,
	group,
	halve,
	plain,
	roundSignificant,
	shift,
	type Shown,
	type TimetableCell,
	type TimetableRow,
	type UnitCostFigure,
} from "../data";

/** Exact effective P50 in nanoseconds (for ruler placement and P99/P50 ratio). */
export function effectiveP50Ns(row: TimetableRow, cell: TimetableCell): number | null {
	if (cell.p50Ns === null) return null;
	if (row.per && cell.method === "runs_v1") {
		return Number(formatDurationPerUnit(cell.p50Ns, row.per).value);
	}
	return cell.p50Ns;
}

/** Format a cell's duration (P50, P99, etc.), respecting `row.per` for runs_v1 loop benchmarks. */
export function showDuration(ns: number, per?: { count: number; of: string }, significant = 3): Shown {
	if (per) return formatDurationPerUnit(ns, per, { significant });
	return formatDuration(ns, { significant });
}

/** Exact log2 of a power-of-two request size (e.g. 4096 -> 12, 8192 -> 13). */
function exactLog2(bytes: number): number | null {
	if (!Number.isSafeInteger(bytes) || bytes <= 0 || (bytes & (bytes - 1)) !== 0) return null;
	return Math.round(Math.log2(bytes));
}

/** Format Rate / IOPS using exact decimal scaling (`formatRate` or `halve` by exact power of two). */
export function formatRateOrIops(cell: TimetableCell): { short: string; full: string } | null {
	if (cell.bytesPerSecond === null) return null;
	const rate = formatRate(cell.bytesPerSecond, { significant: 3 });

	if (cell.iopsRequestBytes !== null) {
		const bits = exactLog2(cell.iopsRequestBytes);
		if (bits !== null) {
			const exactIops = halve(plain(cell.bytesPerSecond), bits);
			const num = Number(exactIops);
			if (num >= 1000) {
				const k = shift(exactIops, -3);
				const shortK = roundSignificant(k, 3);
				return {
					short: `${shortK}k IOPS`,
					full: `${group(roundSignificant(exactIops, 6))} IOPS (${rate.full} ${rate.unit})`,
				};
			}
			const shortIops = group(roundSignificant(exactIops, 3));
			return {
				short: `${shortIops} IOPS`,
				full: `${exactIops} IOPS (${rate.full} ${rate.unit})`,
			};
		}
	}

	return {
		short: `${rate.short} ${rate.unit}`,
		full: `${rate.full} ${rate.unit}`,
	};
}

/** Format a verbatim `economics_v1` unit cost without hiding tiny values or dropping precision on hover. */
export function formatUnitCost(cost: UnitCostFigure): { short: string; unit: string; title: string } {
	const raw = plain(cost.value);
	let short: string;
	if (cost.value === 0) {
		short = "$0";
	} else if (cost.value < 0.0001) {
		// Micro-cent CPU/OS operations: show compact scientific notation (e.g. $7.04e-6) with full decimal in title.
		short = `$${cost.value.toExponential(2)}`;
	} else if (cost.value < 1) {
		short = `$${roundSignificant(raw, 3)}`;
	} else {
		short = `$${roundSignificant(raw, 3)}`;
	}

	const lines = [
		`$${raw} ${cost.unitFull}`,
		...(cost.extraNote ? [cost.extraNote] : []),
		`Source: ${cost.citation}`,
	];
	return { short, unit: cost.unitLabel, title: lines.join("\n") };
}

/**
 * Permitted UI helper: displays P99 / P50 multiplier when both published percentiles exist
 * from the same Method and P99 / P50 >= 2.0.
 */
export function tailMultiplier(p50Ns: number | null, p99Ns: number | null): { label: string; ratio: number } | null {
	if (p50Ns === null || p99Ns === null || p50Ns <= 0) return null;
	const ratio = p99Ns / p50Ns;
	if (!Number.isFinite(ratio) || ratio < 2) return null;
	return { ratio, label: `${ratio.toFixed(1)}×` };
}

/** Compact machine hourly price for dropdowns & tooltips. */
export function hourlyPrice(usdPerHour: string): string {
	return `$${formatUsd(usdPerHour).full}/h`;
}

/** Compact count helper (e.g. 10,485,760 -> "10.5M" with full in title). */
export function compactCount(n: number): { short: string; full: string } {
	const full = formatCount(n).full;
	if (n >= 1e6) return { short: `${roundSignificant(shift(plain(n), -6), 3)}M`, full };
	if (n >= 1e4) return { short: `${roundSignificant(shift(plain(n), -3), 3)}k`, full };
	return { short: full, full };
}

/** Human-readable Method badge text. */
export function methodLabel(method: TimetableCell["method"]): string {
	switch (method) {
		case "ops_v1":
			return "ops v1";
		case "requests_v1":
			return "requests v1";
		case "requests_v2":
			return "requests v2";
		case "runs_v1":
			return "runs v1";
	}
}
