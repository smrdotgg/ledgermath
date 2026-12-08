/**
 * A tree of LedgerMath's data API, read from a directory laid out as the API serves it
 * (https://api.ledgermath.com/v1/...). The build reads one (scripts/build.ts); nothing reads
 * it in the browser. A tree comes from scripts/fetch-tree.ts (the files the site needs,
 * fetched from the API), from the directory the `runs` workflow builds, or, for the tests,
 * from fixtures/tree/.
 *
 * The site reads three files of a tree (`treeFiles`):
 *
 *   v1/index.json          the table of contents, with its recent_rounds when it has them
 *   the Series list        at the address the table of contents gives (series.url)
 *   the newest price file  at the address it gives for it (prices.newest.url)
 *
 * and a fourth when the table of contents links it and the tree holds it (`findingsFile`):
 *
 *   the list of findings   at the address the table of contents gives (findings.url),
 *                          v1/findings.json: what /findings shows. A tree without it (the
 *                          test fixture, one fetched before the API gave findings) builds that
 *                          page from the table of contents' own findings.list, or from nothing.
 *
 * A file's place in the directory is its address without the tree's base, the table of
 * contents' own address (`url`) without "v1/index.json". So nothing here builds an address:
 * the site follows the links the table of contents gives, as any reader of the API must.
 *
 * The types describe the parts the site reads; the API's schemas describe the files in full.
 * Each parse function checks that every part the site reads is there with its type and fails,
 * naming the file and the field, when one is not. Members the site does not read are kept
 * and not checked: version 1 of the API only ever gains fields.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** What the table of contents of version 1 says it is (its `schema`). */
export const INDEX_SCHEMA = "ledgermath.api.index/1";
export const SERIES_LIST_SCHEMA = "ledgermath.api.series-list/1";
export const PRICES_SCHEMA = "ledgermath.prices/1";
export const FINDINGS_SCHEMA = "ledgermath.api.findings/1";
export const FINDINGS_V2_SCHEMA = "ledgermath.api.findings/2";
export const WINDOW_SCHEMA = "ledgermath.api.window/1";
export const WINDOW_NAMES = ["1d", "7d", "30d", "365d"] as const;
export type WindowName = (typeof WINDOW_NAMES)[number];
/** The table of contents' place in a tree, and the end of its own address. */
export const INDEX_PATH = "v1/index.json";

// ---------------------------------------------------------------- the parts the site reads

/**
 * Percentiles of one number across a Series' counted Runs (Method `runs` v1). The schema lets
 * any of the three be null: "infinite or undefined", taken from or interpolated towards a Run's
 * figure past a double's range (a counted Run that took no time has an infinite rate).
 */
export type Percentiles = { count: number; p5: number | null; p50: number | null; p95: number | null };

/** Method `runs` v1's summary of one Series, as the Series list gives it. */
export type SeriesDerivation = {
	counted_runs: number;
	failed_runs: number;
	percentiles: {
		/** Nanoseconds of one repetition. What a repetition is depends on the benchmark. */
		time_per_repetition_ns: Percentiles | null;
		/** Bytes per second, where the benchmark observes bytes per repetition; null otherwise. */
		bytes_per_second: Percentiles | null;
	};
	[more: string]: unknown;
};

/**
 * What a Series' Runs ran on, in the provider's words (the row's `target`): the provider, and for
 * aws the instance type and the Availability Zone ID, each null when the box could not read it.
 * Another provider's target is the provider alone.
 */
export type SeriesTarget = { provider: string; instance_type?: string | null; availability_zone_id?: string | null; [more: string]: unknown };

/** One row of the Series list: one Series, as the site reads it (the API's layout 3; parseSeriesList reads an earlier list into it). */
export type SeriesRow = {
	id: string;
	/** The address of this Series' own file in the API. */
	url: string;
	benchmark: string;
	params: Record<string, string | number | boolean>;
	build: string;
	target: SeriesTarget;
	/** The Service its Runs measured, by name, or null. */
	service: string | null;
	runs: number;
	/**
	 * The Methods that derive it, at least one. Method runs v1 (`runs_v1`) derives every Series
	 * today, but the API's layout 3 lets a Series be derived by requests v1 alone; such a row has
	 * no runs v1 figures, and the site shows none for it.
	 */
	derivations: { runs_v1?: SeriesDerivation; [more: string]: unknown };
	[more: string]: unknown;
};

/**
 * The EC2 instance type a Series ran on: its target's, for aws. Null for another provider, or when
 * the box could not read it: such a Series stands under no machine type.
 */
export function instanceTypeOf(row: Pick<SeriesRow, "target">): string | null {
	return row.target.provider === "aws" ? (row.target.instance_type ?? null) : null;
}

const AWS_AZ_PREFIX_TO_REGION: Readonly<Record<string, string>> = {
	use1: "us-east-1",
	use2: "us-east-2",
	usw1: "us-west-1",
	usw2: "us-west-2",
	euw1: "eu-west-1",
	euw2: "eu-west-2",
	euw3: "eu-west-3",
	euc1: "eu-central-1",
	euc2: "eu-central-2",
	eun1: "eu-north-1",
	eus1: "eu-south-1",
	eus2: "eu-south-2",
	apne1: "ap-northeast-1",
	apne2: "ap-northeast-2",
	apne3: "ap-northeast-3",
	apse1: "ap-southeast-1",
	apse2: "ap-southeast-2",
	apse3: "ap-southeast-3",
	apse4: "ap-southeast-4",
	aps1: "ap-south-1",
	aps2: "ap-south-2",
	ape1: "ap-east-1",
	cac1: "ca-central-1",
	caw1: "ca-west-1",
	sae1: "sa-east-1",
	mes1: "me-south-1",
	mec1: "me-central-1",
	afs1: "af-south-1",
	ilc1: "il-central-1",
};

/** The AWS Region inferred from an Availability Zone ID (e.g. "use2-az3" -> "us-east-2"), or null when unknown. */
export function regionOf(row: Pick<SeriesRow, "target">): string | null {
	if (row.target.provider !== "aws") return null;
	const azId = row.target.availability_zone_id;
	if (typeof azId !== "string") return null;
	const prefix = azId.split("-", 1)[0];
	return prefix ? (AWS_AZ_PREFIX_TO_REGION[prefix] ?? null) : null;
}

