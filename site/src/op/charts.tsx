// The operation page's charts (./Page.tsx), each drawn from figures the page already holds: the
// percentiles and rates of the Series list (rendered into the page by the build), or, for the
// histogram and the daily history, a Series' own file once the reader has asked for it. A mark's
// place is drawing only; every figure it stands for is in its title, with every digit.
import { createSignal, For, Show } from "solid-js";
import { binLower, binWidth } from "../../../methods/requests/v1/numbers";
import { formatCount, formatDuration, formatMoment } from "../data";
import { type OpData, type OpRow } from "../data/ops";
import { logShare, rate, said } from "../home/format";
import { clip, cutOf, decadeTicks, linearTicks, type Mark, type Range, RANGES, rangesOf } from "../home/histogram";
import { groupName, historyTitle, leadLabel, noP99Note, omittedNote, PERCENTILES, phaseTitle, SPREAD, spreadSubtitle, historySubtitle, spreadTitle, sweepCurves, sweepTitle, tailTitle } from "./said";

type Scalar = string | number | boolean;

type Loose = Record<string, any>;

/** The colour of the Nth checked row: the timetable's machine palette and a ninth, which only charts use. */
export const colorOf = (n: number) => `var(--mc-${n % 9})`;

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
				<span class="muted small">{spread() ? spreadSubtitle(props.op) : "per operation, log scale"}</span>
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
												title={(spread() ? spreadTitle : tailTitle)(props.opOf?.(l.row) ?? props.op, props.label(l.row), p.name, p.ns)}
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

// ---------------------------------------------------------------- saturation: throughput against P99

type Curve = { key: string; label: string; color: string; points: { row: OpRow; x: number; y: number }[] };

/**
 * A sweep page's curves: each group of Series that differ only in the sweep (queue depth, or
 * connections), as its median throughput (across) against its P99 per operation (up), one point
 * per sweep value, both log scales. Where the line turns up, more in flight buys latency, not
 * throughput: the knee. A point checks or unchecks its row.
 */
