// The operation page's charts (./Page.tsx), each drawn from figures the page already holds: the
// percentiles and rates of the Series list (rendered into the page by the build), or, for the
// histogram and the daily history, a Series' own file once the reader has asked for it. A mark's
// place is drawing only; every figure it stands for is in its title, with every digit.
import { createMemo, createSignal, For, Show } from "solid-js";
import { formatCount, formatDuration, formatMoment, formatRate } from "../data";
import { type OpData, type OpRow } from "../data/ops";
import { exactly, logShare, rate, said, tail } from "../home/format";
import { barsOf, clip, cutOf, decadeTicks, linearTicks, type Mark, RANGES, range, rangesOf, setRange } from "../home/histogram";
import { colorOf } from "../race/lanes";
import { historyOf, tallyOf } from "./files";
import { buildSaturationModel, formatIops, formatSlopeUs, readoutAt, type SaturationCurve, type SaturationModel, saturationHeading, sweepShortLabel, type SweepPoint } from "./saturation";
import { historyTitle, leadLabel, noP99Note, omittedNote, PERCENTILES, phaseTitle, SPREAD, spreadSubtitle, historySubtitle, spreadTitle, sweepTitle, tailTitle, time } from "./said";

type Scalar = string | number | boolean;

type Loose = Record<string, any>;

export { colorOf } from "../race/lanes";

/** A log axis padded around [LO, HI], and at most about six of its ticks; round linear ones on an axis too narrow for two. */
function logAxis(lo: number, hi: number) {
	const l0 = Math.log10(lo);
	const l1 = Math.log10(Math.max(hi, lo * 1.0001));
	const pad = Math.max((l1 - l0) * 0.08, 0.05);
	const a = l0 - pad;
	const b = l1 + pad;
	let ticks = decadeTicks(10 ** a, 10 ** b);
	if (ticks.length < 3) ticks = decadeTicks(10 ** a, 10 ** b, [1, 1.5, 2, 3, 4, 5, 6, 7, 8, 9]);
	if (ticks.length < 2) ticks = linearTicks(10 ** a, 10 ** b, 4);
	if (ticks.length > 7) ticks = decadeTicks(10 ** a, 10 ** b, [1]);
	if (ticks.length > 7) ticks = ticks.filter((_, i) => i % 2 === 0);
	return { at: (v: number) => logShare(v, a, b), ticks };
}

const pct = (share: number) => `${(share * 100).toFixed(3)}%`;
/** An x-axis label's anchor: centred on its tick, but kept inside the axis near either end (a narrow screen clips it otherwise). */
const xTick = (share: number) => ({ tick: true, start: share < 0.12, end: share > 0.88 });

/** The narrowest an x axis gets (a 390 px phone), and a tick label's width there: about 6 px a character, at .625rem. */
const NARROW_AXIS_PX = 250;
const labelShare = (label: string) => (label.length * 6 + 8) / NARROW_AXIS_PX;

/**
 * Which ticks of an x axis a phone shows: each whose label, anchored as xTick anchors it, clears the
 * last one kept; the first and the last always, the last taking the place of a kept tick it would
 * overlap. TICKS are ascending shares of the axis with their labels.
 */
export function narrowTicks(ticks: readonly { share: number; label: string }[]): boolean[] {
	const extent = (i: number): [number, number] => {
		const { share, label } = ticks[i]!;
		const w = labelShare(label);
		const anchor = xTick(share);
		return anchor.start ? [share, share + w] : anchor.end ? [share - w, share] : [share - w / 2, share + w / 2];
	};
	const kept: number[] = [];
	for (let i = 0; i < ticks.length; i++) if (kept.length === 0 || extent(i)[0] >= extent(kept.at(-1)!)[1]) kept.push(i);
	const last = ticks.length - 1;
	if (last > 0 && kept.at(-1) !== last) {
		while (kept.length > 1 && extent(last)[0] < extent(kept.at(-1)!)[1]) kept.pop();
		if (extent(last)[0] >= extent(kept.at(-1)!)[1]) kept.push(last);
	}
	return ticks.map((_, i) => kept.includes(i));
}

/** An x axis's tick labels, those a phone drops marked "wide" (hidden there by site.css). */
function XTicks(props: { ticks: readonly number[]; at: (v: number) => number; label: (v: number) => string }) {
	const shown = () => narrowTicks(props.ticks.map((t) => ({ share: props.at(t), label: props.label(t) })));
	return (
		<For each={props.ticks}>
			{(t, i) => (
				<span class={{ ...xTick(props.at(t)), wide: !shown()[i()] }} style={{ left: pct(props.at(t)) }}>
					{props.label(t)}
				</span>
			)}
		</For>
	);
}
const tickDuration = (ns: number) => {
	const d = formatDuration(ns, { significant: 3 });
	return `${d.short} ${d.unit}`;
};
const tickRate = (bps: number) => said(rate(bps));

// ---------------------------------------------------------------- the tail: P50 → P99.9

/**
 * Each checked row's percentiles, left to right from P50 to P99.9, on a log time axis: a flat line
 * is a steady operation, a line that climbs at the right a long tail. A benchmark that times a loop
 * has no per-operation tail; its rows show runs v1's spread across Runs instead (P5, P50, P95).
 */
