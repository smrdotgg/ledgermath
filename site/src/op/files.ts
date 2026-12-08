// What the operation page's histogram and daily history (./charts.tsx) read from a Series' own file.
// Each lookup takes the row's own ops v1 metric (src/data/ops.ts metricOf), which can differ from the
// page's: a mixed 70/30 disk write Run emits read_latency and write_latency, not io_uring_write_latency.

import { metricOf, type OpData, type OpRow } from "../data/ops";
import { tallyOf as tally } from "../race/lanes";

type Loose = Record<string, any>;

/** The tally a Series file pools for the row's figure, with a histogram: ops v1's metric, or requests' total. */
export const tallyOf = (op: Pick<OpData, "metric">, row: OpRow, file: Loose): Loose | null => tally(row.method, metricOf(op, row), file);

export type DayPoint = { at: number; started: string; v: number };

/** A Series file's newest counted Runs: runs v1's time per repetition, or each Run's own P50 of the row's figure. */
export function historyOf(op: Pick<OpData, "metric">, row: OpRow, file: Loose): DayPoint[] {
	const d = file.derivations?.[row.method] as Loose | undefined;
	const points = ((d?.newest_points ?? []) as Loose[]).filter((p) => p.counted);
	const valueOf = (p: Loose): number | null => {
		if (row.method === "runs_v1") return typeof p.time_per_repetition_ns === "number" ? p.time_per_repetition_ns : null;
		if (row.method === "ops_v1") {
			const metrics = (p.metrics ?? {}) as Record<string, Loose>;
			const m = metrics[metricOf(op, row) ?? Object.keys(metrics).sort()[0] ?? ""];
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
