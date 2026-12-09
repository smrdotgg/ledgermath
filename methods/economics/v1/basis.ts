/**
 * Method economics, version 1: what every figure of a Series is made from,
 * its newest group's medians, and the Runs behind them. Shared by derive()
 * and gather(), which reads the evidence of those Runs alone.
 */

import type { SeriesDerivation as OpsSeries } from "../../ops/v1/index";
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

const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;

/**
 * Whether economics v1 takes this Series' bandwidth basis from ops v1 instead
 * of runs v1: true when the Series has a bandwidth profile, ops v1 derived it,
 * and ops v1's newest positive-throughput group is at least as new as runs v1's
 * newest counted group and either names a different group or counts more Runs.
 */
export function usesOpsBasis(series: RunsSeries, profile: Profile, opsSeries?: OpsSeries | null): boolean {
	if (!profile.bandwidth || opsSeries == null) return false;
	let newest: string | null = null;
	let newestIndex = -1;
	for (let i = 0; i < series.points.length; i++) {
		const point = series.points[i]!;
		if (point.counted && point.time_per_repetition_ns !== null) {
			newest = point.group;
			newestIndex = i;
		}
	}
	const group = newest === null ? undefined : series.groups.find((candidate) => candidate.id === newest);
	const runsBpsCount = group?.percentiles.bytes_per_second?.count ?? 0;

	let opsNewest: string | null = null;
	let opsNewestIndex = -1;
	for (let i = 0; i < opsSeries.points.length; i++) {
		const point = opsSeries.points[i]!;
		if (point.counted && positive(point.bytes_per_second)) {
			opsNewest = point.group;
			opsNewestIndex = i;
		}
	}
	const opsGroup = opsNewest === null ? undefined : opsSeries.groups.find((candidate) => candidate.id === opsNewest);
	const opsBps = opsGroup?.pool.bytes_per_second ?? null;
	return (
		opsNewest !== null &&
		opsBps !== null &&
		positive(opsBps.p50) &&
		opsNewestIndex >= newestIndex &&
		(opsNewest !== newest || opsBps.runs > runsBpsCount)
	);
}

/** The basis of a Series: its newest group's medians, and the Runs behind them. */
export function basisOf(
	series: RunsSeries,
	profile: Profile,
	opsSeries?: OpsSeries | null,
): { basis: Basis; group: string | null; groupRuns: number; seriesRuns: number; runs: CitedRun[] } {
	let newest: string | null = null;
	for (let i = 0; i < series.points.length; i++) {
		const point = series.points[i]!;
		if (point.counted && point.time_per_repetition_ns !== null) newest = point.group;
	}
	const seriesRuns = series.percentiles.time_per_repetition_ns?.count ?? 0;
	const group = newest === null ? undefined : series.groups.find((candidate) => candidate.id === newest);
	const time = group?.percentiles.time_per_repetition_ns ?? null;
	const bytes = group?.percentiles.bytes_per_second ?? null;
	const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);
	const ops = profile.operations_per_repetition;
	const cited = new Map(series.runs.map((run) => [run.id, run]));

	if (opsSeries != null && usesOpsBasis(series, profile, opsSeries)) {
		let opsNewest: string | null = null;
		for (let i = 0; i < opsSeries.points.length; i++) {
			const point = opsSeries.points[i]!;
			if (point.counted && positive(point.bytes_per_second)) opsNewest = point.group;
		}
		const opsGroup = opsNewest === null ? undefined : opsSeries.groups.find((candidate) => candidate.id === opsNewest);
		const opsBps = opsGroup!.pool.bytes_per_second!;
		const opsCited = new Map(opsSeries.runs.map((run) => [run.id, run]));
		const opsRunIds = opsSeries.points
			.filter((point) => point.group === opsNewest && point.counted && point.bytes_per_second !== null)
			.map((point) => point.run);
		const runs = opsRunIds.flatMap((id) => {
			const run = cited.get(id) ?? opsCited.get(id);
			return run === undefined ? [] : [run];
		});
		const t = opsNewest === newest ? (time?.p50 ?? null) : null;
		return {
			basis: {
				time_per_repetition_ns: t,
				bytes_per_second: opsBps.p50,
				operations_per_repetition: ops,
				operations_per_second: positive(t) ? finite((1e9 * ops) / t) : null,
				iops: profile.iops && positive(t) ? finite(1e9 / t) : null,
			},
			group: opsNewest,
			groupRuns: opsBps.runs,
			seriesRuns: opsSeries.pool.bytes_per_second?.runs ?? opsBps.runs,
			runs,
		};
	}

	const t = time?.p50 ?? null;
	const runs = (time?.runs ?? []).flatMap((id) => {
		const run = cited.get(id);
		return run === undefined ? [] : [run];
	});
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