export function TailPercentileCurve(props: { op: OpData; rows: () => OpRow[]; color: (row: OpRow) => string; label: (row: OpRow) => string; opOf?: (row: OpRow) => OpData }) {
	const spread = () => props.rows().every((row) => !row.q);
	const names = () => (spread() ? SPREAD : PERCENTILES);
	const pointsOf = (row: OpRow): { name: string; ns: number; i: number }[] => {
		const values = spread() ? (row.runs ? [row.runs[0], row.runs[1], row.runs[2]] : []) : (row.q ?? []);
		return values.flatMap((v, i) => (v !== null && v > 0 ? [{ name: names()[i]!, ns: v, i }] : []));
	};
	const lines = () => props.rows().map((row) => ({ row, points: pointsOf(row) })).filter((l) => l.points.length > 0);
	const axis = () => {
		const all = lines().flatMap((l) => l.points.map((p) => p.ns));
		return all.length ? logAxis(Math.min(...all), Math.max(...all)) : null;
	};
	const x = (i: number) => (names().length > 1 ? i / (names().length - 1) : 0.5);
	return (
		<section class="op-panel" aria-label="Tail">
			<div class="ins-title">
				<h3>{spread() ? "Run-to-run spread" : "Tail: P50 → P99.9"}</h3>
				<span class="muted small">{spread() ? spreadSubtitle(props.op, props.rows()) : "per operation, log scale"}</span>
			</div>
			<Show when={axis()} fallback={<p class="muted op-empty">Check a row with a figure to draw it here.</p>}>
				{(ax) => (
					<figure class="op-fig">
						<div class="op-plot">
							<For each={ax().ticks}>{(t) => <span class="op-grid" style={{ bottom: pct(ax().at(t)) }} aria-hidden="true" />}</For>
							<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
								<For each={lines()}>
									{(l) => (
										<path
											class="op-line"
											style={{ stroke: props.color(l.row) }}
											vector-effect="non-scaling-stroke"
											d={l.points.map((p, k) => `${k ? "L" : "M"}${(x(p.i) * 1000).toFixed(1)} ${((1 - ax().at(p.ns)) * 1000).toFixed(1)}`).join("")}
										/>
									)}
								</For>
							</svg>
							<For each={lines()}>
								{(l) => (
									<For each={l.points}>
										{(p) => (
											<span
												class="op-dot"
												style={{ left: pct(x(p.i)), bottom: pct(ax().at(p.ns)), background: props.color(l.row) }}
												title={spread() ? spreadTitle(props.opOf?.(l.row) ?? props.op, props.label(l.row), p.name, p.ns, l.row) : tailTitle(props.opOf?.(l.row) ?? props.op, props.label(l.row), p.name, p.ns)}
											/>
										)}
									</For>
								)}
							</For>
							<div class="op-yaxis" aria-hidden="true">
								<For each={ax().ticks}>
									{(t) => (
										<span class="tick" style={{ bottom: pct(ax().at(t)) }}>
											{tickDuration(t)}
										</span>
									)}
								</For>
							</div>
						</div>
						<div class="op-xcats" aria-hidden="true">
							<For each={[...names()]}>{(n, i) => <span class={xTick(x(i()))} style={{ left: pct(x(i())) }}>{n}</span>}</For>
						</div>
					</figure>
				)}
			</Show>
		</section>
	);
}

// ---------------------------------------------------------------- saturation: throughput and latency across the sweep

/** An IOPS tick: a round number, "k" or "M" for thousands and millions (drawing only, as every tick). */
const tickIops = (v: number) => (v >= 1e6 ? `${Number((v / 1e6).toPrecision(3))}M` : v >= 1e3 ? `${Number((v / 1e3).toPrecision(3))}k` : `${Number(v.toPrecision(3))} IOPS`);

/** A log₂ axis over the sweep's VALUES (ascending), padded so that the first and last points stand clear of its ends. */
function sweepAxis(values: readonly number[]): (v: number) => number {
	const lo = Math.log2(Math.max(values[0] ?? 1, 1e-9));
	const hi = Math.log2(Math.max(values.at(-1) ?? 1, 1e-9));
	if (!(hi > lo)) return () => 0.5;
	const pad = (hi - lo) * 0.06;
	return (v: number) => Math.min(1, Math.max(0, (Math.log2(Math.max(v, 1e-9)) - lo + pad) / (hi - lo + 2 * pad)));
}

/** Of VALUES, the one whose place on an axis (AT) is nearest SHARE. */
const nearestOf = (values: readonly number[], at: (v: number) => number, share: number) => values.reduce((best, v) => (Math.abs(at(v) - share) < Math.abs(at(best) - share) ? v : best), values[0]!);

/** Where a pointer event falls across its element, as a share of the element's width. */
const shareOf = (e: MouseEvent) => {
	const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
	return box.width > 0 ? (e.clientX - box.left) / box.width : 0;
};

/** A curve's key in the legend and beside its figures: a stroke as the chart draws it, dashed with a hollow square where the curve is dashed. */
function CurveKey(props: { curve: SaturationCurve }) {
	return (
		<svg class="sat-key" viewBox="0 0 24 10" width="24" height="10" style={{ color: colorOf(props.curve.colorIndex) }} aria-hidden="true">
			<Show when={!props.curve.singlePoint}>
				<line x1="1" y1="5" x2="23" y2="5" stroke="currentColor" stroke-width="2" stroke-dasharray={props.curve.dashed ? "4 2.5" : undefined} />
			</Show>
			<Show when={props.curve.dashed} fallback={<circle cx="12" cy="5" r="3.2" fill="currentColor" />}>
				<rect x="8.5" y="1.5" width="7" height="7" fill="var(--bg)" stroke="currentColor" stroke-width="1.75" />
			</Show>
		</svg>
	);
}

type SweepState = {
	op: OpData;
	model: () => SaturationModel;
	filter: () => Record<string, Scalar | null>;
	checked: () => readonly string[];
	onToggle: (row: OpRow) => void;
	active: () => number;
	hoverCurve: () => string | null;
	setHoverCurve: (key: string | null) => void;
	setHoverSweep: (v: number | null) => void;
	pin: (v: number) => void;
};

