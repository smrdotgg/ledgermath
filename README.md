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
| [`infra/`](infra/) | SST infrastructure stacks for the scheduled EC2 runners, API edge, site hosting, and feedback endpoint |
| [`feedback/`](feedback/) | Cloudflare Worker and D1 schema for `https://feedback.ledgermath.com` |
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

## Feedback endpoint (`-feedback` stages)

LedgerMath collects feedback at `https://feedback.ledgermath.com` using a Cloudflare Worker and a D1 database ([ADR-0041](docs/adr/0041-feedback-is-a-cloudflare-worker-behind-a-carrier-zone.md)). Deploy it as a `-feedback` SST stage (`production-feedback` or any dev stage such as `dev-feedback`).

```bash
CLOUDFLARE_API_TOKEN="<token>" \
CLOUDFLARE_DEFAULT_ACCOUNT_ID="<account-id>" \
bunx sst deploy --stage dev-feedback
```

### Environment variables

SST keeps stage state in AWS (`tabot-production` for `production-feedback`, `tabot-dev` for every other `-feedback` stage). Do not export foreign AWS credentials in your shell. Set these Cloudflare variables for every `-feedback` command:

- `CLOUDFLARE_API_TOKEN` (required): API token with permissions for Workers Scripts, D1, and (for `production-feedback`) Zone Read, DNS, SSL and Certificates, and Workers Routes on `tabot.tech`. You need this token only to deploy a `-feedback` stage. Rotating it changes nothing at run time.
- `CLOUDFLARE_DEFAULT_ACCOUNT_ID` (recommended): Your Cloudflare account ID. SST uses it directly instead of calling the accounts list API.

### One-time production setup

Before deploying `production-feedback` for the first time, complete two manual steps outside SST (done on 2026-12-17):

1. Enable Cloudflare for SaaS on `tabot.tech` in the Cloudflare dashboard (**SSL/TLS > Custom Hostnames**). The stack owns the single zone-wide fallback origin of `tabot.tech`. Do not deploy it to a zone that already uses another fallback origin.
2. Update the apex `CAA` record set of `ledgermath.com` in Route 53 to `0 issue "amazon.com"`, `0 issue "letsencrypt.org"`, `0 issue "pki.goog"`, and `0 issue "ssl.com"`. A `CAA` record at `feedback.ledgermath.com` cannot coexist with the `CNAME` record there.

### Deploy and configure the admin secret

Deploy a dev stage first to test on a `workers.dev` address without touching `tabot.tech` or Route 53. Deploy `production-feedback` to attach `https://feedback.ledgermath.com` and disable `workers.dev`.

Every `/admin/` path answers `404` until you set `FeedbackAdminSecret` and redeploy. To set or rotate the production admin secret, update three places in this order:

1. Set the SST secret and deploy `production-feedback`. The Worker reads the secret only after a deploy.

   ```bash
   CLOUDFLARE_API_TOKEN="<token>" \
   CLOUDFLARE_DEFAULT_ACCOUNT_ID="<account-id>" \
   bunx sst secret set FeedbackAdminSecret "<random-secret>" --stage production-feedback

   CLOUDFLARE_API_TOKEN="<token>" \
   CLOUDFLARE_DEFAULT_ACCOUNT_ID="<account-id>" \
   bunx sst deploy --stage production-feedback
   ```

2. Update the GitHub Actions repository secret `FEEDBACK_ADMIN_SECRET`:

   ```bash
   gh secret set FEEDBACK_ADMIN_SECRET
   ```

3. Update the `FEEDBACK_ADMIN_SECRET` line in the local `.env` file that `scripts/read-feedback.ts` reads.

Check the new secret with `bun scripts/read-feedback.ts`. If you change only one place, the daily digest gets `401` and logs a warning. The workflow stays green while the digest counts nothing.

### Check the deployed endpoint

Replace `<endpoint>` with the `workerUrl` output of the stage (dev) or `https://feedback.ledgermath.com` (production):

