# The test fixture tree

A small tree of LedgerMath's data API, in the API's own layout, for the site's tests
(`bun test` in `site/`). **The site is never built from it for publishing**: a build is
always given a tree on purpose (`--tree DIR` or `LEDGERMATH_TREE`), and the published site
is built from a tree fetched from the API (`bun run fetch-tree DIR`) or, later, from the
tree the `runs` workflow builds.

| File | What it is |
|------|------------|
| `v1/index.json` | The table of contents, with `recent_rounds` added by hand (below) |
| `v1/series.json` | The list of the 187 Series, each with its figures |
| `v1/prices/2026-11-19.json` | The newest price file the table of contents names |

These are the three files the site reads; the Series files, month files and schemas are left
out. The figures are real: the API as its generator wrote it on 2026-11-19, the snapshot
every home-page design was drawn from (issue #64). Generator: `scripts/build-api.ts` at
commit `4d7a71d`; newest Run 2026-11-19T17:07:23.182448102Z.

**Written as layout 3 on 2026-11-30** (ADR-0038), from that tree, which is kept as it was in
`../tree-layout-2/` for the site's reading of a list written before layout 3. Every row is as
layout 3 writes it: its Series keyed on benchmark, params, build, `target` (`provider` `aws`,
the row's `instance_type` and `availability_zone_id`) and `service` (`s3_fixtures` for
`http_get`, whose every Run measured it, and null for the rest), so each id is the new key's;
`derivations.series_v1` is `derivations.runs_v1`, with the Method's name `runs`; the list gives
what a Series is (`definition`) and the Run files read (`runs_read`, `unreadable`) at its top,
and each Method's words as they are now. The table of contents gives `layout` 3 and
`series.definition`. Every figure, count and moment is the 2026-11-19 tree's, unchanged
(`site/src/data/data.test.ts` holds the two to the same page, Series for Series).

**`recent_rounds` is added by hand**, in the shape the API is to give it (each round's
`started_at`, `boots`, `runs` and `failed_runs`, newest first). Its three rounds were counted
by hand from that day's boot records, the boots that started at or before the newest Run:
five boots and 187 Runs each, every one of them exited 0, and the tree counts no failed Run.

The tests change copies of these files in memory or in temporary directories (a Series
removed, a round with failed Runs, no `recent_rounds`), never the files themselves.