/**
 * One of the two linked panels: every curve's figure (Y) against the sweep on a log₂ axis shared
 * with the other panel, the saturated band past a shared wall, and a crosshair at the sweep value
 * the reader is on. A point checks or unchecks its row and pins its sweep value; FOCUSABLE says
 * whether its points take the keyboard's focus (one panel's do, so that each point is one stop).
 */
function SweepPanel(props: { s: SweepState; title: string; y: (p: SweepPoint) => number; tick: (v: number) => string; band: boolean; focusable: boolean }) {
	const m = () => props.s.model();
	const at = () => sweepAxis(m().sweepValues);
	const ay = () => {
		const ys = m().curves.flatMap((c) => c.points.map(props.y)).filter((v) => v > 0);
		return ys.length ? logAxis(Math.min(...ys), Math.max(...ys)) : null;
	};
	// The dashed curves last, over the solid ones whose ceiling they share.
	const ordered = () => [...m().curves].sort((a, b) => Number(a.dashed) - Number(b.dashed));
	const faded = (key: string) => props.s.hoverCurve() !== null && props.s.hoverCurve() !== key;
	const nearest = (e: MouseEvent) => nearestOf(m().sweepValues, at(), shareOf(e));
	return (
		<Show when={ay()}>
			{(y) => (
				<figure class="op-fig sat-fig">
					<figcaption class="sat-ptitle">{props.title}</figcaption>
					<div class="op-plot sat-plot" onPointerMove={(e) => props.s.setHoverSweep(nearest(e))} onPointerLeave={() => props.s.setHoverSweep(null)} onClick={(e) => props.s.pin(nearest(e))}>
						<For each={y().ticks}>{(t) => <span class="op-grid" style={{ bottom: pct(y().at(t)) }} aria-hidden="true" />}</For>
						<Show when={m().sharedWallSweep !== null}>
							<span class="sat-band" style={{ left: pct(at()(m().sharedWallSweep!)) }} aria-hidden="true">
								<Show when={props.band}>
									<span class="sat-band-label">saturated</span>
								</Show>
							</span>
						</Show>
						<span class="sat-cross" style={{ left: pct(at()(props.s.active())) }} aria-hidden="true" />
						<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
							<For each={ordered()}>
								{(c) => (
									<Show when={!c.singlePoint}>
										<path
											class={{ "op-line": true, "sat-dash": c.dashed, faded: faded(c.key) }}
											style={{ stroke: colorOf(c.colorIndex) }}
											vector-effect="non-scaling-stroke"
											stroke-dasharray={c.dashed ? "5 3" : undefined}
											d={c.points.map((p, k) => `${k ? "L" : "M"}${(at()(p.sweep) * 1000).toFixed(1)} ${((1 - y().at(props.y(p))) * 1000).toFixed(1)}`).join("")}
										/>
									</Show>
								)}
							</For>
						</svg>
						<For each={ordered()}>
							{(c) => (
								<For each={c.points}>
									{(p) => (
										<button
											type="button"
											tabindex={props.focusable ? undefined : -1}
											class={{ "op-dot": true, can: true, "sat-dot": true, hollow: c.dashed, on: props.s.checked().includes(p.row.id), faded: faded(c.key) }}
											style={{ left: pct(at()(p.sweep)), bottom: pct(y().at(props.y(p))), "--c": colorOf(c.colorIndex) }}
											title={sweepTitle(props.s.op, p.row, props.s.filter())}
											aria-label={`${props.s.checked().includes(p.row.id) ? "Uncheck" : "Check"} ${c.label}, ${leadLabel(props.s.op, p.row)}`}
											onClick={(e) => {
												e.stopPropagation();
												props.s.pin(p.sweep);
												props.s.onToggle(p.row);
											}}
											onPointerEnter={() => props.s.setHoverCurve(c.key)}
											onPointerLeave={() => props.s.setHoverCurve(null)}
											onFocus={() => {
												props.s.setHoverCurve(c.key);
												props.s.setHoverSweep(p.sweep);
											}}
											onBlur={() => {
												props.s.setHoverCurve(null);
												props.s.setHoverSweep(null);
											}}
										/>
									)}
								</For>
							)}
						</For>
						<div class="op-yaxis" aria-hidden="true">
							<For each={y().ticks}>
								{(t) => (
									<span class="tick" style={{ bottom: pct(y().at(t)) }}>
										{props.tick(t)}
									</span>
								)}
							</For>
						</div>
					</div>
					<div class="op-xaxis" aria-hidden="true">
						<XTicks ticks={m().sweepValues} at={at()} label={String} />
					</div>
				</figure>
			)}
		</Show>
	);
}

/** What the sweep counts, as the axis names it. */
const sweepNoun = (sweep: string) => (sweep === "queue_depth" ? "queue depth" : sweep === "concurrency" ? "connections" : sweep.replace(/_/g, " "));

/**
 * A sweep page's saturation chart (the model: ./saturation.ts), one sweep value selected across
 * all of it: on load the wall most curves share, then the one the reader hovers, clicks or steps to.
 * Two linked panels, throughput and P99 against the sweep on one log₂ axis, the band past a shared
 * wall shaded; below them each curve's figures at the selected value; and, where the sweep is a
 * queue depth at one request size, the cost of queueing past the wall by Little's Law: the latency
 * each extra queued I/O adds, the P50 against queue depth on linear scales with the model's line,
 * and each P50 split into service and waiting. A point checks or unchecks its row.
 */
