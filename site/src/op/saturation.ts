// Data & math layer for the unified Saturation Sweep chart (./charts.tsx): linked Throughput + P99
// across queue depth or connections, plus Little's Law queue slope and P50 service-vs-waiting
// breakdown when queue depth and request size are known. Plain TypeScript with no DOM, so that
// charts.tsx, compare/said.ts and scripts/check-figures.ts all read the exact same model and words.
import { formatBytes, formatCount, formatDuration, formatRate, plain, roundSignificant, trim } from "../data";
import { opMeta, type OpData, type OpRow } from "../data/ops";
import { exactly, rate, said, tail } from "../home/format";
import { groupName, isFig, rowCells, sweepCurves, time } from "./said";

type Scalar = string | number | boolean;

/** Short fallback heading for a saturation sweep chart. */
export const SATURATION_HEADING = "Saturation: throughput and latency";

/** The saturation chart's heading for SWEEP ("queue_depth", "concurrency", ...). */
export function saturationHeading(sweep: string): string {
	if (sweep === "queue_depth") return "Saturation: throughput and latency across queue depth";
	if (sweep === "concurrency") return "Saturation: throughput and latency across connections";
	return sweep ? `${SATURATION_HEADING} across ${sweep.replace(/_/g, " ")}` : SATURATION_HEADING;
}

/** One measured point along a curve's sweep. */
export type SweepPoint = {
	row: OpRow;
	sweep: number;
	/** Median throughput in bytes per second. */
	rate: number;
	/** Median IOPS (`rate / requestBytes`) when all plotted points share one request size; else null. */
	iops: number | null;
	/** P50 latency per operation in nanoseconds, or null if absent. */
	p50: number | null;
	/** P99 latency per operation in nanoseconds. */
	p99: number;
	/** P99.9 latency per operation in nanoseconds, or null if absent. */
	p999: number | null;
};

/** One curve on the saturation chart: a group of Series that differ only in the sweep param. */
export type SaturationCurve = {
	key: string;
	label: string;
	colorIndex: number;
	/** Measured points, sorted ascending by `sweep`. */
	points: SweepPoint[];
	/** True when only one sweep value was measured (e.g. root_volume at QD 64). */
	singlePoint: boolean;
	/** True when an earlier multi-point curve has a ceiling rate within 2% of this curve's, so overlapping lines stay legible. */
	dashed: boolean;
	/** Highest observed throughput across `points`, in bytes per second. */
	ceilingRate: number;
	/** Highest observed IOPS across `points`, when `requestBytes` is known. */
	ceilingIops: number | null;
	/** First sweep value in a ≥2-point curve reaching ≥98% of ceiling once throughput flattens; null if still climbing or single-point. */
	wallSweep: number | null;
	/** Service-time baseline (`points[0].p50`) for a ≥2-point curve starting at sweep ≤ 4; null for single-point or high-QD-only curves. */
	idleP50: number | null;
	/** Little's Law queueing slope (`1e6 / ceilingIops`): microseconds of latency added per extra queued I/O past the wall. */
	slopeUsPerIo: number | null;
};

/** Complete model driving the saturation chart, its synchronized readout, and figure checks. */
export type SaturationModel = {
	sweep: string;
	isQueueDepth: boolean;
	requestBytes: number | null;
	/** Sorted unique sweep values across all curves. */
	sweepValues: number[];
	/** Sweep value selected on initial render: the most common wall across multi-point curves, else a checked or median sweep value. */
	defaultSweep: number;
	/** Shared wall sweep value when every multi-point curve with a wall hits it at the same step; else null. */
	sharedWallSweep: number | null;
	/** True when Little's Law queue slope and service-vs-waiting breakdown apply. */
	hasQueueModel: boolean;
	curves: SaturationCurve[];
	/** Total groups before MAX_CURVES capping (from sweepCurves). */
	total: number;
};

