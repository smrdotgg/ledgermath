// The three diagnostic views of /regions, each an SVG drawn at its box's own width (so its text
// stays the page's size on a phone), from one matrix's figures (./stats.ts): the pairs each way
// round, each Region given against received, and the diagonal pulled out. A click opens a cell's
// drawer below, as a cell of the heatmap does.
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { TimetableCell, TimetableRow } from "../data";
import { barsOf } from "../home/histogram";
import { type Load, type Loader, takeHistograms, withHistograms } from "../home/loader";
import { tallyOf } from "../race/lanes";
import { RaceChart } from "../race/RaceChart";
import { SortHead } from "../tables/SortHead";
import { type Direction, type Order, sortRows } from "../tables/sort";
import { regionRace } from "./race";
import { type Measure, type Pct, PCTS, shownOf } from "./said";
import { diagonal, givenReceived, type Grid, type LabelWant, logDomain, logScale, logTicks, nearest, type Pair, pairAt, pairs, placeLabels, placeNames, ratioSaid, tier, times } from "./stats";

export type ViewProps = {
	measure: Measure;
	row: TimetableRow;
	regions: readonly string[];
	short: Record<string, string>;
	grid: Grid;
	picked: { from: number; to: number } | null;
	pick: (from: number, to: number) => void;
};

/** Monospace: 11 px text is ~0.6 em wide, with extra horizontal and vertical clearance for cross-OS font metrics. */
const CH = 7.2;
const textW = (s: string) => s.length * CH + 6;
/** A label's height: Chromium boxes 11 px text ~14–15 px tall, centred on its point (drawn at y + 4), with clearance each side. */
const LH = 18;

/** The width of the element given to REF, as it changes. */
function boxWidth(initial = 720) {
	const [w, setW] = createSignal(initial);
	let ro: ResizeObserver | undefined;
	onCleanup(() => ro?.disconnect());
	const ref = (el: HTMLElement) => {
		if (typeof ResizeObserver === "undefined") return;
		ro = new ResizeObserver((es) => {
			const x = Math.floor(es[0]!.contentRect.width);
			if (x > 0) setW(x);
		});
		ro.observe(el);
	};
	return [ref, w] as const;
}

const said = (measure: Measure, row: TimetableRow, v: number) => {
	const s = shownOf(measure, row, Math.round(v));
	return `${s.short} ${s.unit}`;
};

/** Which way round a column of MEASURE's figures sorts first: the best first, the most throughput or the least time. */
export const bestFirst = (measure: Measure): Direction => (measure === "throughput" ? "descending" : "ascending");

/** A column of the reciprocity table: the pair's names, each way's figure, and how far apart they are. */
export type PairSort = "pair" | "ab" | "ba" | "apart";
export const pairSortValue = (q: Pair, key: PairSort, regions: readonly string[]) => (key === "pair" ? `${regions[q.a]} ${regions[q.b]}` : key === "ab" ? q.ab : key === "ba" ? q.ba : q.ratio);

/** A column of the given-against-received table: the Region's name, its two means, and their ratio (null, a dash, sorts last). */
export type SideSort = "region" | "row" | "col" | "ratio";
export const sideSortValue = (s: ReturnType<typeof givenReceived>[number], key: SideSort, regions: readonly string[]) => (key === "region" ? regions[s.region] : s[key]);

/**
 * The index of the mark a pointer event on an SVG means, of marks drawn at AT: the nearest within
 * reach, not whichever is drawn on top, so that a mark half under another still opens; or -1. The
 * mark is focused too, as a pressed button would be, so that Close can give the focus back to it.
 */
function hit(e: MouseEvent, at: readonly (readonly [number, number])[]) {
	const i = nearest(at, ...svgAt(e));
	if (i >= 0) ((e.currentTarget as SVGSVGElement).querySelectorAll(".pt")[i] as SVGElement | undefined)?.focus();
	return i;
}

/** Where a pointer event is in its SVG's own units. */
function svgAt(e: MouseEvent): [number, number] {
	const svg = e.currentTarget as SVGSVGElement;
	const b = svg.getBoundingClientRect();
	const k = b.width ? svg.viewBox.baseVal.width / b.width : 1;
	return [(e.clientX - b.left) * k, (e.clientY - b.top) * k];
}

