// Between Regions: one measurement from each of seven AWS Regions (rows: where the EC2 machine
// ran) to each of the seven (columns: where the S3 bucket or the TCP listener is), on one machine
// type. Every figure is a cell of ../data's regions (src/data/regions.ts says which Series), said
// in another unit at most (./said.ts, which the build's check of the figures reads too). Below the
// matrix, a card of EC2 to EC2 within the home Region: same Availability Zone against cross. A cell's
// colour is drawing only: its value's place between the matrix's fastest and slowest, on a log scale
// (./scale.ts). A cell opens the same drawer as the timetable's rows. Three other views draw the same
// matrix (./charts.tsx): the pairs each way round, each Region given against received, and the
// diagonal pulled out. The controls keep three rows whatever is chosen, so that nothing below moves.
import { createMemo, createSignal, For, onSettled, Show, type Signal } from "solid-js";
import { Footer, Header } from "../chrome";
import { benchmarkDocsUrl, type PageData, type RegionsData, type TimetableCell } from "../data";
import type { SiteWindow } from "../data/windows";
import { forgetKept, kept, windowOf, WindowSwitch } from "../windows";
import { createLoader, Inspector } from "../home/Inspector";
import { savesData } from "../home/loader";
import { GivenReceived, Reciprocity, RegionRace, SameCross } from "./charts";
import { azNote, azRows, caption, cellShown, cellTitle, cellValue, collecting, matrixKey, type Measure, MEASURES, type Pct, PCTS, type View, VIEWS } from "./said";
import { cellColours, speedScale } from "./scale";

const isCell = (c: unknown): c is TimetableCell => !!c && typeof c === "object" && "id" in c;

/** Short names for the column heads, where seven Regions must fit across a phone. */
const SHORT: Record<string, string> = {
	"us-east-2": "use2",
	"us-east-1": "use1",
	"us-west-2": "usw2",
	"eu-west-1": "euw1",
	"eu-central-1": "euc1",
	"ap-northeast-1": "apne1",
	"ap-southeast-1": "apse1",
};