export function SaturationSweepChart(props: { op: OpData; rows: () => OpRow[]; filter: () => Record<string, Scalar | null>; checked: () => readonly string[]; onToggle: (row: OpRow) => void }) {
	const model = createMemo(() => buildSaturationModel(props.op, props.rows(), props.filter(), props.checked()));
	const [pinnedAt, setPinnedAt] = createSignal<number | null>(null);
	const [hoverSweep, setHoverSweep] = createSignal<number | null>(null);
	const [hoverCurve, setHoverCurve] = createSignal<string | null>(null);
	const maxSweep = () => model().sweepValues.at(-1) ?? 1;
	const minSweep = () => model().sweepValues[0] ?? 1;
	/** The pinned sweep value while the model holds it (any whole queue depth in range where Little's Law applies, else a measured value); else the model's default. */
	const pinned = () => {
		const p = pinnedAt();
		const m = model();
		const holds = p !== null && (m.hasQueueModel ? p >= 1 && p <= maxSweep() : m.sweepValues.includes(p));
		return holds ? p! : m.defaultSweep;
	};
	const active = () => hoverSweep() ?? pinned();
	const measured = () => model().sweepValues.includes(active());
	const estimating = () => model().hasQueueModel && !measured();
	const readout = () => readoutAt(model(), active(), estimating());
	const short = (v: number) => sweepShortLabel(model().sweep, v);
	const pin = (v: number) => {
		setPinnedAt(v);
		setHoverSweep(null);
	};
	const s: SweepState = { op: props.op, model, filter: props.filter, checked: props.checked, onToggle: props.onToggle, active, hoverCurve, setHoverCurve, setHoverSweep, pin };
	const faded = (key: string) => hoverCurve() !== null && hoverCurve() !== key;
	const iops = () => model().requestBytes !== null;
	const t3 = (ns: number) => said(time(props.op, ns, 3));
	const r3 = (bps: number) => said(formatRate(bps, { significant: 3 }));

	// Little's Law, where it applies: P50 = max(service, queue depth ÷ ceiling IOPS).
	const queued = () => model().curves.filter((c) => !c.singlePoint && c.idleP50 !== null && c.ceilingIops !== null && c.ceilingIops > 0);
	const lawP50 = (c: SaturationCurve, q: number) => Math.max(c.idleP50!, (q / c.ceilingIops!) * 1e9);
	/** Where a curve's model line ends: its own highest measured queue depth (past it, the line would only extrapolate). */
	const lawEnd = (c: SaturationCurve) => c.points.at(-1)!.sweep;
	const qx = (q: number) => 0.02 + 0.96 * (q / maxSweep());
	const qy = () => {
		const top = Math.max(0, ...model().curves.flatMap((c) => c.points.map((p) => p.p50 ?? 0)), ...queued().map((c) => lawP50(c, lawEnd(c)))) * 1.08;
		return top > 0 ? top : 1;
	};
	const qTicks = () => linearTicks(0, qy(), 4).filter((t) => t > 0 && t / qy() <= 0.97);
	const qxTicks = () => {
		const vs = model().sweepValues;
		const keep = narrowTicks(vs.map((v) => ({ share: qx(v), label: String(v) })));
		return vs.filter((_, i) => keep[i]);
	};
	const slopes = () => model().curves.filter((c) => c.slopeUsPerIo !== null && c.ceilingIops !== null);
	const bars = () => readout().filter((r) => !r.curve.singlePoint && r.curve.idleP50 !== null);
	const barTop = () => Math.max(0, ...bars().map((r) => r.p50 ?? 0));
	const nearestQ = (e: MouseEvent) => Math.min(maxSweep(), Math.max(1, Math.round(((shareOf(e) - 0.02) / 0.96) * maxSweep())));

	return (
		<section class="op-panel op-wide sat" aria-label="Saturation">
			<div class="ins-title">
				<h3>{saturationHeading(model().sweep)}</h3>
				<span class="muted small">
					one line per {model().isQueueDepth ? "disk and machine" : "bucket and machine"}; throughput and tail latency share one {sweepNoun(model().sweep)} axis, log scales
				</span>
			</div>
			<Show when={model().total > model().curves.length}>
				<p class="muted small op-omitted">{omittedNote(model().curves.length, model().total)}</p>
			</Show>
			<Show when={noP99Note(props.op, props.rows(), props.filter())}>{(note) => <p class="muted small op-omitted">{note()}</p>}</Show>
			<Show when={model().curves.length > 0} fallback={<p class="muted op-empty">No Series in this filter has both a rate and a P99.</p>}>
				<ul class="op-legend sat-legend">
					<For each={model().curves}>
						{(c) => (
							<li class={{ lg: true, faded: faded(c.key) }} onPointerEnter={() => setHoverCurve(c.key)} onPointerLeave={() => setHoverCurve(null)}>
								<CurveKey curve={c} />
								<span>{c.label}</span>
								<Show when={c.singlePoint}>
									<span class="sat-only">
										(<span>{short(c.points[0]!.sweep)}</span> only)
									</span>
								</Show>
							</li>
						)}
					</For>
				</ul>

				<div class="sat-duo">
					<SweepPanel s={s} title={iops() ? "Throughput (IOPS)" : "Throughput"} y={(p) => p.iops ?? p.rate} tick={iops() ? tickIops : tickRate} band focusable />
					<SweepPanel s={s} title="P99 latency" y={(p) => p.p99} tick={tickDuration} band={false} focusable={false} />
				</div>
				<p class="sat-xname muted" aria-hidden="true">
					{sweepNoun(model().sweep)}
				</p>

				<div class="sat-ro">
					<div class="sat-ro-head">
						<span class="sat-ro-at">{`At ${short(active())}`}</span>
						<Show when={estimating()}>
							<span class="muted small">Little's Law estimate</span>
						</Show>
						<div class="seg sat-steps" role="group" aria-label={`Pick a ${sweepNoun(model().sweep)}`}>
							<For each={model().sweepValues}>
								{(v) => (
									<button type="button" aria-pressed={pinned() === v ? "true" : "false"} onClick={() => pin(v)}>
										{String(v)}
									</button>
								)}
							</For>
						</div>
					</div>
					<div class={{ "sat-ro-grid": true, "with-iops": iops() }} role="table" aria-label={`Each curve at ${short(active())}`}>
						<div class="sat-ro-row sat-ro-cols" role="row">
							<span role="columnheader" class="sat-ro-name">
								<span class="announcer">Curve</span>
							</span>
							<Show when={iops()}>
								<span role="columnheader">IOPS</span>
							</Show>
							<span role="columnheader">Throughput</span>
							<span role="columnheader">P50</span>
							<span role="columnheader">P99</span>
							<span role="columnheader">P99.9</span>
							<span role="columnheader">P99/P50</span>
							<span role="columnheader" class="sat-ro-state">State</span>
						</div>
						<For each={readout()}>
							{(r) => {
								const t = () => (r.p50 !== null && r.p99 !== null ? tail(r.p50, r.p99) : null);
								const fig = (text: string | null, title?: string) => (text === null ? <span class="dash">—</span> : <span title={r.point ? title : undefined}>{text}</span>);
								return (
									<div class={{ "sat-ro-row": true, faded: faded(r.curve.key), est: r.estimated, none: r.rate === null }} role="row" onPointerEnter={() => setHoverCurve(r.curve.key)} onPointerLeave={() => setHoverCurve(null)}>
										<span role="rowheader" class="sat-ro-name">
											<CurveKey curve={r.curve} />
											<span>{r.curve.label}</span>
										</span>
										<Show when={iops()}>
											<span role="cell" class="num" data-k="IOPS">
												{fig(r.iops !== null ? formatIops(r.iops) : null)}
											</span>
										</Show>
										<span role="cell" class="num" data-k="Throughput">
											{fig(r.rate !== null ? r3(r.rate) : null, r.point ? exactly(rate(r.point.rate)) : undefined)}
										</span>
										<span role="cell" class="num" data-k="P50">
											{fig(r.p50 !== null ? t3(r.p50) : null, r.p50 !== null ? exactly(time(props.op, r.p50)) : undefined)}
										</span>
										<span role="cell" class="num" data-k="P99">
											{fig(r.p99 !== null ? t3(r.p99) : null, r.p99 !== null ? exactly(time(props.op, r.p99)) : undefined)}
										</span>
										<span role="cell" class="num" data-k="P99.9">
											{fig(r.p999 !== null ? t3(r.p999) : null, r.p999 !== null ? exactly(time(props.op, r.p999)) : undefined)}
										</span>
										<span role="cell" class="num" data-k="P99/P50">
											{fig(t()?.text ?? null, t() ? `P99/P50 = ${t()!.ratio.toFixed(2)}` : undefined)}
										</span>
										<span role="cell" class="sat-ro-state" data-k="State">
											<span class={{ "sat-state": true, wall: r.stateText === "at the wall", queue: r.stateText === "queueing" }}>{r.stateText}</span>
										</span>
									</div>
								);
							}}
						</For>
					</div>
				</div>

				<Show when={model().hasQueueModel}>
					<div class="sat-queue">
						<div class="ins-title">
							<h4>Queueing cost</h4>
							<span class="muted small">Little's Law approximation: past the wall, each extra queued I/O adds roughly one service slot of mean wait</span>
						</div>
						<ul class="sat-slopes">
							<For each={slopes()}>
								{(c) => (
									<li class={{ "sat-tile": true, faded: faded(c.key) }} onPointerEnter={() => setHoverCurve(c.key)} onPointerLeave={() => setHoverCurve(null)}>
										<span class="sat-tile-name">
											<CurveKey curve={c} />
											<span>{c.label}</span>
										</span>
										<span class="sat-slope" title={`Little's Law: 1 s / ${formatCount(Math.round(c.ceilingIops!)).full} IOPS = ${formatSlopeUs(c.slopeUsPerIo!)} per queued I/O`}>
											{formatSlopeUs(c.slopeUsPerIo!)}
										</span>
										<span class="muted small">per queued I/O</span>
										<span class="muted small">{`${formatIops(c.ceilingIops!)} IOPS cap`}</span>
									</li>
								)}
							</For>
						</ul>

						<label class="sat-slider">
							<span class="sat-slider-name">Queue depth</span>
							<input
								type="range"
								min={minSweep()}
								max={maxSweep()}
								step="1"
								value={active()}
								aria-valuetext={short(active())}
								onInput={(e) => pin(Number((e.currentTarget as HTMLInputElement).value))}
							/>
							<output class="sat-slider-at">{short(active())}</output>
							<span class="muted small sat-slider-src">{measured() ? "measured" : "Little's Law estimate"}</span>
						</label>

						<div class="sat-qgrid">
							<figure class="op-fig sat-fig">
								<figcaption class="sat-ptitle">P50 latency</figcaption>
								<div class="op-plot sat-plot" onPointerMove={(e) => setHoverSweep(nearestQ(e))} onPointerLeave={() => setHoverSweep(null)} onClick={(e) => pin(nearestQ(e))}>
									<For each={qTicks()}>{(t) => <span class="op-grid" style={{ bottom: pct(t / qy()) }} aria-hidden="true" />}</For>
									<span class="sat-cross" style={{ left: pct(qx(active())) }} aria-hidden="true" />
									<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
										<For each={queued()}>
											{(c) => {
												const knee = () => Math.min(lawEnd(c), (c.idleP50! * c.ceilingIops!) / 1e9);
												const pt = (q: number, ns: number) => `${(qx(q) * 1000).toFixed(1)} ${((1 - ns / qy()) * 1000).toFixed(1)}`;
												return (
													<path
														class={{ "op-line": true, "sat-law": true, "sat-dash": c.dashed, faded: faded(c.key) }}
														style={{ stroke: colorOf(c.colorIndex) }}
														vector-effect="non-scaling-stroke"
														stroke-dasharray={c.dashed ? "5 3" : undefined}
														d={`M${pt(0, c.idleP50!)}L${pt(knee(), c.idleP50!)}L${pt(lawEnd(c), lawP50(c, lawEnd(c)))}`}
													/>
												);
											}}
										</For>
									</svg>
									<For each={model().curves}>
										{(c) => (
											<For each={c.points.filter((p) => p.p50 !== null)}>
												{(p) => (
													<span
														class={{ "op-dot": true, "sat-dot": true, hollow: c.dashed, faded: faded(c.key) }}
														style={{ left: pct(qx(p.sweep)), bottom: pct(p.p50! / qy()), "--c": colorOf(c.colorIndex) }}
														title={sweepTitle(props.op, p.row, props.filter())}
														onPointerEnter={() => setHoverCurve(c.key)}
														onPointerLeave={() => setHoverCurve(null)}
													/>
												)}
											</For>
										)}
									</For>
									<div class="op-yaxis" aria-hidden="true">
										<For each={qTicks()}>
											{(t) => (
												<span class="tick" style={{ bottom: pct(t / qy()) }}>
													{tickDuration(t)}
												</span>
											)}
										</For>
									</div>
								</div>
								<div class="op-xaxis" aria-hidden="true">
									<XTicks ticks={qxTicks()} at={qx} label={String} />
								</div>
								<p class="sat-xname muted" aria-hidden="true">
									queue depth, linear; lines: Little's Law approx., dots: measured
								</p>
							</figure>

							<div class="sat-split">
								<p class="sat-ptitle">P50: idle baseline vs. added delay</p>
								<ul class="sat-bars">
									<For each={bars()}>
										{(r) => (
											<li class={{ "sat-bar": true, faded: faded(r.curve.key) }} onPointerEnter={() => setHoverCurve(r.curve.key)} onPointerLeave={() => setHoverCurve(null)}>
												<span class="sat-bar-name">
													<CurveKey curve={r.curve} />
													<span>{r.curve.label}</span>
												</span>
												<Show when={r.p50 !== null && r.serviceNs !== null && r.waitNs !== null && r.waitPct !== null} fallback={<span class="muted small sat-bar-none">{r.stateText}</span>}>
													<span class="sat-bar-track" style={{ "--c": colorOf(r.curve.colorIndex) }} aria-hidden="true">
														<span class="sat-svc" style={{ width: pct(barTop() > 0 ? Math.min(r.serviceNs!, r.p50!) / barTop() : 0) }} />
														<span class="sat-wait" style={{ width: pct(barTop() > 0 ? r.waitNs! / barTop() : 0) }} />
													</span>
													<span class="sat-bar-fig">
														<span>{t3(r.p50!)}</span>
														<span class="muted">{`${r.waitPct}% above idle`}</span>
													</span>
													<span class="sat-bar-split muted small">{`${t3(r.serviceNs!)} idle + ${t3(r.waitNs!)} added`}</span>
												</Show>
											</li>
										)}
									</For>
								</ul>
								<ul class="sat-bar-keys muted small" aria-hidden="true">
									<li>
										<span class="sat-k svc" />
										idle baseline
									</li>
									<li>
										<span class="sat-k wait" />
										added above idle
									</li>
								</ul>
							</div>
						</div>
					</div>
				</Show>
			</Show>
		</section>
	);
}