/**
 * A click on one mark itself without a pointer (a screen reader's, or .click()): opens that mark,
 * since there is no point to find the nearest from. A pointer's click goes on to the SVG.
 */
const direct = (go: () => void) => (e: MouseEvent) => {
	if (e.detail) return;
	e.stopPropagation();
	(e.currentTarget as SVGElement).focus();
	go();
};

/** Enter or Space on a focused mark: as a click. */
const keys = (go: () => void) => (e: KeyboardEvent) => {
	if (e.key === "Enter" || e.key === " ") {
		e.preventDefault();
		go();
	}
};

function Axes(props: { ticks: number[]; x?: (v: number) => number; y?: (v: number) => number; left: number; right: number; top: number; bottom: number; label: (v: number) => string }) {
	return (
		<g class="axis" aria-hidden="true">
			<For each={props.ticks}>
				{(t) => (
					<>
						<Show when={props.x}>
							<line x1={props.x!(t)} x2={props.x!(t)} y1={props.top} y2={props.bottom} />
							<text x={props.x!(t)} y={props.bottom + 14} text-anchor="middle">
								{props.label(t)}
							</text>
						</Show>
						<Show when={props.y}>
							<line x1={props.left} x2={props.right} y1={props.y!(t)} y2={props.y!(t)} />
							<text x={props.left - 6} y={props.y!(t) + 3.5} text-anchor="end">
								{props.label(t)}
							</text>
						</Show>
					</>
				)}
			</For>
		</g>
	);
}

/** A square log–log plot of [lo, hi]² at width W: its scales, ticks and frame. */
function squarePlot(w: number, lo: number, hi: number) {
	const left = 70;
	const top = 12;
	const size = Math.max(160, Math.min(w - left - 16, 460));
	const [d0, d1] = logDomain(lo, hi);
	const x = logScale(d0, d1, left, left + size);
	const y = logScale(d0, d1, top + size, top);
	return { left, top, size, right: left + size, bottom: top + size, height: top + size + 44, d0, d1, x, y, ticks: logTicks(d0, d1, size < 260 ? 4 : 6) };
}

/** The line y = K·x across the plot's domain: the diagonal for 1, dashed for any other. */
function Band(props: { p: ReturnType<typeof squarePlot>; k: number }) {
	const x0 = () => Math.max(props.p.d0, props.p.d0 / props.k);
	const x1 = () => Math.min(props.p.d1, props.p.d1 / props.k);
	return <line class={props.k === 1 ? "diag" : "band"} x1={props.p.x(x0())} y1={props.p.y(x0() * props.k)} x2={props.p.x(x1())} y2={props.p.y(x1() * props.k)} />;
}

// ---------------------------------------------------------------- A: reciprocity