/** DRAWERS: the address of the site's drawers pack, or null when the build made none (scripts/build.ts). */
/** SHOWN: the window REGIONS is of (Windowed's, src/windows.tsx), which the still-collecting words count in; the reader's when not given. */
export default function RegionsPage(props: { data: PageData; regions: RegionsData; shown?: SiteWindow; drawers?: string | null }) {
	const data = props.data;
	const { regions, matrices, machine } = props.regions;
	const host = data.machines.find((m) => m.instanceType === machine) ?? data.machines[0]!;
	// Every cell's Series file, from the site's drawers pack once the page has loaded (../home/loader.ts).
	// Kept across windows (src/windows.tsx), with every file it holds.
	const loader = kept("regions:loader", () => createLoader(props.drawers));
	onSettled(() => void (savesData() || loader.warm()));

	// What the reader picked, kept while the page is rendered again in another window (src/windows.tsx): the matrix, the view, the drawer open.
	const state = kept("regions", () => ({
		measure: createSignal<Measure>("throughput") as Signal<Measure>,
		conns: createSignal<16 | 64>(16) as Signal<16 | 64>,
		connection: createSignal<"reused" | "new">("reused") as Signal<"reused" | "new">,
		pct: createSignal<Pct>("p50") as Signal<Pct>,
		picked: createSignal<{ from: number; to: number } | null>(null) as Signal<{ from: number; to: number } | null>,
		view: createSignal<View>("heatmap") as Signal<View>,
	}));
	const [measure, setMeasure] = state.measure;
	const [conns, setConns] = state.conns;
	const [connection, setConnection] = state.connection;
	const [pct, setPct] = state.pct;
	const [picked, setPicked] = state.picked;
	const [view, setView] = state.view;

	const matrix = createMemo(() => matrices.find((m) => m.key === matrixKey(measure(), conns(), connection()))!);
	const cellAt = (from: number, to: number) => {
		const c = matrix().cells[from]?.[to];
		return isCell(c) ? c : null;
	};
	/** The figure a cell shows: the median rate, or the chosen percentile. */
	const value = (c: TimetableCell | null): number | null => cellValue(measure(), c, pct());
	const said_ = (c: TimetableCell | null) => cellShown(measure(), matrix().row, c, pct());
	const absentAt = (from: number, to: number) => {
		const c = matrix().cells[from]?.[to];
		return c && !isCell(c) ? c.absent : undefined;
	};
	const az = azRows(props.regions.az);
	/** Every cell's figure, values[from][to], null for a dash: what the colours and the other views are drawn from. */
	const grid = createMemo(() => matrix().cells.map((row) => row.map((c) => value(isCell(c) ? c : null))));
	const scale = createMemo(() => speedScale(grid().flat(), measure()));
	/** Beside the caption while the matrix shown is still mostly dashes: when it should be filled. */
	const notice = createMemo(() => collecting(measure(), matrix().cells, pct(), props.shown ?? windowOf(data.windows), data.windows.available, props.regions.cadence?.[matrix().key]));
	/** Drawing only: the cell's colour in each theme, by its place between the fastest and slowest on a log scale. */
	const colours = (v: number | null) => cellColours(scale()?.t(v) ?? null);
	/** The control that opened the drawer, which Close gives the focus back to. */
	let opener: Element | null = null;
	const pick = (from: number, to: number) => {
		const now = picked();
		opener = document.activeElement;
		setPicked(now && now.from === from && now.to === to ? null : { from, to });
	};
	const forget = forgetKept();
	const close = () => {
		// The drawer opens afresh next time: every Run in the window, Code & config closed.
		const d = detail();
		if (d) forget(`inspector:regions:${d.row.key}:${d.from}:${d.to}`);
		setPicked(null);
		if (opener?.isConnected) (opener as HTMLElement).focus();
	};
	// A cell's Series file, held from the drawers pack; one the pack lacks is fetched from the API when
	// the cell is pointed at or focused, so that it opens at once.
	const soon = (from: number, to: number) => {
		const c = cellAt(from, to);
		if (c) loader.prefetch([c.url], "high");
	};
	/** How the other views open a cell's drawer. */
	const openAt = (from: number, to: number) => {
		if (!cellAt(from, to)) return;
		opener = document.activeElement;
		setPicked({ from, to });
	};
	const detail = createMemo(() => {
		const p = picked();
		const c = p ? cellAt(p.from, p.to) : null;
		return p && c ? { ...p, cell: c, row: matrix().row } : null;
	});

	return (
		<>
			<Header links={data.links} />
			<main class="wrap regions">
				<div class="rg-top">
					<h1>Between Regions</h1>
					<p class="note">
						From a {machine} in each Region · AWS
					</p>
				</div>

				<div class="controls">
					<WindowSwitch info={data.windows} class="control" />
					<div class="control">
						<span class="control-name" id="rg-measure">
							Measure
						</span>
						<div class="pills" role="group" aria-labelledby="rg-measure">
							<For each={MEASURES}>
								{(m) => (
									<button type="button" class="pill" aria-pressed={measure() === m.id ? "true" : "false"} onClick={() => setMeasure(m.id)}>
										{m.pill}
									</button>
								)}
							</For>
						</div>
					</div>
					<div class="control">
						<span class="control-name" id="rg-view">
							View
						</span>
						<div class="pills" role="group" aria-labelledby="rg-view">
							<For each={VIEWS}>
								{(v) => (
									<button type="button" class="pill" aria-pressed={view() === v.id ? "true" : "false"} onClick={() => setView(v.id)}>
										{v.pill}
									</button>
								)}
							</For>
						</div>
					</div>
					<div class="rg-opts">
						<Show when={measure() === "throughput"}>
							<div class="control">
								<span class="control-name" id="rg-conns">
									Conns
								</span>
								<div class="pills" role="group" aria-labelledby="rg-conns">
									<For each={[16, 64] as const}>
										{(n) => (
											<button type="button" class="pill" aria-pressed={conns() === n ? "true" : "false"} onClick={() => setConns(n)}>
												{String(n)}
											</button>
										)}
									</For>
								</div>
							</div>
						</Show>
						<Show when={measure() === "warm" || measure() === "aged"}>
							<div class="control">
								<span class="control-name" id="rg-connection">
									Connection
								</span>
								<div class="pills" role="group" aria-labelledby="rg-connection">
									<For each={["reused", "new"] as const}>
										{(c) => (
											<button type="button" class="pill" aria-pressed={connection() === c ? "true" : "false"} onClick={() => setConnection(c)}>
												{c}
											</button>
										)}
									</For>
								</div>
							</div>
						</Show>
						<Show when={measure() !== "throughput"}>
							<div class="control">
								<span class="control-name" id="rg-pct">
									Percentile
								</span>
								<div class="pills" role="group" aria-labelledby="rg-pct">
									<For each={PCTS}>
										{(p) => (
											<button type="button" class="pill" aria-pressed={pct() === p.id ? "true" : "false"} onClick={() => setPct(p.id)}>
												{p.pill}
											</button>
										)}
									</For>
								</div>
							</div>
						</Show>
					</div>
				</div>

				<div class="rg-cap">
					<p class="rg-what">{caption(measure(), matrix().row, pct())}</p>
					<Show when={notice()}>{(n) => <p class="rg-collecting">{n()}</p>}</Show>
				</div>

				<div class="rg-view">
					<Show when={view() === "heatmap"}>
						<div class="scroll rg-scroll" tabindex="0" role="region" aria-label="From each Region to each">
							<table class="mx">
								<thead>
									<tr>
										<th scope="col" class="mx-corner">
											<span>From ↓</span> <span>To →</span>
										</th>
										<For each={regions}>
											{(r) => (
												<th scope="col" title={r}>
													<span class="long">{r}</span>
													<span class="short">{SHORT[r] ?? r}</span>
												</th>
											)}
										</For>
									</tr>
								</thead>
								<tbody>
									<For each={regions}>
										{(from, i) => (
											<tr>
												<th scope="row">{from}</th>
												<For each={regions}>
													{(to, j) => {
														const c = () => cellAt(i(), j());
														const s = () => said_(c());
														const on = () => picked()?.from === i() && picked()?.to === j();
														return (
															<td class={{ same: i() === j() }}>
																<button
																	type="button"
																	class="mx-cell"
																	disabled={!c()}
																	aria-pressed={on() ? "true" : "false"}
																	style={colours(value(c()))}
																	title={cellTitle(measure(), matrix().row, from, to, c(), pct(), absentAt(i(), j()))}
																	onClick={() => pick(i(), j())}
																	onPointerEnter={() => soon(i(), j())}
																	onFocus={() => soon(i(), j())}
																>
																	{s() ? (
																		<>
																			{s()!.short} <span class="u">{s()!.unit}</span>
																		</>
																	) : (
																		<span class="dash">—</span>
																	)}
																</button>
															</td>
														);
													}}
												</For>
											</tr>
										)}
									</For>
								</tbody>
							</table>
						</div>
					</Show>
					<Show when={view() === "reciprocity"}>
						<Reciprocity measure={measure()} row={matrix().row} regions={regions} short={SHORT} grid={grid()} picked={picked()} pick={openAt} />
					</Show>
					<Show when={view() === "given"}>
						<GivenReceived measure={measure()} row={matrix().row} regions={regions} short={SHORT} grid={grid()} picked={picked()} pick={openAt} />
					</Show>
					<Show when={view() === "diagonal"}>
						<SameCross measure={measure()} row={matrix().row} regions={regions} short={SHORT} grid={grid()} picked={picked()} pick={openAt} />
					</Show>
					<Show when={view() === "race"}>
						<RegionRace
							measure={measure()}
							row={matrix().row}
							regions={regions}
							short={SHORT}
							grid={grid()}
							picked={picked()}
							pick={openAt}
							pct={pct()}
							cell={cellAt}
							loader={loader}
						/>
					</Show>
				</div>

				{/* Not keyed: the head stays while the drawer flips direction, so the focus stays on the button that flipped it; the Inspector below remounts for each cell. */}
				<Show when={detail()}>
					{(d) => (
						<section class="rg-detail" aria-label={`${regions[d().from]} → ${regions[d().to]}`}>
							<div class="rg-detail-head">
								<h2>
									{regions[d().from]} → {regions[d().to]}
								</h2>
								<span class="rg-acts">
									<Show when={d().from !== d().to && cellAt(d().to, d().from)}>
										<button type="button" class="link rg-flip" onClick={() => setPicked({ from: d().to, to: d().from })}>
											Show {regions[d().to]} → {regions[d().from]}
										</button>
									</Show>
									<button type="button" class="link rg-close" onClick={close}>
										Close
									</button>
								</span>
							</div>
							<Show when={d()} keyed>
								{(k) => <Inspector row={k.row} cell={() => k.cell} host={() => host} loader={loader} docs={benchmarkDocsUrl(k.row.benchmark)} info={data.windows} keepAs={`regions:${k.row.key}:${k.from}:${k.to}`} />}
							</Show>
						</section>
					)}
				</Show>

				<section class="az" aria-labelledby="az-head">
					<div class="az-head">
						<h2 id="az-head">Same AZ vs cross AZ</h2>
						<p class="note">{azNote(props.regions.az)}</p>
					</div>
					<table class="az-table">
						<thead>
							<tr>
								<td />
								<th scope="col">Same AZ</th>
								<th scope="col">Cross AZ</th>
							</tr>
						</thead>
						<tbody>
							<For each={az}>
								{(r) => (
									<tr>
										<th scope="row">
											{r.href ? <a href={r.href}>{r.label}</a> : r.label}
										</th>
										<For each={["same", "cross"] as const}>
											{(at) => {
												const f = r.by[at];
												return (
													<td>
														{"text" in f ? (
															<span title={f.title}>{f.text}</span>
														) : (
															<span class="dash" title={f.dash}>
																—
															</span>
														)}
													</td>
												);
											}}
										</For>
									</tr>
								)}
							</For>
						</tbody>
					</table>
				</section>
			</main>
			<Footer links={data.links} />
		</>
	);
}