// ---------------------------------------------------------------- a request's phases, side by side

const PHASES = ["dns", "connect", "tls", "send", "first_byte", "headers", "body"] as const;
const PHASE_NAMES: Record<string, string> = { dns: "DNS", connect: "Connect", tls: "TLS", send: "Send", first_byte: "First byte", headers: "Headers", body: "Body" };

/**
 * Each checked request row's phases, each phase's own P50, as one stacked bar per row on one
 * shared scale, so that a phase that takes most of one row's time and little of another's stands
 * out. The phases' medians are each their own: their sum is not the request's median.
 */
export function PhaseBars(props: { op: OpData; rows: () => OpRow[]; color: (row: OpRow) => string; label: (row: OpRow) => string }) {
	const bars = () => props.rows().flatMap((row) => (row.phases ? [{ row, parts: PHASES.flatMap((name) => (row.phases![name] != null ? [{ name, ns: row.phases![name]! }] : [])) }] : []));
	const most = () => Math.max(0, ...bars().map((b) => b.parts.reduce((s, p) => s + p.ns, 0)));
	const shown = () => PHASES.filter((name) => bars().some((b) => b.parts.some((p) => p.name === name)));
	return (
		<section class="op-panel" aria-label="Phases">
			<div class="ins-title">
				<h3 title="Each phase's own P50 median">Phases</h3>
				<span class="muted small">each phase's own P50, one scale</span>
			</div>
			<Show when={bars().length > 0} fallback={<p class="muted op-empty">Check a request row to compare its phases.</p>}>
				<div class="op-phases">
					<For each={bars()}>
						{(b) => (
							<div class="op-phase-row">
								<span class="op-phase-name">
									<span class="sw" style={{ background: props.color(b.row) }} aria-hidden="true" />
									<span>{props.label(b.row)}</span>
								</span>
								<span class="op-phase-track">
									<For each={b.parts}>
										{(p) => <span class={`ph ph-${p.name}`} style={{ width: pct(most() > 0 ? p.ns / most() : 0) }} title={phaseTitle(props.label(b.row), p.name, p.ns)} />}
									</For>
								</span>
							</div>
						)}
					</For>
				</div>
				<ul class="op-phase-keys">
					<For each={shown()}>
						{(name) => (
							<li>
								<span class={`sw ph-${name}`} aria-hidden="true" />
								{PHASE_NAMES[name]}
							</li>
						)}
					</For>
				</ul>
			</Show>
		</section>
	);
}