export function Reciprocity(props: ViewProps) {
	const [ref, width] = boxWidth();
	const found = createMemo(() => pairs(props.grid));
	const name = (i: number) => props.short[props.regions[i]!] ?? props.regions[i]!;
	const narrow = () => width() < 520;
	/** The pair pointed at or focused, by its Regions alone: found again in whichever matrix is shown, so that its figures are always that matrix's. */
	const [hover, setHover] = createSignal<{ a: number; b: number } | null>(null);
	const top = createMemo(() => [...found().pairs].sort((p, q) => q.ratio - p.ratio));
	const shown = () => pairAt(found().pairs, hover()) ?? top()[0] ?? null;
	const at = (p: NonNullable<ReturnType<typeof plot>>) => found().pairs.map((q) => [p.x(q.ab), p.y(q.ba)] as const);
	const plot = createMemo(() => {
		const vs = found().pairs.flatMap((p) => [p.ab, p.ba]);
		return vs.length ? squarePlot(width(), Math.min(...vs), Math.max(...vs)) : null;
	});
	const labels = createMemo(() => {
		const p = plot();
		if (!p) return [];
		const marked = top().filter((q, i) => i < 4 && q.ratio >= 1.1);
		const wants: LabelWant[] = marked.map((q) => {
			const text = `${name(q.a)}↔${name(q.b)} ${ratioSaid(q.ratio)}`;
			return { key: text, x: p.x(q.ab), y: p.y(q.ba), w: textW(text), h: LH, rank: q.ratio };
		});
		const dots = found().pairs.map((q) => ({ x: p.x(q.ab) - 5, y: p.y(q.ba) - 5, w: 10, h: 10 }));
		return placeLabels(wants, { x: p.left, y: p.top, w: p.size, h: p.size }, dots, 8);
	});
	const isPicked = (q: Pair) => {
		const k = props.picked;
		return !!k && ((k.from === q.a && k.to === q.b) || (k.from === q.b && k.to === q.a));
	};
	const readout = (q: Pair) => {
		const [a, b] = [props.regions[q.a]!, props.regions[q.b]!];
		return `${a} → ${b} ${said(props.measure, props.row, q.ab)} · ${b} → ${a} ${said(props.measure, props.row, q.ba)} · ${ratioSaid(q.ratio)}`;
	};
	const tableName = (i: number) => (narrow() ? name(i) : props.regions[i]!);
	// The table: the most uneven pair first, until a head is clicked.
	const [order, setOrder] = createSignal<Order<PairSort> | null>({ key: "apart", dir: "descending" });
	const rows = createMemo(() => sortRows(found().pairs, order(), (q, key) => pairSortValue(q, key, props.regions)));
	return (
		<div class="rg-chart" data-view="reciprocity">
			<p class="rg-explain">
				Each dot is a pair of Regions, A → B against B → A. On the diagonal both ways match; off it, one way is slower: uneven routing, an instance bottleneck, or an S3 endpoint
				asymmetry. Dashed lines: ×1.25 and ×1.5 apart.
			</p>
			<p class="rg-count">{found().pairs.length < found().total ? `${found().pairs.length} of ${found().total} pairs have a figure both ways` : ""}</p>
			<div class="rg-plot" ref={ref}>
				<Show when={plot()} fallback={<p class="rg-none">No pair has a figure both ways yet.</p>}>
					{(p) => (
						<svg
							width={width()}
							height={p().height}
							viewBox={`0 0 ${width()} ${p().height}`}
							role="group"
							aria-label="A to B against B to A, log–log"
							onPointerMove={(e) => {
								const q = found().pairs[nearest(at(p()), ...svgAt(e))];
								if (q) setHover({ a: q.a, b: q.b });
							}}
							onClick={(e) => {
								const q = found().pairs[hit(e, at(p()))];
								if (q) props.pick(q.a, q.b);
							}}
						>
							<Axes ticks={p().ticks} x={p().x} left={p().left} right={p().right} top={p().top} bottom={p().bottom} label={(v) => said(props.measure, props.row, v)} />
							<Axes ticks={p().ticks} y={p().y} left={p().left} right={p().right} top={p().top} bottom={p().bottom} label={(v) => said(props.measure, props.row, v)} />
							<rect class="frame" x={p().left} y={p().top} width={p().size} height={p().size} />
							<For each={[1.25, 1 / 1.25, 1.5, 1 / 1.5]}>{(k) => <Band p={p()} k={k} />}</For>
							<Band p={p()} k={1} />
							<text class="axis-name" x={p().left + p().size / 2} y={p().bottom + 32} text-anchor="middle">
								A → B
							</text>
							<text class="axis-name" transform={`translate(12 ${p().top + p().size / 2}) rotate(-90)`} text-anchor="middle">
								B → A
							</text>
							<For each={found().pairs}>
								{(q) => (
									<g
										class={`pt ${tier(q.ratio)}${isPicked(q) ? " on" : ""}`}
										tabindex="0"
										role="button"
										data-open=""
										aria-label={readout(q)}
										onFocus={() => setHover({ a: q.a, b: q.b })}
										onClick={direct(() => props.pick(q.a, q.b))}
										onKeyDown={keys(() => props.pick(q.a, q.b))}
									>
										<title>{readout(q)}</title>
										<circle cx={p().x(q.ab)} cy={p().y(q.ba)} r={tier(q.ratio) === "lo" ? 4.5 : 5.5} />
									</g>
								)}
							</For>
							<For each={labels()}>
								{(l) => (
									<text class="lbl" x={l.x} y={l.y + 4} text-anchor={l.anchor}>
										{l.key}
									</text>
								)}
							</For>
						</svg>
					)}
				</Show>
			</div>
			<p class="rg-readout">{shown() ? readout(shown()!) : ""}</p>
			<Show when={top().length}>
				<div class="scroll">
					<table class="rg-table rg-pairs">
						<thead>
							<tr>
								<SortHead col="pair" first="ascending" order={order} onSort={setOrder}>
									Pair
								</SortHead>
								<SortHead col="ab" first={bestFirst(props.measure)} order={order} onSort={setOrder} end>
									A → B
								</SortHead>
								<SortHead col="ba" first={bestFirst(props.measure)} order={order} onSort={setOrder} end>
									B → A
								</SortHead>
								<SortHead col="apart" first="descending" order={order} onSort={setOrder} end>
									Apart
								</SortHead>
							</tr>
						</thead>
						<tbody>
							<For each={rows()}>
								{(q) => (
									<tr class={isPicked(q) ? "on" : undefined}>
										<th scope="row">
											<button type="button" class="link" aria-label={`Open ${props.regions[q.a]} → ${props.regions[q.b]}: ${readout(q)}`} onFocus={() => setHover({ a: q.a, b: q.b })} onClick={() => props.pick(q.a, q.b)}>
												{tableName(q.a)} ↔ {tableName(q.b)}
											</button>
										</th>
										<td>{said(props.measure, props.row, q.ab)}</td>
										<td>{said(props.measure, props.row, q.ba)}</td>
										<td class={tier(q.ratio)}>{ratioSaid(q.ratio)}</td>
									</tr>
								)}
							</For>
						</tbody>
					</table>
				</div>
			</Show>
		</div>
	);
}