export type SeriesList = {
	schema: string;
	/** The address of the table of contents it belongs with, and its own. */
	index: string;
	url: string;
	count: number;
	/** When the newest Run of any Series started; null when there is no Series. */
	newest_run_started_at: string | null;
	series: SeriesRow[];
	/**
	 * True when the list was written before layout 3 and read as layout 3 writes it (fromLayout2):
	 * its rows do not say which Service their Runs measured. PRE-MIGRATION FALLBACK: goes with
	 * fromLayout2.
	 */
	fromLayout2?: true;
	[more: string]: unknown;
};

/** One round of boots, as the table of contents' recent_rounds lists it. */
export type RecentRound = {
	/** When the round's first boot started (UTC, to the nanosecond). */
	started_at: string;
	/** How many boots the round had: one machine each. */
	boots: number;
	/** How many Runs the round's boots made, and how many of those failed. */
	runs: number;
	failed_runs: number;
	[more: string]: unknown;
};

export type WindowLink = { url: string; sha256: string; bytes: number; [more: string]: unknown };

export type ApiIndex = {
	schema: string;
	/** The table of contents' own address: the tree's base followed by "v1/index.json". */
	url: string;
	/** When the newest Run of any Series started; null when there is no Series. */
	newest_run_started_at: string | null;
	series: { url: string; count: number; [more: string]: unknown };
	prices: { newest: { date: string; url: string; [more: string]: unknown }; [more: string]: unknown };
	/** The latest rounds of boots, newest first. A tree from before the API gave them has none. */
	recent_rounds?: { rounds: RecentRound[]; [more: string]: unknown };
	/**
	 * How the API's files are written, a whole number from 1; it increases when LedgerMath changes
	 * that. A table of contents written before the API gave its layout has none.
	 */
	layout?: number;
	/** Links to the four fixed sliding-window catalog files, written since layout 4. */
	windows?: { generated_at: string | null; "1d": WindowLink; "7d": WindowLink; "30d": WindowLink; "365d": WindowLink; [more: string]: unknown };
	/**
	 * Method findings' findings, as the table of contents lists them: how many there are, the
	 * first few (each with its id, kind, severity, Series and summary), and the address of the full
	 * list (v1/findings-v2.json or v1/findings.json). A table of contents written before the API gave findings has none.
	 */
	findings?: { url: string; count: number; unlisted?: number; list?: IndexFinding[]; [more: string]: unknown };
	[more: string]: unknown;
};

/** The kinds of finding supported across findings v1 and v2. */
export const FINDING_KINDS_V1 = ["code_or_kernel_shift", "cloud_drift", "multimodal_levels", "best_value"] as const;
export const FINDING_KINDS = ["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
/** The three severities, as findings.schema.json names them, in the Method's order. */
export const SEVERITIES = ["high", "medium", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A finding as the table of contents' findings.list gives it: what it is of, and its summary. */
export type IndexFinding = { id: string; kind: FindingKind; severity: Severity; started_at?: string; ended_at?: string; series_id: string; url: string; summary: string; [more: string]: unknown };

/**
 * A finding as v1/findings.json or v1/findings-v2.json gives it: an IndexFinding with its Series' identity, and the
 * figures it was read from, which differ by kind; the site reads them
 * where they have the type the schema gives, and shows nothing of one that does not.
 */
export type Finding = IndexFinding & {
	benchmark: string;
	params: Record<string, string | number | boolean>;
	build: string;
	service: string | null;
	target: SeriesTarget;
};

/** v1/findings.json or v1/findings-v2.json, as far as the site reads it. */
export type FindingsFile = {
	schema: string;
	/** The table of contents' address, and this file's own. */
	index: string;
	url: string;
	count: number;
	left_out: number;
	by_severity: Record<Severity, number>;
	by_kind: Partial<Record<FindingKind, number>>;
	findings: Finding[];
	[more: string]: unknown;
};

/** One sliding-window catalog file (v1/windows/<window>.json), as far as the site reads it. */
export type WindowCatalog = {
	schema: string;
	index: string;
	url: string;
	layout: number;
	generated_at: string | null;
	window: WindowName;
	start: string | null;
	end: string | null;
	series_count: number;
	series: Array<{ id: string; url: string; runs: number; counted_runs: number; groups: string[]; derivations: Record<string, unknown>; [more: string]: unknown }>;
	[more: string]: unknown;
};

export type PriceTerm = {
	effectiveDate: string;
	priceDimensions: Record<string, { rateCode: string; description: string; unit: string; pricePerUnit: { USD: string } }>;
};

export type PriceSource = {
	offer_code: string;
	selections: { rule: string; skus: string[] }[];
	products: Record<string, { sku: string; attributes: Record<string, string> }>;
	terms: { OnDemand: Record<string, Record<string, PriceTerm>> };
};

export type PriceFile = {
	schema: string;
	fetched_at: string;
	measured: { region: string; instance_types: string[]; remote_regions?: { region: string; instance_types: string[] }[] };
	sources: PriceSource[];
	[more: string]: unknown;
};

/** A tree, read: where it is, its base address, and the three files the site reads. */
export type Tree = {
	/** The directory, as an absolute path. */
	dir: string;
	/** The API's base address, "https://api.ledgermath.com/": the table of contents' address without "v1/index.json". */
	base: string;
	index: ApiIndex;
	seriesList: SeriesList;
	prices: PriceFile;
	/** The list of findings, when the table of contents links it and the tree holds it; null otherwise. */
	findings?: FindingsFile | null;
	/** Sliding-window catalog files held in the tree, keyed by window name (1d, 7d, 30d, 365d). */
	windows?: Partial<Record<WindowName, WindowCatalog>>;
	/** Each of the three files' place in the directory. */
	paths: { index: string; seriesList: string; prices: string };
	/** The list of findings' place in the directory; null, or absent, when the tree holds none. */
	findingsPath?: string | null;
};

// ---------------------------------------------------------------- checking what a file holds

type Where = { file: string; path: string };

/**
 * A file of the tree that does not hold what the site reads: which file (its address, or its
 * path), and where in it (a field's path, or "" for the whole file), beside the message, which
 * may quote the value refused. A reader that must not print values says the file and the field.
 */
export class TreeError extends Error {
	constructor(
		readonly file: string,
		readonly path: string,
		message: string,
	) {
		super(message);
		this.name = "TreeError";
	}
}

function fail(where: Where, what: string): never {
	throw new TreeError(where.file, where.path, `${where.file}: ${where.path || "the file"} ${what}`);
}

const at = (where: Where, key: string | number): Where => ({
	file: where.file,
	path: typeof key === "number" ? `${where.path}[${key}]` : where.path ? `${where.path}.${key}` : key,
});

function object(value: unknown, where: Where): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) fail(where, "is not an object");
	return value as Record<string, unknown>;
}