// ---------------------------------------------------------------- what needs a Series' own file


/** A tally's P99 and P99.9, those it publishes, as ops v1 (`p99_ns`) or requests (`p99`) name them. */
const tailMarks = (t: Loose): Mark[] =>
	[
		{ name: "P99", ns: t.p99_ns ?? t.p99 },
		{ name: "P99.9", ns: t.p99_9_ns ?? t["p99.9"] },
	].filter((m) => typeof m.ns === "number");

export type Held = { row: OpRow; file: Loose | null; state: "idle" | "loading" | "ok" | "error"; message?: string };

/** The checked Series whose files could not be fetched, said, with a button that asks again. */
function LoadFailed(props: { held: () => Held[]; label: (row: OpRow) => string; onRetry: (url: string) => void }) {
	const failed = () => props.held().filter((h) => h.state === "error");
	return (
		<Show when={failed().length > 0}>
			<div class="op-error" role="alert">
				<For each={failed()}>
					{(h) => (
						<p>
							Could not load {props.label(h.row)}'s Series file{h.message ? ` (${h.message})` : ""}.{" "}
							<button type="button" class="link" onClick={() => props.onRetry(h.row.url)}>
								Retry
							</button>
						</p>
					)}
				</For>
			</div>
		</Show>
	);
}

