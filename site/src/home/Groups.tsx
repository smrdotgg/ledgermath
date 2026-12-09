// A drawer's window × Group view (./Inspector.tsx): the Groups of Runs in the reader's window, each
// with its span, its Runs, which split facts changed from the Group before it, and its own P50,
// P99, P99.9, rate and unit cost; and the findings of Method findings v2 that overlap the window.
//
// Every figure is the Series file's (layout 4's windows and by_group, each Method's Groups for every
// Run, economics v1's windows), as the drawers pack keeps it (src/data/drawers.ts); nothing is
// computed but which Group is which (./groupview.ts). A Group is its Runs wherever they fall
// (point.group === id), so a Series that went A → B → A shows two Groups, A's Runs from both sides together.
import { For, Show } from "solid-js";
import { formatCount, type TimetableCell, type TimetableRow } from "../data";
import { type Flag, WINDOW_LABELS, type WindowInfo } from "../data/windows";
import { findingHref } from "../windows";
import { formatFinding } from "./findingText";
import { basisCostSaid, duration, exactly, rate, said } from "./format";
import { type Figures, listSaid, type WindowView } from "./groupview";

type Loose = Record<string, any>;

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Nov 19" */
export const shortDay = (iso: string | null) => {
	const m = iso ? /^\d{4}-(\d{2})-(\d{2})/.exec(iso) : null;
	return m ? `${SHORT_MONTHS[Number(m[1]) - 1]} ${Number(m[2])}` : "";
};
const spanSaid = (a: string | null, b: string | null) => (a && b ? (shortDay(a) === shortDay(b) ? shortDay(a) : `${shortDay(a)} – ${shortDay(b)}`) : "");

/** The figures of one set of Runs, in a line: P50, P99, P99.9, rate, unit cost. */
function FigureLine(props: { figures: Figures; row: TimetableRow; cell: TimetableCell }) {
	const f = () => props.figures;
	// Per physical core for a window of a single-threaded CPU Series, else (a Group's too) the whole box's.
	const cost = () => basisCostSaid(props.row.cost!, f().cost!, f().basis, props.cell.core !== undefined);
	const show = (label: string, ns: number | null) =>
		ns === null ? null : (
			<span title={`${label} ${exactly(duration(ns, props.row))}`}>
				<b>{label}</b> {said(duration(ns, props.row))}
			</span>
		);
	return (
		<span class="gs-figs">
			{show("P50", f().p50)}
			{show("P99", f().p99)}
			{show("P99.9", f().p999)}
			<Show when={f().rate !== null}>
				<span title={`Median throughput ${exactly(rate(f().rate!))}`}>
					<b>Rate</b> {said(rate(f().rate!))}
				</span>
			</Show>
			<Show when={props.row.cost && f().cost !== null}>
				<span title={cost().title}>
					<b>Cost</b> {cost().short}
					<span class="muted">{cost().unit}</span>
					<Show when={cost().note}>{(note) => <span class="muted"> {note()}</span>}</Show>
				</span>
			</Show>
			<span class="muted">{formatCount(f().runs).full} counted runs</span>
		</span>
	);
}

/**
 * The Groups of the window: one quiet line when there is one, and its figures; else a pill for every Run in the
 * window and one per Group, each saying its span, its Runs and what changed from the Group before
 * it, and under them the figures of the one picked. Picking a Group filters the drawer to its Runs.
 */
