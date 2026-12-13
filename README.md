# LedgerMath

Continuous cloud benchmarks inspired by [Napkin Math](https://github.com/sirupsen/napkin-math).

LedgerMath runs small native benchmarks on real AWS instances every day, spreading instance types across the week. It records each execution as an immutable **Run** alongside the binary, hardware dump, and raw event stream. Deterministic, versioned **Methods** turn those Runs into the numbers on the website and in the static JSON API. You can trace every published figure back to the exact machine and measurement that produced it.

## Quick links

- **Website:** [ledgermath.com](https://ledgermath.com)
- **Data API:** [api.ledgermath.com/v1/index.json](https://api.ledgermath.com/v1/index.json)
- **Raw Runs archive:** [smrdotgg/ledgermath-runs](https://github.com/smrdotgg/ledgermath-runs)
- **Documentation:** [ledgermath.com/docs/](https://ledgermath.com/docs/)
- **For AI agents:** [ledgermath.com/llms.txt](https://ledgermath.com/llms.txt)

## How it works

1. **Scheduled AWS runners.** Scheduled EC2 instances boot from a pinned Amazon Linux image and compile each benchmark from source. They execute [`schedule.json`](schedule.json) and capture a full environment dump around every Run.
2. **Immutable Runs and blobs.** LedgerMath stores each execution as a self-describing Run record that links content-addressed blobs (binary, source archive, stdout event stream, stderr, and hardware/OS dumps). It mirrors those records into the public [Runs repository](https://github.com/smrdotgg/ledgermath-runs).
3. **Deterministic Methods to Data API.** Eight versioned [Methods](methods/README.md) read the Runs and compute summary statistics, per-operation histograms, per-request breakdowns, Spot probes, unit economics, and dated findings. The pipeline publishes them with Layout 4 sliding-window catalogs as a static JSON tree at `api.ledgermath.com`.
4. **Static website.** The site in [`site/`](site/) reads the API tree at build time to render the live benchmark tables, charts, and documentation pages.

## Repository layout

| Directory | Contents |
| --- | --- |
| [`benchmarks/`](benchmarks/) | Native benchmarks (C harness plus per-benchmark source, `Makefile`, and `README.md`) |
| [`runner/`](runner/) | Box bootstrap, disk provisioning, and execution harness (`run.py`, `box.sh`) |
| [`methods/`](methods/) | Versioned derivation Methods that turn raw Runs into Series statistics |
| [`infra/`](infra/) | SST infrastructure stacks for the scheduled EC2 runners, API edge, and site hosting |
| [`site/`](site/) | Static website and documentation built with SolidJS and Vite |
| [`scripts/`](scripts/) | CLI tools for building and checking the API, fetching AWS prices, and verifying Runs |
| [`schemas/`](schemas/) | JSON Schemas for Runs, event streams, price files, and Data API v1 responses |
| [`docs/`](docs/) | Operator manual ([`operations.md`](docs/operations.md)), ADRs, and design notes |

## Local development

Prerequisites: [Bun](https://bun.sh/), Python 3, and (to compile C benchmarks on Linux x86-64 or arm64) `gcc` with static glibc.

```bash
# Install dependencies and run the root test suite
bun install
bun test

# Build and run a single benchmark in quick mode (Linux x86-64 or arm64)
make -C benchmarks/memory_read
./benchmarks/memory_read/build/static/memory_read --quick | python3 scripts/check-events.py --quick
```

Working on the website (`site/`):

```bash
cd site
bun install
bun run typecheck
bun test

# Fetch a live API tree once, then build, verify, and preview locally
bun run fetch-tree /tmp/ledgermath-tree
LEDGERMATH_TREE=/tmp/ledgermath-tree bun run build
LEDGERMATH_TREE=/tmp/ledgermath-tree bun run check
bun run preview
```

## Going deeper

- **[Operator manual (`docs/operations.md`)](docs/operations.md):** Full architecture reference, AWS stages, deployment runbooks, Data API publishing, alarms, and troubleshooting.
- **[Architecture Decision Records (`docs/adr/`)](docs/adr/):** Design decisions and system rationale.
- **[Contributing (`CONTRIBUTING.md`)](CONTRIBUTING.md):** How to add a benchmark (in any language), a target instance type, or a new Method version.

## License

- **Code:** [Apache License 2.0](LICENSE) (see also [`NOTICE`](NOTICE)).
- **Data (Runs and boot summaries):** [CC BY 4.0](docs/runs-repository/README.md) in [`smrdotgg/ledgermath-runs`](https://github.com/smrdotgg/ledgermath-runs).
- **Third-party code, fonts, and binaries:** See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
