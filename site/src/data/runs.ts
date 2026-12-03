// The Runs /runs lists (src/runs/Page.tsx): the newest Run of each benchmark in the tree the site is
// built from, read at build time from the Series files' newest points (scripts/run-pages.ts), so the
// page lists them with no request. Plain TypeScript, so the tests and the scripts import it.

/** A Run as /runs lists it. */
export type RecentRun = {
	id: string;
	startedAt: string;
	benchmark: string;
	instanceType: string | null;
	az: string | null;
	/** Whether the Method that derives its Series counted it; null when the point does not say. */
	counted: boolean | null;
	/** Why it was not counted, as the point gives it. */
	failure: string | null;
};

/** How many Runs /runs lists at most. */
export const RECENT_RUNS = 16;

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Loose = Record<string, any>;

/**
 * The newest Run of each benchmark among FILES (Series files, as the data API serves them), newest
 * first, at most RECENT_RUNS. A Series' points are the newest of the Method that derives it: a
 * requests Method's when it has one, else runs v1's.
 */
export function recentRuns(files: readonly unknown[]): RecentRun[] {
	const newest = new Map<string, RecentRun>();
	for (const file of files) {
		if (!file || typeof file !== "object") continue;
		const f = file as Loose;
		const benchmark = typeof f.benchmark === "string" ? f.benchmark : null;
		if (!benchmark) continue;
		const derivations = (f.derivations ?? {}) as Loose;
		const method = Object.keys(derivations).find((k) => /^requests_v\d+$/.test(k) && Array.isArray(derivations[k]?.newest_points)) ?? "runs_v1";
		const points = derivations[method]?.newest_points;
		if (!Array.isArray(points)) continue;
		for (const p of points as Loose[]) {
			if (typeof p?.run !== "string" || !RUN_ID.test(p.run) || typeof p.started_at !== "string") continue;
			const held = newest.get(benchmark);
			if (held && held.startedAt >= p.started_at) continue;
			newest.set(benchmark, {
				id: p.run,
				startedAt: p.started_at,
				benchmark,
				instanceType: typeof f.target?.instance_type === "string" ? f.target.instance_type : null,
				az: typeof f.target?.availability_zone_id === "string" ? f.target.availability_zone_id : null,
				counted: typeof p.counted === "boolean" ? p.counted : null,
				failure: typeof p.failure === "string" ? p.failure.slice(0, 300) : null,
			});
		}
	}
	return [...newest.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : a.benchmark.localeCompare(b.benchmark))).slice(0, RECENT_RUNS);
}
