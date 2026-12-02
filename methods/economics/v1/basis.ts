/**
 * Method economics, version 1: what every figure of a Series is made from,
 * its newest group's medians, and the Runs behind them. Shared by derive()
 * and gather(), which reads the evidence of those Runs alone.
 */

import type { SeriesDerivation as RunsSeries } from "../../runs/v1/output";
import type { CitedRun } from "../../series";
import type { Profile } from "./ratios";

/** What every figure of a Series is made from. */
export interface Basis {
	time_per_repetition_ns: number | null;
	bytes_per_second: number | null;
	operations_per_repetition: number;
	/** 10^9 × operations per repetition / time per repetition. */
	operations_per_second: number | null;
	/** 10^9 / time per repetition, for a benchmark whose repetition is one I/O. */
	iops: number | null;
}

/** The basis of a Series: its newest group's medians, and the Runs behind them. */
export function basisOf(series: RunsSeries, profile: Profile): { basis: Basis; group: string | null; groupRuns: number; seriesRuns: number; runs: CitedRun[] } {
	let newest: string | null = null;
	for (const point of series.points) if (point.counted && point.time_per_repetition_ns !== null) newest = point.group;
	const seriesRuns = series.percentiles.time_per_repetition_ns?.count ?? 0;
	const group = newest === null ? undefined : series.groups.find((candidate) => candidate.id === newest);
	const time = group?.percentiles.time_per_repetition_ns ?? null;
	const bytes = group?.percentiles.bytes_per_second ?? null;
	const t = time?.p50 ?? null;
	const ops = profile.operations_per_repetition;
	const cited = new Map(series.runs.map((run) => [run.id, run]));
	const runs = (time?.runs ?? []).flatMap((id) => {
		const run = cited.get(id);
		return run === undefined ? [] : [run];
	});
	const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;
	const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);
	return {
		basis: {
			time_per_repetition_ns: t,
			bytes_per_second: bytes?.p50 ?? null,
			operations_per_repetition: ops,
			operations_per_second: positive(t) ? finite((1e9 * ops) / t) : null,
			iops: profile.iops && positive(t) ? finite(1e9 / t) : null,
		},
		group: newest,
		groupRuns: time?.count ?? 0,
		seriesRuns,
		runs,
	};
}