function array(value: unknown, where: Where): unknown[] {
	if (!Array.isArray(value)) fail(where, "is not an array");
	return value;
}

function string(value: unknown, where: Where): string {
	if (typeof value !== "string") fail(where, "is not a string");
	return value;
}

function count(value: unknown, where: Where): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail(where, "is not a whole number from 0");
	return value;
}

/** A finite number, or null where the schema allows it ("infinite or undefined"). */
function finiteOrNull(value: unknown, where: Where): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value)) fail(where, "is not a finite number or null");
	return value;
}

function finite(value: unknown, where: Where): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail(where, "is not a finite number");
	return value;
}

function stringOrNull(value: unknown, where: Where): string | null {
	if (value !== null && typeof value !== "string") fail(where, "is not a string or null");
	return value;
}

const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * A UTC moment as the API writes it: the shape, and a moment on the calendar. A month 13, a 30
 * February, an hour 24 or a second 60 has the shape but is no moment (or names another one), so
 * it is refused: what Date.parse makes of the text must say the same second back.
 */
function moment(value: unknown, where: Where): string {
	const text = string(value, where);
	if (!MOMENT.test(text)) fail(where, `is not a UTC moment: ${JSON.stringify(text)}`);
	const ms = Date.parse(text);
	if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== text.slice(0, 19)) fail(where, `is not a moment on the calendar: ${JSON.stringify(text)}`);
	return text;
}

/** A moment, or null where the schema allows it (no Series at all). */
function momentOrNull(value: unknown, where: Where): string | null {
	return value === null ? null : moment(value, where);
}

/** Compares two UTC moments as the API writes them, to the nanosecond: negative when a is earlier. */
export function compareMoments(a: string, b: string): number {
	const [aSecond = "", aFraction = ""] = a.replace(/Z$/, "").split(".");
	const [bSecond = "", bFraction = ""] = b.replace(/Z$/, "").split(".");
	if (aSecond !== bSecond) return aSecond < bSecond ? -1 : 1;
	const width = Math.max(aFraction.length, bFraction.length);
	const x = aFraction.padEnd(width, "0");
	const y = bFraction.padEnd(width, "0");
	return x === y ? 0 : x < y ? -1 : 1;
}

function schema(json: Record<string, unknown>, expected: string, where: Where): string {
	const found = json.schema;
	if (found !== expected) fail(at(where, "schema"), `is ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
	return expected;
}

// ---------------------------------------------------------------- the three files

/** The tree's base address: the table of contents' own address without "v1/index.json". */
export function baseOf(indexUrl: string, file = INDEX_PATH): string {
	if (!/^https:\/\/[^/?#\s]+\//.test(indexUrl) || !indexUrl.endsWith(INDEX_PATH)) {
		fail({ file, path: "url" }, `is ${JSON.stringify(indexUrl)}, not an https:// address ending in ${INDEX_PATH}`);
	}
	return indexUrl.slice(0, -INDEX_PATH.length);
}

/**
 * The place in a tree of the file at URL: URL without the tree's BASE. Refuses an address that
 * is not under the base, or whose path is not a plain path to a JSON file under v1/.
 */
export function treePath(url: string, base: string, where: Where): string {
	if (!url.startsWith(base)) fail(where, `is ${JSON.stringify(url)}, which is not under the tree's base ${base}`);
	const path = url.slice(base.length);
	const parts = path.split("/");
	if (!/^v1\/[A-Za-z0-9._/-]+\.json$/.test(path) || parts.some((part) => part === "" || part === "." || part === "..")) {
		fail(where, `is ${JSON.stringify(url)}, whose path is not a plain path to a JSON file under v1/`);
	}
	return path;
}

/** Checks the table of contents; FILE names it in errors. */
export function parseIndex(json: unknown, file = INDEX_PATH): ApiIndex {
	const where: Where = { file, path: "" };
	const index = object(json, where);
	schema(index, INDEX_SCHEMA, where);
	const url = string(index.url, at(where, "url"));
	baseOf(url, file);
	momentOrNull(index.newest_run_started_at, at(where, "newest_run_started_at"));
	if (index.layout !== undefined && count(index.layout, at(where, "layout")) < 1) fail(at(where, "layout"), "is 0, not a whole number from 1");
	const series = object(index.series, at(where, "series"));
	string(series.url, at(at(where, "series"), "url"));
	count(series.count, at(at(where, "series"), "count"));
	const prices = object(index.prices, at(where, "prices"));
	// The schema lets newest be null only when the API holds no price file at all. The page's
	// columns are the newest price file's machine types, with their prices, so it cannot be built.
	if (prices.newest === null) fail(at(at(where, "prices"), "newest"), "is null: the API holds no price file, and the page's machine types and prices come from the newest one");
	const newest = object(prices.newest, at(at(where, "prices"), "newest"));
	const date = string(newest.date, at(at(at(where, "prices"), "newest"), "date"));
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(at(at(at(where, "prices"), "newest"), "date"), `is not a date: ${JSON.stringify(date)}`);
	string(newest.url, at(at(at(where, "prices"), "newest"), "url"));
	if (index.windows !== undefined) {
		const w = at(where, "windows");
		const windows = object(index.windows, w);
		momentOrNull(windows.generated_at, at(w, "generated_at"));
		for (const name of WINDOW_NAMES) {
			const wn = at(w, name);
			const link = object(windows[name], wn);
			string(link.url, at(wn, "url"));
			string(link.sha256, at(wn, "sha256"));
			count(link.bytes, at(wn, "bytes"));
		}
	}
	if (index.findings !== undefined) {
		const f = at(where, "findings");
		const findings = object(index.findings, f);
		string(findings.url, at(f, "url"));
		count(findings.count, at(f, "count"));
		if (findings.unlisted !== undefined) count(findings.unlisted, at(f, "unlisted"));
		if (findings.list !== undefined) array(findings.list, at(f, "list")).forEach((value, i) => indexFinding(value, at(at(f, "list"), i)));
	}
	if (index.recent_rounds !== undefined) {
		const recent = at(where, "recent_rounds");
		const rounds = array(object(index.recent_rounds, recent).rounds, at(recent, "rounds"));
		rounds.forEach((value, i) => {
			const r = at(at(recent, "rounds"), i);
			const round = object(value, r);
			const startedAt = moment(round.started_at, at(r, "started_at"));
			count(round.boots, at(r, "boots"));
			const runs = count(round.runs, at(r, "runs"));
			const failed = count(round.failed_runs, at(r, "failed_runs"));
			if (failed > runs) fail(at(r, "failed_runs"), `is ${failed}, more than the round's ${runs} Runs`);
			const before = i > 0 ? (rounds[i - 1] as RecentRound).started_at : null;
			if (before !== null && compareMoments(startedAt, before) > 0) fail(at(r, "started_at"), `is later than the round before it: the rounds are not newest first`);
		});
	}
	return index as ApiIndex;
}

