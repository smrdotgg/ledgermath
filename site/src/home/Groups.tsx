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
/** The facts that changed other than the runner: those alone earn the amber flag (a runner change is routine). */
const notRunner = (changed: string[] | null) => (changed ?? []).filter((w) => w !== "runner");
const changeSaid = (changed: string[] | null, prev: string | undefined, where: string) => (changed === null ? `: the first ${where}` : changed.length ? `: ${listSaid(changed)} changed from group ${prev}` : "");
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
 * The Groups of the window: one quiet line when there is one, and its figures; else one line that
 * wraps: the count, a pill for every Run in the window and a letter pill per Group (amber when more
 * than the runner changed from the Group before it; its span, Runs and changes in its title), then
 * the figures of the set picked and, for a Group, its span and what changed. Picking a Group
 * filters the drawer to its Runs.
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
				<p class="gs-row">
					<span class="gs-lead">
						{formatCount(v().groups.length).full} groups {where()}:
					</span>
					<span class="gs-pills" role="group" aria-label="Group to show">
						<button type="button" class="gs-pill" aria-pressed={props.group() === null ? "true" : "false"} onClick={() => props.onGroup(null)} title={`Every Run ${where()}: ${formatCount(v().total.runs).full} runs`}>
							<b>All</b>
							<span class="muted">{formatCount(v().total.runs).full}</span>
						</button>
						<For each={v().groups}>
							{(g, i) => (
								<button type="button" class={{ "gs-pill": true, diff: notRunner(g.changed).length > 0 }} data-group={g.id} aria-pressed={props.group() === g.id ? "true" : "false"} onClick={() => props.onGroup(props.group() === g.id ? null : g.id)} title={`Group ${g.id} · ${spanSaid(g.first, g.newest)} · ${formatCount(g.figures.runs).full} runs${changeSaid(g.changed, v().groups[i() - 1]?.id, where())}`}>
									<b>{g.id}</b>
									<Show when={props.group() === g.id}>
										<span class="muted">{formatCount(g.figures.runs).full}</span>
									</Show>
								</button>
							)}
						</For>
					</span>
					<FigureLine figures={picked()?.figures ?? v().total} row={props.row} cell={props.cell()} />
					<Show when={picked()}>
						{(g) => (
							<span class="gs-why muted">
								{spanSaid(g().first, g().newest)}
								<Show when={g().changed && g().changed!.length > 0}>
									{" · "}
									<For each={g().changed!}>
										{(w, j) => (
											<>
												{j() === 0 ? "" : j() === g().changed!.length - 1 ? " and " : ", "}
												<span class={w === "runner" ? undefined : "gs-diff"}>{w}</span>
											</>
										)}
									</For>
									{" changed"}
								</Show>
							</span>
						)}
					</Show>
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
