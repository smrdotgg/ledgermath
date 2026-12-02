/**
 * Interactive Order-of-Magnitude Latency Ruler (10 ns -> 100 ms, log10).
 *
 * Plots real live P50 latencies (and P50 -> P99 tail whiskers when published by
 * ops_v1 / requests_v1 / requests_v2) across the hardware hierarchy from the
 * currently selected slice. Clicking any marker jumps to and opens that row in
 * the timetable below.
 */

import { createMemo, createSignal, For, Show } from "solid-js";
import type { TimetableCell, TimetableRow } from "../data";
import { effectiveP50Ns, showDuration } from "./format";

const MIN_LOG = 1; // 10^1 ns = 10 ns
const MAX_LOG = 8; // 10^8 ns = 100 ms
const SPAN = MAX_LOG - MIN_LOG;

const DECADES: readonly { exp: number; label: string }[] = [
	{ exp: 1, label: "10 ns" },
	{ exp: 2, label: "100 ns" },
	{ exp: 3, label: "1 µs" },
	{ exp: 4, label: "10 µs" },
	{ exp: 5, label: "100 µs" },
	{ exp: 6, label: "1 ms" },
	{ exp: 7, label: "10 ms" },
	{ exp: 8, label: "100 ms" },
];

type RulerPoint = {
	row: TimetableRow;
	cell: TimetableCell;
	shortLabel: string;
	p50Ns: number;
	p99Ns: number | null;
	pct: number;
	tailEndPct: number | null;
	align: "left" | "center" | "right";
	lane: number; // 0 = upper-inner, 1 = lower-inner, 2 = upper-outer, 3 = lower-outer
	p50Text: string;
	p99Text: string | null;
};

function logPercent(ns: number): number {
	const clamped = Math.max(10 ** MIN_LOG, Math.min(10 ** MAX_LOG, ns));
	return ((Math.log10(clamped) - MIN_LOG) / SPAN) * 100;
}

/**
 * Assign each sorted marker to one of four non-overlapping callout lanes
 * (two above the axis, two below) using estimated tag width in percent of
 * ruler width so adjacent labels never collide.
 */
function assignLanes(points: Array<Omit<RulerPoint, "lane" | "align">>): RulerPoint[] {
	const laneOrder = [0, 1, 2, 3];
	const laneRight = [-100, -100, -100, -100];
	const padPct = 1.6;

	return points.map((pt) => {
		const align: RulerPoint["align"] = pt.pct < 9 ? "left" : pt.pct > 86 ? "right" : "center";
		// Geist Pixel Circle at 12px is ~7.5px/char; on a ~1040px track that's ~0.76%/char + 1.8% padding.
		const widthPct = (pt.shortLabel.length + pt.p50Text.length + 2) * 0.78 + 2.2;
		const left = align === "left" ? pt.pct - 0.5 : align === "right" ? pt.pct - widthPct + 0.5 : pt.pct - widthPct / 2;
		const right = left + widthPct;

		let chosen = laneOrder[0]!;
		let bestClearance = -Infinity;
		for (const lane of laneOrder) {
			const clearance = left - (laneRight[lane]! + padPct);
			if (clearance >= 0) {
				chosen = lane;
				break;
			}
			if (clearance > bestClearance) {
				bestClearance = clearance;
				chosen = lane;
			}
		}
		laneRight[chosen] = right;
		return { ...pt, align, lane: chosen };
	});
}

