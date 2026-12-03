// The timetable: one operation per row, from a mutex to another continent, grouped by subsystem
// fastest to slowest, with a log10 ruler of the same medians above it. Every figure is a cell of
// ../data's timetable (src/data/timetable.ts says which Series each cell is and which Method each
// column comes from). The reader picks the machines (the Reference stack, or one instance type for
// every row) and which subsystems; a row opens a drawer with its Series fetched whole from the API
// (./Inspector.tsx).
//
// What the build renders is the default state: the Reference stack, every subsystem, no row open.
// The application takes that over as it is and changes it only when the reader asks.
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { benchmarkDocsUrl, COST_UNITS, formatCount, formatMoment, type PageData, type PageMachine, type Subsystem, SUBSYSTEMS, type TimetableCell, type TimetableRow, formatUsd } from "../data";
import { costSaid, duration, exactly, logShare, rate, said, tail } from "./format";
import { createLoader, Inspector } from "./Inspector";
import { savesData } from "./loader";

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

// ---------------------------------------------------------------- the ruler

/** The ruler runs from 10 ns (10^1) to 100 ms (10^8). */
const LO = 1;
const HI = 8;
const DECADES = ["10 ns", "100 ns", "1 µs", "10 µs", "100 µs", "1 ms", "10 ms", "100 ms"];
/** A label's width as a share of the ruler, per character: the font is monospaced, .8125rem in a ruler about 66rem wide. */
const CHAR = 0.0078;

type PlacedMark = { row: TimetableRow; ns: number; label: string; value: string; title: string; at: number; lane: number; right: boolean };

function layoutMarks(rows: readonly TimetableRow[], pickCell: (row: TimetableRow) => TimetableCell | null): PlacedMark[] {
	const out: PlacedMark[] = [];
	for (const row of rows) {
		if (!row.ruler) continue;
		const cell = pickCell(row);
		if (!cell || cell.p50 === null) continue;
		const shown = duration(cell.p50, row, 3);
		out.push({ row, ns: shown.value, label: row.ruler, value: said(shown), title: `${row.label}: P50 ${exactly(shown)}`, at: logShare(shown.value, LO, HI), lane: 0, right: false });
	}
	out.sort((a, b) => a.at - b.at);
	// Each label sits above the leader of every marker it spans, so no leader crosses a label,
	// and above any label it would run into on the same lane: lanes are raised until both hold.
	const span = out.map((m): [number, number] => {
		const width = (Math.max(m.label.length, m.value.length) + 2) * CHAR;
		m.right = m.at + width > 1;
		return m.right ? [m.at - width, m.at] : [m.at, m.at + width];
	});
	for (let pass = 0, moved = true; moved && pass < 24; pass++) {
		moved = false;
		out.forEach((a, i) => {
			const [lo, hi] = span[i]!;
			out.forEach((b, j) => {
				if (i === j) return;
				const covers = b.at >= lo && b.at <= hi;
				const clash = b.lane === a.lane && span[j]![0] < hi && span[j]![1] > lo && j < i;
				if ((covers && a.lane <= b.lane) || clash) {
					a.lane = b.lane + 1;
					moved = true;
				}
			});
		});
	}
	return out;
}

