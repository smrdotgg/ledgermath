/**
 * Real Latency Histogram rendered verbatim from LedgerMath's 64-bins-per-doubling
 * `pool.histogram` (`[bin, count]` pairs, using the exact bin math from
 * `methods/requests/v1/numbers.ts`).
 *
 * Supports toggling between Log X (equal width per octave, ideal for multi-order
 * tails) and Linear X (true linear duration spacing), with P50 / P90 / P95 / P99 /
 * P99.9 vertical markers and interactive bin inspection.
 */

import { createMemo, createSignal, For, Show } from "solid-js";
import { formatCount, formatDuration } from "../data";

/** Exact bin math from `methods/requests/v1/numbers.ts`. */
const SUB_BINS = 64;

export function binWidth(bin: number): number {
	return bin < 2 * SUB_BINS ? 1 : 2 ** (Math.floor(bin / SUB_BINS) - 1);
}

export function binLower(bin: number): number {
	if (bin < 2 * SUB_BINS) return bin;
	return (SUB_BINS + (bin % SUB_BINS)) * binWidth(bin);
}

export function binUpper(bin: number): number {
	return binLower(bin) + binWidth(bin);
}

export type HistogramPercentiles = {
	count: number;
	overflow?: number;
	min: number;
	max: number;
	mean?: number;
	p50: number | null;
	p90: number | null;
	p95: number | null;
	p99: number | null;
	p99_9: number | null;
};

type BinBar = {
	bin: number;
	count: number;
	lower: number;
	upper: number;
	x: number;
	width: number;
	height: number;
	y: number;
};

type MarkerLine = {
	key: string;
	label: string;
	valueNs: number;
	x: number;
	formatted: string;
	tier: "lead" | "mid" | "tail";
};

const VIEW_W = 960;
const VIEW_H = 195;
const PAD_L = 14;
const PAD_R = 14;
const PAD_T = 28;
const PAD_B = 26;
const PLOT_W = VIEW_W - PAD_L - PAD_R;
const PLOT_H = VIEW_H - PAD_T - PAD_B;

function shortDur(ns: number): string {
	const d = formatDuration(ns, { significant: 3 });
	return `${d.short} ${d.unit}`;
}

