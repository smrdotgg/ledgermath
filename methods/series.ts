/**
 * The Series: LedgerMath's own contract beside the Run (run.ts), shared by
 * every Method and by the data API (ADR-0038). Not a Method: no version of
 * any Method redefines it.
 *
 * A Series is the Runs that share a key: benchmark, params, build, target and
 * service, each read from the Run file alone (seriesKey()). Nothing is
 * fetched to know a Run's Series, no blob, no dump, and nothing is ever
 * written into a Run file for it: a Series is a query over Runs (ADR-0029,
 * rules 1 and 2), and the Runs recorded before this module existed fall into
 * Series by it exactly as later ones do.
 *
 * - target is what the Run ran on, in the provider's own words (ADR-0013):
 *   `provider`, the provider's name, and, for a provider TARGET_FIELDS
 *   names, the fields of the Run's `provider` it lists, each null when the
 *   box could not read it. For aws, the instance type and the Availability
 *   Zone ID (ADR-0014). For any other provider (`unknown`, written when the
 *   box could not read its instance ID, or one LedgerMath does not read
 *   yet), `provider` alone: no field of one provider stands in another's
 *   key, null or not (ADR-0015).
 * - service is the name of the Service the Run measured, or null. Its inputs
 *   are not in the key: an endpoint (or any other input) changes when a
 *   Service is set up anew, in a new account or with a new database, and the
 *   Runs that measured the one Service stay one Series.
 *
 * What a Series' Runs make of it, which Runs count, what splits it into
 * groups and every number, is each Method's own, and versioned with it.
 * readRuns() is here too: which Run files can be read at all is decided
 * before any Method runs, the same for every one.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";

import { canonicalJson, compareText, type ParamValue, type Run, type RunFile, schemaErrors, schemaValidators } from "./run";

/** What a Run ran on: the provider's name and, for a provider TARGET_FIELDS names, the fields it lists. */
export interface SeriesTarget {
	provider: string;
	[field: string]: string | null;
}

/** The Runs that share these make one Series. */
export interface SeriesKey {
	benchmark: string;
	params: Record<string, ParamValue>;
	build: string;
	target: SeriesTarget;
	service: string | null;
}

/** A Series as the Methods and the data API name it: its id, then its key. */
export interface SeriesIdentity extends SeriesKey {
	id: string;
}

/**
 * For each provider whose Runs say what they ran on, the fields of the Run's
 * `provider` that make its target, in the order a list of Series sorts them.
 * A provider not named here is a target of its name alone.
 */
export const TARGET_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	aws: Object.freeze(["instance_type", "availability_zone_id"]),
});

/** The fields of the Run's `provider` a provider's target takes: none for a provider TARGET_FIELDS does not name. */
export function targetFields(provider: string): readonly string[] {
	return Object.hasOwn(TARGET_FIELDS, provider) ? (TARGET_FIELDS[provider] as readonly string[]) : [];
}

/** A Run's target: its provider's name, and the fields targetFields() names, each the Run's value or null. */
export function seriesTarget(provider: Run["provider"]): SeriesTarget {
	const target: SeriesTarget = { provider: provider.name };
	for (const field of targetFields(provider.name)) target[field] = Object.hasOwn(provider, field) ? (provider[field] ?? null) : null;
	return target;
}

/** A Run's Series key, from the Run file alone. */
export function seriesKey(run: Run): SeriesKey {
	return {
		benchmark: run.benchmark,
		params: run.params,
		build: run.binary.build,
		target: seriesTarget(run.provider),
		service: run.service?.name ?? null,
	};
}

/** The same text for every Run of one Series, whatever order its params were written in. */
export function seriesKeyText(key: SeriesKey): string {
	return canonicalJson({ benchmark: key.benchmark, params: key.params, build: key.build, target: key.target, service: key.service });
}

/** A Series' id: the first 12 lower-case hex digits of the SHA-256 of the UTF-8 bytes of its key's text. */
export function seriesId(key: SeriesKey): string {
	return createHash("sha256").update(seriesKeyText(key)).digest("hex").slice(0, 12);
}

/** A Series' identity: its id and its key, in the order every file writes them. */
export function seriesIdentity(key: SeriesKey): SeriesIdentity {
	return { id: seriesId(key), benchmark: key.benchmark, params: key.params, build: key.build, target: key.target, service: key.service };
}

/**
 * The order Series are listed in, by every Method and the data API:
 * benchmark; the target's provider, then its fields in TARGET_FIELDS' order
 * (for aws, instance type, then zone ID), then the whole target; service;
 * params; build; id. A null sorts first, as the empty text.
 */