/** One curve's row in the synchronized readout at a chosen sweep value. */
export type ReadoutRow = {
	curve: SaturationCurve;
	/** Exact measured point at `sweepValue`, or null if this curve was not run there. */
	point: SweepPoint | null;
	/** True only when `allowEstimate` is true and no exact point exists (Little's Law estimate for a multi-point queue-depth curve). */
	estimated: boolean;
	rate: number | null;
	iops: number | null;
	p50: number | null;
	p99: number | null;
	p999: number | null;
	/** Idle service time in nanoseconds (`curve.idleP50`), when both `p50` and `idleP50` are known. */
	serviceNs: number | null;
	/** Queueing wait time in nanoseconds (`max(0, p50 - idleP50)`), when both `p50` and `idleP50` are known. */
	waitNs: number | null;
	/** Whole percentage of `p50` spent waiting in the queue (`round(waitNs / p50 * 100)`), or null. */
	waitPct: number | null;
	/** Concise plain-English status at this sweep value. */
	stateText: string;
};

/** The common positive `request_bytes` across OP's fixed params or every plotted row, or null when absent or mixed. */
function commonRequestBytes(op: OpData, plottedRows: readonly OpRow[]): number | null {
	const fixed = op.fixed.request_bytes;
	if (typeof fixed === "number" && Number.isFinite(fixed) && fixed > 0) return fixed;
	if (plottedRows.length === 0) return null;
	let common: number | null = null;
	for (const row of plottedRows) {
		const v = row.p.request_bytes;
		if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
		if (common === null) common = v;
		else if (common !== v) return null;
	}
	return common;
}

/**
 * First sweep value in a ≥2-point curve whose rate reaches ≥98% of `ceilingRate`, provided
 * throughput actually flattens there: either a higher sweep step follows it, or the preceding
 * step was already ≥95% of ceiling. Returns null for single-point curves or curves still climbing
 * steeply at the highest tested sweep step.
 */
function detectWallSweep(points: readonly SweepPoint[], ceilingRate: number): number | null {
	if (points.length < 2 || !(ceilingRate > 0)) return null;
	const idx = points.findIndex((p) => p.rate >= ceilingRate * 0.98);
	if (idx < 0) return null;
	const hasHigherSweep = idx < points.length - 1;
	const prevNearCeiling = idx > 0 && points[idx - 1]!.rate >= ceilingRate * 0.95;
	if (!hasHigherSweep && !prevNearCeiling) return null;
	return points[idx]!.sweep;
}

/** Most frequent finite value in VALUES, breaking ties in favour of the smallest value. */
function modeAscending(values: readonly number[]): number {
	const counts = new Map<number, number>();
	for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
	let best = values[0]!;
	let bestCount = 0;
	for (const v of [...counts.keys()].sort((a, b) => a - b)) {
		const n = counts.get(v)!;
		if (n > bestCount) {
			bestCount = n;
			best = v;
		}
	}
	return best;
}

/**
 * Builds the unified saturation model for a sweep page or showdown sweep section.
 * Respects `sweepCurves` ordering and MAX_CURVES cap, detects overlapping ceilings within 2%,
 * finds per-curve and shared saturation walls, and attaches Little's Law queue parameters when
 * sweeping `queue_depth` at a shared `request_bytes`.
 */