export function ScaleRuler(props: {
	rows: readonly TimetableRow[];
	resolveCell: (row: TimetableRow) => TimetableCell | null;
	selectedRowId: string | null;
	sliceLabel: string;
	onSelectRow: (rowId: string) => void;
}) {
	const [hoveredId, setHoveredId] = createSignal<string | null>(null);

	const points = createMemo<RulerPoint[]>(() => {
		const raw: Array<Omit<RulerPoint, "lane" | "align">> = [];
		for (const row of props.rows) {
			if (!row.ruler) continue;
			const cell = props.resolveCell(row);
			if (!cell) continue;
			const p50 = effectiveP50Ns(row, cell);
			if (p50 === null || p50 <= 0) continue;
			const p50Shown = showDuration(cell.p50Ns!, cell.method === "runs_v1" ? row.per : undefined, 3);
			const p99Shown = cell.p99Ns !== null ? showDuration(cell.p99Ns, undefined, 3) : null;
			raw.push({
				row,
				cell,
				shortLabel: row.ruler.shortLabel,
				p50Ns: p50,
				p99Ns: cell.p99Ns,
				pct: logPercent(p50),
				tailEndPct: cell.p99Ns !== null && cell.p99Ns > p50 ? logPercent(cell.p99Ns) : null,
				p50Text: `${p50Shown.short} ${p50Shown.unit}`,
				p99Text: p99Shown ? `${p99Shown.short} ${p99Shown.unit}` : null,
			});
		}
		raw.sort((a, b) => a.p50Ns - b.p50Ns);
		return assignLanes(raw);
	});

	const activePoint = createMemo(() => {
		const id = hoveredId() ?? props.selectedRowId;
		if (!id) return null;
		return points().find((p) => p.row.id === id) ?? null;
	});

	return (
		<section class="ruler-section" aria-label="Order-of-magnitude latency ruler">
			<div class="ruler-head">
				<div class="ruler-title-group">
					<h2>Speed of light · 7 orders of magnitude</h2>
					<span class="ruler-meta">{props.sliceLabel} · P50 log₁₀ scale (10 ns → 100 ms)</span>
				</div>
				<div class="ruler-readout" aria-live="polite">
					<Show
						when={activePoint()}
						fallback={<span class="muted">Click any landmark to inspect its histogram</span>}
					>
						{(pt) => (
							<span>
								<strong>{pt().shortLabel}</strong> · P50 {pt().p50Text}
								<Show when={pt().p99Text}>{(t) => <> · P99 {t()}</>}</Show> · {pt().cell.instanceType}
							</span>
						)}
					</Show>
				</div>
			</div>

			<div class="ruler-scroll" tabindex="0" role="region" aria-label="Logarithmic latency scale">
				<div class="ruler-canvas">
					{/* Baseline track */}
					<div class="ruler-axis" aria-hidden="true">
						<div class="ruler-line" />
						<For each={DECADES}>
							{(d) => {
								const pct = ((d.exp - MIN_LOG) / SPAN) * 100;
								return (
									<div class="ruler-decade" style={{ left: `${pct}%` }}>
										<span class="ruler-tick" />
										<span class="ruler-decade-label">{d.label}</span>
									</div>
								);
							}}
						</For>
					</div>

					{/* P50 -> P99 tail whiskers on the axis */}
					<For each={points()}>
						{(pt) => (
							<Show when={pt.tailEndPct !== null}>
								<div
									class={`ruler-whisker${props.selectedRowId === pt.row.id || hoveredId() === pt.row.id ? " is-active" : ""}`}
									style={{
										left: `${pt.pct}%`,
										width: `${Math.max(0.4, (pt.tailEndPct ?? pt.pct) - pt.pct)}%`,
									}}
									aria-hidden="true"
								/>
							</Show>
						)}
					</For>

					{/* Clickable landmark markers */}
					<For each={points()}>
						{(pt) => {
							const isSelected = () => props.selectedRowId === pt.row.id;
							const isHovered = () => hoveredId() === pt.row.id;
							const alignClass = () => (pt.align === "left" ? " align-left" : pt.align === "right" ? " align-right" : "");
							return (
								<div
									class={`ruler-item lane-${pt.lane}${alignClass()}${isSelected() ? " is-selected" : ""}${isHovered() ? " is-hovered" : ""}`}
									style={{ left: `${pt.pct}%` }}
									onMouseEnter={() => setHoveredId(pt.row.id)}
									onMouseLeave={() => setHoveredId((prev) => (prev === pt.row.id ? null : prev))}
								>
									<span
										class="ruler-dot"
										aria-hidden="true"
										onClick={() => props.onSelectRow(pt.row.id)}
									/>
									<span class="ruler-stem" aria-hidden="true" />
									<button
										type="button"
										class="ruler-marker"
										aria-pressed={isSelected() ? "true" : "false"}
										title={`${pt.row.label} (${pt.cell.instanceType}): P50 ${pt.p50Text}${pt.p99Text ? `, P99 ${pt.p99Text}` : ""}`}
										onClick={() => props.onSelectRow(pt.row.id)}
										onFocus={() => setHoveredId(pt.row.id)}
										onBlur={() => setHoveredId((prev) => (prev === pt.row.id ? null : prev))}
									>
										<span class="ruler-tag-name">{pt.shortLabel}</span>
										<span class="ruler-tag-val">{pt.p50Text}</span>
									</button>
								</div>
							);
						}}
					</For>
				</div>
			</div>
		</section>
	);
}
