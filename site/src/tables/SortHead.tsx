// A sortable column's head (./sort.ts orders the rows): a button holding the label and an arrow.
// The arrow is always there, hidden until the column is sorted by (or the head is pointed at or
// focused, when it shows faintly which way a click sorts), so a click moves nothing under the
// pointer; reached from the keyboard, the head scrolls whole into view. Where the column's
// figures are right-aligned (END), the arrow goes before the label, so the label keeps to the
// column's edge. Only the head of the column sorted by has aria-sort.
// Imported only by the pages' own chunks, never by the application's one script.
import type { JSX } from "@solidjs/web";
import { type Direction, nextOrder, type Order } from "./sort";

/**
 * A head reached from the keyboard, scrolled whole into its table's box: a browser leaves a focused
 * button that shows in part where it is, cut by the box's edge. A click (no :focus-visible) scrolls
 * nothing, so nothing moves under the pointer.
 */
const whole = (e: FocusEvent) => {
	const b = e.currentTarget as HTMLElement;
	if (b.matches(":focus-visible")) b.scrollIntoView({ block: "nearest", inline: "nearest" });
};

export function SortHead<K extends string>(props: {
	/** The column's key, written as data-sort. */
	col: K;
	/** The direction its first click sorts in. */
	first: Direction;
	order: () => Order<K> | null;
	onSort: (order: Order<K>) => void;
	/** Whether the column's figures are right-aligned: the arrow then goes before the label. */
	end?: boolean;
	class?: string;
	children: JSX.Element;
}) {
	const dir = () => {
		const o = props.order();
		return o && o.key === props.col ? o.dir : undefined;
	};
	return (
		<th scope="col" class={[props.class, props.end ? "sorts-end" : undefined].filter(Boolean).join(" ") || undefined} data-sort={props.col} aria-sort={dir()}>
			<button type="button" class="sorter" onClick={() => props.onSort(nextOrder(props.order(), props.col, props.first))} onFocus={whole}>
				<span class="sorter-label">{props.children}</span>
				<span class="sorter-arrow" aria-hidden="true">
					{(dir() ?? props.first) === "ascending" ? "↑" : "↓"}
				</span>
			</button>
		</th>
	);
}