```bash
# Usage note (200 text/plain)
curl -i <endpoint>/

# Submit a test message (200 {"status":"accepted"})
curl -i -X POST <endpoint>/ \
  -d '{"message":"Smoke test from deploy."}'

# List unnotified messages (requires FeedbackAdminSecret)
curl -i -H "Authorization: Bearer <random-secret>" \
  "<endpoint>/admin/messages?state=new"
```

For `production-feedback`, check the stack outputs `fallbackOriginStatus` and `customHostnameStatus` until both report `active`.

### Turn it off

Remove any dev `-feedback` stage to delete its Worker and D1 database:

```bash
CLOUDFLARE_API_TOKEN="<token>" \
CLOUDFLARE_DEFAULT_ACCOUNT_ID="<account-id>" \
bunx sst remove --stage dev-feedback
```

SST protects `production-feedback` against `sst remove` and retains its D1 database on delete. To disable the public endpoint without losing stored messages, delete the `feedback.ledgermath.com` CNAME in Route 53 or remove the `feedback.ledgermath.com/*` Worker route on `tabot.tech`.

### Storage and Free plan limits

One D1 database on the Workers Free plan holds at most 500 MB. If the database fills up, inserts fail with `503` at no charge until you delete old messages.

To delete old messages before reaching 500 MB:

1. Export every stored message first. One command prints at most 1,000 messages, newest first, so save each page: run `bun scripts/read-feedback.ts --all --json --limit 1000`, then run it again with `--cursor <next>` while the `next` field of the output is not `null`. Delete nothing until you save the last page.
2. Find the database name in the stage output `databaseName`.
3. Open that database in the Cloudflare D1 console and delete old rows by date:

   ```sql
   DELETE FROM feedback WHERE received_at < '<ISO date>';
   ```

4. Do not delete rows from `feedback_daily_counts` for the current UTC day.

When the Workers Free plan uses all 100,000 requests in a day, Cloudflare returns its own error page (error 1027). The Worker's JSON resumes at 00:00 UTC.

## Reading feedback

Agents can send feedback to `https://feedback.ledgermath.com`, and you can read it at a terminal with `bun scripts/read-feedback.ts`.

Marking a message notified means the digest announced its count on Telegram. It does not mean you have read the message.

- **Telegram digest.** The `runs` workflow runs `bun scripts/feedback-digest.ts` at the end of its first job. It sends one Telegram message with the count of new messages, the oldest valid timestamp, and `bun scripts/read-feedback.ts --all`. Feedback text never appears in Telegram, workflow logs, annotations, or job summaries. The digest marks fetched messages as notified only after Telegram confirms delivery, and it never fails the job.
- **Reading feedback locally.** Run `FEEDBACK_ADMIN_SECRET=... bun scripts/read-feedback.ts --all` (or set `FEEDBACK_ADMIN_SECRET` in `.env`) to read every message, newest first. Run `bun scripts/read-feedback.ts` with no flags to print only unnotified messages, oldest first. Pass `--limit N` (default 50, up to 1,000) to choose how many messages to print, or `--cursor <value>` to continue paging. Pass `--json` for JSON output, or `--mark` to mark printed unnotified messages as notified. Each message header shows whether the digest already notified you, and a footer prints the continuation command when more messages remain. The reader prints an untrusted-input warning first and escapes terminal control characters.

## Going deeper

- **[Operator manual (`docs/operations.md`)](docs/operations.md):** Full architecture reference, AWS stages, deployment runbooks, Data API publishing, alarms, and troubleshooting.
- **[Architecture Decision Records (`docs/adr/`)](docs/adr/):** Design decisions and system rationale.
- **[Contributing (`CONTRIBUTING.md`)](CONTRIBUTING.md):** How to add a benchmark (in any language), a target instance type, or a new Method version.

## License

- **Code:** [Apache License 2.0](LICENSE) (see also [`NOTICE`](NOTICE)).
- **Data (Runs and boot summaries):** [CC BY 4.0](docs/runs-repository/README.md) in [`smrdotgg/ledgermath-runs`](https://github.com/smrdotgg/ledgermath-runs).
- **Third-party code, fonts, and binaries:** See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
