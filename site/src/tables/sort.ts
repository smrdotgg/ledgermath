// How every sortable table of the site orders its rows (./SortHead.tsx draws the heads): a click
// on a column's head sorts by it in its first direction (the best first: the fastest, the
// cheapest, the most), a second click turns it round, and a row with no figure in that column (a
// dash) sorts last whichever the direction. Ties keep the rows' own order, which is the order the
// page loads in, so the built page (read without JavaScript too) is the table's own order. Figures
// in different units (a unit cost per GB/s-hour and one per million requests) are never compared:
// such a column's values are grouped by unit (`grouped`), the groups in the order the rows first
// show them, both ways, each group's figures sorted within it. Plain TypeScript, so the checks and
// the tests import it.

export type Direction = "ascending" | "descending";
/** A table's order: the column it is sorted by and which way round; null for the rows' own order, no column's. */
export type Order<K extends string = string> = { key: K; dir: Direction };
/** A figure that only compares with others of its GROUP (its unit): see `grouped`. */
export type Grouped = { readonly group: string; readonly by: number | null | undefined };
/** The value a row sorts by in one column: a number or words, or a figure of a unit; null (or undefined, or a number that is not finite) for a dash, which sorts last. */
export type SortValue = number | string | Grouped | null | undefined;

/** BY, a figure in UNIT: it sorts among the column's figures in the same unit only, its unit's group placed where the rows first show that unit. */
export const grouped = (unit: string, by: number | null | undefined): Grouped => ({ group: unit, by });

/** The other direction. */
export const flip = (dir: Direction): Direction => (dir === "ascending" ? "descending" : "ascending");

/** The order after a click on KEY's head: the other direction of the column sorted by, else FIRST, KEY's first direction. */
export function nextOrder<K extends string>(now: Order<K> | null, key: K, first: Direction): Order<K> {
	if (now?.key === key) return { key, dir: flip(now.dir) };
	return { key, dir: first };
}

/** Whether a value is a dash: nothing to sort by. */
export const isMissing = (v: SortValue): boolean => {
	const n = typeof v === "object" && v !== null ? v.by : v;
	return n === null || n === undefined || (typeof n === "number" && !Number.isFinite(n));
};

/** Two values of one column, ascending: numbers by size, words as the reader's language orders them. */
export const compareValues = (a: number | string, b: number | string) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));

/**
 * ITEMS in ORDER, each by VALUE(item, key): a dash last whichever the direction, ties in ITEMS' own
 * order; ITEMS as they are for no order. Grouped values (`grouped`) sort by their group first, the
 * groups in the order ITEMS first show them whichever the direction, then by figure within it.
 */
export function sortRows<T, K extends string>(items: readonly T[], order: Order<K> | null, value: (item: T, key: K) => SortValue): T[] {
	if (!order) return [...items];
	const sign = order.dir === "ascending" ? 1 : -1;
	const rows = items.map((item, i) => ({ item, i, v: value(item, order.key) }));
	const groups = new Map<string, number>();
	for (const r of rows) if (typeof r.v === "object" && r.v !== null && !isMissing(r.v) && !groups.has(r.v.group)) groups.set(r.v.group, groups.size);
	const groupOf = (v: SortValue) => (typeof v === "object" && v !== null ? groups.get(v.group)! : -1);
	const plain = (v: SortValue) => (typeof v === "object" && v !== null ? (v.by as number) : (v as number | string));
	return rows
		.sort((a, b) => {
			const am = isMissing(a.v);
			const bm = isMissing(b.v);
			if (am || bm) return am && bm ? a.i - b.i : am ? 1 : -1;
			return groupOf(a.v) - groupOf(b.v) || sign * compareValues(plain(a.v), plain(b.v)) || a.i - b.i;
		})
		.map((x) => x.item);
}

/** What a Runs cell sorts by: its counted Runs, and of two with as many, the one with fewer failed Runs the better (a fraction under one half, so never past another count). */
export const runsSortValue = (counted: number, failed: number) => counted - failed / (failed + 1) / 2;

/** A number a cell's words start with ("15.1%", "about 141,000", "−0.5%", "57, from ..."); null when they start with none. */
const leadingNumber = (text: string): number | null => {
	const m = /^(?:about\s+|~|≈)?([-−]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?)/.exec(text);
	if (!m || !/\d/.test(m[1]!)) return null;
	const n = Number(m[1]!.replace("−", "-").replaceAll(",", ""));
	return Number.isFinite(n) ? n : null;
};

/**
 * What the cells of one column of a table written as words (the documentation's, from Markdown)
 * sort by: the number each starts with when every cell that is not a dash starts with one, else
 * its words. An empty cell, "—" or "none" is a dash, which sorts last.
 */
export function textSortValues(texts: readonly string[]): SortValue[] {
	const words = texts.map((t) => t.replace(/\s+/g, " ").trim());
	const dash = (t: string) => t === "" || t === "—" || t === "-" || t === "none";
	const numbers = words.map((t) => (dash(t) ? null : leadingNumber(t)));
	const numeric = words.every((t, i) => dash(t) || numbers[i] !== null);
	return words.map((t, i) => (dash(t) ? null : numeric ? numbers[i] : t));
}
