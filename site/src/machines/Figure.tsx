// A figure of the machine pages, or a dash with why in its title (./said.ts): the one way both pages write a cell.
import { Show } from "solid-js";
import { type Cell, dashTitle, isFig } from "./said";

/** A figure, or a dash with its reason in its title. */
export function Figure(props: { cell: Cell }) {
	const cell = props.cell;
	return isFig(cell) ? (
		<span title={cell.title}>
			{cell.short}
			<Show when={cell.unit}>
				{" "}
				<span class="u">{cell.unit}</span>
			</Show>
		</span>
	) : cell.why ? (
		<span class="dash" title={dashTitle(cell.why)}>
			—
		</span>
	) : (
		<span class="dash" aria-hidden="true">
			—
		</span>
	);
}