function percentiles(value: unknown, where: Where): Percentiles | null {
	if (value === null) return null;
	const p = object(value, where);
	count(p.count, at(where, "count"));
	for (const key of ["p5", "p50", "p95"]) finiteOrNull(p[key], at(where, key));
	return p as Percentiles;
}

/**
 * A row as the API wrote it before layout 3 (ADR-0038), read as layout 3 writes it. Until the
 * API bucket is migrated and the `runs` workflow publishes layout 3, https://api.ledgermath.com
 * serves layout 2, whose rows name the instance type and zone ID (`instance_type`,
 * `availability_zone_id`) where layout 3 gives `target` and `service`, and Method `series` v1
 * (`derivations.series_v1`) where layout 3 gives Method `runs` v1 (`derivations.runs_v1`), the
 * same figures under the Method's new name. Every Run of layout 2 ran on aws, and the row does not
 * say which Service its Runs measured, so service is null here. The site reads no Series' id as a
 * key, so a layout-2 id (keyed without target and service) shows as it is.
 *
 * PRE-MIGRATION FALLBACK: delete this, and its call, once the live table of contents gives
 * layout 3 (`curl -s https://api.ledgermath.com/v1/index.json | jq .layout`), so that the
 * pull request's site check, which builds from the live tree, and the site rebuilt between the
 * merge and the migration, keep working meanwhile.
 */
function fromLayout2(row: Record<string, unknown>, r: Where): Record<string, unknown> {
	const { instance_type: instanceType, availability_zone_id: zone, derivations, ...rest } = row;
	stringOrNull(instanceType, at(r, "instance_type"));
	stringOrNull(zone ?? null, at(r, "availability_zone_id"));
	const { series_v1: series, ...others } = object(derivations, at(r, "derivations"));
	return {
		...rest,
		target: { provider: "aws", instance_type: instanceType, availability_zone_id: zone ?? null },
		service: null,
		derivations: series === undefined ? others : { runs_v1: series, ...others },
	};
}

/**
 * Checks the Series list; FILE names it in errors. It takes everything the list's schema
 * (series-list.schema.json) allows, nulls included, so that no one Series can stop the build:
 * what the page cannot show of a Series it leaves out, and says so (siteData). A row of a list
 * written before layout 3 is read as layout 3 writes it (fromLayout2), so the rows it returns
 * are all of one shape.
 */
export function parseSeriesList(json: unknown, file: string): SeriesList {
	const where: Where = { file, path: "" };
	const list = object(json, where);
	schema(list, SERIES_LIST_SCHEMA, where);
	string(list.index, at(where, "index"));
	string(list.url, at(where, "url"));
	count(list.count, at(where, "count"));
	momentOrNull(list.newest_run_started_at, at(where, "newest_run_started_at"));
	let readAsLayout2 = false;
	const rows = array(list.series, at(where, "series")).map((value, i) => {
		const r = at(at(where, "series"), i);
		const given = object(value, r);
		// A row with no target is of a list written before layout 3: read as layout 3 writes it.
		const old = given.target === undefined && "instance_type" in given;
		if (old) readAsLayout2 = true;
		const row = old ? fromLayout2(given, r) : given;
		for (const key of ["id", "url", "benchmark", "build"]) string(row[key], at(r, key));
		const target = object(row.target, at(r, "target"));
		string(target.provider, at(at(r, "target"), "provider"));
		for (const key of ["instance_type", "availability_zone_id"]) if (key in target) stringOrNull(target[key], at(at(r, "target"), key));
		stringOrNull(row.service, at(r, "service"));
		const params = object(row.params, at(r, "params"));
		for (const [key, param] of Object.entries(params)) {
			if (!["string", "number", "boolean"].includes(typeof param)) fail(at(at(r, "params"), key), "is not a string, a number or a boolean");
		}
		count(row.runs, at(r, "runs"));
		const derivations = object(row.derivations, at(r, "derivations"));
		if (Object.keys(derivations).length === 0) fail(at(r, "derivations"), "names no Method: a Series is derived by at least one");
		// Runs v1's figures, when it derives the Series: a Series of requests v1 alone has none, and shows none.
		if (derivations.runs_v1 === undefined) return row;
		const d = at(at(r, "derivations"), "runs_v1");
		const derivation = object(derivations.runs_v1, d);
		count(derivation.counted_runs, at(d, "counted_runs"));
		count(derivation.failed_runs, at(d, "failed_runs"));
		const p = object(derivation.percentiles, at(d, "percentiles"));
		percentiles(p.time_per_repetition_ns, at(at(d, "percentiles"), "time_per_repetition_ns"));
		percentiles(p.bytes_per_second, at(at(d, "percentiles"), "bytes_per_second"));
		return row;
	});
	if (list.count !== rows.length) fail(at(where, "count"), `is ${list.count}, but the file lists ${rows.length} Series`);
	return { ...list, series: rows, ...(readAsLayout2 ? { fromLayout2: true } : {}) } as SeriesList;
}