export function SaturationSweepChart(props: { op: OpData; rows: () => OpRow[]; filter: () => Record<string, Scalar | null>; checked: () => readonly string[]; onToggle: (row: OpRow) => void }) {
	const sweep = props.op.sweep!;
	const picked = () => sweepCurves(props.op, props.rows(), props.checked());
	const curves = (): Curve[] =>
		picked().curves.map(({ key, points }, i) => ({
			key,
			label: groupName(props.op, points[0]!, props.filter()),
			color: colorOf(i),
			points: points.map((row) => ({ row, x: row.rate!, y: row.q![3]! })),
		}));
	const axes = () => {
		const pts = curves().flatMap((c) => c.points);
		if (pts.length === 0) return null;
		return { x: logAxis(Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x))), y: logAxis(Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))) };
	};
	const [hover, setHover] = createSignal<string | null>(null);
	const labelled = () => curves().length <= 4;
	return (
		<section class="op-panel op-wide" aria-label="Saturation">
			<div class="ins-title">
				<h3>Saturation: throughput against P99</h3>
				<span class="muted small">one line per {sweep === "queue_depth" ? "disk and machine" : "bucket and machine"}, a point per {sweep === "queue_depth" ? "queue depth" : "connection count"}; log scales</span>
			</div>
			<Show when={picked().total > picked().curves.length}>
				<p class="muted small op-omitted">{omittedNote(picked().curves.length, picked().total)}</p>
			</Show>
			<Show when={noP99Note(props.op, props.rows(), props.filter())}>{(note) => <p class="muted small op-omitted">{note()}</p>}</Show>
			<Show when={axes()} fallback={<p class="muted op-empty">No Series in this filter has both a rate and a P99.</p>}>
				{(ax) => (
					<figure class="op-fig">
						<div class="op-plot tall">
							<For each={ax().y.ticks}>{(t) => <span class="op-grid" style={{ bottom: pct(ax().y.at(t)) }} aria-hidden="true" />}</For>
							<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
								<For each={curves()}>
									{(c) => (
										<path
											class={{ "op-line": true, faded: hover() !== null && hover() !== c.key }}
											style={{ stroke: c.color }}
											vector-effect="non-scaling-stroke"
											d={c.points.map((p, k) => `${k ? "L" : "M"}${(ax().x.at(p.x) * 1000).toFixed(1)} ${((1 - ax().y.at(p.y)) * 1000).toFixed(1)}`).join("")}
										/>
									)}
								</For>
							</svg>
							<For each={curves()}>
								{(c) => (
									<For each={c.points}>
										{(p) => (
											<button
												type="button"
												class={{ "op-dot": true, can: true, on: props.checked().includes(p.row.id), faded: hover() !== null && hover() !== c.key }}
												style={{ left: pct(ax().x.at(p.x)), bottom: pct(ax().y.at(p.y)), background: c.color }}
												title={sweepTitle(props.op, p.row, props.filter())}
												aria-label={`${props.checked().includes(p.row.id) ? "Uncheck" : "Check"} ${c.label}, ${leadLabel(props.op, p.row)}`}
												onClick={() => props.onToggle(p.row)}
												onPointerEnter={() => setHover(c.key)}
												onPointerLeave={() => setHover(null)}
											>
												<Show when={labelled()}>
													<span class="op-pt">{leadLabel(props.op, p.row)}</span>
												</Show>
											</button>
										)}
									</For>
								)}
							</For>
							<div class="op-yaxis" aria-hidden="true">
								<For each={ax().y.ticks}>
									{(t) => (
										<span class="tick" style={{ bottom: pct(ax().y.at(t)) }}>
											{tickDuration(t)}
										</span>
									)}
								</For>
							</div>
						</div>
						<div class="op-xaxis" aria-hidden="true">
							<XTicks ticks={ax().x.ticks} at={ax().x.at} label={tickRate} />
						</div>
						<figcaption class="op-legend">
							<For each={curves()}>
								{(c) => (
									<span class="lg" onPointerEnter={() => setHover(c.key)} onPointerLeave={() => setHover(null)}>
										<span class="sw" style={{ background: c.color }} aria-hidden="true" />
										{c.label}
									</span>
								)}
							</For>
						</figcaption>
					</figure>
				)}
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

/** The tally a Series file pools for the row's figure, with a histogram: ops v1's metric, or requests' total. */
function tallyOf(op: OpData, row: OpRow, file: Loose): Loose | null {
	const d = file.derivations?.[row.method] as Loose | undefined;
	const t = (row.method === "ops_v1" ? d?.pool?.metrics?.[op.metric ?? Object.keys(d?.pool?.metrics ?? {}).sort()[0] ?? ""] : d?.pool?.phases?.total) as Loose | undefined;
	return Array.isArray(t?.histogram) && t.histogram.length ? t : null;
}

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
 * cuts the axis at P99 or P99.9 (../home/histogram.ts): at the highest of the rows', each row's
 * bins past it left off; Max where a row lacks that percentile.
 */
export function LatencyHistogramOverlay(props: { op: OpData; held: () => Held[]; color: (row: OpRow) => string; label: (row: OpRow) => string; onLoad: () => void; onRetry: (url: string) => void; opOf?: (row: OpRow) => OpData }) {
	const [range, setRange] = createSignal<Range>("max");
	const all = () =>
		props.held().flatMap((h) => {
			const t = h.file ? tallyOf(props.opOf?.(h.row) ?? props.op, h.row, h.file) : null;
			return t ? [{ row: h.row, marks: tailMarks(t), bins: (t.histogram as [number, number][]).map(([bin, count]) => ({ lo: binLower(bin), hi: binLower(bin) + binWidth(bin), count })) }] : [];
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

type DayPoint = { at: number; started: string; v: number };

/** A Series file's newest counted Runs: runs v1's time per repetition, or each Run's own P50 of the row's figure. */
function historyOf(op: OpData, row: OpRow, file: Loose): DayPoint[] {
	const d = file.derivations?.[row.method] as Loose | undefined;
	const points = ((d?.newest_points ?? []) as Loose[]).filter((p) => p.counted);
	const valueOf = (p: Loose): number | null => {
		if (row.method === "runs_v1") return typeof p.time_per_repetition_ns === "number" ? p.time_per_repetition_ns : null;
		if (row.method === "ops_v1") {
			const metrics = (p.metrics ?? {}) as Record<string, Loose>;
			const m = metrics[op.metric ?? Object.keys(metrics).sort()[0] ?? ""];
			return typeof m?.p50_ns === "number" ? m.p50_ns : null;
		}
		return typeof p.phases?.total?.p50 === "number" ? p.phases.total.p50 : null;
	};
	return points
		.flatMap((p) => {
			const v = valueOf(p);
			return v !== null && v > 0 ? [{ at: Date.parse(p.started_at), started: p.started_at as string, v }] : [];
		})
		.sort((a, b) => a.at - b.at);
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
				<span class="muted small">{waiting() > 0 ? "loading…" : historySubtitle(props.op, props.held()[0]?.row.method)}</span>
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
