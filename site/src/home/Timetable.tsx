// The timetable: one operation per row, from a mutex to another continent, grouped by subsystem
// fastest to slowest. Every figure is a cell of ../data's timetable (src/data/timetable.ts says
// which Series each cell is and which Method each column comes from). The reader picks the machines (the Reference stack, or one instance type for
// every row) and which subsystems; a row opens a drawer with its Series fetched whole from the API
// (./Inspector.tsx).
//
// What the build renders is the default state: the Reference stack, every subsystem, no row open.
// The application takes that over as it is and changes it only when the reader asks.
import { createEffect, createSignal, For, onSettled, Show, type Signal } from "solid-js";
import { benchmarkDocsUrl, formatCount, type PageData, type PageMachine, SUBSYSTEMS, type TimetableCell, type TimetableRow, formatUsd } from "../data";
import { costShown, duration, exactly, perTbSaid, rate, said, tail } from "./format";
import { type Activation, createLoader, Inspector } from "./Inspector";
import { savesData } from "./loader";
import type { Flag } from "../data/windows";
import { Flags, forgetKept, kept, WindowSwitch } from "../windows";

/** A figure's cell, or why it has none, for the machines the reader picked. */
type Picked = { index: number; cell: TimetableCell | null; absent: string };

const isCell = (c: TimetableRow["cells"][number] | undefined): c is TimetableCell => !!c && "id" in c;

/** A machine's facts, as its tooltip says them. */
const hostTitle = (m: PageMachine, az: string | null) =>
	`${m.instanceType}: ${m.vcpu} vCPU, ${m.memory}, ${m.processor}. ${m.price.description} ($${formatUsd(m.price.usdPerHour).full}/h).${az ? ` Ran in ${az}.` : ""}`;

/** A fact of the configuration: what was set, never a judgement (ADR-0004). */
export const StateBadge = (props: { text: string }) => <span class="badge">{props.text}</span>;

const Dash = (props: { why: string }) => (
	<span class="dash" title={`No figure: ${props.why}.`}>
		—
	</span>
);

// ---------------------------------------------------------------- a row's destinations

/** The same measurement to each Region's bucket, as bars of its median rate (their length is drawing only); one picks the drawer's Series. */
function Destinations(props: { from: string; regions: readonly string[]; cells: () => (TimetableCell | null)[]; active: () => number; onPick: (i: number) => void }) {
	const most = () => Math.max(0, ...props.cells().map((c) => c?.rate ?? 0));
	return (
		<div class="dests" role="group" aria-label={`Bucket Region, from ${props.from}`}>
			<For each={props.regions}>
				{(region, i) => {
					const c = () => props.cells()[i()] ?? null;
					const r = () => (c()?.rate != null ? rate(c()!.rate!) : null);
					return (
						<button type="button" class="dest" aria-pressed={props.active() === i() ? "true" : "false"} disabled={!c()} onClick={() => props.onPick(i())} title={r() ? `${props.from} → ${region}: ${exactly(r()!)}` : `${props.from} → ${region}: no figure`}>
							<span class="dest-name">{region}</span>
							<span class="dest-track" aria-hidden="true">
								<span class="dest-bar" style={{ width: `${r() && most() > 0 ? ((c()!.rate! / most()) * 100).toFixed(2) : 0}%` }} />
							</span>
							<span class="dest-val">{r() ? said(r()!) : "—"}</span>
						</button>
					);
				}}
			</For>
		</div>
	);
}

// ---------------------------------------------------------------- the table

