// How every sortable table of the site orders its rows (./SortHead.tsx draws the heads): a click
// on a column's head sorts by it in its first direction (the best first: the fastest, the
// cheapest, the most), a second click turns it round, and a row with no figure in that column (a
// dash) sorts last whichever the direction. Ties keep the rows' own order, which is the order the
// page loads in, so the built page (read without JavaScript too) is the table's own order. Plain
// TypeScript, so the checks and the tests import it.

export type Direction = "ascending" | "descending";
/** A table's order: the column it is sorted by and which way round; null for the rows' own order, no column's. */
export type Order<K extends string = string> = { key: K; dir: Direction };
/** The value a row sorts by in one column: a number or words; null (or undefined, or a number that is not finite) for a dash, which sorts last. */
export type SortValue = number | string | null | undefined;

/** The other direction. */
export const flip = (dir: Direction): Direction => (dir === "ascending" ? "descending" : "ascending");

/** The order after a click on KEY's head: the other direction of the column sorted by, else FIRST, KEY's first direction. */
export function nextOrder<K extends string>(now: Order<K> | null, key: K, first: Direction): Order<K> {
	if (now?.key === key) return { key, dir: flip(now.dir) };
	return { key, dir: first };
}

/** Whether a value is a dash: nothing to sort by. */
export const isMissing = (v: SortValue): v is null | undefined => v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v));

/** Two values of one column, ascending: numbers by size, words as the reader's language orders them. */
export const compareValues = (a: number | string, b: number | string) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));

/** ITEMS in ORDER, each by VALUE(item, key): a dash last whichever the direction, ties in ITEMS' own order; ITEMS as they are for no order. */
export function sortRows<T, K extends string>(items: readonly T[], order: Order<K> | null, value: (item: T, key: K) => SortValue): T[] {
	if (!order) return [...items];
	const sign = order.dir === "ascending" ? 1 : -1;
	return items
		.map((item, i) => ({ item, i, v: value(item, order.key) }))
		.sort((a, b) => {
			const am = isMissing(a.v);
			const bm = isMissing(b.v);
			if (am || bm) return am && bm ? a.i - b.i : am ? 1 : -1;
			return sign * compareValues(a.v as number | string, b.v as number | string) || a.i - b.i;
		})
		.map((x) => x.item);
}

/** What a Runs cell sorts by: its counted Runs, and of two with as many, the one with fewer failed Runs the better (a fraction under one half, so never past another count). */
export const runsSortValue = (counted: number, failed: number) => counted - failed / (failed + 1) / 2;