function ScaleRuler(props: { rows: readonly TimetableRow[]; machineCount: number; pickFor: (row: TimetableRow, sliceIndex: number) => Picked; slice: () => number; onPick: (row: TimetableRow) => void }) {
	// Measure the tallest lane stack across every machine slice (Reference stack + every single machine)
	// so switching Machines never changes the ruler's height or shifts the controls below it.
	const maxLanes = createMemo(() => {
		let max = 1;
		for (let s = -1; s < props.machineCount; s++) {
			const placed = layoutMarks(props.rows, (row) => props.pickFor(row, s).cell);
			for (const m of placed) if (m.lane + 1 > max) max = m.lane + 1;
		}
		return max;
	});
	const marks = createMemo(() => layoutMarks(props.rows, (row) => props.pickFor(row, props.slice()).cell));
	return (
		<figure class="ruler" aria-label="Medians on a log scale, 10 ns to 100 ms">
			<div class="ruler-in">
			<div class="ruler-marks" style={{ "--lanes": String(maxLanes()) }}>
				<For each={marks()}>
					{(m) => (
						<span class={{ "ruler-mark": true, right: m.right }} style={{ left: `${(m.at * 100).toFixed(3)}%`, "--lane": String(m.lane) }}>
							<button type="button" class="ruler-label" title={m.title} onClick={() => props.onPick(m.row)}>
								<span>{m.label}</span>
								<span class="muted">{m.value}</span>
							</button>
						</span>
					)}
				</For>
			</div>
			<div class="ruler-axis" aria-hidden="true">
				<For each={DECADES}>
					{(d, i) => (
						<span class="ruler-tick" style={{ left: `${((i() / (HI - LO)) * 100).toFixed(3)}%` }}>
							<span>{d}</span>
						</span>
					)}
				</For>
			</div>
			</div>
		</figure>
	);
}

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
	/** -1: the Reference stack; else an index into machines. */
	const [slice, setSlice] = createSignal(-1);
	const [filter, setFilter] = createSignal<Subsystem | "all">("all");
	const [open, setOpen] = createSignal<Set<string>>(new Set());
	// Every drawer's Series file, from the site's drawers pack: one same-origin request once the page
	// has loaded, so that a drawer opens at once and nothing goes to the data API (./loader.ts).
	const loader = createLoader(props.drawers);
	onSettled(() => void (savesData() || loader.warm()));

	const pickFor = (row: TimetableRow, sliceIndex: number): Picked => {
		const index = sliceIndex === -1 ? row.refIndex : sliceIndex;
		if (index === null) return { index: -1, cell: null, absent: "no machine type is priced for this row" };
		const c = row.cells[index];
		return { index, cell: isCell(c) ? c : null, absent: c && "absent" in c && c.absent ? c.absent : "the data give none" };
	};
	const pick = (row: TimetableRow): Picked => pickFor(row, slice());
	const toggle = (row: TimetableRow) =>
		setOpen((now) => {
			const next = new Set(now);
			if (next.has(row.key)) next.delete(row.key);
			else next.add(row.key);
			return next;
		});
	const goTo = (row: TimetableRow) => {
		setFilter("all");
		setOpen((now) => {
			if (now.has(row.key)) return now;
			const next = new Set(now);
			next.add(row.key);
			return next;
		});
		requestAnimationFrame(() => {
			const el = document.getElementById(`row-${row.key}`);
			el?.scrollIntoView({ block: "start" });
			(el?.querySelector("button.op") as HTMLButtonElement | null)?.focus({ preventScroll: true });
		});
	};

	const newest = props.data.newestRunStartedAt ? formatMoment(props.data.newestRunStartedAt) : null;

	return (
		<section class="numbers" aria-labelledby="numbers">
			<div class="tt-top">
				<h2 id="numbers">Timetable</h2>
				<p class="note">
					AWS {props.data.region}
					{newest && (
						<>
							{" · "}
							<time datetime={newest.iso} title={newest.full}>
								{newest.longDate}, {newest.minute} UTC
							</time>
							{" · "}prices {props.data.priceDate}
						</>
					)}
				</p>
			</div>

			<ScaleRuler rows={rows} machineCount={machines.length} pickFor={pickFor} slice={slice} onPick={goTo} />

			<div class="controls">
				<div class="control">
					<span class="control-name" id="slice-name">
						Machines
					</span>
					<div class="pills" role="group" aria-labelledby="slice-name">
						<button type="button" class="pill" aria-pressed={slice() === -1 ? "true" : "false"} onClick={() => setSlice(-1)} title="For each row, the host that tier is usually measured on">
							Reference stack
						</button>
						<For each={machines}>
							{(m, i) => (
								<button type="button" class="pill" aria-pressed={slice() === i() ? "true" : "false"} onClick={() => setSlice(i())} title={hostTitle(m, null)}>
									{m.instanceType}
								</button>
							)}
						</For>
					</div>
				</div>
				<div class="control">
					<span class="control-name" id="filter-name">
						Subsystem
					</span>
					<div class="pills" role="group" aria-labelledby="filter-name">
						<button type="button" class="pill" aria-pressed={filter() === "all" ? "true" : "false"} onClick={() => setFilter("all")}>
							All
						</button>
						<For each={SUBSYSTEMS}>
							{(s) => (
								<button type="button" class="pill" aria-pressed={filter() === s.id ? "true" : "false"} onClick={() => setFilter(s.id)}>
									{s.pill}
								</button>
							)}
						</For>
					</div>
				</div>
			</div>

			<div class="scroll" tabindex="0" role="region" aria-label="The timetable">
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
							<th scope="col" class="cost-head" title="Unit cost: economics v1, from the newest price file">
								Unit cost
							</th>
							<th scope="col">Host</th>
						</tr>
					</thead>
					<For each={SUBSYSTEMS}>
						{(s) => (
							<tbody hidden={filter() !== "all" && filter() !== s.id}>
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
		// A row with destinations: the drawer shows the one the reader picked, the row's own at first.
		const [dest, setDest] = createSignal<number | null>(null);
		const destCells = () => (row.destinations ? row.destinations.cells.map((cells) => cells[picked().index]).map((c) => (isCell(c) ? c : null)) : []);
		const shown = () => {
			const d = row.destinations;
			if (!d) return cell();
			return destCells()[dest() ?? d.self] ?? cell();
		};
		// Any other row: the drawer may inspect another machine than the page's (Across machines),
		// until the reader picks other Machines above.
		const [inspect, setInspect] = createSignal<{ at: number; index: number } | null>(null);
		const inspectedIndex = () => {
			const o = inspect();
			return o && o.at === slice() && isCell(row.cells[o.index]) ? o.index : picked().index;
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
		const perLabel = () => (row.perCount ? `/ ${row.perCount.of}` : row.per ? `/ ${row.per}` : cell()?.method === "ops_v1" ? "/ op" : "/ request");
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
							<button type="button" class="op" aria-expanded={isOpen() ? "true" : "false"} aria-controls={`drawer-${row.key}`} disabled={!cell()}>
								{row.label}
							</button>
							<span class="badges">
								<For each={row.badges}>{(b) => <StateBadge text={b} />}</For>
							</span>
						</div>
					</th>
					<td class="num">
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
							<span title={costSaid(row.cost, cell()!.cost!).title}>
								{costSaid(row.cost, cell()!.cost!).short} <span class="u">{COST_UNITS[row.cost].short}</span>
							</span>
						) : (
							<Dash why={!row.cost ? "No unit cost for this benchmark" : cell() ? "Not covered by pricing" : picked().absent} />
						)}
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
								across={
									row.destinations
										? undefined
										: { machines, cells: () => row.cells.map((c) => (isCell(c) ? c : null)), active: inspectedIndex, onPick: (index) => setInspect({ at: slice(), index }) }
								}
							/>
						</td>
					</tr>
				</Show>
			</>
		);
	}
}
