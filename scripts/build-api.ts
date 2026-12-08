/**
 * Builds the data API's tree of static files (scripts/lib/api.ts, ADR-0030)
 * from the files of Derivations and a checkout of the Runs repository:
 *
 *     bun scripts/build-api.ts --derivations FILE --requests-derivations FILE --runs DIR --out DIR
 *                              [--ops FILE] [--requests-v2 FILE] [--probes FILE] [--economics FILE] [--findings FILE]
 *                              [--base URL] [--docs URL]
 *
 *   --derivations FILE           Method runs v1's Derivations (page/derivations.json)
 *   --requests-derivations FILE  Method requests v1's (page/requests-derivations.json)
 *   --ops FILE                   Method ops v1's, when it is to be in the tree (page/ops-derivations.json)
 *   --requests-v2 FILE           Method requests v2's (page/requests-v2-derivations.json)
 *   --probes FILE                Method probes v1's (page/probes-derivations.json)
 *   --economics FILE             Method economics v1's (page/economics-derivations.json)
 *   --findings FILE              Method findings v1's (page/findings-derivations.json)
 *   --runs DIR                   the Runs repository: its price files are copied into the
 *                                tree, its boot summaries linked from each point, and the
 *                                newest rounds of boots worked out from them
 *   --out DIR                    where the tree is written, laid out as it is served from
 *                                the host's root (DIR/v1/...); a new or empty directory
 *   --base URL                   the address the tree and the evidence are served from
 *                                (default https://api.ledgermath.com)
 *   --docs URL                   where the API is described in words (default: the
 *                                README's section "The data API")
 *
 * Writes nothing unless every file was made. scripts/check-api.ts checks the
 * tree it wrote. The same inputs give the same bytes, file for file. Refuses a
 * file of Derivations holding a number it could not write back with its value
 * (readDerivations).
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import type { EconomicsFile } from "../methods/economics/v1";
import type { FindingsFile } from "../methods/findings/v1";
import type { FindingsFile as FindingsV2File } from "../methods/findings/v2";
import type { DerivationsFile as OpsFile } from "../methods/ops/v1";
import type { DerivationsFile as ProbesFile } from "../methods/probes/v1";
import type { DerivationsFile as RequestsFile } from "../methods/requests/v1/output";
import type { DerivationsFile as RequestsV2File } from "../methods/requests/v2";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { buildApi, DEFAULT_BASE, DEFAULT_DOCS, readApiSchemas, readBootFiles, readBootSummaries, readDerivations, readPriceFiles } from "./lib/api";
import { readWindowRecords } from "./lib/api-windows";

const USAGE =
	"usage: bun scripts/build-api.ts --derivations FILE --requests-derivations FILE --runs DIR --out DIR " +
	"[--ops FILE] [--requests-v2 FILE] [--probes FILE] [--economics FILE] [--findings FILE] [--findings-v2 FILE] [--records DIR] [--base URL] [--docs URL]";

function main(): void {
	const { values } = parseArgs({
		options: {
			derivations: { type: "string" },
			"requests-derivations": { type: "string" },
			ops: { type: "string" },
			"requests-v2": { type: "string" },
			probes: { type: "string" },
			economics: { type: "string" },
			findings: { type: "string" },
			"findings-v2": { type: "string" },
			records: { type: "string" },
			runs: { type: "string" },
			out: { type: "string" },
			base: { type: "string" },
			docs: { type: "string" },
		},
	});
	if (!values.derivations || !values["requests-derivations"] || !values.runs || !values.out) {
		console.error(USAGE);
		process.exit(2);
	}
	const out = values.out;
	if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty: the tree is written whole into a new or empty directory`);
	if (!existsSync(join(values.runs, "runs"))) throw new Error(`${values.runs} holds no runs/: it is not a checkout of the Runs repository`);

	const started = performance.now();
	const runsV1 = readDerivations<RunsFile>(values.derivations, "runs");
	const requests = readDerivations<RequestsFile>(values["requests-derivations"], "requests");
	const ops = values.ops === undefined ? null : readDerivations<OpsFile>(values.ops, "ops");
	const requestsV2 = values["requests-v2"] === undefined ? null : readDerivations<RequestsV2File>(values["requests-v2"], "requests", 2);
	const probes = values.probes === undefined ? null : readDerivations<ProbesFile>(values.probes, "probes");
	const economics = values.economics === undefined ? null : readDerivations<EconomicsFile>(values.economics, "economics");
	const findings = values.findings === undefined ? null : readDerivations<FindingsFile>(values.findings, "findings");
	const findingsV2 = values["findings-v2"] === undefined ? null : readDerivations<FindingsV2File>(values["findings-v2"], "findings", 2);
	const records =
		values.records === undefined
			? null
			: readWindowRecords(values.runs, values.records, {
					ops: ops?.derivations,
					requestsV1: requests.derivations,
					requestsV2: requestsV2?.derivations,
					probes: probes?.derivations,
				});
	const tree = buildApi({
		base: values.base ?? DEFAULT_BASE,
		docs: values.docs ?? DEFAULT_DOCS,
		runsV1,
		requests,
		ops,
		requestsV2,
		probes,
		economics,
		findings,
		findingsV2,
		records,
		prices: readPriceFiles(values.runs),
		boots: readBootSummaries(values.runs),
		bootFiles: readBootFiles(values.runs),
		schemas: readApiSchemas(),
	});
	let bytes = 0;
	for (const [path, content] of tree) {
		const full = join(out, ...path.split("/"));
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
		bytes += content.length;
	}
	const count = (pattern: RegExp) => [...tree.keys()].filter((path) => pattern.test(path)).length;
	console.log(
		`data API v1: ${tree.size} files, ${bytes} bytes: ${count(/^v1\/series\/[^/]+\.json$/)} Series, ${count(/^v1\/benchmarks\/[^/]+\.json$/)} benchmark lists, ${count(/^v1\/series\/[^/]+\/[^/]+\.json$/)} month files, ` +
			`${count(/^v1\/prices\//)} price files, ${count(/^v1\/schemas\//)} schemas, in ${Math.round(performance.now() - started)} ms -> ${out}`,
	);
}

if (import.meta.main) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