export function buildSaturationModel(op: OpData, rows: readonly OpRow[], filter: Record<string, Scalar | null>, checked: readonly string[]): SaturationModel {
	const sweep = op.sweep ?? opMeta(op.benchmark).sweep ?? "";
	if (!sweep) {
		return {
			sweep: "",
			isQueueDepth: false,
			requestBytes: null,
			sweepValues: [],
			defaultSweep: 0,
			sharedWallSweep: null,
			hasQueueModel: false,
			curves: [],
			total: 0,
		};
	}

	const { curves: rawCurves, total } = sweepCurves(op, rows, checked);
	const plottedRows = rawCurves.flatMap((c) => c.points);
	const requestBytes = commonRequestBytes(op, plottedRows);
	const isQueueDepth = sweep === "queue_depth";

	const curves: SaturationCurve[] = [];
	for (let i = 0; i < rawCurves.length; i++) {
		const { key, points: rawPoints } = rawCurves[i]!;
		const points: SweepPoint[] = rawPoints
			.map((row): SweepPoint => {
				const rawSweep = row.p[sweep] ?? op.fixed[sweep];
				const sv = Number(rawSweep ?? 0);
				const r = row.rate!;
				return {
					row,
					sweep: Number.isFinite(sv) ? sv : 0,
					rate: r,
					iops: requestBytes !== null ? r / requestBytes : null,
					p50: row.q?.[0] ?? null,
					p99: row.q![3]!,
					p999: row.q?.[4] ?? null,
				};
			})
			.sort((a, b) => a.sweep - b.sweep);

		const singlePoint = points.length === 1;
		const ceilingRate = Math.max(...points.map((p) => p.rate));
		const ceilingIops = requestBytes !== null ? Math.max(...points.map((p) => p.iops!)) : null;
		const wallSweep = detectWallSweep(points, ceilingRate);
		const first = points[0]!;
		const idleP50 = points.length >= 2 && first.sweep <= 4 && first.p50 !== null && first.p50 > 0 ? first.p50 : null;
		const slopeUsPerIo = ceilingIops !== null && ceilingIops > 0 ? 1e6 / ceilingIops : null;
		const dashed =
			!singlePoint &&
			ceilingRate > 0 &&
			curves.some((prev) => !prev.singlePoint && prev.ceilingRate > 0 && Math.abs(prev.ceilingRate - ceilingRate) / Math.max(prev.ceilingRate, ceilingRate) <= 0.02);

		curves.push({
			key,
			label: groupName(op, rawPoints[0]!, filter),
			colorIndex: i,
			points,
			singlePoint,
			dashed,
			ceilingRate,
			ceilingIops,
			wallSweep,
			idleP50,
			slopeUsPerIo,
		});
	}

	const sweepValues = [...new Set(curves.flatMap((c) => c.points.map((p) => p.sweep)))].sort((a, b) => a - b);
	const multi = curves.filter((c) => !c.singlePoint);
	const multiWalls = multi.filter((c) => c.wallSweep !== null).map((c) => c.wallSweep!);
	const uniqueWalls = new Set(multiWalls);
	const sharedWallSweep = multi.length > 0 && multiWalls.length === multi.length && uniqueWalls.size === 1 ? multiWalls[0]! : null;

	let defaultSweep = 0;
	if (multiWalls.length > 0) {
		defaultSweep = modeAscending(multiWalls);
	} else if (sweepValues.length > 0) {
		const checkedSweeps = curves.flatMap((c) => c.points.filter((p) => checked.includes(p.row.id)).map((p) => p.sweep));
		defaultSweep = checkedSweeps.length > 0 ? modeAscending(checkedSweeps) : sweepValues[Math.floor((sweepValues.length - 1) / 2)]!;
	}

	const hasQueueModel = isQueueDepth && requestBytes !== null && curves.some((c) => !c.singlePoint && c.slopeUsPerIo !== null && c.idleP50 !== null);

	return {
		sweep,
		isQueueDepth,
		requestBytes,
		sweepValues,
		defaultSweep,
		sharedWallSweep,
		hasQueueModel,
		curves,
		total,
	};
}

/**
 * Computes one synchronized readout row per curve at SWEEP_VALUE.
 * When ALLOW_ESTIMATE is true and a multi-point queue-depth curve lacks an exact measurement at
 * SWEEP_VALUE, estimates P50 via Little's Law (`max(idleP50, (sweepValue / ceilingIops) * 1e9)`);
 * single-point curves (e.g. root_volume) are never estimated.
 */