// ---------------------------------------------------------------- B: given vs received

const S3: readonly Measure[] = ["throughput", "warm", "aged"];

/** The two sides' names for MEASURE: the EC2 machine and the bucket, or the caller and the listener. */
export const sideNames = (measure: Measure) =>
	S3.includes(measure) ? { row: "As downloader (EC2 row avg)", col: "As source (S3 col avg)", rowShort: "Downloader", colShort: "Source" } : { row: "As caller (row avg)", col: "As listener (col avg)", rowShort: "Caller", colShort: "Listener" };

export function GivenReceived(props: ViewProps) {
	const [ref, width] = boxWidth();
	const sides = createMemo(() => givenReceived(props.grid));
	const both = createMemo(() => sides().filter((s) => s.row !== null && s.col !== null));
	const names = () => sideNames(props.measure);
	const remote = () => props.regions.length - 1;
	const plot = createMemo(() => {
		const vs = both().flatMap((s) => [s.row!, s.col!]);
		return vs.length ? squarePlot(width(), Math.min(...vs), Math.max(...vs)) : null;
	});
	const labels = createMemo(() => {
		const p = plot();
		if (!p) return [];
		const dots = both().map((s) => ({ x: p.x(s.row!) - 5, y: p.y(s.col!) - 5, w: 10, h: 10 }));
		const named = both().map((s) => ({ key: String(s.region), x: p.x(s.row!), y: p.y(s.col!), full: props.regions[s.region]!, short: props.short[props.regions[s.region]!] ?? props.regions[s.region]! }));
		return placeNames(named, textW, LH, { x: p.left, y: p.top, w: p.size, h: p.size }, dots);
	});
	const title = (r: number) => {
		const s = sides()[r]!;
		const v = (x: number | null) => (x === null ? "—" : said(props.measure, props.row, x));
		return `${props.regions[r]}: ${names().rowShort.toLowerCase()} ${v(s.row)}, ${names().colShort.toLowerCase()} ${v(s.col)}`;
	};
	const of = (n: number) => (n < remote() ? ` (${n} of ${remote()})` : "");
	/** Whether REGION's same-Region cell has a figure, which its mark and its row open. */
	const opens = (r: number) => !!props.grid[r]?.[r];
	const action = (r: number) => `Open same-region details for ${props.regions[r]}`;
	// The table: the Regions in the matrix's order, until a head is clicked.
	const [order, setOrder] = createSignal<Order<SideSort> | null>(null);
	const rows = createMemo(() => sortRows(sides(), order(), (s, key) => sideSortValue(s, key, props.regions)));
	return (
		<div class="rg-chart" data-view="given">
			<p class="rg-explain">
				Each Region's cross-region mean, excluding self: as the origin (its row) against as the destination (its column). Above the diagonal it is{" "}
				{props.measure === "throughput" ? "faster" : "slower"} as the {names().colShort.toLowerCase()} than as the {names().rowShort.toLowerCase()}.
			</p>
			<div class="rg-plot" ref={ref}>
				<Show when={plot()} fallback={<p class="rg-none">No Region has a cross-region figure both ways yet.</p>}>
					{(p) => (
						<svg
							width={width()}
							height={p().height}
							viewBox={`0 0 ${width()} ${p().height}`}
							role="group"
							aria-label={`${names().row} against ${names().col}, log–log`}
							onClick={(e) => {
								const s = both()[hit(e, both().map((s) => [p().x(s.row!), p().y(s.col!)] as const))];
								if (s && opens(s.region)) props.pick(s.region, s.region);
							}}
						>
							<Axes ticks={p().ticks} x={p().x} left={p().left} right={p().right} top={p().top} bottom={p().bottom} label={(v) => said(props.measure, props.row, v)} />
							<Axes ticks={p().ticks} y={p().y} left={p().left} right={p().right} top={p().top} bottom={p().bottom} label={(v) => said(props.measure, props.row, v)} />
							<rect class="frame" x={p().left} y={p().top} width={p().size} height={p().size} />
							<Band p={p()} k={1} />
							<text class="axis-name" x={p().left + p().size / 2} y={p().bottom + 32} text-anchor="middle">
								{names().row}
							</text>
							<text class="axis-name" transform={`translate(12 ${p().top + p().size / 2}) rotate(-90)`} text-anchor="middle">
								{names().col}
							</text>
							<For each={both()}>
								{(s) => (
									<g
										class={`pt lo${props.picked?.from === s.region && props.picked?.to === s.region ? " on" : ""}`}
										tabindex={opens(s.region) ? "0" : undefined}
										role={opens(s.region) ? "button" : undefined}
										data-open={opens(s.region) ? "" : undefined}
										aria-label={opens(s.region) ? `${action(s.region)} (${title(s.region)})` : undefined}
										onClick={direct(() => opens(s.region) && props.pick(s.region, s.region))}
										onKeyDown={keys(() => opens(s.region) && props.pick(s.region, s.region))}
									>
										<title>{title(s.region)}</title>
										<circle cx={p().x(s.row!)} cy={p().y(s.col!)} r={5} />
									</g>
								)}
							</For>
							<For each={labels()}>
								{(l) => (
									<>
										<Show when={l.lead}>
											{(at) => <line class="lead" aria-hidden="true" x1={at()[0]} y1={at()[1]} x2={Math.min(Math.max(at()[0], l.box.x), l.box.x + l.box.w)} y2={Math.min(Math.max(at()[1], l.box.y), l.box.y + l.box.h)} />}
										</Show>
										<text class="lbl" x={l.x} y={l.y + 4} text-anchor={l.anchor}>
											{l.text}
										</text>
									</>
								)}
							</For>
						</svg>
					)}
				</Show>
			</div>
			<div class="scroll">
				<table class="rg-table">
					<thead>
						<tr>
							<SortHead col="region" first="ascending" order={order} onSort={setOrder}>
								Region
							</SortHead>
							<SortHead col="row" first={bestFirst(props.measure)} order={order} onSort={setOrder} end>
								{names().rowShort} avg
							</SortHead>
							<SortHead col="col" first={bestFirst(props.measure)} order={order} onSort={setOrder} end>
								{names().colShort} avg
							</SortHead>
							<SortHead col="ratio" first="descending" order={order} onSort={setOrder} end>
								Ratio
							</SortHead>
						</tr>
					</thead>
					<tbody>
						<For each={rows()}>
							{(s) => (
								<tr>
									<th scope="row">
										{opens(s.region) ? (
											<button type="button" class="link" aria-label={action(s.region)} onClick={() => props.pick(s.region, s.region)}>
												{props.regions[s.region]}
											</button>
										) : (
											props.regions[s.region]
										)}
									</th>
									<td>
										{s.row === null ? <span class="dash">—</span> : said(props.measure, props.row, s.row)}
										<span class="rg-of">{of(s.rowN)}</span>
									</td>
									<td>
										{s.col === null ? <span class="dash">—</span> : said(props.measure, props.row, s.col)}
										<span class="rg-of">{of(s.colN)}</span>
									</td>
									<td>{s.ratio === null ? <span class="dash">—</span> : ratioSaid(s.ratio)}</td>
								</tr>
							)}
						</For>
					</tbody>
				</table>
			</div>
			<p class="rg-foot">
				Ratio: {names().rowShort.toLowerCase()} ÷ {names().colShort.toLowerCase()}. Means of the heatmap's cells, worked out here in your browser: not a figure of a Method.
			</p>
		</div>
	);
}