/** Checks a price file, as far as the site reads it; FILE names it in errors. */
export function parsePrices(json: unknown, file: string): PriceFile {
	const where: Where = { file, path: "" };
	const prices = object(json, where);
	schema(prices, PRICES_SCHEMA, where);
	moment(prices.fetched_at, at(where, "fetched_at"));
	const measured = object(prices.measured, at(where, "measured"));
	string(measured.region, at(at(where, "measured"), "region"));
	array(measured.instance_types, at(at(where, "measured"), "instance_types")).forEach((type, i) => string(type, at(at(at(where, "measured"), "instance_types"), i)));
	array(prices.sources, at(where, "sources")).forEach((value, i) => {
		const s = at(at(where, "sources"), i);
		const source = object(value, s);
		string(source.offer_code, at(s, "offer_code"));
		array(source.selections, at(s, "selections")).forEach((selection, j) => {
			const w = at(at(s, "selections"), j);
			string(object(selection, w).rule, at(w, "rule"));
			array((selection as Record<string, unknown>).skus, at(w, "skus"));
		});
		object(source.products, at(s, "products"));
		object(object(source.terms, at(s, "terms")).OnDemand, at(at(s, "terms"), "OnDemand"));
	});
	return prices as PriceFile;
}

/** Checks one finding's parts that every finding has (an IndexFinding's); returns it. */
function indexFinding(value: unknown, where: Where): IndexFinding {
	const finding = object(value, where);
	for (const key of ["id", "series_id", "url", "summary"]) string(finding[key], at(where, key));
	const kind = string(finding.kind, at(where, "kind"));
	if (!(FINDING_KINDS as readonly string[]).includes(kind)) fail(at(where, "kind"), `is ${JSON.stringify(kind)}, not one of ${FINDING_KINDS.join(", ")}`);
	const severity = string(finding.severity, at(where, "severity"));
	if (!(SEVERITIES as readonly string[]).includes(severity)) fail(at(where, "severity"), `is ${JSON.stringify(severity)}, not one of ${SEVERITIES.join(", ")}`);
	if (finding.started_at !== undefined) moment(finding.started_at, at(where, "started_at"));
	if (finding.ended_at !== undefined) moment(finding.ended_at, at(where, "ended_at"));
	return finding as IndexFinding;
}

/** One of VALUES, or a TreeError naming them. */
function oneOf<T extends string | number>(value: unknown, values: readonly T[], where: Where): T {
	if (!(values as readonly unknown[]).includes(value)) fail(where, `is ${JSON.stringify(value)}, not one of ${values.join(", ")}`);
	return value as T;
}

/** An array of strings: a finding's run_ids, changed_facts or instance_types. */
function strings(value: unknown, where: Where): string[] {
	return array(value, where).map((item, i) => string(item, at(where, i)));
}

/** A finding's group of counted Runs, before or after a shift (findings.schema.json's finding_group). */
function findingGroup(value: unknown, where: Where): void {
	const group = object(value, where);
	string(group.group, at(where, "group"));
	count(group.runs, at(where, "runs"));
	for (const key of ["median_ns", "mad_ns"]) finite(group[key], at(where, key));
}

/** One side of a best_value finding, its leader or runner-up (findings.schema.json's finding_value_side). */
function valueSide(value: unknown, where: Where): void {
	const side = object(value, where);
	for (const key of ["series_id", "instance_type", "formula"]) string(side[key], at(where, key));
	for (const key of ["availability_zone_id", "group_id"]) stringOrNull(side[key], at(where, key));
	finite(side.value, at(where, "value"));
	for (const key of ["series_run_count", "group_run_count"]) count(side[key], at(where, key));
	array(side.citations, at(where, "citations")).forEach((value, i) => {
		const w = at(at(where, "citations"), i);
		const citation = object(value, w);
		for (const key of ["price_file", "sku", "rate_code", "unit", "rule"]) string(citation[key], at(w, key));
		finite(citation.price_usd, at(w, "price_usd"));
	});
}

/**
 * Checks the fields FINDING's kind requires, each of the type findings.schema.json gives it (the
 * `then` of its kind): a card shows these figures, so a finding without one is refused rather than
 * shown in part.
 */
function kindFields(finding: Record<string, unknown>, where: Where): void {
	const w = (key: string) => at(where, key);
	switch (finding.kind as FindingKind) {
		case "code_or_kernel_shift":
			oneOf(finding.cause, ["binary", "kernel", "binary_and_kernel"], w("cause"));
			oneOf(finding.direction, ["faster", "slower"], w("direction"));
			finite(finding.pct_change, w("pct_change"));
			findingGroup(finding.before, w("before"));
			findingGroup(finding.after, w("after"));
			strings(finding.changed_facts, w("changed_facts"));
			break;
		case "cloud_step": {
			string(finding.group, w("group"));
			oneOf(finding.direction, ["faster", "slower"], w("direction"));
			for (const key of ["pct_change", "variance_explained"]) finite(finding[key], w(key));
			for (const side of ["before", "after"] as const) {
				const sw = w(side);
				const seg = object(finding[side], sw);
				count(seg.runs, at(sw, "runs"));
				for (const key of ["median_ns", "mad_ns"]) finite(seg[key], at(sw, key));
				for (const key of ["first_run", "last_run"]) string(seg[key], at(sw, key));
				for (const key of ["first_run_started_at", "newest_run_started_at"]) moment(seg[key], at(sw, key));
			}
			break;
		}
		case "cloud_drift": {
			string(finding.group, w("group"));
			oneOf(finding.window, ["tail", "newest_run"], w("window"));
			oneOf(finding.direction, ["faster", "slower"], w("direction"));
			for (const key of ["pct_change", "z_score", "robust_z_score"]) finite(finding[key], w(key));
			const recent = object(finding.recent, w("recent"));
			count(recent.runs, at(w("recent"), "runs"));
			finite(recent.median_ns, at(w("recent"), "median_ns"));
			strings(recent.run_ids, at(w("recent"), "run_ids"));
			const baseline = object(finding.baseline, w("baseline"));
			count(baseline.runs, at(w("baseline"), "runs"));
			for (const key of ["median_ns", "mad_ns", "stddev_ns"]) finite(baseline[key], at(w("baseline"), key));
			for (const key of ["first_run", "last_run"]) string(baseline[key], at(w("baseline"), key));
			break;
		}
		case "transient_spike": {
			string(finding.group, w("group"));
			oneOf(finding.direction, ["faster", "slower"], w("direction"));
			for (const key of ["pct_change", "z_score", "robust_z_score"]) finite(finding[key], w(key));
			const spike = object(finding.spike, w("spike"));
			count(spike.runs, at(w("spike"), "runs"));
			finite(spike.median_ns, at(w("spike"), "median_ns"));
			strings(spike.run_ids, at(w("spike"), "run_ids"));
			const baseline = object(finding.baseline, w("baseline"));
			count(baseline.runs, at(w("baseline"), "runs"));
			for (const key of ["median_ns", "mad_ns", "stddev_ns"]) finite(baseline[key], at(w("baseline"), key));
			break;
		}
		case "multimodal_levels":
			string(finding.group, w("group"));
			count(finding.runs, w("runs"));
			oneOf(finding.k, [2, 3], w("k"));
			array(finding.levels, w("levels")).forEach((value, i) => {
				const l = at(w("levels"), i);
				const level = object(value, l);
				for (const key of ["median_ns", "min_ns", "max_ns", "share", "mad_ns"]) finite(level[key], at(l, key));
				count(level.runs, at(l, "runs"));
				strings(level.run_ids, at(l, "run_ids"));
			});
			for (const key of ["variance_explained", "variance_explained_two"]) finite(finding[key], w(key));
			if (typeof finding.interleaved !== "boolean") fail(w("interleaved"), "is not true or false");
			break;
		case "best_value":
			oneOf(finding.metric, ["usd_per_gb_s", "usd_per_10k_iops", "compute_usd_per_1m_ops"], w("metric"));
			string(finding.unit, w("unit"));
			valueSide(finding.leader, w("leader"));
			valueSide(finding.runner_up, w("runner_up"));
			finite(finding.advantage, w("advantage"));
			count(finding.candidates, w("candidates"));
			strings(finding.instance_types, w("instance_types"));
			break;
	}
}