export function readoutAt(model: SaturationModel, sweepValue: number, allowEstimate = false): ReadoutRow[] {
	return model.curves.map((curve): ReadoutRow => {
		const point = curve.points.find((p) => p.sweep === sweepValue) ?? null;
		if (point) {
			const serviceNs = point.p50 !== null && curve.idleP50 !== null ? Math.min(point.p50, curve.idleP50) : null;
			const waitNs = point.p50 !== null && curve.idleP50 !== null ? Math.max(0, point.p50 - curve.idleP50) : null;
			const waitPct = point.p50 !== null && point.p50 > 0 && waitNs !== null ? Math.round((waitNs / point.p50) * 100) : null;
			let stateText: string;
			if (curve.singlePoint) {
				stateText = "single point";
			} else if (curve.wallSweep !== null) {
				if (sweepValue === curve.wallSweep) stateText = "at the wall";
				else if (sweepValue > curve.wallSweep) stateText = "queueing";
				else stateText = `${curve.ceilingRate > 0 ? Math.round((point.rate / curve.ceilingRate) * 100) : 0}% of ceiling`;
			} else {
				const pct = curve.ceilingRate > 0 ? Math.round((point.rate / curve.ceilingRate) * 100) : 0;
				stateText = pct >= 98 ? "climbing" : `${pct}% of ceiling`;
			}
			return {
				curve,
				point,
				estimated: false,
				rate: point.rate,
				iops: point.iops,
				p50: point.p50,
				p99: point.p99,
				p999: point.p999,
				serviceNs,
				waitNs,
				waitPct,
				stateText,
			};
		}

		const canEstimate =
			allowEstimate &&
			!curve.singlePoint &&
			model.isQueueDepth &&
			model.requestBytes !== null &&
			curve.ceilingIops !== null &&
			curve.ceilingIops > 0 &&
			curve.idleP50 !== null &&
			sweepValue > 0;

		if (canEstimate) {
			const p50 = Math.max(curve.idleP50!, (sweepValue / curve.ceilingIops!) * 1e9);
			const estIops = Math.min(curve.ceilingIops!, sweepValue / (p50 / 1e9));
			const estRate = estIops * model.requestBytes!;
			const serviceNs = curve.idleP50!;
			const waitNs = Math.max(0, p50 - serviceNs);
			const waitPct = p50 > 0 ? Math.round((waitNs / p50) * 100) : null;
			return {
				curve,
				point: null,
				estimated: true,
				rate: estRate,
				iops: estIops,
				p50,
				p99: null,
				p999: null,
				serviceNs,
				waitNs,
				waitPct,
				stateText: "estimated",
			};
		}

		return {
			curve,
			point: null,
			estimated: false,
			rate: null,
			iops: null,
			p50: null,
			p99: null,
			p999: null,
			serviceNs: null,
			waitNs: null,
			waitPct: null,
			stateText: `not run at ${sweepShortLabel(model.sweep, sweepValue)}`,
		};
	});
}

// ---------------------------------------------------------------- formatting helpers

/** Compact IOPS figure: "134k", "32.0k", "16.0k", "3.0k", "1,747", or "1.25M". */
export function formatIops(iops: number): string {
	if (!Number.isFinite(iops) || iops < 0) return "—";
	if (iops >= 1_000_000) return `${roundSignificant(plain(iops / 1_000_000), 3)}M`;
	if (iops >= 99_950) return `${Math.round(iops / 1_000)}k`;
	if (iops >= 2_000) return `${(iops / 1_000).toFixed(1)}k`;
	return formatCount(Math.round(iops)).full;
}

/** Little's Law queue slope in microseconds per extra queued I/O: "+7.5 µs", "+31.2 µs", "+62.5 µs", "+333 µs". */
export function formatSlopeUs(us: number): string {
	if (!Number.isFinite(us) || us <= 0) return "—";
	if (us < 1) {
		const d = formatDuration(us * 1000, { significant: 3 });
		return `+${trim(d.short)} ${d.unit}`;
	}
	if (us >= 999.5) {
		const d = formatDuration(us * 1000, { unit: us >= 1e6 ? "s" : "ms", significant: 3 });
		return `+${trim(d.short)} ${d.unit}`;
	}
	if (us >= 99.95) return `+${Math.round(us)} µs`;
	return `+${us.toFixed(1)} µs`;
}

/** Short label for one sweep step: "QD 16", "64 conns", "1 conn", or String(v). */
export function sweepShortLabel(sweep: string, v: number): string {
	if (sweep === "queue_depth") return `QD ${v}`;
	if (sweep === "concurrency") return `${v} conn${v === 1 ? "" : "s"}`;
	return String(v);
}