/**
 * The checked rows' pooled histograms, overlaid as outlines on one log time axis, each scaled to
 * its own tallest bin shown (so shapes compare, not counts). Each needs its Series' file. OPOF gives a
 * row's own benchmark where the rows are of several (a showdown, src/compare/Page.tsx). The reader
 * cuts the axis at P99 or P99.9, the choice the tab holds for the drawers too (../home/histogram.ts):
 * at the highest of the rows', each row's bins past it left off; Max where a row lacks that
 * percentile, the choice kept. Log only: the rows can span QD1 to QD256 or 4 KiB to 16 MiB, orders
 * of magnitude apart.
 */
export function LatencyHistogramOverlay(props: { op: OpData; held: () => Held[]; color: (row: OpRow) => string; label: (row: OpRow) => string; onLoad: () => void; onRetry: (url: string) => void; opOf?: (row: OpRow) => OpData }) {
	const all = () =>
		props.held().flatMap((h) => {
			const t = h.file ? tallyOf(props.opOf?.(h.row) ?? props.op, h.row, h.file) : null;
			return t ? [{ row: h.row, marks: tailMarks(t), bins: barsOf(t.histogram) }] : [];
		});
	/** The ranges every row allows. */
	const ranges = () => RANGES.filter(([r]) => all().length > 0 && all().every((l) => rangesOf(l.marks).some(([q]) => q === r)));
	const cut = () => {
		const cuts = all().map((l) => cutOf(l.marks, range()));
		return cuts.every((c) => c !== undefined) ? Math.max(...(cuts as number[])) : undefined;
	};
	const clipped = () => all().map((l) => ({ row: l.row, ...clip(l.bins, [], cut()) }));
	const lines = () => clipped().map((l) => ({ row: l.row, bins: l.bars }));
	const hidden = () => clipped().reduce((n, l) => n + l.hidden, 0);
	const axis = () => {
		const all = lines().flatMap((l) => l.bins);
		return all.length ? logAxis(Math.max(1, Math.min(...all.map((b) => b.lo))), Math.max(...all.map((b) => b.hi))) : null;
	};
	const path = (bins: { lo: number; hi: number; count: number }[]) => {
		const ax = axis()!;
		const most = Math.max(...bins.map((b) => b.count));
		// A step outline: up each bin's count, across its width, down to the axis over a gap.
		let d = "";
		let last: number | null = null;
		for (const b of bins) {
			const x0 = ax.at(b.lo) * 1000;
			const x1 = Math.max(ax.at(b.hi) * 1000, x0 + 1);
			const y = (1000 - (b.count / most) * 960).toFixed(1);
			if (last === null) d += `M${x0.toFixed(1)} 1000`;
			else if (x0 - last > 0.5) d += `L${last.toFixed(1)} 1000L${x0.toFixed(1)} 1000`;
			d += `L${x0.toFixed(1)} ${y}L${x1.toFixed(1)} ${y}`;
			last = x1;
		}
		return `${d}L${(last ?? 0).toFixed(1)} 1000Z`;
	};
	const waiting = () => props.held().filter((h) => h.state === "loading").length;
	const idle = () => props.held().filter((h) => h.state === "idle").length;
	const failed = () => props.held().filter((h) => h.state === "error").length;
	return (
		<section class="op-panel" aria-label="Histograms">
			<div class="ins-title">
				<h3>Latency histograms</h3>
				<div class="ins-controls">
					<span class="muted small">{waiting() > 0 ? "loading…" : "pooled across counted Runs, each to its own peak"}</span>
					<Show when={ranges().length > 1}>
						<div class="seg" role="group" aria-label="Range">
							<For each={ranges()}>
								{([r, label]) => (
									<button type="button" aria-pressed={(cut() === undefined ? "max" : range()) === r ? "true" : "false"} onClick={() => setRange(r)}>
										{label}
									</button>
								)}
							</For>
						</div>
					</Show>
				</div>
			</div>
			<Show when={idle() > 0}>
				<p class="op-ask">
					<button type="button" class="link" onClick={props.onLoad}>
						Load the checked Series' histograms
					</button>{" "}
					<span class="muted">(one request each to the data API)</span>
				</p>
			</Show>
			<LoadFailed held={props.held} label={props.label} onRetry={props.onRetry} />
			<Show when={axis()} fallback={<Show when={idle() === 0 && waiting() === 0 && failed() === 0}><p class="muted op-empty">No histogram for the checked rows.</p></Show>}>
				{(ax) => (
					<figure class="op-fig">
						<div class="op-plot">
							<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
								<For each={lines()}>{(l) => <path class="op-hist" style={{ stroke: props.color(l.row), fill: props.color(l.row) }} vector-effect="non-scaling-stroke" d={path(l.bins)} />}</For>
							</svg>
						</div>
						<div class="op-xaxis" aria-hidden="true">
							<XTicks ticks={ax().ticks} at={ax().at} label={tickDuration} />
						</div>
						<Show when={hidden() > 0}>
							<figcaption class="muted small hist-hidden">
								Cut at the rows' highest {RANGES.find(([r]) => r === range())![1]}: {formatCount(hidden()).full} {hidden() === 1 ? "observation" : "observations"} past it hidden
							</figcaption>
						</Show>
					</figure>
				)}
			</Show>
		</section>
	);
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (iso: string) => {
	const m = /^\d{4}-(\d{2})-(\d{2})/.exec(iso);
	return m ? `${SHORT_MONTHS[Number(m[1]) - 1]} ${Number(m[2])}` : iso;
};

/**
 * The checked rows' newest counted Runs, oldest left, one line each in its colour, on one log
 * scale: runs v1's time per repetition, or each Run's own P50 of the row's figure. Each needs its
 * Series' file.
 */
export function DailyHistoryChart(props: { op: OpData; held: () => Held[]; color: (row: OpRow) => string; label: (row: OpRow) => string; onLoad: () => void; onRetry: (url: string) => void }) {
	const lines = () => props.held().flatMap((h) => (h.file ? [{ row: h.row, points: historyOf(props.op, h.row, h.file) }] : [])).filter((l) => l.points.length > 0);
	const bounds = () => {
		const pts = lines().flatMap((l) => l.points);
		if (pts.length === 0) return null;
		const t0 = Math.min(...pts.map((p) => p.at));
		const t1 = Math.max(...pts.map((p) => p.at));
		const first = pts.find((p) => p.at === t0)!;
		const last = pts.find((p) => p.at === t1)!;
		return { t0, t1, first, last, y: logAxis(Math.min(...pts.map((p) => p.v)), Math.max(...pts.map((p) => p.v))) };
	};
	const x = (at: number) => {
		const b = bounds()!;
		return b.t1 > b.t0 ? (at - b.t0) / (b.t1 - b.t0) : 0.5;
	};
	const idle = () => props.held().filter((h) => h.state === "idle").length;
	const waiting = () => props.held().filter((h) => h.state === "loading").length;
	const failed = () => props.held().filter((h) => h.state === "error").length;
	return (
		<section class="op-panel" aria-label="Over time">
			<div class="ins-title">
				<h3>Over time</h3>
				<span class="muted small">{waiting() > 0 ? "loading…" : historySubtitle(props.op, props.held()[0]?.row.method, props.held().map((h) => h.row))}</span>
			</div>
			<Show when={idle() > 0}>
				<p class="op-ask">
					<button type="button" class="link" onClick={props.onLoad}>
						Load the checked Series' Runs
					</button>{" "}
					<span class="muted">(one request each to the data API)</span>
				</p>
			</Show>
			<LoadFailed held={props.held} label={props.label} onRetry={props.onRetry} />
			<Show when={bounds()} fallback={<Show when={idle() === 0 && waiting() === 0 && failed() === 0}><p class="muted op-empty">No counted Runs for the checked rows.</p></Show>}>
				{(b) => (
					<figure class="op-fig">
						<div class="op-plot">
							<For each={b().y.ticks}>{(t) => <span class="op-grid" style={{ bottom: pct(b().y.at(t)) }} aria-hidden="true" />}</For>
							<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
								<For each={lines()}>
									{(l) => (
										<path
											class="op-line"
											style={{ stroke: props.color(l.row) }}
											vector-effect="non-scaling-stroke"
											d={l.points.map((p, k) => `${k ? "L" : "M"}${(x(p.at) * 1000).toFixed(1)} ${((1 - b().y.at(p.v)) * 1000).toFixed(1)}`).join("")}
										/>
									)}
								</For>
							</svg>
							<For each={lines()}>
								{(l) => (
									<For each={l.points}>
										{(p) => (
											<span
												class="op-dot small"
												style={{ left: pct(x(p.at)), bottom: pct(b().y.at(p.v)), background: props.color(l.row) }}
												title={historyTitle(props.op, l.row, props.label(l.row), formatMoment(p.started).full, p.v)}
											/>
										)}
									</For>
								)}
							</For>
							<div class="op-yaxis" aria-hidden="true">
								<For each={b().y.ticks}>
									{(t) => (
										<span class="tick" style={{ bottom: pct(b().y.at(t)) }}>
											{tickDuration(t)}
										</span>
									)}
								</For>
							</div>
						</div>
						<div class="op-xends" aria-hidden="true">
							<span>{shortDay(b().first.started)}</span>
							<Show when={b().t1 > b().t0}>
								<span>{shortDay(b().last.started)}</span>
							</Show>
						</div>
					</figure>
				)}
			</Show>
		</section>
	);
}
