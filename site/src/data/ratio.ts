// P99 ÷ P50: the one figure the site computes itself, of two percentiles one Method published for
// the same Series. Every page that shows it (the timetable's tail badge, the P99/P50 columns, the
// Same-AZ card, the scratchpad's catalog) and every table that sorts by it takes it from here, so
// a cell and its sort key never disagree about which pairs have a ratio. Imports nothing, so the
// scratchpad's chunk and the application's script each carry it whole.

/** P99 ÷ P50, and the ratio to one decimal ("×2.3"); null unless both are finite and above zero and so is their quotient (MAX_VALUE ÷ MIN_VALUE is finite over finite, but is Infinity). */
export function tail(p50: number | null | undefined, p99: number | null | undefined): { ratio: number; text: string } | null {
	if (typeof p50 !== "number" || typeof p99 !== "number" || !Number.isFinite(p50) || !Number.isFinite(p99) || p50 <= 0 || p99 <= 0) return null;
	const ratio = p99 / p50;
	if (!Number.isFinite(ratio) || ratio <= 0) return null;
	return { ratio, text: `×${ratio.toFixed(1)}` };
}