/** Adds formatted rate strings (4 and 3 significant digits, with and without unit) to OUT. */
function addRateTexts(out: Set<string>, bps: number): void {
	for (const s of [rate(bps), formatRate(bps, { significant: 3 })]) {
		out.add(said(s));
		out.add(s.short);
	}
}

/** Adds formatted duration strings (4 and 3 significant digits, with and without unit) to OUT. */
function addTimeTexts(out: Set<string>, op: Pick<OpData, "perCount">, ns: number): void {
	for (const d of [time(op, ns, 4), time(op, ns, 3)]) {
		out.add(said(d));
		out.add(d.short);
	}
}

/** Adds wall / band label variants for sweep value W to OUT. */
function addWallTexts(out: Set<string>, sweep: string, w: number): void {
	const short = sweepShortLabel(sweep, w);
	out.add(short);
	out.add(`${short}+`);
	out.add(`≥ ${short}`);
	out.add(`wall (${short})`);
	out.add(`Wall: ${short}`);
	out.add(`wall at ${short}`);
	out.add(`saturated (${short}+)`);
	out.add(`saturated (≥ ${short})`);
	if (sweep === "queue_depth") {
		out.add(`QD ${w}+`);
		out.add(`≥ QD ${w}`);
		out.add(`saturated (QD ${w}+)`);
		out.add(`saturated (≥ QD ${w})`);
	}
}

/**
 * Every digit-bearing text string the default SSR render of SaturationSweepChart (at
 * `model.defaultSweep`) may emit: heading, subtitles, axis and band labels, ceiling and slope
 * tiles, and default readout row figures, waiting shares and status strings.
 * Used by compare/said.ts and scripts/check-figures.ts to verify rendered figures cleanly.
 */
export function saturationKnownTexts(model: SaturationModel, op: Pick<OpData, "perCount">): string[] {
	const out = new Set<string>([
		SATURATION_HEADING,
		saturationHeading(model.sweep),
		"Saturation: throughput against P99",
		"P50",
		"P99",
		"P99.9",
		"P99/P50",
		"P50 latency",
		"P99 latency",
		"Latency (P50)",
		"Latency (P99)",
		"P50 vs P99",
		"P50 breakdown",
		"Service vs. waiting (P50)",
		"P50 service vs. waiting",
		"P50: idle baseline vs. added delay",
	]);

	if (model.requestBytes !== null) {
		const b = formatBytes(model.requestBytes);
		out.add(`${b.full} ${b.unit}`);
	}

	for (const v of model.sweepValues) {
		const short = sweepShortLabel(model.sweep, v);
		out.add(String(v));
		out.add(short);
		if (model.isQueueDepth) out.add(`QD=${v}`);
	}

	if (model.sweepValues.length > 0) {
		const defShort = sweepShortLabel(model.sweep, model.defaultSweep);
		out.add(String(model.defaultSweep));
		out.add(defShort);
		out.add(`At ${defShort}`);
		out.add(`${defShort} readout`);
	}

	if (model.sharedWallSweep !== null) addWallTexts(out, model.sweep, model.sharedWallSweep);

	for (const c of model.curves) {
		out.add(c.label);
		if (c.wallSweep !== null) addWallTexts(out, model.sweep, c.wallSweep);
		addRateTexts(out, c.ceilingRate);
		if (c.ceilingIops !== null) {
			const fi = formatIops(c.ceilingIops);
			const exact = formatCount(Math.round(c.ceilingIops)).full;
			out.add(fi);
			out.add(`${fi} IOPS`);
			out.add(`${fi} IOPS cap`);
			out.add(`cap ${fi} IOPS`);
			out.add(`ceiling ${fi} IOPS`);
			out.add(exact);
			out.add(`${exact} IOPS`);
		}
		if (c.slopeUsPerIo !== null) {
			const sl = formatSlopeUs(c.slopeUsPerIo);
			out.add(sl);
			out.add(`${sl} / I/O`);
			out.add(`${sl}/I/O`);
			out.add(`${sl} / queued I/O`);
			out.add(`${sl} per I/O`);
			out.add(`${sl} per queued I/O`);
		}
		if (c.idleP50 !== null) {
			addTimeTexts(out, op, c.idleP50);
			const d3 = said(time(op, c.idleP50, 3));
			const d4 = said(time(op, c.idleP50, 4));
			out.add(`idle ${d3}`);
			out.add(`idle ${d4}`);
			out.add(`service ${d3}`);
			out.add(`service ${d4}`);
		}
	}

	if (model.sweepValues.length > 0) {
		for (const row of readoutAt(model, model.defaultSweep, false)) {
			out.add(row.stateText);
			if (row.rate !== null) addRateTexts(out, row.rate);
			if (row.iops !== null) {
				const fi = formatIops(row.iops);
				const exact = formatCount(Math.round(row.iops)).full;
				out.add(fi);
				out.add(`${fi} IOPS`);
				out.add(exact);
				out.add(`${exact} IOPS`);
			}
			for (const ns of [row.p50, row.p99, row.p999, row.serviceNs, row.waitNs]) {
				if (ns !== null && ns >= 0) addTimeTexts(out, op, ns);
			}
			if (row.serviceNs !== null && row.waitNs !== null) {
				const s3 = said(time(op, row.serviceNs, 3));
				const w3 = said(time(op, row.waitNs, 3));
				const s4 = said(time(op, row.serviceNs, 4));
				const w4 = said(time(op, row.waitNs, 4));
				out.add(`${s3} service + ${w3} wait`);
				out.add(`${s4} service + ${w4} wait`);
				out.add(`${s3} svc + ${w3} wait`);
				out.add(`${s3} idle + ${w3} added`);
				out.add(`${s4} idle + ${w4} added`);
			}
			if (row.waitPct !== null) {
				const svcPct = 100 - row.waitPct;
				out.add(`${row.waitPct}%`);
				out.add(`${row.waitPct}% wait`);
				out.add(`${row.waitPct}% waiting`);
				out.add(`${row.waitPct}% above idle`);
				out.add(`${row.waitPct}% queued`);
				out.add(`${row.waitPct}% in queue`);
				out.add(`${svcPct}%`);
				out.add(`${svcPct}% service`);
				out.add(`${svcPct}% work`);
				out.add(`${svcPct}% service · ${row.waitPct}% wait`);
				out.add(`${svcPct}% service · ${row.waitPct}% waiting`);
			}
			if (row.p50 !== null && row.p99 !== null && row.p50 > 0 && row.p99 > 0) {
				const t = tail(row.p50, row.p99);
				if (t) out.add(t.text);
			}
		}
	}

	return [...out];
}