export function LatencyHistogram(props: {
	title: string;
	histogram: readonly [number, number][];
	stats: HistogramPercentiles;
}) {
	const [scale, setScale] = createSignal<"log" | "linear">("log");
	const [hoveredBin, setHoveredBin] = createSignal<BinBar | null>(null);

	const domain = createMemo(() => {
		const bins = props.histogram;
		if (bins.length === 0) return { minNs: 1, maxNs: 2, maxCount: 1 };
		const firstBin = bins[0]![0];
		const lastBin = bins[bins.length - 1]![0];
		const minNs = Math.max(1, Math.min(props.stats.min, binLower(firstBin)));
		const maxNs = Math.max(minNs + 1, props.stats.max, binUpper(lastBin));
		let maxCount = 1;
		for (const [, c] of bins) if (c > maxCount) maxCount = c;
		return { minNs, maxNs, maxCount };
	});

	const xOf = (ns: number, mode: "log" | "linear", minNs: number, maxNs: number): number => {
		const clamped = Math.max(minNs, Math.min(maxNs, ns));
		if (mode === "linear") {
			return PAD_L + ((clamped - minNs) / Math.max(1, maxNs - minNs)) * PLOT_W;
		}
		const lo = Math.log10(Math.max(1, minNs));
		const hi = Math.log10(Math.max(minNs + 1, maxNs));
		return PAD_L + ((Math.log10(Math.max(1, clamped)) - lo) / Math.max(1e-9, hi - lo)) * PLOT_W;
	};

	const bars = createMemo<BinBar[]>(() => {
		const mode = scale();
		const { minNs, maxNs, maxCount } = domain();
		return props.histogram.map(([bin, count]) => {
			const lower = binLower(bin);
			const upper = binUpper(bin);
			const x1 = xOf(lower, mode, minNs, maxNs);
			const x2 = xOf(upper, mode, minNs, maxNs);
			const width = Math.max(1.6, x2 - x1 - 0.35);
			const height = Math.max(2, (count / maxCount) * PLOT_H);
			return {
				bin,
				count,
				lower,
				upper,
				x: x1,
				width,
				height,
				y: PAD_T + PLOT_H - height,
			};
		});
	});

	const markers = createMemo<MarkerLine[]>(() => {
		const mode = scale();
		const { minNs, maxNs } = domain();
		const defs: Array<{ key: string; label: string; valueNs: number | null; tier: MarkerLine["tier"] }> = [
			{ key: "p50", label: "P50", valueNs: props.stats.p50, tier: "lead" },
			{ key: "p90", label: "P90", valueNs: props.stats.p90, tier: "mid" },
			{ key: "p95", label: "P95", valueNs: props.stats.p95, tier: "mid" },
			{ key: "p99", label: "P99", valueNs: props.stats.p99, tier: "tail" },
			{ key: "p99.9", label: "P99.9", valueNs: props.stats.p99_9, tier: "tail" },
		];
		const out: MarkerLine[] = [];
		for (const d of defs) {
			if (d.valueNs === null || !Number.isFinite(d.valueNs)) continue;
			out.push({
				key: d.key,
				label: d.label,
				valueNs: d.valueNs,
				x: xOf(d.valueNs, mode, minNs, maxNs),
				formatted: shortDur(d.valueNs),
				tier: d.tier,
			});
		}
		return out;
	});

	/** Avoid overlapping marker labels at the top of the chart by hiding mid labels too close to lead/tail. */
	const visibleMarkerLabels = createMemo(() => {
		const all = markers();
		const kept: Array<MarkerLine & { showText: boolean }> = [];
		const usedX: number[] = [];
		// Prioritize P50, P99, P99.9 first, then P90, P95.
		const priority = new Map([
			["p50", 0],
			["p99", 1],
			["p99.9", 2],
			["p95", 3],
			["p90", 4],
		]);
		const ordered = [...all].sort((a, b) => (priority.get(a.key) ?? 9) - (priority.get(b.key) ?? 9));
		const shownKeys = new Set<string>();
		for (const m of ordered) {
			if (usedX.every((ux) => Math.abs(ux - m.x) >= 34)) {
				shownKeys.add(m.key);
				usedX.push(m.x);
			}
		}
		for (const m of all) kept.push({ ...m, showText: shownKeys.has(m.key) });
		return kept;
	});

	const ticks = createMemo(() => {
		const mode = scale();
		const { minNs, maxNs } = domain();
		const positions = [0, 0.25, 0.5, 0.75, 1];
		return positions.map((frac) => {
			const val =
				mode === "linear"
					? minNs + frac * (maxNs - minNs)
					: 10 ** (Math.log10(Math.max(1, minNs)) + frac * (Math.log10(Math.max(minNs + 1, maxNs)) - Math.log10(Math.max(1, minNs))));
			return {
				x: PAD_L + frac * PLOT_W,
				label: shortDur(val),
				anchor: (frac === 0 ? "start" : frac === 1 ? "end" : "middle") as "start" | "middle" | "end",
			};
		});
	});

	return (
		<div class="hist-box">
			<div class="hist-top">
				<div class="hist-heading">
					<span class="hist-title">{props.title}</span>
					<span class="hist-count">
						{formatCount(props.stats.count).full} timed ops
						<Show when={(props.stats.overflow ?? 0) > 0}>
							{" "}
							· {formatCount(props.stats.overflow!).full} overflow
						</Show>
						{" · "}
						{props.histogram.length} bins (64/octave)
					</span>
				</div>
				<div class="seg-toggle" role="group" aria-label="Histogram X-axis scale">
					<button
						type="button"
						class={scale() === "log" ? "is-active" : ""}
						aria-pressed={scale() === "log" ? "true" : "false"}
						onClick={() => setScale("log")}
					>
						Log X
					</button>
					<button
						type="button"
						class={scale() === "linear" ? "is-active" : ""}
						aria-pressed={scale() === "linear" ? "true" : "false"}
						onClick={() => setScale("linear")}
					>
						Linear X
					</button>
				</div>
			</div>

			<div class="hist-readout" aria-live="polite">
				<Show
					when={hoveredBin()}
					fallback={
						<span class="muted">
							min {shortDur(props.stats.min)} · max {shortDur(props.stats.max)}
							<Show when={props.stats.mean}>
								{(m) => <> · mean {shortDur(m())}</>}
							</Show>
						</span>
					}
				>
					{(b) => (
						<span>
							Bin [{shortDur(b().lower)}, {shortDur(b().upper)}) ·{" "}
							<strong>{formatCount(b().count).full} ops</strong> (
							{((b().count / Math.max(1, props.stats.count)) * 100).toFixed(2)}%)
						</span>
					)}
				</Show>
			</div>

			<svg
				class="hist-svg"
				viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
				role="img"
				aria-label={`${props.title} latency histogram (${scale()} X axis)`}
				onMouseLeave={() => setHoveredBin(null)}
			>
				{/* Baseline */}
				<line class="hist-axis-line" x1={PAD_L} y1={PAD_T + PLOT_H} x2={PAD_L + PLOT_W} y2={PAD_T + PLOT_H} />

				{/* Histogram bars */}
				<For each={bars()}>
					{(b) => (
						<rect
							class={`hist-bar${hoveredBin()?.bin === b.bin ? " is-hovered" : ""}`}
							x={b.x}
							y={b.y}
							width={b.width}
							height={b.height}
							onMouseEnter={() => setHoveredBin(b)}
						>
							<title>
								[{shortDur(b.lower)}, {shortDur(b.upper)}): {formatCount(b.count).full} ops
							</title>
						</rect>
					)}
				</For>

				{/* Percentile lines */}
				<For each={visibleMarkerLabels()}>
					{(m) => (
						<g class={`hist-marker tier-${m.tier}`}>
							<line x1={m.x} y1={PAD_T - 4} x2={m.x} y2={PAD_T + PLOT_H} />
							<Show when={m.showText}>
								<text
									x={Math.max(PAD_L + 14, Math.min(VIEW_W - PAD_R - 14, m.x))}
									y={PAD_T - 9}
									text-anchor="middle"
								>
									{m.label}
								</text>
							</Show>
						</g>
					)}
				</For>

				{/* X-axis ticks */}
				<For each={ticks()}>
					{(t) => (
						<g class="hist-tick">
							<line x1={t.x} y1={PAD_T + PLOT_H} x2={t.x} y2={PAD_T + PLOT_H + 4} />
							<text x={t.x} y={VIEW_H - 6} text-anchor={t.anchor}>
								{t.label}
							</text>
						</g>
					)}
				</For>
			</svg>

			<dl class="hist-stats">
				<div>
					<dt>P50</dt>
					<dd>{props.stats.p50 !== null ? shortDur(props.stats.p50) : "—"}</dd>
				</div>
				<div>
					<dt>P90</dt>
					<dd>{props.stats.p90 !== null ? shortDur(props.stats.p90) : "—"}</dd>
				</div>
				<div>
					<dt>P95</dt>
					<dd>{props.stats.p95 !== null ? shortDur(props.stats.p95) : "—"}</dd>
				</div>
				<div>
					<dt>P99</dt>
					<dd>{props.stats.p99 !== null ? shortDur(props.stats.p99) : "—"}</dd>
				</div>
				<div>
					<dt>P99.9</dt>
					<dd title={props.stats.p99_9 === null ? "Requires at least 1,000 timed operations per the support rule." : undefined}>
						{props.stats.p99_9 !== null ? shortDur(props.stats.p99_9) : "—"}
					</dd>
				</div>
			</dl>
		</div>
	);
}
