/**
 * The price fetch: makes the day's price file in a checkout of the Runs
 * repository, prices/<yyyy>/<mm>/<dd>/aws.json (UTC date), from AWS's public
 * Price List files (issue #45; what a price file is: scripts/lib/prices.ts).
 *
 *     bun scripts/fetch-prices.ts --work DIR [--schedule FILE] [--keep-sources] REPOSITORY
 *
 * What is measured comes from schedule.json: its instance types and the Region
 * of its zone. The rules (scripts/lib/price-rules.ts) add the fixed list.
 *
 *   1. If the day's file exists, it does nothing and says so. It never
 *      overwrites, and never writes through a symbolic link.
 *   2. It resolves each offer's versioned URL for the Region (offer index,
 *      region index), and streams each file to a new directory under --work.
 *      The EC2 file for one Region is over 400 MB; it is never held in memory.
 *   3. It cuts the records the rules select, verbatim, and the size and
 *      SHA-256 of every byte it read. A rule that selects nothing, or an
 *      implausible number of products, stops it, and it writes nothing.
 *   4. The file must validate against schemas/prices.schema.json and hold
 *      together (checkPriceFile); then it is added, exclusively, and only
 *      once it is written whole and read back the same (addFile).
 *   5. The downloaded files are removed, unless --keep-sources.
 *
 * It does not commit: the workflow does (.github/workflows/prices.yml). It
 * needs no AWS credentials.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { parseSchedule, type Schedule } from "../infra/runs/schedule";
import { CURRENT_RULES, measuredFromSchedule, type RuleSet } from "./lib/price-rules";
import { checkPriceFile } from "./lib/price-file-check";
import {
	cutPrices,
	download,
	type Fetch,
	parseVersionedUrl,
	type PriceFile,
	priceFilePath,
	resolveSources,
	serializePriceFile,
	type SourceFile,
} from "./lib/prices";
import { addFile, lstatOrNull, symlinkOnPath } from "./lib/runs-repository";

/** Maximum concurrent offer-file downloads (keeps disk and network bounded while avoiding sequential wait across 7+ regional EC2 files). */
const DOWNLOAD_CONCURRENCY = 3;

export type FetchOutcome =
	| { outcome: "added"; path: string; file: PriceFile; sources: SourceFile[] }
	| { outcome: "exists"; path: string }
	| { outcome: "appeared"; path: string };

export async function fetchPrices(options: {
	/** A checkout of the Runs repository. */
	repository: string;
	/** Where the offer files are downloaded, each run in a new directory of its own. */
	work: string;
	schedule: Schedule;
	now: Date;
	fetcher: Fetch;
	rules?: RuleSet;
	keepSources?: boolean;
	log?: (line: string) => void;
}): Promise<FetchOutcome> {
	const log = options.log ?? ((line: string) => console.log(line));
	const rules = options.rules ?? CURRENT_RULES;
	const path = priceFilePath(options.now);
	const link = symlinkOnPath(options.repository, path);
	if (link !== null) throw new Error(`${path}: ${link} is a symbolic link; the price fetch writes through none`);
	if (lstatOrNull(join(options.repository, path)) !== null) return { outcome: "exists", path };

	const measured = measuredFromSchedule(options.schedule);
	const remoteSummary = measured.remote_regions?.length
		? `; remote: ${measured.remote_regions.map((r) => `${r.region} (${r.instance_types.join(", ")})`).join(", ")}`
		: "";
	log(`measured: ${measured.instance_types.join(", ")} in ${measured.region}${remoteSummary}; rules ${rules.name} version ${rules.version}`);
	const resolved = await resolveSources(options.fetcher, rules, measured);

	mkdirSync(options.work, { recursive: true });
	const directory = mkdtempSync(join(options.work, "prices-"));
	try {
		const sources = new Array<SourceFile>(resolved.length);
		let nextIndex = 0;
		let firstError: unknown = null;
		const worker = async (): Promise<void> => {
			while (firstError === null) {
				const index = nextIndex++;
				if (index >= resolved.length) return;
				const { offerCode, url } = resolved[index]!;
				const region = parseVersionedUrl(url)?.region ?? measured.region;
				const started = performance.now();
				const file = join(directory, `${offerCode}.${region}.json`);
				try {
					const size = await download(options.fetcher, url, file);
					log(`downloaded ${url}: ${size} bytes in ${((performance.now() - started) / 1000).toFixed(1)} s`);
					sources[index] = { offerCode, url, path: file };
				} catch (error) {
					if (firstError === null) firstError = error;
					return;
				}
			}
		};
		const concurrency = Math.min(DOWNLOAD_CONCURRENCY, Math.max(1, resolved.length));
		await Promise.all(Array.from({ length: concurrency }, () => worker()));
		if (firstError !== null) throw firstError;

		const started = performance.now();
		const file = cutPrices({ fetchedAt: options.now, measured, rules, sources });
		log(`cut in ${((performance.now() - started) / 1000).toFixed(1)} s`);
		const problems = checkPriceFile(file, path);
		if (problems.length > 0) throw new Error([`${path}: the cut does not hold together, so nothing was written`, ...problems.map((p) => `  ${p}`)].join("\n"));

		const outcome = addFile(options.repository, path, new TextEncoder().encode(serializePriceFile(file)));
		if (outcome === "appeared") return { outcome: "appeared", path };
		return { outcome: "added", path, file, sources };
	} finally {
		if (!options.keepSources) rmSync(directory, { recursive: true, force: true });
		else log(`kept the downloaded files in ${directory}`);
	}
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		options: { work: { type: "string" }, schedule: { type: "string" }, "keep-sources": { type: "boolean" } },
		allowPositionals: true,
	});
	const [repository] = positionals;
	if (!repository || positionals.length !== 1 || !values.work) {
		console.error("usage: bun scripts/fetch-prices.ts --work DIR [--schedule FILE] [--keep-sources] REPOSITORY");
		process.exit(2);
	}
	const schedulePath = values.schedule ?? join(resolve(import.meta.dir, ".."), "schedule.json");
	const schedule = parseSchedule(JSON.parse(readFileSync(schedulePath, "utf8")), schedulePath);
	const result = await fetchPrices({
		repository,
		work: values.work,
		schedule,
		now: new Date(),
		fetcher: (url, init) => fetch(url, init),
		keepSources: values["keep-sources"] === true,
	});
	if (result.outcome === "exists") {
		console.log(`${result.path} already exists; nothing to do`);
		return;
	}
	if (result.outcome === "appeared") {
		console.log(`${result.path} appeared while the fetch ran; it was left as it is, and nothing was written`);
		return;
	}
	for (const source of result.file.sources) {
		const region = parseVersionedUrl(source.url)?.region;
		const label = region !== undefined && region !== result.file.measured.region ? `${source.offer_code} (${region})` : source.offer_code;
		console.log(`${label} ${source.version} (${source.publication_date}): ${source.bytes} bytes, ${source.sha256}`);
		for (const selection of source.selections) console.log(`  ${selection.rule}: ${selection.skus.length} (${selection.skus.join(", ")})`);
	}
	console.log(`added ${result.path}`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