export function Timetable(props: { data: PageData; timetable: readonly TimetableRow[]; drawers?: string | null }) {
	const { machines } = props.data;
	const rows = props.timetable;
	// The rows open, and what each drawer shows, kept while the page is rendered again in another window (src/windows.tsx).
	const [open, setOpen] = kept("timetable:open", () => createSignal<Set<string>>(new Set()));
	/** Each activation of a flag, counted: every click is a new one (Activation). */
	const activations = kept("timetable:activations", () => ({ n: 0 }));
	// Every drawer's Series file, from the site's drawers pack: one same-origin request once the page
	// has loaded, so that a drawer opens at once and nothing goes to the data API (./loader.ts).
	// Kept across windows (src/windows.tsx), with every file it holds.
	const loader = kept("timetable:loader", () => createLoader(props.drawers));
	onSettled(() => void (savesData() || loader.warm()));

	const pick = (row: TimetableRow): Picked => {
		const index = row.refIndex;
		if (index === null) return { index: -1, cell: null, absent: "no machine type is priced for this row" };
		const c = row.cells[index];
		return { index, cell: isCell(c) ? c : null, absent: c && "absent" in c && c.absent ? c.absent : "the data give none" };
	};
	const forget = forgetKept();
	const toggle = (row: TimetableRow) => {
		// A drawer closed opens afresh next time: every Run in the window, Code & config closed.
		if (open().has(row.key)) forget(`inspector:timetable:${row.key}`);
		setOpen((now) => {
			const next = new Set(now);
			if (next.has(row.key)) next.delete(row.key);
			else next.add(row.key);
			return next;
		});
	};

	return (
		<section class="numbers" aria-labelledby="numbers">
			<div class="tt-top">
				<h2 id="numbers">Selected numbers</h2>
				<p class="note">AWS {props.data.region} · click any row to explore more</p>
				<WindowSwitch info={props.data.windows} />
			</div>

			<div class="scroll" tabindex="0" role="region" aria-label="Selected numbers">
				<table class="tt">
					<colgroup>
						<col class="c-op" />
						<col class="c-p50" />
						<col class="c-p99" />
						<col class="c-rate" />
						<col class="c-cost" />
						<col class="c-host" />
					</colgroup>
					<thead>
						<tr>
							<th scope="col">Operation</th>
							<th scope="col">P50</th>
							<th scope="col">P99 (tail)</th>
							<th scope="col">Rate</th>
							<th scope="col" class="cost-head" title="Unit cost: economics v1, from the newest price file. A cost marked ·core is one physical core's share; other machine costs are whole box. S3 request rows show AWS's request price and transfer rows its per-GB charge. Throughput rows show EC2 machine time, with the cost per TB beneath: EC2 alone, or with the S3 Express or transfer fee added">
								Unit cost
							</th>
							<th scope="col">Host</th>
						</tr>
					</thead>
					<For each={SUBSYSTEMS}>
						{(s) => (
							<tbody>
								<tr class="section">
									<th scope="rowgroup" colspan={6}>
										<span>{s.title}</span>
										{(s.id === "net" || s.id === "s3") && (
											<a class="section-link" href={props.data.links.regions}>
												All 7 regions →
											</a>
										)}
									</th>
								</tr>
								<For each={rows.filter((row) => row.subsystem === s.id)}>{(row) => <Row row={row} />}</For>
							</tbody>
						)}
					</For>
				</table>
			</div>
		</section>
	);

	function Row(p: { row: TimetableRow }) {
		const row = p.row;
		const picked = () => pick(row);
		const cell = () => picked().cell;
		const host = () => machines[picked().index];
		const isOpen = () => open().has(row.key) && !!cell();
		const state = kept(`timetable:row:${row.key}`, () => ({
			// A row with destinations: the drawer shows the one the reader picked, the row's own at first.
			dest: createSignal<number | null>(null) as Signal<number | null>,
			/** The last activation of a flag (its Group, its finding), until the reader closes the drawer. */
			focus: createSignal<Activation | null>(null) as Signal<Activation | null>,
			/** The machine the drawer inspects when the reader picked another than the page's (Across machines). */
			inspect: createSignal<number | null>(null) as Signal<number | null>,
		}));
		const [dest, setDest] = state.dest;
		const [focus, setFocus] = state.focus;
		const [inspect, setInspect] = state.inspect;
		// The flag goes with the drawer it opened: one opened again by its row shows every Run.
		createEffect(isOpen, (on) => {
			if (!on) setFocus(null);
		});
		/**
		 * A flag of the row's P50, clicked (every time, the same flag's again too): the drawer opens, or
		 * stays open, on the flag's own Series (the row's cell on the page's machine, its own Region)
		 * and Group, whatever the reader picked in it since.
		 */
		const opened = (f: Flag) => {
			setInspect(null);
			setDest(null);
			setFocus({ flag: f, n: ++activations.n });
			if (!isOpen()) toggle(row);
		};
		const destCells = () => (row.destinations ? row.destinations.cells.map((cells) => cells[picked().index]).map((c) => (isCell(c) ? c : null)) : []);
		const shown = () => {
			const d = row.destinations;
			if (!d) return cell();
			return destCells()[dest() ?? d.self] ?? cell();
		};
		// Any other row: the drawer may inspect another machine than the page's (Across machines),
		// until the reader picks other Machines above (inspect, above).
		const inspectedIndex = () => {
			const o = inspect();
			return o !== null && isCell(row.cells[o]) ? o : picked().index;
		};
		const inspected = () => {
			const c = row.cells[inspectedIndex()];
			return isCell(c) ? c : cell();
		};
		const p50 = () => {
			const c = cell();
			return c && c.p50 !== null ? duration(c.p50, row) : null;
		};
		const p99 = () => {
			const c = cell();
			return c && c.p99 !== null ? duration(c.p99, row) : null;
		};
		const wide = () => {
			const c = cell();
			return c ? tail(c.p50, c.p99) : null;
		};
		// What the drawer could show, held from the drawers pack; what the pack lacks is fetched from the
		// API when the row is pointed at or focused (never on load or
		// scroll: the API's limits are per reader), the cell it opens on first: every machine's cell,
		// for Across machines; or, for a cross-region row, each destination's on the machine shown.
		const soon = () => {
			const at = picked().index;
			const d = row.destinations;
			const cells = d ? [d.self, ...d.regions.keys()].map((i) => d.cells[i]?.[at]) : [row.cells[at], ...row.cells];
			loader.prefetch(
				cells.flatMap((c) => (isCell(c) ? [c.url] : [])),
				"high",
			);
		};
		const perLabel = () => {
			const per = cell()?.per ?? row.per;
			return row.perCount ? `/ ${row.perCount.of}` : per ? `/ ${per}` : cell()?.method === "ops_v1" ? "/ op" : "/ request";
		};
		return (
			<>
				<tr
					id={`row-${row.key}`}
					class={{ row: true, dim: !p50(), open: isOpen(), can: !!cell() }}
					onPointerEnter={soon}
					onFocusIn={soon}
					onClick={() => cell() && toggle(row)}
				>
					<th scope="row">
						<div class="op-cell">
							<span class="chev" aria-hidden="true">
								{cell() ? "▸" : ""}
							</span>
							<div class="op-stack">
								<button type="button" class="op" aria-expanded={isOpen() ? "true" : "false"} aria-controls={`drawer-${row.key}`} disabled={!cell()}>
									{row.label}
								</button>
								<Show when={row.badges.length > 0}>
									<span class="badges">
										<For each={row.badges}>{(b) => <StateBadge text={b} />}</For>
									</span>
								</Show>
							</div>
						</div>
					</th>
					<td class="num">
						<Show when={cell()}>{(c) => <Flags flags={c().flags} sid={c().id} on={opened} context={`${row.label}${host() ? ` on ${host()!.instanceType}` : ""}`} controls={`drawer-${row.key}`} expanded={isOpen()} />}</Show>
						{p50() ? (
							<span title={`P50 ${exactly(p50()!)} ${perLabel()}${cell()!.method === "runs_v1" ? ` (median across ${formatCount(cell()!.runs?.count ?? 0).full} runs)` : ""}`}>
								{p50()!.short} <span class="u">{p50()!.unit}</span>
							</span>
						) : (
							<Dash why={cell()?.absent ?? picked().absent} />
						)}
					</td>
					<td class={{ num: true, wide: !!wide() && wide()!.ratio >= 2 }}>
						{p99() ? (
							<span title={`P99 ${exactly(p99()!)}${wide() ? ` · P99/P50 = ${wide()!.ratio.toFixed(2)}` : ""}`}>
								{p99()!.short} <span class="u">{p99()!.unit}</span>
								{wide() && <span class="mult">{wide()!.text}</span>}
							</span>
						) : (
							<Dash
								why={
									!cell()
										? picked().absent
										: cell()!.method === "runs_v1"
											? "Timed as a loop, so no per-operation tail is recorded"
											: (cell()!.absent ?? "Too few operations for P99 (needs 100)")
								}
							/>
						)}
					</td>
					<td class="num">
						{cell()?.rate != null ? (
							<span title={`Median throughput: ${exactly(rate(cell()!.rate!))}`}>
								{rate(cell()!.rate!).short} <span class="u">{rate(cell()!.rate!).unit}</span>
							</span>
						) : row.rate ? (
							<Dash why={cell() ? "No throughput observed" : picked().absent} />
						) : (
							<span class="dash" aria-hidden="true">
								—
							</span>
						)}
					</td>
					<td class="num cost">
						{row.cost && cell()?.cost != null ? (
							<span title={costShown(row.cost, cell()!.cost!, cell()!.core).title}>
								{costShown(row.cost, cell()!.cost!, cell()!.core).short} <span class="u">{costShown(row.cost, cell()!.cost!, cell()!.core).unit}</span>
							</span>
						) : (
							<Dash why={!row.cost ? "No unit cost for this benchmark" : cell() ? "Not covered by pricing" : picked().absent} />
						)}
						<Show when={cell() && perTbSaid(row.benchmark, cell()!.service ?? null, row.cost, cell()!.cost, cell()!.fee)}>
							{(t) => (
								<span class="per-tb" title={t().title}>
									{t().short} <span class="u">{t().unit}</span>
								</span>
							)}
						</Show>
					</td>
					<td class="host">
						{host() && cell() ? <span title={hostTitle(host()!, cell()!.az)}>{host()!.instanceType}</span> : host() ? <span class="muted">{host()!.instanceType}</span> : <Dash why={picked().absent} />}
					</td>
				</tr>
				<Show when={isOpen()}>
					<tr class="drawer" id={`drawer-${row.key}`}>
						<td colspan={6}>
							<Show when={row.destinations}>
								{(d) => <Destinations from={props.data.region} regions={d().regions} cells={destCells} active={() => dest() ?? d().self} onPick={setDest} />}
							</Show>
							<Inspector
								row={row}
								cell={() => (row.destinations ? shown()! : inspected()!)}
								host={() => (row.destinations ? host()! : machines[inspectedIndex()]!)}
								loader={loader}
								docs={benchmarkDocsUrl(row.benchmark)}
								info={props.data.windows}
								focus={focus}
								keepAs={`timetable:${row.key}`}
								across={
									row.destinations
										? undefined
										: { machines, cells: () => row.cells.map((c) => (isCell(c) ? c : null)), active: inspectedIndex, onPick: setInspect }
								}
							/>
						</td>
					</tr>
				</Show>
			</>
		);
	}
}