export function compareSeries(a: SeriesIdentity, b: SeriesIdentity): number {
	const x = seriesOrderKey(a);
	const y = seriesOrderKey(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const order = compareText(x[i] ?? "", y[i] ?? "");
		if (order !== 0) return order;
	}
	return 0;
}

function seriesOrderKey(series: SeriesIdentity): string[] {
	const { target } = series;
	return [
		series.benchmark,
		target.provider,
		...targetFields(target.provider).map((field) => target[field] ?? ""),
		canonicalJson(target),
		series.service ?? "",
		canonicalJson(series.params),
		series.build,
		series.id,
	];
}

/** A Run file cited by a Derivation or listed as unreadable: its id, its path, and the sha256 of its bytes. */
export interface CitedRun {
	id: string;
	/** From the root of the Runs repository: runs/<yyyy>/<mm>/<dd>/<id>.json. */
	path: string;
	/** The sha256 of the Run file's bytes, in hex. */
	sha256: string;
}

/** A Run file that does not validate against the Run schema: in no Series, with why. */
export type UnreadableRun = CitedRun & { reason: string };

/** A Run file that validates, and its Run. */
export interface ReadRun {
	file: RunFile;
	run: Run;
}

/**
 * The Run files that validate against the Run schema (schemas/run.schema.json),
 * and those that do not, sorted by path, each with the validator's errors.
 * Only a Run that validates has a Series; the rest are in none, whatever
 * Method reads them.
 */
export function readRuns(files: readonly RunFile[]): { runs: ReadRun[]; unreadable: UnreadableRun[] } {
	const validate = schemaValidators().run;
	const runs: ReadRun[] = [];
	const unreadable: UnreadableRun[] = [];
	for (const file of files) {
		if (validate(file.record)) runs.push({ file, run: file.record });
		else unreadable.push({ id: basename(file.path, ".json"), path: file.path, sha256: file.sha256, reason: schemaErrors(validate) });
	}
	unreadable.sort((a, b) => compareText(a.path, b.path));
	return { runs, unreadable };
}

/** The Runs read, by Series: each Series' key text, its key, and its Runs in the order given. */
export function partition<R extends ReadRun>(runs: readonly R[]): Map<string, { key: SeriesKey; runs: R[] }> {
	const series = new Map<string, { key: SeriesKey; runs: R[] }>();
	for (const read of runs) {
		const key = seriesKey(read.run);
		const text = seriesKeyText(key);
		const found = series.get(text);
		if (found === undefined) series.set(text, { key, runs: [read] });
		else found.runs.push(read);
	}
	return series;
}

/** One field of the Series key, in LedgerMath's words. */
export interface SeriesKeyField {
	field: keyof SeriesKey;
	what: string;
}

/**
 * What a Series is, in LedgerMath's words, as the data API publishes them
 * (v1/index.json and v1/series.json, under definition): what a Series is,
 * each field of its key, and how its id is made. Words a reader of the API
 * alone can follow: no file, document or function is named.
 */
export const SERIES_DEFINITION: { about: string; key: readonly SeriesKeyField[]; id: string } = {
	about:
		"A Series is the Runs that share a key: benchmark, params, build, target and service, each read from the Run file alone. " +
		"It is LedgerMath's own definition, the same for every Method: no version of a Method redefines it. Nothing is written into a Run for it, " +
		"so every Run ever recorded falls into a Series by the same rule. Only a Run file that validates against the Run schema has a Series. " +
		"What a Series' Runs make of it (which Runs count, what splits it into groups, every number) is each Method's own, and versioned with it.",
	key: [
		{ field: "benchmark", what: "The benchmark's name, as the Run gives it (benchmark)." },
		{ field: "params", what: "The parameter set, as the Run was given it (params): every parameter by name, whatever order the Run wrote them in." },
		{ field: "build", what: "The named build of the benchmark (binary.build), such as static or dynamic." },
		{
			field: "target",
			what:
				"What the Run ran on, in the provider's own words: provider, the provider's name (provider.name); for aws, instance_type and availability_zone_id too, " +
				"each the Run's value, or null when the box could not read it. For any other provider, unknown included (a box that could not read its instance ID), " +
				"provider alone: no field of one provider is in another's key.",
		},
		{
			field: "service",
			what:
				"The name of the Service the Run measured (service.name), or null when it measured none. The Service's inputs are not in the key: " +
				"an input such as an endpoint changes when the Service is set up anew, and the Runs that measured that one Service stay one Series.",
		},
	],
	id:
		"12 lower-case hex digits: the first of the SHA-256 of the UTF-8 bytes of the key as canonical JSON, an object of those five members, " +
		"every object's members sorted by name in byte order, with no white space.",
};