export function GroupStrip(props: { view: () => WindowView; row: TimetableRow; cell: () => TimetableCell; group: () => string | null; onGroup: (id: string | null) => void }) {
	const v = () => props.view();
	const where = () => (v().window === "all" ? "across every Run" : `in ${WINDOW_LABELS[v().window].short}`);
	const picked = () => v().groups.find((g) => g.id === props.group()) ?? null;
	return (
		<section class="gs" aria-label="Groups of Runs">
			<Show
				when={v().groups.length > 1}
				fallback={
					<>
						<p class="gs-one muted">
							<Show when={v().groups.length === 1} fallback={<>No Run {where()}.</>}>
								1 group {where()}: the binary, kernel, image, CPU and runner did not change.
							</Show>
						</p>
						<Show when={v().groups.length === 1}>
							<p class="gs-line">
								<span class="gs-who">Group {v().groups[0]!.id}</span>
								<FigureLine figures={v().groups[0]!.figures} row={props.row} cell={props.cell()} />
							</p>
						</Show>
					</>
				}
			>
				<div class="ins-title">
					<h3>
						{formatCount(v().groups.length).full} groups {where()}
					</h3>
				</div>
				<div class="gs-pills" role="group" aria-label="Group to show">
					<button type="button" class="gs-pill" aria-pressed={props.group() === null ? "true" : "false"} onClick={() => props.onGroup(null)}>
						<b>All in window</b>
						<span class="muted">{formatCount(v().total.runs).full} runs</span>
					</button>
					<For each={v().groups}>
						{(g) => (
							<button type="button" class="gs-pill" data-group={g.id} aria-pressed={props.group() === g.id ? "true" : "false"} onClick={() => props.onGroup(props.group() === g.id ? null : g.id)} title={g.changed === null ? `Group ${g.id}: the first ${where()}` : g.changed.length ? `Group ${g.id}: ${listSaid(g.changed)} changed from group ${v().groups[v().groups.indexOf(g) - 1]?.id}` : `Group ${g.id}`}>
								<b>{g.id}</b>
								<span class="muted">{spanSaid(g.first, g.newest)}</span>
								<span class="muted">{formatCount(g.figures.runs).full} runs</span>
								<Show when={g.changed && g.changed.length > 0}>
									<span class="gs-diff">{listSaid(g.changed!)} changed</span>
								</Show>
							</button>
						)}
					</For>
				</div>
				<p class="gs-line">
					<span class="gs-who">{picked() ? `Group ${picked()!.id}` : "All in window"}</span>
					<FigureLine figures={picked()?.figures ?? v().total} row={props.row} cell={props.cell()} />
				</p>
			</Show>
		</section>
	);
}

/** A finding's kind as the drawer names it (re-exported from ./findingText, where the drawer's formatter lives). */
export { KIND_WORDS } from "./findingText";

/**
 * The findings of Method findings v2 that overlap the window: one line each, full width under the Group
 * strip. FOCUS is the one a flag opened the drawer at. ROW scales the durations; INFO keeps the full
 * report's link in the window shown.
 */
export function FindingsPanel(props: { view: () => WindowView; row: Pick<TimetableRow, "perCount">; info?: WindowInfo | null; focus: () => Flag | null; onGroup: (id: string | null) => void }) {
	return (
		<Show when={props.view().findings.length > 0}>
			<section class="fp" aria-label="Findings in this window">
				<ul class="fp-list">
					<For each={props.view().findings}>
						{(f) => {
							const fmt = () => formatFinding(f, props.row);
							return (
								<li class={{ "fp-item": true, on: props.focus()?.f === f.id }} data-finding={f.id} data-flag={fmt().flagClass}>
									<span class={`flag flag-${fmt().flagClass}`}>{fmt().label}</span>
									<span class="fp-main">
										<For each={fmt().segments}>{(seg) => (seg.strong ? <strong title={seg.title}>{seg.text}</strong> : <span title={seg.title}>{seg.text}</span>)}</For>
									</span>
									<span class="fp-meta">
										<Show when={fmt().dates}>
											<span title={fmt().datesTitle ?? undefined}>{fmt().dates}</span>
										</Show>
										<Show when={fmt().group}>
											{(g) => (
												<button type="button" class="link" onClick={() => props.onGroup(g())}>
													group {g()}
												</button>
											)}
										</Show>
										<a class="link" href={findingHref(fmt().id, props.view().window, props.info)}>
											full report ↗
										</a>
									</span>
								</li>
							);
						}}
					</For>
				</ul>
			</section>
		</Show>
	);
}
