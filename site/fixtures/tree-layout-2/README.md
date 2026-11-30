# The test fixture tree, as written before layout 3

The same three files as `../tree/`, as LedgerMath's data API wrote them on 2026-11-19, before
layout 3 (ADR-0038): each row names its Series by `instance_type` and `availability_zone_id`,
under its layout-2 id, and gives Method `series` v1's summary under `derivations.series_v1`.
The tree predates the API's split by month, so its table of contents has no `layout` or
`months`; for what the site reads, its rows are shaped as layout 2's are, the shape
`https://api.ledgermath.com` served until its API bucket was migrated to layout 3.

| File | What it is |
|------|------------|
| `v1/index.json` | The table of contents, with `recent_rounds` added by hand (see `../tree/README.md`) |
| `v1/series.json` | The list of the 187 Series, each with its figures |
| `v1/prices/2026-11-19.json` | The newest price file the table of contents names |

It is here for the site's reading of a list written before layout 3 (`fromLayout2` in
`site/src/data/tree.ts`), so that the site builds from the live API both before and after its
migration: `site/src/data/data.test.ts` reads both trees and holds them to the same page, and a
build from it is checked like a build from `../tree/`:

```bash
LEDGERMATH_TREE=fixtures/tree-layout-2 bun run build && LEDGERMATH_TREE=fixtures/tree-layout-2 bun run check
```

Once the live table of contents gives layout 3 and that reading is deleted, delete this
directory too.