/**
 * Every digit-bearing `title` attribute the default SSR render of SaturationSweepChart may emit
 * alongside `sweepTitle`: exact cell titles and full-precision figures for the default readout and
 * curve ceilings/slopes.
 */
export function saturationKnownTitles(model: SaturationModel, op: Pick<OpData, "cost" | "per" | "perCount">): string[] {
	const out = new Set<string>();
	for (const c of model.curves) {
		out.add(exactly(rate(c.ceilingRate)));
		if (c.idleP50 !== null) out.add(exactly(time(op, c.idleP50)));
		if (c.slopeUsPerIo !== null && c.ceilingIops !== null) {
			out.add(`Little's Law: 1 s / ${formatCount(Math.round(c.ceilingIops)).full} IOPS = ${formatSlopeUs(c.slopeUsPerIo)} per queued I/O`);
		}
	}
	if (model.sweepValues.length > 0) {
		for (const row of readoutAt(model, model.defaultSweep, false)) {
			if (!row.point) continue;
			const cells = rowCells(op, row.point.row);
			if (isFig(cells.p50)) out.add(cells.p50.title);
			if (isFig(cells.p99)) out.add(cells.p99.title);
			if (isFig(cells.tail)) out.add(cells.tail.title);
			if (isFig(cells.rate)) out.add(cells.rate.title);
			out.add(exactly(rate(row.point.rate)));
			out.add(exactly(time(op, row.point.p99)));
			if (row.point.p50 !== null) out.add(exactly(time(op, row.point.p50)));
			if (row.point.p999 !== null) out.add(exactly(time(op, row.point.p999)));
		}
	}
	return [...out];
}