/**
 * Checks the list of findings, v1/findings.json, as far as the site reads it; FILE names it in
 * errors. Each finding must have every field findings.schema.json requires of its kind, of the
 * type it gives (kindFields): a malformed finding fails the read, never a card shown in part.
 */
export function parseFindings(json: unknown, file: string): FindingsFile {
	const where: Where = { file, path: "" };
	const list = object(json, where);
	const foundSchema = list.schema;
	if (foundSchema !== FINDINGS_SCHEMA && foundSchema !== FINDINGS_V2_SCHEMA) {
		fail(at(where, "schema"), `is ${JSON.stringify(foundSchema)}, not ${JSON.stringify(FINDINGS_SCHEMA)} or ${JSON.stringify(FINDINGS_V2_SCHEMA)}`);
	}
	const isV2 = foundSchema === FINDINGS_V2_SCHEMA;
	string(list.index, at(where, "index"));
	string(list.url, at(where, "url"));
	const total = count(list.count, at(where, "count"));
	count(list.left_out, at(where, "left_out"));
	const bySeverity = object(list.by_severity, at(where, "by_severity"));
	for (const key of SEVERITIES) count(bySeverity[key], at(at(where, "by_severity"), key));
	const byKind = object(list.by_kind, at(where, "by_kind"));
	const expectedKinds = isV2 ? FINDING_KINDS : FINDING_KINDS_V1;
	for (const key of expectedKinds) count(byKind[key], at(at(where, "by_kind"), key));
	const findings = array(list.findings, at(where, "findings")).map((value, i) => {
		const r = at(at(where, "findings"), i);
		const finding = indexFinding(value, r) as Record<string, unknown>;
		if (isV2) {
			moment(finding.started_at, at(r, "started_at"));
			moment(finding.ended_at, at(r, "ended_at"));
		} else if (!(FINDING_KINDS_V1 as readonly string[]).includes(String(finding.kind))) {
			fail(at(r, "kind"), `is ${JSON.stringify(finding.kind)}, not one of ${FINDING_KINDS_V1.join(", ")}`);
		}
		for (const key of ["benchmark", "build"]) string(finding[key], at(r, key));
		stringOrNull(finding.service, at(r, "service"));
		const params = object(finding.params, at(r, "params"));
		for (const [key, param] of Object.entries(params)) {
			if (!["string", "number", "boolean"].includes(typeof param)) fail(at(at(r, "params"), key), "is not a string, a number or a boolean");
		}
		const target = object(finding.target, at(r, "target"));
		string(target.provider, at(at(r, "target"), "provider"));
		for (const key of ["instance_type", "availability_zone_id"]) if (key in target) stringOrNull(target[key], at(at(r, "target"), key));
		kindFields(finding, r);
		return finding as Finding;
	});
	if (findings.length !== total) fail(at(where, "count"), `is ${total}, but the file lists ${findings.length} findings`);
	const sum = (counts: Record<string, unknown>) => Object.values(counts).reduce<number>((a, b) => a + (b as number), 0);
	if (sum(bySeverity) !== total) fail(at(where, "by_severity"), `adds up to ${sum(bySeverity)}, not the ${total} findings listed`);
	if (sum(byKind) !== total) fail(at(where, "by_kind"), `adds up to ${sum(byKind)}, not the ${total} findings listed`);
	return list as FindingsFile;
}

/** Checks one sliding-window catalog file (v1/windows/<window>.json). */
export function parseWindow(json: unknown, file: string): WindowCatalog {
	const where: Where = { file, path: "" };
	const doc = object(json, where);
	schema(doc, WINDOW_SCHEMA, where);
	string(doc.index, at(where, "index"));
	string(doc.url, at(where, "url"));
	if (count(doc.layout, at(where, "layout")) < 1) fail(at(where, "layout"), "is 0, not a whole number from 1");
	momentOrNull(doc.generated_at, at(where, "generated_at"));
	oneOf(doc.window, WINDOW_NAMES, at(where, "window"));
	momentOrNull(doc.start, at(where, "start"));
	momentOrNull(doc.end, at(where, "end"));
	const total = count(doc.series_count, at(where, "series_count"));
	const rows = array(doc.series, at(where, "series")).map((value, i) => {
		const r = at(at(where, "series"), i);
		const row = object(value, r);
		for (const key of ["id", "url"]) string(row[key], at(r, key));
		count(row.runs, at(r, "runs"));
		count(row.counted_runs, at(r, "counted_runs"));
		strings(row.groups, at(r, "groups"));
		object(row.derivations, at(r, "derivations"));
		return row;
	});
	if (rows.length !== total) fail(at(where, "series_count"), `is ${total}, but the file lists ${rows.length} Series`);
	return doc as WindowCatalog;
}

