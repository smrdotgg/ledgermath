// Stand-in Series files (v1/series/<id>.json) for the fixture tree, which holds none (README.md):
// one for each Series a drawer of `/` or `/regions` opens (drawerFiles), made from the Series'
// row in the fixture's list, as the API's file of it would begin, with a few newest points
// carrying samples (which the drawers' pack leaves out). For the readers' tests: site/scripts/
// fetch-tree.test.ts and tests/read-api-tree.test.ts.

import { join } from "node:path";
import { drawerFiles, SERIES_SCHEMA } from "../src/data/drawers";
import { readTree, type SeriesRow } from "../src/data/tree";

export const FIXTURE_TREE = join(import.meta.dir, "tree");

/** A Series file for ROW, as the API would write it, cut short. */
export function seriesFileOf(row: SeriesRow & { newest_run_started_at?: string | null }): Record<string, unknown> {
	const at = row.newest_run_started_at ?? "2026-11-19T17:07:23.182448102Z";
	const point = (i: number) => ({
		run: `run-${row.id}-${i}`,
		path: `runs/2026/11/19/run-${row.id}-${i}.json`,
		evidence: `https://api.ledgermath.com/runs/2026/11/19/run-${row.id}-${i}.json`,
		started_at: at,
		group: "A",
		counted: true,
		failure: null,
		samples: [{ sample: 1, ns: 1000, repetitions: 10, ns_per_repetition: 100 }],
		time_per_repetition_ns: 100 + i,
		bytes_per_second: null,
	});
	return {
		schema: SERIES_SCHEMA,
		index: "https://api.ledgermath.com/v1/index.json",
		id: row.id,
		url: row.url,
		benchmark: row.benchmark,
		params: row.params,
		build: row.build,
		target: row.target,
		service: row.service,
		runs: row.runs,
		newest_run_started_at: row.newest_run_started_at,
		derivations: { ...row.derivations, runs_v1: { ...(row.derivations.runs_v1 ?? {}), method: "runs", newest_points: [point(1), point(2)] } },
	};
}

/** The fixture tree's drawers' Series files: each's address, key and body, in drawerFiles' order. */
export function fixtureSeriesFiles(): { url: string; path: string; id: string; body: string }[] {
	return drawerFiles(readTree(FIXTURE_TREE)).map(({ row, url, path }) => ({ url, path, id: row.id, body: JSON.stringify(seriesFileOf(row)) }));
}
