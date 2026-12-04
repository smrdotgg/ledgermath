// The documentation's sortable tables (scripts/docs.ts writes their heads; ./tables.ts says which
// tables sort): a click on a head's button sorts the table's rows by its column, ascending first,
// a second click turns it round, a dash last both ways and ties in the Markdown's order, as every
// sortable table of the site does (../tables/sort.ts). The page's body is the build's HTML set as
// an innerHTML, which hydration leaves as it is, so the rows are moved in place. Imported only by
// the bodies of the pages that have such a table (their chunks), never by the application's script.
import { type Direction, flip, sortRows, textSortValues } from "../tables/sort";

const HEAD = "th[data-sort] > button.sorter";

/** A click anywhere in a page's body: on a sortable head's button, the table sorted by its column. */
export function sortDocsTable(event: MouseEvent) {
	const button = (event.target as Element | null)?.closest?.(HEAD);
	const th = button?.parentElement as HTMLTableCellElement | undefined;
	const table = th?.closest("table");
	const body = table?.tBodies[0];
	if (!th || !table || !body) return;
	const now = th.getAttribute("aria-sort") as Direction | null;
	const dir: Direction = now ? flip(now) : "ascending";
	for (const other of table.querySelectorAll<HTMLElement>("thead th[aria-sort]")) {
		other.removeAttribute("aria-sort");
		const arrow = other.querySelector(".sorter-arrow");
		if (arrow) arrow.textContent = "↑";
	}
	th.setAttribute("aria-sort", dir);
	const arrow = th.querySelector(".sorter-arrow");
	if (arrow) arrow.textContent = dir === "ascending" ? "↑" : "↓";
	// The Markdown's order, kept on each row the first time it moves, so that ties keep it whatever the sorts before.
	const rows = [...body.rows];
	rows.forEach((row, i) => {
		row.dataset.i ??= String(i);
	});
	rows.sort((a, b) => Number(a.dataset.i) - Number(b.dataset.i));
	const values = textSortValues(rows.map((row) => row.cells[th.cellIndex]?.textContent ?? ""));
	const items = rows.map((row, i) => ({ row, v: values[i] }));
	body.append(...sortRows(items, { key: "v", dir }, (item) => item.v).map((item) => item.row));
}

/** A head reached from the keyboard, scrolled whole into its table's box (as ../tables/SortHead.tsx does); a click scrolls nothing. */
export function wholeHead(event: FocusEvent) {
	const b = event.target as HTMLElement | null;
	if (b?.matches?.(`${HEAD}:focus-visible`)) b.scrollIntoView({ block: "nearest", inline: "nearest" });
}