// ---------------------------------------------------------------- C: the diagonal pulled out

export function SameCross(props: ViewProps) {
	const [ref, width] = boxWidth();
	const rows = createMemo(() => diagonal(props.grid, props.measure));
	const narrow = () => width() < 520;
	const name = (r: number) => (narrow() ? (props.short[props.regions[r]!] ?? props.regions[r]!) : props.regions[r]!);
	const ROW = 30;
	const plot = createMemo(() => {
		const vs = rows().flatMap((d) => [d.same, d.min, d.max].filter((v): v is number => v !== null));
		if (!vs.length) return null;
		const left = narrow() ? 52 : 120;
		const right = width() - (narrow() ? 84 : 104);
		const top = 24;
		const [d0, d1] = logDomain(Math.min(...vs), Math.max(...vs));
		return { left, right, top, bottom: top + rows().length * ROW, height: top + rows().length * ROW + 4, x: logScale(d0, d1, left, right), ticks: logTicks(d0, d1, narrow() ? 3 : 6) };
	});
	const title = (r: number) => {
		const d = rows()[r]!;
		const v = (x: number | null) => (x === null ? "—" : said(props.measure, props.row, x));
		const range = d.min !== null ? ` (${d.n} Regions, ${v(d.min)} to ${v(d.max)})` : "";
		return `${props.regions[r]}: same Region ${v(d.same)} · cross-region mean ${v(d.mean)}${range}${d.penalty !== null ? ` · ${times(d.penalty)}` : ""}`;
	};
	return (
		<div class="rg-chart" data-view="diagonal">
			<p class="rg-explain">
				<span class="key same">●</span> Same Region <span class="key cross">●</span> Cross-region mean <span class="key range">━</span> range, from each Region's row · right: the mean
				against same Region
			</p>
			<div class="rg-plot" ref={ref}>
				<Show when={plot()} fallback={<p class="rg-none">No Region has a figure yet.</p>}>
					{(p) => (
						<svg width={width()} height={p().height} viewBox={`0 0 ${width()} ${p().height}`} role="group" aria-label="Same Region against cross-region, log scale">
							<g class="axis" aria-hidden="true">
								<For each={p().ticks}>
									{(t) => (
										<>
											<line x1={p().x(t)} x2={p().x(t)} y1={p().top - 4} y2={p().bottom} />
											<text x={p().x(t)} y={p().top - 9} text-anchor="middle">
												{said(props.measure, props.row, t)}
											</text>
										</>
									)}
								</For>
							</g>
							<For each={rows()}>
								{(d) => {
									const y = () => p().top + d.region * ROW + ROW / 2;
									const on = () => props.picked?.from === d.region && props.picked?.to === d.region;
									/** Whether this row opens a drawer: its same-Region cell has a figure. One test for its role, its focus, its cursor, its click and its keys. */
									const canOpen = () => d.same !== null;
									const go = () => canOpen() && props.pick(d.region, d.region);
									return (
										<g
											class={on() ? "dumb on" : "dumb"}
											tabindex={canOpen() ? "0" : undefined}
											role={canOpen() ? "button" : undefined}
											data-open={canOpen() ? "" : undefined}
											aria-label={canOpen() ? title(d.region) : undefined}
											onClick={go}
											onKeyDown={keys(go)}
										>
											<title>{title(d.region)}</title>
											<rect class="hit" x={0} y={y() - ROW / 2} width={width()} height={ROW} />
											<text class="name" x={p().left - 10} y={y() + 4} text-anchor="end">
												{name(d.region)}
											</text>
											<Show when={d.min !== null}>
												<line class="range" x1={p().x(d.min!)} x2={p().x(d.max!)} y1={y()} y2={y()} />
											</Show>
											<Show when={d.mean !== null}>
												<circle class="cross" cx={p().x(d.mean!)} cy={y()} r={5} />
											</Show>
											<Show when={d.same !== null}>
												<circle class="same" cx={p().x(d.same!)} cy={y()} r={5.5} />
											</Show>
											<text class="pen" x={width() - 4} y={y() + 4} text-anchor="end">
												{d.penalty === null ? "—" : times(d.penalty)}
											</text>
										</g>
									);
								}}
							</For>
						</svg>
					)}
				</Show>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------- D: a race from one Region

/** The Region a race starts from until the reader picks another: the home Region. */
export const RACE_FROM = "us-east-2";

/**
 * One ball per destination, from the Region picked (FROM), each crossing the track in its cell's
 * figure for the matrix shown: the chosen percentile, slowed by one clean factor (the same for every
 * lane and every percentile, ./race.ts), or the median rate, a chunk a crossing in real time. A latency measure's Live tail draws
 * each crossing from the cell's pooled histogram: once the reader asks for it, from the Series' own
 * file of each lane, which the drawers pack the page holds leaves out (LOADER takes them from the
 * data API, those of the Region raced from alone). A lane opens its pair's drawer, as a cell of the
 * heatmap does.
 */
export function RegionRace(props: ViewProps & { pct: Pct; cell: (from: number, to: number) => TimetableCell | null; loader: Pick<Loader, "files" | "extras" | "take" | "warm"> }) {
	const home = Math.max(0, props.regions.indexOf(RACE_FROM));
	const [from, setFrom] = createSignal(home);
	const race = createMemo(() => regionRace({ measure: props.measure, row: props.row, regions: props.regions, grid: props.grid, pct: props.pct, from: from(), cell: props.cell }));
	/** Whether the reader asked for Live tail: then the lanes' histograms are fetched. */
	const [asked, setAsked] = createSignal(false);
	const laneUrls = () => props.regions.flatMap((_, to) => props.cell(from(), to)?.url ?? []);
	takeHistograms(props.loader, () => (asked() ? laneUrls() : []));
	/** Lane TO's file, with its histograms once held. */
	const held = (url: string) => {
		const l: Load | undefined = props.loader.files()[url];
		return withHistograms(props.loader, url, l?.state === "ok" ? { file: l.file, state: "ok" } : { file: null, state: l?.state ?? "loading" });
	};
	const tail = {
		bins: (key: string) => {
			const cell = props.cell(from(), Number(key));
			const h = cell ? held(cell.url) : undefined;
			const t = h?.file ? tallyOf(cell!.method, props.row.metric, h.file) : null;
			return t ? barsOf(t.histogram) : null;
		},
		ask: () => {
			void props.loader.warm();
			setAsked(true);
		},
		waiting: () => asked() && laneUrls().some((url) => held(url).state === "loading"),
	};
	const which = () => PCTS.find((p) => p.id === props.pct)!.pill;
	return (
		<div class="rg-chart" data-view="race">
			<p class="rg-explain">
				One ball per destination, from the Region picked: each crosses the track in its cell's figure, every lane slowed by the same clean factor (throughput: one chunk a crossing, in
				real time), so a lane twice as fast bounces twice as often. A lane opens its drawer.
			</p>
			<div class="control rg-from">
				<span class="control-name" id="rg-from">
					From
				</span>
				<div class="pills" role="group" aria-labelledby="rg-from">
					<For each={props.regions}>
						{(r, i) => (
							<button type="button" class="pill" aria-pressed={from() === i() ? "true" : "false"} onClick={() => setFrom(i())}>
								{r}
							</button>
						)}
					</For>
				</div>
			</div>
			<RaceChart
				race={race}
				panel={false}
				steady
				plotClass="rg-plot"
				which={which}
				tail={tail}
				tailHidden={() => props.measure === "throughput"}
				open={(lane) => props.pick(from(), Number(lane.key))}
				isOpen={(lane) => props.picked?.from === from() && props.picked?.to === Number(lane.key)}
				label={`From ${props.regions[from()]} to each Region`}
				fallback={<p class="rg-none">Fewer than two destinations have a figure from {props.regions[from()]} yet.</p>}
			/>
		</div>
	);
}