/** The sliding-window catalog files linked by INDEX (empty when index.windows is absent). */
export function windowFiles(index: ApiIndex, file = INDEX_PATH): Array<{ kind: "window"; window: WindowName; url: string; path: string; sha256: string; bytes: number }> {
	if (index.windows === undefined) return [];
	const base = baseOf(index.url, file);
	return WINDOW_NAMES.map((window) => {
		const link = index.windows![window];
		return {
			kind: "window" as const,
			window,
			url: link.url,
			path: treePath(link.url, base, { file, path: `windows.${window}.url` }),
			sha256: link.sha256,
			bytes: link.bytes,
		};
	});
}

/** Where a sliding-window catalog disagrees with INDEX about which publication of the API it is. */
export function windowMismatches(index: ApiIndex, catalog: WindowCatalog): string[] {
	const found: string[] = [];
	const differ = (what: string, a: unknown, b: unknown) => {
		if (a !== b) found.push(`${what}: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
	};
	const link = index.windows?.[catalog.window];
	differ(`the table of contents' address, as itself and as window ${catalog.window} gives it`, index.url, catalog.index);
	differ(`window ${catalog.window}'s address, as the table of contents and the file itself give it`, link?.url, catalog.url);
	differ(`window ${catalog.window}'s generated_at, as the table of contents and the file itself give it`, index.windows?.generated_at, catalog.generated_at);
	differ(`the count of Series, in the table of contents and in window ${catalog.window}`, index.series.count, catalog.series_count);
	return found;
}

/**
 * The list of findings' address and place in the tree, as INDEX gives it (findings.url), or null
 * when the table of contents links none (written before the API gave findings). Used by readTree
 * and by scripts/fetch-tree.ts, as treeFiles is.
 */
export function findingsFile(index: ApiIndex, file = INDEX_PATH): { kind: "findings"; url: string; path: string } | null {
	if (index.findings === undefined) return null;
	const base = baseOf(index.url, file);
	return { kind: "findings", url: index.findings.url, path: treePath(index.findings.url, base, { file, path: "findings.url" }) };
}

/**
 * Where the list of findings disagrees with the table of contents about which publication of the
 * API it is: empty when they are of one. The list names the table of contents' address (`index`)
 * and its own as the table of contents gives it (`findings.url`), and the findings it lists and
 * leaves out are as many as the table of contents counts (`findings.count`). And every finding the
 * table of contents lists (`findings.list`, up to 50) is the list's own: the same id, kind,
 * severity, Series, address and summary, word for word, in the same rank order.
 *
 * Both lists are the Method's findings in its rank order, each leaving out those too long for it
 * (data API, scripts/lib/api.ts: findingsFeed and findingsDocument); the list of findings also
 * those past its size budget. So: a finding the table of contents lists that the list does not is
 * one the list leaves out (left_out is then above 0); those it lists come in the list's order; and
 * a finding the list ranks among them that the table of contents passes over is one too long for
 * the table of contents, longer as its entry than every one it lists. A list of findings from
 * another publication, the same count of findings or not, fails one of these.
 */
export function findingsMismatches(index: ApiIndex, findings: FindingsFile): string[] {
	const found: string[] = [];
	const differ = (what: string, a: unknown, b: unknown) => {
		if (a !== b) found.push(`${what}: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
	};
	differ("the table of contents' address, as itself and as the list of findings gives it", index.url, findings.index);
	differ("the list of findings' address, as the table of contents and the list itself give it", index.findings?.url, findings.url);
	differ("the count of findings, in the table of contents and in the list of findings (listed and left out)", index.findings?.count, findings.count + findings.left_out);
	// A moment of its publication, should the list of findings ever give one (v1 only gains fields).
	if (findings.newest_run_started_at !== undefined) differ("the newest Run's start, in the table of contents and in the list of findings", index.newest_run_started_at, findings.newest_run_started_at);
	const listed = index.findings?.list ?? [];
	if (listed.length === 0) return found;
	// Each finding the table of contents lists, against the list's own.
	const rank = new Map(findings.findings.map((f, i) => [f.id, i]));
	const positions: number[] = [];
	let absent = 0;
	for (const [i, brief] of listed.entries()) {
		const pos = rank.get(brief.id);
		if (pos === undefined) {
			absent += 1;
			continue;
		}
		positions.push(pos);
		const full = findings.findings[pos]!;
		for (const key of ["kind", "severity", "series_id", "url", "summary"] as const) {
			differ(`finding ${brief.id}'s ${key}, as the table of contents lists it (findings.list[${i}]) and as the list of findings gives it (findings[${pos}])`, brief[key], full[key]);
		}
	}
	if (absent > findings.left_out) found.push(`the table of contents lists ${absent} findings the list of findings does not, which leaves out ${findings.left_out}`);
	// In the same rank order.
	if (positions.some((p, i) => i > 0 && p <= positions[i - 1]!)) {
		const ids = (ps: number[]) => ps.map((p) => findings.findings[p]!.id).join(", ");
		found.push(`the rank order of the findings the table of contents lists: ${listed.filter((b) => rank.has(b.id)).map((b) => b.id).join(", ")} and, in the list of findings, ${ids([...positions].sort((a, b) => a - b))}`);
	} else if (positions.length > 0) {
		// Every finding the list ranks among them is listed, or too long for the table of contents.
		const encoder = new TextEncoder();
		const size = (f: IndexFinding) =>
			encoder.encode(
				JSON.stringify({
					id: f.id,
					kind: f.kind,
					severity: f.severity,
					...(f.started_at !== undefined ? { started_at: f.started_at } : {}),
					...(f.ended_at !== undefined ? { ended_at: f.ended_at } : {}),
					series_id: f.series_id,
					url: f.url,
					summary: f.summary,
				}),
			).length;
		const longest = Math.max(...listed.map(size));
		const named = new Set(listed.map((b) => b.id));
		for (let p = 0; p < positions[positions.length - 1]!; p++) {
			const f = findings.findings[p]!;
			if (!named.has(f.id) && size(f) <= longest) found.push(`finding ${f.id}, ranked ${p + 1} in the list of findings, is not in the table of contents' list, though no longer than what it lists`);
		}
	}
	return found;
}

/**
 * The files the site reads after the table of contents, each with its address and its place in
 * the tree, as INDEX gives them: the Series list, then the newest price file. Used by readTree
 * and by scripts/fetch-tree.ts, so the two agree on what a tree for the site holds.
 */
export function treeFiles(index: ApiIndex, file = INDEX_PATH): { kind: "seriesList" | "prices"; url: string; path: string }[] {
	const base = baseOf(index.url, file);
	return [
		{ kind: "seriesList", url: index.series.url, path: treePath(index.series.url, base, { file, path: "series.url" }) },
		{ kind: "prices", url: index.prices.newest.url, path: treePath(index.prices.newest.url, base, { file, path: "prices.newest.url" }) },
	];
}

/**
 * Where the three files of a tree disagree about which publication of the API they are: empty
 * when they are of one. A tree is published whole every six hours, but a reader can still get
 * its files from two publications, when a fetch overlaps an upload or a cache holds one file
 * from before the other changed; then the page would show one publication's figures under the
 * other's date. What the files give that ties them together:
 *
 *  - the Series list names the table of contents' address (`index`), and its own address and
 *    count as the table of contents gives them (`series.url`, `series.count`);
 *  - both say when the newest Run of any Series started (`newest_run_started_at`);
 *  - the newest price file was fetched on the date the table of contents gives it
 *    (`prices.newest.date` is "the UTC date the prices were fetched", and the Runs repository's
 *    own price check holds every price file to it);
 *  - the Series list's rows are written in the table of contents' layout: layout 3's rows give
 *    a target, earlier layouts' do not (fromLayout2). The layout changed without a new Run, so
 *    at the cutover a layout-3 table of contents and a cached layout-2 list (or the other way
 *    round) agree on everything above, and the page would cite Series IDs the API has retired.
 *    A table of contents with no layout was written before the API gave one, so before layout
 *    3. A list of no rows shows no layout, and is not held to one.
 */
export function publicationMismatches(index: ApiIndex, seriesList: SeriesList, prices: PriceFile): string[] {
	const found: string[] = [];
	const differ = (what: string, a: unknown, b: unknown) => {
		if (a !== b) found.push(`${what}: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
	};
	differ("the table of contents' address, as itself and as the Series list gives it", index.url, seriesList.index);
	differ("the Series list's address, as the table of contents and the list itself give it", index.series.url, seriesList.url);
	differ("the count of Series, in the table of contents and in the Series list", index.series.count, seriesList.count);
	differ("the newest Run's start, in the table of contents and in the Series list", index.newest_run_started_at, seriesList.newest_run_started_at);
	differ("the newest price file's date, in the table of contents and as the file's fetch time gives it", index.prices.newest.date, prices.fetched_at.slice(0, 10));
	// PRE-MIGRATION FALLBACK: goes with fromLayout2, once no list before layout 3 can be read.
	if (seriesList.series.length > 0) {
		const indexLayout = index.layout === undefined ? "none (before layout 3)" : String(index.layout);
		const listLayout = seriesList.fromLayout2 ? "before layout 3" : "layout 3";
		if ((index.layout ?? 0) >= 3 === Boolean(seriesList.fromLayout2)) {
			found.push(`the layout, in the table of contents and as the Series list's rows are written: ${indexLayout} and ${listLayout}`);
		}
	}
	return found;
}

/** The files of a tree are of two publications of the API (publicationMismatches). */
export class TwoPublications extends Error {
	readonly mismatches: string[];
	/** LEAD says what was of two publications; the mismatches follow it. */
	constructor(lead: string, mismatches: string[]) {
		super(`${lead}: ${mismatches.join("; ")}`);
		this.name = "TwoPublications";
		this.mismatches = mismatches;
	}
}

function readJson(dir: string, path: string): unknown {
	const file = join(dir, path);
	if (!existsSync(file)) throw new Error(`${path} is missing from the tree at ${dir}`);
	const text = readFileSync(file, "utf8");
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`${path} in the tree at ${dir} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Reads and checks the tree in DIR; throws, saying what is wrong, when it is not one the site can be built from. */
export function readTree(dir: string): Tree {
	const root = resolve(dir);
	if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`${dir} is not a directory`);
	const index = parseIndex(readJson(root, INDEX_PATH));
	const [seriesFile, pricesFile] = treeFiles(index);
	const seriesList = parseSeriesList(readJson(root, seriesFile!.path), seriesFile!.path);
	const prices = parsePrices(readJson(root, pricesFile!.path), pricesFile!.path);
	// The list of findings, when the table of contents links it and the tree holds it.
	const linked = findingsFile(index);
	const findingsPath = linked && existsSync(join(root, linked.path)) ? linked.path : null;
	const findings = findingsPath ? parseFindings(readJson(root, findingsPath), findingsPath) : null;
	// Sliding-window catalogs, when the table of contents links them and the tree holds them.
	const windows: Partial<Record<WindowName, WindowCatalog>> = {};
	const winMismatches: string[] = [];
	for (const wFile of windowFiles(index)) {
		const fullPath = join(root, wFile.path);
		if (!existsSync(fullPath)) continue;
		const rawBytes = readFileSync(fullPath);
		const actualSha = createHash("sha256").update(rawBytes).digest("hex");
		const expected = index.windows?.[wFile.window];
		if (expected && actualSha !== expected.sha256) {
			winMismatches.push(`${wFile.path} digest: ${actualSha} (index expects ${expected.sha256})`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBytes.toString("utf8"));
		} catch (error) {
			throw new Error(`${wFile.path} in the tree at ${dir} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
		}
		const catalog = parseWindow(parsed, wFile.path);
		windows[wFile.window] = catalog;
		winMismatches.push(...windowMismatches(index, catalog));
	}
	const mismatches = [...publicationMismatches(index, seriesList, prices), ...(findings ? findingsMismatches(index, findings) : []), ...winMismatches];
	if (mismatches.length > 0) {
		throw new TwoPublications(`the tree at ${dir} holds files of two publications of the API, and the site is never built from such a tree (fetch a new one)`, mismatches);
	}
	return {
		dir: root,
		base: baseOf(index.url),
		index,
		seriesList,
		prices,
		findings,
		...(Object.keys(windows).length > 0 ? { windows } : {}),
		paths: { index: INDEX_PATH, seriesList: seriesFile!.path, prices: pricesFile!.path },
		findingsPath,
	};
}
