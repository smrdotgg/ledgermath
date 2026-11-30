/**
 * The data API, version 1: a tree of small static JSON files cut from the
 * Derivations of Method runs v1 and Method requests v1, the price files and
 * the boot summaries, laid out as it is served from the API's host (ADR-0030):
 *
 *     v1/index.json                    the table of contents, what a Series is, and the newest rounds of boots
 *     v1/series.json                   one row per Series, what a Series is, the Run files read, and each Method's own words
 *     v1/benchmarks/<benchmark>.json   one benchmark's rows of the list, byte for byte in files of one update
 *     v1/series/<id>.json              one Series: each Method's summary, the newest Runs' points, its months
 *     v1/series/<id>/<yyyy-mm>.json    one month of a Series: every point of its Runs that started that month
 *     v1/prices/<yyyy-mm-dd>.json      that day's price file, byte for byte
 *     v1/schemas/<name>.schema.json    the schema of each kind of file, and of one line of a Run's stdout (events)
 *
 * A Series is LedgerMath's own (methods/series.ts, ADR-0038), not a
 * Method's: the tree holds every Series any Method derives, each under its
 * id and key (benchmark, params, build, target, service), and under
 * derivations each Method that derives it, keyed <method name>_v<version>;
 * the build refuses Methods that disagree on a Series' key or Runs, or a
 * Series whose id is not its key's (seriesId()).
 *
 * It is a re-cut, not a Method: every number is the Derivations' own, written
 * as they hold it, and nothing is computed but counts of points (and of the
 * boots they name), the times of a Series' (and a month's, and a group's)
 * oldest and newest Run, each benchmark's counts of Series and Runs and its
 * newest Run, each month file's sha256 and size, and the counts of the newest
 * rounds of boots, from the boot summaries and the points (recentRounds()).
 * Every address a reader needs is written in the files, under one base
 * address, but for three templates the table of contents gives (a blob's, a
 * Series file's for a reader holding its id, a benchmark's list's for one
 * holding its name); the evidence (Run files, boot
 * summaries, blobs) is linked under the same base, never copied.
 *
 * What grows with a Series' Runs is in its month files, never in its Series
 * file: each Method's points and the entries of a pair of consecutive Runs
 * (runs v1's differed), filed under the month of the later Run. The Series
 * file holds the rest: each Method's summary, its fixed words, the points of
 * its newest NEWEST_RUNS Runs (again) and the list of its months, each with
 * its month file's sha256 and size. The lists of Run ids behind a percentile
 * and in a group are left out: each is the points of the month files that the
 * Method's rule picks, and the build refuses Derivations where it is not
 * (recoverable()).
 *
 * The same inputs give the same bytes, file for file, whatever order the
 * Series, price files or boot summaries come in, and whatever order the
 * members of their objects come in (apiJson), and no clock is read: a file's
 * bytes are writerForm() of its own value. For a given LAYOUT, a month file's
 * bytes change only for the four causes MONTH_CONTRACT names: a Run of its
 * month added, a missing boot summary arriving, a Run arriving late (before a
 * Run of its Series already in the files) in its month or an earlier one, a
 * Method first applying to its Series. requests v1's group_through is written
 * as it stood through each Run, as group_through_as_of_run (asOfRun()), so
 * that a Run that splits a Series is none of them. scripts/check-api.ts
 * --previous holds a tree to that against the tree before it.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import type { DerivationsFile as RequestsFile, SeriesDerivation as RequestsDerivation, Point as RequestsPoint, Stats } from "../../methods/requests/v1/output";
import { BENCHMARK_NAME, BENCHMARK_NAME_CHARACTERS } from "../../infra/runs/api-bucket";
import { isServedKey } from "../../infra/runs/public-blobs";
import { canonicalJson, compareText } from "../../methods/run";
import type { DerivationsFile as RunsFile, SeriesDerivation as RunsDerivation, Point as RunsPoint, Stat } from "../../methods/runs/v1/output";
import { type CitedRun, compareSeries, SERIES_DEFINITION, type SeriesIdentity, seriesId, type UnreadableRun } from "../../methods/series";
import { API_SCHEMAS } from "./api-schemas";
import { PRICE_FILE_PATH } from "./prices";
import { parseStrictJson } from "./strict-json";

const ROOT = resolve(import.meta.dir, "..", "..");

export const DEFAULT_BASE = "https://api.ledgermath.com";
/** Where the API is described in words: the documentation's reference to it, on the site (ADR-0037). */
export const DEFAULT_DOCS = "https://ledgermath.com/docs/api/";

/**
 * How many of a Series' newest Runs have their points in its Series file as
 * well as in their month's file, so its latest figures take one request: three
 * days at four Runs a day. Each Series file names it (newest_runs).
 */
export const NEWEST_RUNS = 12;

/**
 * How the files are written, as a number, in v1/index.json (layout). Raise it
 * by one whenever this writer changes how it writes the files, whatever the
 * change: the order of a file's fields (the order of its schema's
 * properties), the white space or line breaks between them, a field that
 * every file of a kind gains, the spelling of a value. Such a change may
 * change the bytes of any file without one of the four causes MONTH_CONTRACT
 * gives, and for a given layout nothing else may. Editing a schema's words
 * does not change it; neither do the data. Nor does a field v1/index.json
 * alone gains (recent_rounds, 2026-11-24): the table of contents changes with
 * the data at every update and no promise covers its bytes, the four causes
 * being a month file's, and no other file's bytes change with it.
 * tests/api-golden.test.ts fails on any change to the bytes the build writes,
 * and says so.
 *
 * The runs workflow compares each tree with the one before only when both are
 * of one layout; a tree of a new layout is compared with nothing until a
 * human starts the workflow by hand declaring a new baseline (its input
 * new_baseline), and even then no Series and no Run the tree before published
 * may be missing from it.
 *
 * 2, since 2026-11-25: every Series file and every row of the list gained the
 * Series' boots, and every group of a Series file its counted and failed Runs
 * and the starts of its oldest and newest Run. No month file's bytes changed.
 *
 * 3, since 2026-11-30 (ADR-0038): the Series is LedgerMath's own, no longer
 * Method series v1's. Its key is benchmark, params, build, target and
 * service, so every Series' id changed; target ({ provider, and for aws
 * instance_type and availability_zone_id }) and service replace instance_type
 * and availability_zone_id in every row, Series file and month file; Method
 * series v1 is Method runs v1, under runs_v1; the list gives what a Series is
 * (definition) and the Run files read and those that could not be
 * (runs_read, unreadable) once, at its top, rather than in each Method's
 * words; the table of contents gives what a Series is too. Every file's bytes
 * changed, month files included. Before the API had any reader, the tree
 * published at layout 2 was removed from the API bucket and layout 3
 * published as a new baseline (scripts/migrate-core-series.ts): a tree of
 * layout 2 and one of layout 3 share no Series id, and the check of a new
 * baseline across that change holds every published Run, not every Series
 * (scripts/lib/api-check.ts, checkStability).
 */
export const LAYOUT = 3;

/**
 * The earliest layout whose month files this build writes byte for byte as it
 * does: layout 3 changed every month file (each Series' id, and target and
 * service in place of instance_type and availability_zone_id). So when a
 * human declares a new baseline because the layout rose (the runs workflow's
 * input new_baseline), a previous tree of a layout from this one on still has
 * its month files compared, strictly, by the four causes: only the Series
 * files, the list and the table of contents are let change
 * (scripts/lib/api-check.ts, checkStability). Set it to LAYOUT when a new
 * layout changes how month files are written.
 */
export const MONTH_FILES_WRITTEN_SO_SINCE_LAYOUT = 3;

/**
 * The first layout whose Series are LedgerMath's own (ADR-0038), keyed on
 * benchmark, params, build, target and service. A tree of an earlier layout
 * keyed its Series on benchmark, params, build, instance type and zone ID, so
 * its Series ids are none of a later tree's: under a new baseline across this
 * change, every Run it published must still be published, in some Series,
 * and its Series ids need not be (scripts/lib/api-check.ts, checkStability).
 */
export const CORE_SERIES_SINCE_LAYOUT = 3;

/**
 * How many of the newest rounds of boots v1/index.json gives (recent_rounds):
 * two days at four rounds a day, so the last whole day is there even while
 * the newest round is still arriving, and the home page's three.
 */
export const RECENT_ROUNDS = 8;

/**
 * A boot starts a new round when it started more than this many minutes after
 * the boot before it, in order of start (recentRounds()). The schedule starts
 * a round's boots ten minutes apart and its rounds six hours apart, and starts
 * no scheduled boot more than ten minutes late, so a round stays whole with
 * two machine types in a row refused a boot, or one refused and the next as
 * late as a boot may start (about 31 minutes between two boots); rounds never
 * merge; and the boots started by hand 47 minutes before the round of
 * 2026-11-11 22:11 UTC stay a round of their own. Measured from the boot
 * before, not from the round's first boot: from the first boot, those boots
 * by hand would have taken the round's first two boots.
 */
export const ROUND_GAP_MINUTES = 40;

/**
 * How many of the boot summaries left out of the rounds v1/index.json lists
 * (recent_rounds.left_out), newest path first; the rest are counted. With
 * LEFT_OUT_WHY's fixed sentences, it bounds what files left out can write
 * into the table of contents.
 */
export const LEFT_OUT_LISTED = 8;
/** The most characters of an instance type a boot summary may give: AWS's are under 20. One longer leaves its summary out (LEFT_OUT_WHY.provider). */
export const INSTANCE_TYPE_CHARACTERS = 64;
/** The most boots of a round v1/index.json lists (by_boot and instance_types), the first by start; a round's figures count every boot. */
export const BOOTS_LISTED = 12;
/** The most characters, each one byte as written, of a path a summary left out is listed by; a longer one is cut, keeping a digest of the whole (listedPath()). */
export const PATH_CHARACTERS = 120;

/** Each kind of file's schema: its name in the tree, and where it is kept in this repository (kept in scripts/lib/api-schemas.ts, which the stack imports too). */
export { API_SCHEMAS };
export type SchemaName = (typeof API_SCHEMAS)[number]["name"];

export const SCHEMA_IDS = {
	index: "ledgermath.api.index/1",
	"series-list": "ledgermath.api.series-list/1",
	benchmark: "ledgermath.api.benchmark/1",
	series: "ledgermath.api.series/1",
	"series-month": "ledgermath.api.series-month/1",
} as const;

/**
 * A benchmark's name as the address of its list of Series takes it
 * (infra/runs/api-bucket.ts, BENCHMARK_NAME, which the edge serves): 1 to
 * BENCHMARK_NAME_CHARACTERS characters, a lower-case letter, then lower-case
 * letters, digits and underscores. The Series of a benchmark named otherwise
 * are in the list of every Series alone, and counted (benchmarks.left_out).
 */
export const BENCHMARK_FILE_NAME = new RegExp(`^${BENCHMARK_NAME}$`);
export { BENCHMARK_NAME_CHARACTERS };
/**
 * The most bytes a row may take, written as JSON with no white space (as its
 * line in v1/series.json holds it, which takes as many bytes whatever the
 * order of its members), to be listed in its benchmark's list of Series. A
 * longer row is in v1/series.json alone, and its benchmark's list counts it
 * (left_out): so what one Series' strings (its params, build, target and
 * service, taken from its Runs, none but service's name bounded by the Run
 * schema) can add to a benchmark's list is bounded. The largest row on 2026-11-25 was 2,527
 * bytes with its boots (http_get, with requests v1's pooled phases), the
 * others up to 830.
 */
export const ROW_BYTES = 16_384;
/**
 * The most bytes a benchmark's list of Series gives its rows, each counted as
 * its bytes written as JSON with no white space and 6 more (the indentation
 * before it, the comma and line break after it): of the benchmark's Series
 * whose rows take at most ROW_BYTES, in the list's order, as many as fit; the
 * first that does not fit and every one after it are left out of the list,
 * counted in it (left_out) and in the table of contents, and stay in the list
 * of every Series and in their own files. So no number of Series, and no
 * string a Run holds, can put a benchmark's list over its ceiling (256,000
 * bytes, scripts/lib/api-check.ts), which would stop every publish: its head
 * takes a few hundred bytes more. The largest list on 2026-11-25 gave its
 * rows 57,000 bytes (http_get's 25 Series).
 */
export const LIST_BYTES = 250_000;
/**
 * The most bytes the table of contents gives its list of benchmarks
 * (benchmarks.list), each entry counted as its bytes written as JSON with no
 * white space and 6 more: in name order, as many as fit; the rest are not
 * listed there, counted (benchmarks.unlisted), and keep their lists, which a
 * reader reaches by the benchmark's name, which every row and every Series
 * file holds, at the address benchmarks.benchmark_file_url_template gives. An
 * entry takes
 * at most about 310 bytes (a name of 64 characters), so the list is at most
 * 16,000 bytes, whatever the Runs hold, and keeps the table of contents
 * under its ceiling; on 2026-11-25 its 14 entries took 2,400.
 */
export const BENCHMARKS_LISTED_BYTES = 16_000;
/** The bytes a row of a list, or an entry of the table of contents' list of benchmarks, is counted as against its budget: as JSON with no white space, and 6 more. */
export const listedBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length + 6;

export const schemaPath = (name: SchemaName): string => `v1/schemas/${name}.schema.json`;
export const benchmarkPath = (name: string): string => `v1/benchmarks/${name}.json`;
export const seriesPath = (id: string): string => `v1/series/${id}.json`;
export const monthPath = (id: string, month: string): string => `v1/series/${id}/${month}.json`;
export const pricePath = (date: string): string => `v1/prices/${date}.json`;
export const INDEX_PATH = "v1/index.json";
export const LIST_PATH = "v1/series.json";

/** A Series id as LedgerMath makes it (methods/series.ts, seriesId()): the first 12 hex digits of the sha256 of its key. */
export const SERIES_ID = /^[0-9a-f]{12}$/;
/** A Run file's path in the Runs repository, which is also its key in the bucket. */
export const RUN_PATH = /^runs\/[0-9]{4}\/[0-9]{2}\/[0-9]{2}\/[A-Za-z0-9._-]+\.json$/;
/** A boot summary's path in the Runs repository, which is also its key in the bucket. */
export const BOOT_PATH = /^boots\/([0-9]{4})\/([0-9]{2})\/([0-9]{2})\/([A-Za-z0-9._-]+)\.json$/;
/** A Run's start as the Run schema writes it: UTC, to the nanosecond. Its first seven characters are its month. */
const STARTED_AT = /^([0-9]{4}-(?:0[1-9]|1[0-2]))-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z$/;

/** The UTC month, yyyy-mm, of a Run's start as the Run records it. */
export function monthOf(startedAt: string): string {
	const match = STARTED_AT.exec(startedAt);
	if (match === null) throw new Error(`${JSON.stringify(startedAt)} is not a Run's start as the Run schema writes it, yyyy-mm-ddThh:mm:ss.nnnnnnnnnZ`);
	return match[1] as string;
}

export const VERSIONING =
	"Version 1 only ever gains fields. A field, once in a v1 file, keeps its name, its type and its meaning, and a reader ignores any field it does not know: " +
	"that is why no object in the schemas index, series-list, benchmark, series and series-month forbids members it does not list. A new Method, or a new version of one, is a new key beside the old ones. " +
	"A change that would break a reader is published as v2, beside v1. The price files are the exception: each is the day's price file as LedgerMath keeps it, byte for byte, " +
	"and follows its own schema, ledgermath.prices/1, whose root and LedgerMath's own objects are closed (AWS's objects within it are open).";
export const FIGURES =
	"Every number is exactly as the Methods' Derivations hold it: nothing is rounded, and nothing is computed that the Derivations do not hold, " +
	"apart from counts of a Series' Runs (in all, in a month, in a group, counted and not) and of the boots they were made on, " +
	"the start times of its oldest and newest Run (in all, in a month, in a group), taken from its points, " +
	"the counts of each benchmark's Series and of their Runs and the start of their newest Run, and how many Series are in no benchmark's list (benchmarks), " +
	"each month file's sha256 and size in bytes, and the counts of each of the newest rounds of boots (recent_rounds), taken from the boot summaries and the points. " +
	"A duration is in nanoseconds of the Run's clock unless its field's name says otherwise; a moment is a UTC time, to the nanosecond, as the Run records it.";
export const ABOUT =
	"LedgerMath runs small benchmarks on real AWS machines several times a day and keeps every execution as a Run. A Series is the Runs of one benchmark, " +
	"parameter set, build, target (what they ran on: for AWS, the instance type and Availability Zone ID) and Service, as LedgerMath defines it (series.definition); " +
	"a versioned Method turns a Series' Runs into a Derivation. This is version 1 of the data API: " +
	"static JSON files cut from the Derivations and the daily price files, each kind with a JSON schema. A Series' file holds each Method's summary and its newest Runs; " +
	"every Run's point is in the file of the month it started in, and months says when such a file changes.";
/**
 * When a month file's bytes change, and what a reader does about it, in the
 * API's own words: stated, word for word, in v1/index.json (months), the
 * schemas series and series-month, ADR-0030 and the README, and held to by
 * scripts/check-api.ts --previous. Its last sentences are the reader's rule
 * for a month file that does not match its Series file (ADR-0031, decision 8).
 */
export const MONTH_CONTRACT =
	"For a given layout (the layout of v1/index.json), a month file's bytes change only when (a) a Run that started in that month is added, (b) a boot summary that was missing arrives, " +
	"(c) a Run arrives late, having started before a Run of the Series already in the files, in that month or an earlier one, " +
	"or (d) a Method first applies to the Series; otherwise they do not change. " +
	"These four are the only causes for a given layout: layout increases when LedgerMath changes how the files are written, and only then may a file's bytes change without one of them. " +
	"A past month is therefore not immutable: each entry of the Series file's months gives its month file's sha256 and size in bytes, " +
	"so a reader holding a copy can tell whether it is current, and fetches the file again only when the sha256 differs. " +
	"A Series file and a month file fetched together can still be from different updates of the files: a cache may hold one of them from before the other changed, " +
	"and an update that stopped halfway leaves them so until the next one. " +
	"So a reader checks the sha256 of every month file it fetches against the one its Series file lists; on a mismatch, it fetches the Series file again, then the month file, " +
	"and compares again; while they still differ, it uses neither, and tries again later.";
export const MONTHS =
	"Each Series is split by month: every Run's point is in the file of the month the Run started in (UTC, by the Run's start), " +
	"with runs v1's entry for each pair of consecutive Runs under the month of the later Run, and the Series' file lists its months. " +
	MONTH_CONTRACT +
	" What each cause changes: (a) the month gains the Run's point, its pair entry and its count and span; " +
	"(b) the point's boot_summary turns from null into the summary's address, and nothing else; " +
	"(c) as (a), and in that month and every later one the points after the late Run may change only what depends on earlier Runs: their group, and requests v1's through and group_through_as_of_run " +
	"(through's counts rise by exactly what the late Runs it pools add, and not at all when none of them is counted), " +
	"and the pair entry of the Run right after it then comes from the late Run; " +
	"(d) the Method's block appears, under its key, in every month file of the Series.";
/**
 * The first two sentences of ROUNDS: the rule a round is worked out by and how
 * many rounds are given, which scripts/lib/api-check.ts holds the opening of
 * recent_rounds.about to, word for word; the rest explains.
 */
export const ROUND_RULE =
	"A round is the boots that belong together in time, worked out from the boot summaries alone, so the same boot summaries always give the same rounds: " +
	`the boots in order of their start, a boot starting a new round when it started more than ${ROUND_GAP_MINUTES} minutes after the boot before it. ` +
	`rounds holds the newest ${RECENT_ROUNDS} rounds, newest first.`;
/** What a round of boots is, what each of its figures counts, and when a round shown changes, in the API's own words: v1/index.json's recent_rounds.about. */
export const ROUNDS =
	`${ROUND_RULE} ` +
	"LedgerMath boots each of its machine types a few minutes apart, several times a day, each boot a fresh machine that leaves a Run for each execution it runs: " +
	"a round is normally one of those times, with a boot for each machine type booted then, and a boot started by hand away from them is a round of its own. " +
	"Each round gives when its first boot started, how many boots it holds and their instance types, " +
	"how many Runs they left (the Runs their summaries list), how many of those are failed and how many are in no Series, how many builds failed and how many executions were not run, " +
	"in all and by boot, with the address of each boot's summary, which lists each of them. " +
	"A Run is failed when it is not counted by Method requests v1, for a Run of a Series that Method derives (a Series of requests), or by Method runs v1, for a Run of any other Series: " +
	"so a Run of requests that exited 4, a request having failed, is failed only when requests v1 does not count it, though runs v1 does not count it either way, " +
	"and the failed Runs are the points with counted false in their Series' month files, under that Method, as its failed_runs in each Series' file counts them. " +
	"A Run in no Series has no Run file in the evidence, or one no Method could read. " +
	`Each round lists its first ${BOOTS_LISTED} boots by start, with their instance types, and its figures count every boot. ` +
	`left_out counts every file of the evidence's boot summaries that is in no round, and lists the newest ${LEFT_OUT_LISTED} by path, each with its path, its address when the API serves it, and why. ` +
	"A path is written with each byte of its name that is not printable ASCII, and each %, double quote and backslash, as % and two hex digits; " +
	`one longer than ${PATH_CHARACTERS} characters is cut to its first ${PATH_CHARACTERS - 19}, then ..., then the first 16 hex digits of the SHA-256 of the whole. ` +
	"A file is in no round when the API does not serve its address (decided by its name alone, the file unread), when it cannot be read, " +
	`lacks what a round needs (an instance type of 1 to ${INSTANCE_TYPE_CHARACTERS} letters, digits, dots, hyphens or underscores among it) or is not at the path its own contents give, ` +
	"every summary of a boot but the one that started first, one listing a Run whose point is of another boot, and each of two listing one Run. " +
	"A Run's point links its boot's summary: the one of its boot that started first, of those at the path their own contents give that a round can read. " +
	`A boot left out is in no round, and its path gives the day it started: a round shown within ${ROUND_GAP_MINUTES} minutes of it may be missing that boot. ` +
	"Any round shown may change at a later update, not only the newest: a boot is in a round once its summary is in the evidence, which the boot writes when it ends and which may arrive later still. " +
	"A summary that arrives late joins the round its start falls within, which then gains a boot and its figures, may start earlier, " +
	`and becomes one round with the round before or after it when the boot started within ${ROUND_GAP_MINUTES} minutes of both, so that a round further back moves into the list or out of it. ` +
	"A summary that arrives in conflict with one already read (naming its boot, or listing one of its Runs) takes that boot out of its round, which may split the round in two. " +
	"A Run file that arrives late moves its Run from in no Series to counted or failed. And the list moves on as new rounds arrive, the oldest leaving it.";
/** Where the Series are listed, and what a Series' id is and where a reader finds one, in the API's own words: v1/index.json's series.about. */
export const SERIES_FILES =
	"The list of every Series (url) gives one row per Series, and each benchmark's list (benchmarks) that benchmark's rows; a row gives the Series' identity, " +
	"a summary of each Method's Derivation of it and the address of its file (url). What a Series is, the same for every Method, is definition: " +
	"a Series' id is 12 lower-case hex digits, the first of the sha256 of its key (benchmark, params, build, target, service) as canonical JSON: " +
	"a row gives it (id), as do the Series' file and a citation of the Series. " +
	"A reader who holds an id and nothing else gets the Series' file at series_file_url_template, {id} replaced by the id. " +
	"A Series' file gives the address of each of its month files, so no other address need be built.";
/**
 * When the table of contents, a benchmark's list, the list of every Series and
 * a Series' file disagree, and what a reader does about it, in the API's own
 * words: stated, word for word, in v1/index.json (benchmarks.about), the
 * schema benchmark, ADR-0030 and the README. The upload writes them in
 * phases, so a stopped upload leaves them of different updates until one
 * succeeds (the README, "The API bucket"); each stays whole.
 */
export const LIST_UPDATES =
	"The table of contents, a benchmark's list, the list of every Series and a Series' file are each whole, but fetched together they can be of different updates of the files: " +
	"an update writes them one after another, a cache may hold one of them from before another changed, and an update that stopped part way leaves them so until the next one. " +
	"Their counts and rows can then differ: one may hold a Series, or count a Run, that another does not. " +
	"So a reader takes each file as true of its own update; where two of them differ, it fetches them again later, and they agree once both are of one update.";
/** What a benchmark's list of Series holds, and what is left out of every one, in the API's own words: v1/index.json's benchmarks.about. */
export const BENCHMARKS =
	"Each benchmark's Series are listed in a file of their own, v1/benchmarks/<benchmark>.json: rows of the list of every Series, v1/series.json, " +
	"under a head like the list's (count, newest_run_started_at) with the benchmark's name and left_out; in files of one update, each row is the same, byte for byte, in the same order. " +
	`${LIST_UPDATES} ` +
	`Every benchmark whose name is 1 to ${BENCHMARK_NAME_CHARACTERS} characters, a lower-case letter, then lower-case letters, digits and underscores, has its list, always; ` +
	"its address is benchmark_file_url_template with {benchmark} replaced by the name, which every row and every Series' file gives (benchmark). " +
	"The Series of a benchmark named otherwise are in v1/series.json alone. " +
	`A list holds, of its benchmark's Series whose rows take at most ${ROW_BYTES} bytes written as JSON with no white space, in its order, as many as fit in ${LIST_BYTES} bytes, ` +
	"each row counted as those bytes and 6 more; the first that does not fit and every one after it are left out, and the list counts them (left_out). " +
	"So a Series its benchmark's list holds is two requests from this file: the list, then the Series' file at its row's url; one in no list is found through v1/series.json. " +
	"Every Series, listed or not, has its own file. " +
	"Each entry of list gives a benchmark's name, its list's address, how many Series the list holds (series), how many Runs they hold (runs) and when the newest of them started " +
	`(newest_run_started_at): in name order, as many as fit in ${BENCHMARKS_LISTED_BYTES} bytes, each counted the same way; count says how many benchmarks have a list, ` +
	"unlisted how many of them list does not name, and left_out how many Series are in no benchmark's list, for any of these reasons. " +
	"So what the Runs hold cannot make this file or a benchmark's list too large to publish.";
export const EVIDENCE =
	"The evidence is served under the same address as the API: each point links its Run file (evidence), at runs/<yyyy>/<mm>/<dd>/<id>.json, " +
	"and its boot's summary (boot_summary), at boots/<yyyy>/<mm>/<dd>/<boot>.json. A Run file names its binary, streams and dumps by hash, sha256:<hex>; " +
	"each is a blob at blob_url_template with {hex} replaced by the 64 hex digits. The blob its stdout names is what the binary printed, " +
	"one event a line; the schema events, in schemas, gives the shape each line must have for a Method to count the Run.";

export interface PriceSource {
	/** prices/<yyyy>/<mm>/<dd>/aws.json */
	path: string;
	bytes: Uint8Array;
}

export interface BootFile {
	/** Its path under the checkout, as pathName() writes it: boots/<yyyy>/<mm>/<dd>/<boot>.json for a summary. */
	path: string;
	/** Its bytes; empty, unread, for a file whose path is of no shape the API serves (readBootFiles()). */
	bytes: Uint8Array;
}

export interface ApiSources {
	/** The address the tree is served from, without a final slash. */
	base: string;
	docs: string;
	/** Method runs v1's Derivations: every Series. */
	runsV1: RunsFile;
	/** Method requests v1's: the Series of requests. */
	requests: RequestsFile;
	prices: readonly PriceSource[];
	/** Each boot summary in the Runs repository, by boot id: its path, which each point links. */
	boots: ReadonlyMap<string, string>;
	/** Each boot summary in the Runs repository, as its bytes: what the rounds of boots are worked out from (recentRounds()). */
	bootFiles: readonly BootFile[];
	/** Each schema's bytes, by name. */
	schemas: ReadonlyMap<SchemaName, Uint8Array>;
}

/** A base address as given, checked and without a final slash. */
export function normalizeBase(base: string): string {
	const trimmed = base.replace(/\/+$/, "");
	if (!/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~-]+)*$/.test(trimmed)) {
		throw new Error(`${base} is not a base address: http(s)://host[:port][/path], with no query or fragment`);
	}
	return trimmed;
}

/** yyyy-mm-dd from prices/<yyyy>/<mm>/<dd>/aws.json */
export function priceDate(path: string): string {
	const match = PRICE_FILE_PATH.exec(path);
	if (match === null) throw new Error(`${path} is not a price file's path, prices/<yyyy>/<mm>/<dd>/aws.json`);
	return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Every price file in a Runs repository checkout, in date order. */
export function readPriceFiles(runs: string): PriceSource[] {
	const directory = join(runs, "prices");
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(runs, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.filter((path) => PRICE_FILE_PATH.test(path))
		.sort(compareText)
		.map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(runs, path))) }));
}

/** Every boot summary in a Runs repository checkout that a point links, by boot id (bootLinks()). */
export function readBootSummaries(runs: string): Map<string, string> {
	return bootLinks(readBootFiles(runs));
}

/**
 * The summary a point of each boot links, by boot id: of the files the rounds
 * can read (readBoot(): at an address the API serves, at the path its own
 * contents give, boots/<the UTC day of its own started_at>/<its own boot>.json,
 * and with what a round needs), the one that started first. So a file added
 * to the Runs data can fill a missing link but never change one: a copy at
 * any other path, or a file that cannot be read, is no candidate; a second
 * candidate of one boot (at its own path on another day) started later never
 * displaces the first. The one file that would is a second summary of a boot
 * at its own path that claims an earlier start than the first: no rule
 * without the files' history can tell which came first, and the newest rounds
 * of boots list it as left out (recentRounds()), so the change it makes is
 * seen. Whatever a candidate lists or another file lists does not count here,
 * so no later file can take a link away.
 */
export function bootLinks(files: readonly BootFile[]): Map<string, string> {
	const first = new Map<string, BootFacts>();
	for (const file of files) {
		const read = readBoot(file);
		if (typeof read === "string") continue;
		const known = first.get(read.boot);
		if (known === undefined || read.nanos < known.nanos) first.set(read.boot, read);
	}
	return new Map([...first].map(([boot, facts]) => [boot, facts.path] as const));
}

/** A byte a path is written with as itself: printable ASCII but %, " and \, so that JSON writes each as one byte. */
const plainByte = (byte: number): boolean => byte >= 0x20 && byte <= 0x7e && byte !== 0x25 && byte !== 0x22 && byte !== 0x5c;
/** A byte as a path writes it otherwise: %XX, in upper-case hex. */
const escapedByte = (byte: number): string => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/**
 * A file's path as the build names it, from the bytes of its name: each byte
 * that is not printable ASCII, and each %, " and \, written %XX. One string
 * for one path, printable and ASCII, whatever bytes the file system gave the
 * name (two names that decode to the same text stay two); a path of a served
 * shape is itself.
 */
export function pathName(raw: Uint8Array): string {
	let out = "";
	for (const byte of raw) out += plainByte(byte) ? String.fromCharCode(byte) : escapedByte(byte);
	return out;
}

/**
 * Every regular file under boots/ in a Runs repository checkout, in path
 * order, whatever its name, each by its path as pathName() writes it: a
 * symbolic link, a directory or anything else that is not a regular file is
 * not one. The directory is read by the bytes of its names, never by a text
 * they decode to, so a name that is not UTF-8 is listed, not lost. A file is
 * read only when its path is of a shape the API serves; any other is left out
 * of the rounds by its name alone (recentRounds()), its bytes empty, unread.
 */
export function readBootFiles(runs: string): BootFile[] {
	const root = join(runs, "boots");
	if (!existsSync(root)) return [];
	const slash = Buffer.from("/");
	const found: Array<{ path: string; full: Buffer }> = [];
	const walk = (directory: Buffer, under: Buffer): void => {
		for (const name of readdirSync(directory, { encoding: "buffer" }) as unknown as Buffer[]) {
			const full = Buffer.concat([directory, slash, name]);
			const path = Buffer.concat([under, slash, name]);
			const kind = lstatSync(full);
			if (kind.isDirectory()) walk(full, path);
			else if (kind.isFile()) found.push({ path: pathName(path), full });
		}
	};
	walk(Buffer.from(root), Buffer.from("boots"));
	return found.sort((a, b) => compareText(a.path, b.path)).map(({ path, full }) => ({ path, bytes: isServedKey(path) ? new Uint8Array(readFileSync(full)) : new Uint8Array() }));
}

/** The schemas, as this repository keeps them. */
export function readApiSchemas(): Map<SchemaName, Uint8Array> {
	return new Map(API_SCHEMAS.map(({ name, source }) => [name, new Uint8Array(readFileSync(join(ROOT, source)))] as const));
}

/** The schemas of the files the build writes (every kind but the price files, which it copies, and the events schema, which describes no file of the tree). */
export type WrittenSchema = Exclude<SchemaName, "prices" | "events">;
/** Each written kind's schema, parsed: what fixes the order of the members of its files' objects (apiJson). */
export type Shapes = Readonly<Record<WrittenSchema, Json>>;

/** The schemas of the written kinds, parsed. */
export function apiShapes(schemas: ReadonlyMap<SchemaName, Uint8Array>): Shapes {
	const shape = (name: WrittenSchema): Json => {
		const bytes = schemas.get(name);
		if (bytes === undefined) throw new Error(`no schema ${name}`);
		const schema: unknown = JSON.parse(new TextDecoder().decode(bytes));
		if (!isJson(schema)) throw new Error(`the schema ${name} is not a JSON object`);
		return schema;
	};
	return { index: shape("index"), "series-list": shape("series-list"), benchmark: shape("benchmark"), series: shape("series"), "series-month": shape("series-month") };
}

/** The schema a file of the tree is written by, from its path; undefined for a file the build copies (a price file, a schema) or no file of the tree. */
export function writtenSchemaOf(path: string): WrittenSchema | undefined {
	if (path === INDEX_PATH) return "index";
	if (path === LIST_PATH) return "series-list";
	if (/^v1\/benchmarks\/[^/]+\.json$/.test(path)) return "benchmark";
	if (/^v1\/series\/[^/]+\.json$/.test(path)) return "series";
	if (/^v1\/series\/[^/]+\/[^/]+\.json$/.test(path)) return "series-month";
	return undefined;
}

let repositoryShapes: Shapes | undefined;

/**
 * The text the build writes for a file of the tree holding `value`: apiJson
 * with the schema of the file's kind. Whatever order `value`'s members come
 * in and however its numbers were spelled, the text is the one the build
 * writes for that value, so a file whose bytes are not this text for its own
 * parsed value is not as the build wrote it (scripts/lib/api-check.ts holds
 * every written file to it). `shapes` defaults to this repository's schemas.
 */
export function writerForm(path: string, value: unknown, shapes?: Shapes): string {
	const name = writtenSchemaOf(path);
	if (name === undefined) throw new Error(`${path} is not a file the build writes: a price file and a schema are copied, byte for byte`);
	const used = shapes ?? (repositoryShapes ??= apiShapes(readApiSchemas()));
	return apiJson(value, used[name]);
}

/**
 * Reads a file of Derivations, as strictly as its strictest reader would and
 * with every number checked to be written back with its value
 * (strict-json.ts), and checks it is the named Method's. A number a double
 * does not hold (an integer past 2^53, a value past a double's range, more
 * digits than a double holds) would be changed on its way into the tree
 * without a word: the file is refused, naming the number and where it is.
 */
export function readDerivations<T extends RunsFile | RequestsFile>(path: string, name: T["method"]["name"]): T {
	let value: unknown;
	try {
		value = parseStrictJson(new Uint8Array(readFileSync(path)), { exactNumbers: true });
	} catch (error) {
		throw new Error(`${path} cannot be read exactly: ${error instanceof Error ? error.message : String(error)}`);
	}
	const file = value as Partial<T> | null;
	if (file === null || typeof file !== "object" || file.schema !== "ledgermath.derivations/1") throw new Error(`${path} is not a ledgermath.derivations/1 file`);
	if (file.method?.name !== name || file.method.version !== 1 || !Array.isArray(file.derivations)) {
		throw new Error(`${path} is not the output of Method ${name} version 1, the only version of it the API is cut from`);
	}
	return file as T;
}

// The shapes the tree's files take. schemas/api/v1/ says the same in JSON
// Schema, field by field, for readers.

/**
 * A Series' percentiles in its row and its Series file: the Derivation's,
 * without the list of Runs behind them (recoverable from the month files'
 * points). A percentile of bytes per second that is infinite, from a counted
 * Run of 0 ns per repetition, is null in the Derivations' JSON, and so here,
 * although the Method's type says number.
 */
interface StatSummary {
	count: number;
	p5: number | null;
	p50: number | null;
	p95: number | null;
}

interface RowRunsV1 {
	method: RunsFile["method"];
	counted_runs: number;
	failed_runs: number;
	groups: number;
	percentiles: { time_per_repetition_ns: StatSummary | null; bytes_per_second: StatSummary | null };
}

interface RowRequestsV1 {
	method: RequestsFile["method"];
	counted_runs: number;
	failed_runs: number;
	groups: number;
	pool: {
		runs: number;
		requests: number;
		failed: number;
		phases: Partial<Record<string, Stats>>;
	};
}

export interface Row extends SeriesIdentity {
	url: string;
	runs: number;
	/** The distinct boots its points name. */
	boots: number;
	oldest_run_started_at: string;
	newest_run_started_at: string;
	/** Each Method that derives the Series: runs v1 derives every one, requests v1 the Series of requests. */
	derivations: { runs_v1?: RowRunsV1; requests_v1?: RowRequestsV1 };
}

/** What a point gains in the API: the Run file's sha256 and the addresses of its evidence. */
interface Linked {
	sha256: string;
	evidence: string;
	boot_summary: string | null;
}

type ApiRunsPoint = Pick<RunsPoint, "run" | "path"> & Linked & Omit<RunsPoint, "run" | "path">;
/**
 * A point of requests v1 as the tree writes it: group_through, which a Run
 * that started later can change, is written as it stood through the point's
 * own Run, under its own name (asOfRun()).
 */
type AsOfRunPoint = Omit<RequestsPoint, "group_through"> & { group_through_as_of_run: RequestsPoint["group_through"] };
type ApiRequestsPoint = Pick<AsOfRunPoint, "run" | "path"> & Linked & Omit<AsOfRunPoint, "run" | "path">;

/** A Run file no Method could read (methods/series.ts, readRuns()), with why and the address of the file. */
type Unreadable = UnreadableRun & { evidence: string };

/** One entry of a Series file's list of months: with its month file's sha256 and size, so a reader can tell whether its copy is current. */
interface MonthEntry {
	month: string;
	url: string;
	runs: number;
	oldest_run_started_at: string;
	newest_run_started_at: string;
	sha256: string;
	bytes: number;
}

/** One boot of a round, as v1/index.json gives it. */
interface RoundBoot {
	boot_summary: string;
	instance_type: string | null;
	started_at: string;
	runs: number;
	failed_runs: number;
	runs_in_no_series: number;
	build_failures: number;
	not_run: number;
}

/** One round of boots, as v1/index.json gives it: its figures in all, each the sum of its boots'. */
interface Round {
	started_at: string;
	boots: number;
	runs: number;
	failed_runs: number;
	runs_in_no_series: number;
	build_failures: number;
	not_run: number;
	instance_types: Array<string | null>;
	by_boot: RoundBoot[];
}

/** A boot summary left out of the rounds, as v1/index.json lists it: its path, its address when the API serves it, and why. */
interface LeftOut {
	path: string;
	boot_summary: string | null;
	why: string;
}

/** What a round needs of a boot summary. */
interface BootFacts {
	path: string;
	boot: string;
	started_at: string;
	/** started_at in nanoseconds since 1970 UTC. */
	nanos: bigint;
	instance_type: string | null;
	/** The ids of the Runs it lists. */
	runs: string[];
	build_failures: number;
	not_run: number;
}

const BOOT_SCHEMA = "ledgermath.boot/1";

/**
 * Why a boot summary is left out of the rounds, in the API's own words: one
 * fixed sentence each, so that what one file can write into the table of
 * contents is bounded, whatever the file holds. The first that applies is
 * given, in this order: the file's address, then what it holds, then how it
 * agrees with the other summaries and the points.
 */
export const LEFT_OUT_WHY = {
	address: "the API does not serve its address: a boot summary is served only under its boot's id, a UUID, and a boot whose id could not be read writes unknown.json",
	json: "it is not strict JSON",
	schema: "it is not a ledgermath.boot/1 summary",
	boot: "it names no boot",
	start: "it gives no start that is a real UTC time written to the nanosecond",
	provider: "it gives no provider, or an instance type that is not 1 to 64 letters, digits, dots, hyphens or underscores",
	runs: "it gives no list of Runs, each with its id",
	lists: "it gives no list of failed builds or of executions not run",
	path: "its path is not the one its own contents give: the UTC day its boot started, then its boot's id",
	same_boot: "another summary of the same boot, at its own path, started earlier",
	other_boot: "it lists a Run whose point is of another boot",
	shared_run: "it lists a Run twice, or one that another boot summary lists too",
} as const;

/** What an instance type is made of: letters, digits, dots, hyphens and underscores, one to INSTANCE_TYPE_CHARACTERS of them (AWS's are under 20), so it is written as many bytes as characters. */
const INSTANCE_TYPE = new RegExp(`^[A-Za-z0-9._-]{1,${INSTANCE_TYPE_CHARACTERS}}$`);

/**
 * A path as v1/index.json lists a summary left out by: its bytes, each that
 * is not printable ASCII and each " and \ written %XX (a path pathName()
 * wrote is unchanged), so each character is one byte as written; and, when
 * longer than PATH_CHARACTERS, cut to its first PATH_CHARACTERS - 19, then
 * "...", then the first 16 hex digits of the SHA-256 of the whole, so that two
 * paths cut alike are still told apart and each can be found.
 */
function listedPath(path: string): string {
	let shown = "";
	for (const byte of new TextEncoder().encode(path)) shown += plainByte(byte) || byte === 0x25 ? String.fromCharCode(byte) : escapedByte(byte);
	if (shown.length <= PATH_CHARACTERS) return shown;
	return `${shown.slice(0, PATH_CHARACTERS - 19)}...${createHash("sha256").update(shown).digest("hex").slice(0, 16)}`;
}

/** A boot summary's own path, from its contents: boots/<yyyy>/<mm>/<dd>/<boot>.json, the UTC day of its started_at and its boot, as the runner writes it. */
function ownPath(boot: string, startedAt: string): string {
	return `boots/${startedAt.slice(0, 4)}/${startedAt.slice(5, 7)}/${startedAt.slice(8, 10)}/${boot}.json`;
}


/** A start as the runner writes it (STARTED_AT), in nanoseconds since 1970 UTC; null when it is not so written or not a real time. */
function nanosOf(startedAt: unknown): bigint | null {
	if (typeof startedAt !== "string" || !STARTED_AT.test(startedAt)) return null;
	const seconds = startedAt.slice(0, 19);
	const ms = Date.parse(`${seconds}Z`);
	if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== seconds) return null;
	return BigInt(ms) * 1_000_000n + BigInt(startedAt.slice(20, 29));
}

/** What a round needs of a boot summary, read from its bytes as strictly as its strictest reader would; or why it is left out (LEFT_OUT_WHY), never an error. */
function readBoot(file: BootFile): BootFacts | keyof typeof LEFT_OUT_WHY {
	if (!isServedKey(file.path)) return "address";
	let value: unknown;
	try {
		value = parseStrictJson(file.bytes);
	} catch {
		return "json";
	}
	if (!isJson(value) || value.schema !== BOOT_SCHEMA) return "schema";
	const { boot, started_at: startedAt, provider, runs, build_failures: buildFailures, not_run: notRun } = value;
	if (typeof boot !== "string") return "boot";
	const nanos = nanosOf(startedAt);
	if (nanos === null) return "start";
	const instanceType = isJson(provider) ? (provider.instance_type ?? null) : undefined;
	if (instanceType === undefined || (instanceType !== null && (typeof instanceType !== "string" || !INSTANCE_TYPE.test(instanceType)))) return "provider";
	if (!Array.isArray(runs) || !runs.every((run) => isJson(run) && typeof run.id === "string")) return "runs";
	if (!Array.isArray(buildFailures) || !Array.isArray(notRun)) return "lists";
	if (file.path !== ownPath(boot, startedAt as string)) return "path";
	return { path: file.path, boot, started_at: startedAt as string, nanos, instance_type: instanceType, runs: runs.map((run) => (run as Json).id as string), build_failures: buildFailures.length, not_run: notRun.length };
}

/**
 * The newest RECENT_ROUNDS rounds of boots, newest first, and the boot
 * summaries left out of them (v1/index.json's recent_rounds, whose words are
 * ROUNDS). No boot summary stops the build: one the rounds cannot be told
 * from is left out, with why (LEFT_OUT_WHY), whatever it holds, so that a
 * file recorded once and never edited cannot stop every later publish.
 *
 * Left out, each regular file under boots/ on its own (readBoot()): one at an
 * address the API does not serve (the shared list of served shapes,
 * isServedKey(), which the edge is made from; decided by the name alone, the
 * file unread), one that is not strict JSON, not ledgermath.boot/1, without
 * what a round needs (an instance type of INSTANCE_TYPE's characters
 * included), or not at the path its own contents give. Then, among the rest, across every summary: of two or more
 * of one boot, each but the one that started first (the one its points link,
 * bootLinks()); each listing a Run whose point (every Method that derives a
 * Series gives each point's boot) is of another boot; and, of the rest,
 * each of two or more listing one Run. A boot left out is in no round.
 *
 * What a file can write into the table of contents is bounded in bytes as
 * written: an instance type by INSTANCE_TYPE (characters JSON writes as one
 * byte each), a listed path by PATH_CHARACTERS (listedPath(): one byte each),
 * every other string by its shape (a start, an address of a served shape) or
 * by being one of LEFT_OUT_WHY; a round lists BOOTS_LISTED boots at most, and
 * the summaries left out LEFT_OUT_LISTED at most; counts are numbers.
 *
 * A round is worked out from the boot summaries alone, never from the
 * schedule nor a clock: the boots in order of start (then path), a boot
 * starting a new round when it started more than ROUND_GAP_MINUTES after the
 * boot before it, to the nanosecond. Each boot's figures are its summary's
 * (the Runs, failed builds and executions not run it lists) and, for each Run
 * it lists, its point's: failed when requests v1 does not count it, for a Run
 * of a Series requests v1 derives, or runs v1, for any other; in no Series
 * when no point is of it. A round's figures are its boots' summed. Throws only
 * on one path given twice, which no checkout can hold.
 */
function recentRounds(
	files: readonly BootFile[],
	series: ReadonlyMap<string, DerivedSeries>,
	at: (path: string) => string,
): { rounds: Round[]; left_out: { count: number; summaries: LeftOut[] } } {
	const paths = new Set<string>();
	const left = new Map<string, keyof typeof LEFT_OUT_WHY>();
	let boots: BootFacts[] = [];
	for (const file of files) {
		if (paths.has(file.path)) throw new Error(`the boot summary ${file.path} is given twice`);
		paths.add(file.path);
		const read = readBoot(file);
		if (typeof read === "string") left.set(file.path, read);
		else boots.push(read);
	}
	const leaveOut = (why: keyof typeof LEFT_OUT_WHY, out: (boot: BootFacts) => boolean): void => {
		for (const boot of boots) if (out(boot)) left.set(boot.path, why);
		boots = boots.filter((boot) => !left.has(boot.path));
	};
	const first = new Map<string, bigint>();
	for (const boot of boots) if (!first.has(boot.boot) || boot.nanos < (first.get(boot.boot) as bigint)) first.set(boot.boot, boot.nanos);
	leaveOut("same_boot", (boot) => boot.nanos !== first.get(boot.boot));
	// Each Run's point: its boot, and whether the Method that decides for its Series counts it (requests v1 where it derives the Series, else runs v1).
	const points = new Map<string, { boot: string; counted: boolean }>();
	for (const derived of series.values()) {
		const decides = derived.requests_v1 ?? derived.runs_v1;
		for (const point of decides?.points ?? []) points.set(point.run, { boot: point.boot, counted: point.counted });
	}
	leaveOut("other_boot", (boot) => boot.runs.some((run) => points.has(run) && points.get(run)?.boot !== boot.boot));
	const listing = new Map<string, number>();
	for (const boot of boots) for (const run of new Set(boot.runs)) listing.set(run, (listing.get(run) ?? 0) + 1);
	leaveOut("shared_run", (boot) => boot.runs.length !== new Set(boot.runs).size || boot.runs.some((run) => (listing.get(run) ?? 0) > 1));

	boots.sort((a, b) => (a.nanos < b.nanos ? -1 : a.nanos > b.nanos ? 1 : compareText(a.path, b.path)));
	const gap = BigInt(ROUND_GAP_MINUTES) * 60_000_000_000n;
	const rounds: BootFacts[][] = [];
	let previous: bigint | undefined;
	for (const boot of boots) {
		if (previous === undefined || boot.nanos - previous > gap) rounds.push([]);
		(rounds[rounds.length - 1] as BootFacts[]).push(boot);
		previous = boot.nanos;
	}

	const ofBoot = (boot: BootFacts): RoundBoot => {
		let failed = 0;
		let none = 0;
		for (const run of boot.runs) {
			const point = points.get(run);
			if (point === undefined) none++;
			else if (!point.counted) failed++;
		}
		return {
			boot_summary: at(boot.path),
			instance_type: boot.instance_type,
			started_at: boot.started_at,
			runs: boot.runs.length,
			failed_runs: failed,
			runs_in_no_series: none,
			build_failures: boot.build_failures,
			not_run: boot.not_run,
		};
	};
	const newest = rounds
		.slice(-RECENT_ROUNDS)
		.reverse()
		.map((round) => {
			const byBoot = round.map(ofBoot);
			const sum = (key: "runs" | "failed_runs" | "runs_in_no_series" | "build_failures" | "not_run"): number => byBoot.reduce((total, boot) => total + boot[key], 0);
			return {
				started_at: (round[0] as BootFacts).started_at,
				boots: round.length,
				runs: sum("runs"),
				failed_runs: sum("failed_runs"),
				runs_in_no_series: sum("runs_in_no_series"),
				build_failures: sum("build_failures"),
				not_run: sum("not_run"),
				instance_types: byBoot.slice(0, BOOTS_LISTED).map((boot) => boot.instance_type),
				by_boot: byBoot.slice(0, BOOTS_LISTED),
			};
		});
	const leftOut = [...left.keys()].sort((a, b) => compareText(b, a));
	return {
		rounds: newest,
		left_out: {
			count: leftOut.length,
			summaries: leftOut.slice(0, LEFT_OUT_LISTED).map((path) => ({ path: listedPath(path), boot_summary: isServedKey(path) ? at(path) : null, why: LEFT_OUT_WHY[left.get(path) as keyof typeof LEFT_OUT_WHY] })),
		},
	};
}

/** A Series any Method derives: its identity, the Runs it cites and their points, and each Method's Derivation of it. */
export interface DerivedSeries {
	identity: SeriesIdentity;
	runs: CitedRun[];
	/** The points of the first Method that gave it (runs v1, then requests v1): every Method's points are of the same Runs, in the same order, with the same starts and boots. */
	points: ReadonlyArray<{ run: string; path: string; started_at: string; boot: string }>;
	runs_v1?: RunsDerivation;
	requests_v1?: RequestsDerivation;
}

/**
 * Every Series any Method derives, by id: the tree holds each one, whichever
 * Methods derive it. Throws when a Method gives a Series without a key of
 * LedgerMath's (a target and a service), one whose id is not 12 hex digits or
 * not its key's (seriesId(): the Series is LedgerMath's own, and no Method
 * names one otherwise), a Series twice, or when two Methods that derive one
 * Series give it different keys, cite different Runs for it, or give points
 * of other starts or boots.
 */
export function derivedSeries(sources: Pick<ApiSources, "runsV1" | "requests">): Map<string, DerivedSeries> {
	const derived = new Map<string, DerivedSeries>();
	const take = (name: string, slot: "runs_v1" | "requests_v1", derivation: RunsDerivation | RequestsDerivation): void => {
		const { id, ...key } = derivation.series;
		if (typeof id !== "string" || !SERIES_ID.test(id)) throw new Error(`${name} has a Series whose id is not 12 hex digits: ${JSON.stringify(id)}`);
		if (!isJson(key.target) || typeof key.target.provider !== "string" || (key.service !== null && typeof key.service !== "string")) {
			throw new Error(`${name}'s Series ${id} has no target and service: Derivations written before the Series was LedgerMath's own (layout ${CORE_SERIES_SINCE_LAYOUT}) are not read`);
		}
		const own = seriesId(key);
		if (own !== id) throw new Error(`${name} has Series ${id}, whose key makes the id ${own}: a Series' id is its key's, as LedgerMath defines it`);
		const known = derived.get(id);
		if (known === undefined) {
			derived.set(id, { identity: derivation.series, runs: derivation.runs, points: derivation.points, [slot]: derivation });
			return;
		}
		if (known[slot] !== undefined) throw new Error(`${name} has Series ${id} twice`);
		const other = known.runs_v1 !== undefined ? "runs v1" : "requests v1";
		if (canonicalJson(known.identity) !== canonicalJson(derivation.series)) throw new Error(`${other} and ${name} describe Series ${id} differently`);
		if (canonicalJson(known.runs) !== canonicalJson(derivation.runs)) throw new Error(`${other} and ${name} cite different Runs for Series ${id}`);
		const points: ReadonlyArray<{ started_at: string; boot: string }> = derivation.points;
		if (points.length !== known.points.length || points.some((point, i) => point.started_at !== known.points[i]?.started_at || point.boot !== known.points[i]?.boot)) {
			throw new Error(`${other} and ${name} give Series ${id} points of other starts or boots`);
		}
		if (slot === "runs_v1") known.runs_v1 = derivation as RunsDerivation;
		else known.requests_v1 = derivation as RequestsDerivation;
	};
	for (const derivation of sources.runsV1.derivations) take("runs v1", "runs_v1", derivation);
	for (const derivation of sources.requests.derivations) take("requests v1", "requests_v1", derivation);
	return derived;
}

/**
 * The Run files the Methods read, and those no Method could read: which Run
 * files can be read is decided before any Method runs (methods/series.ts,
 * readRuns()), so every Method given the same Runs reports the same. Throws
 * when two do not.
 */
export function runFilesRead(sources: Pick<ApiSources, "runsV1" | "requests">): { runs_read: number; unreadable: UnreadableRun[] } {
	const sorted = (list: readonly UnreadableRun[]): UnreadableRun[] => [...list].sort((a, b) => compareText(a.path, b.path));
	const runs = sorted(sources.runsV1.unreadable);
	if (sources.runsV1.runs_read !== sources.requests.runs_read || canonicalJson(runs) !== canonicalJson(sorted(sources.requests.unreadable))) {
		throw new Error(
			`runs v1 read ${sources.runsV1.runs_read} Run files, ${sources.runsV1.unreadable.length} unreadable, and requests v1 ${sources.requests.runs_read}, ${sources.requests.unreadable.length} unreadable: ` +
				"the Methods are given the same Runs, and which can be read is decided before either runs",
		);
	}
	return { runs_read: sources.runsV1.runs_read, unreadable: runs };
}

/**
 * Builds the tree: every file's bytes by its path from the root of the host,
 * in path order. Throws on Derivations that do not hold together: a Series id
 * that is not one or not its key's, a Series twice, the two Methods
 * describing one Series differently or citing different Runs for it, the two
 * Methods reading different Run files, a point that is not its Run, Runs out
 * of time order, a price file's path or date twice (derivedSeries(),
 * runFilesRead()); on Derivations whose lists of Runs the tree leaves out
 * could not be recovered from it (recoverable(), asOfRun()), or a group of no
 * Run. A boot summary never stops it: one the rounds of boots cannot be told
 * from is left out of them, and listed (recentRounds()). Nor does a Series'
 * benchmark or row: a Series of a benchmark whose name the address does not
 * take (BENCHMARK_FILE_NAME), or whose row is longer than ROW_BYTES, is in no
 * benchmark's list, only in the list of every Series, and counted.
 */
export function buildApi(sources: ApiSources): Map<string, Uint8Array> {
	const base = normalizeBase(sources.base);
	const at = (path: string): string => `${base}/${path}`;
	const encoder = new TextEncoder();
	const files = new Map<string, string | Uint8Array>();
	/** Each of the API's own schemas, parsed: it fixes the order of the members of its files' objects (apiJson). */
	const shapes = apiShapes(sources.schemas);
	// The docs' address is the one link the build is given whole: refuse it unless it is what the index schema allows.
	const docsPattern = ((shapes.index.properties as Json | undefined)?.docs as Json | undefined)?.pattern;
	if (typeof docsPattern !== "string") throw new Error("the schema index gives no pattern for docs");
	if (!new RegExp(docsPattern, "u").test(sources.docs)) throw new Error(`${sources.docs} is not an address for the docs: an absolute https address with a host`);

	const series = derivedSeries(sources);
	const read = runFilesRead(sources);

	const evidence = (path: string): string => {
		if (!RUN_PATH.test(path)) throw new Error(`${path} is not a Run file's path, runs/<yyyy>/<mm>/<dd>/<id>.json`);
		return at(path);
	};
	/** A point's boot's summary: the address sources.boots gives (bootLinks()), and only if the API serves it, so no point links an address the edge refuses. */
	const bootSummary = (boot: string): string | null => {
		const path = sources.boots.get(boot);
		return path === undefined || !isServedKey(path) ? null : at(path);
	};
	/** A point with the Run file's sha256 and its evidence's addresses after its path. */
	const link = <P extends RunsPoint | AsOfRunPoint>(id: string, cited: readonly CitedRun[], points: readonly P[]) =>
		points.map((point, i) => {
			const run = cited[i];
			if (run === undefined || run.id !== point.run || run.path !== point.path) throw new Error(`Series ${id}: point ${i} is not the Run cited at ${i}`);
			const { run: runId, path, ...rest } = point;
			return { run: runId, path, sha256: run.sha256, evidence: evidence(path), boot_summary: bootSummary(point.boot), ...rest };
		});

	const ordered = [...series.values()].sort((a, b) => compareSeries(a.identity, b.identity));
	const rows: Row[] = [];
	let newest: string | null = null;
	for (const derived of ordered) {
		const id = derived.identity.id;
		const points = derived.points;
		if (points.length !== derived.runs.length) throw new Error(`Series ${id}: ${points.length} points for ${derived.runs.length} Runs`);
		if (points.length === 0) throw new Error(`Series ${id} has no Run`);
		// The months, each a run of consecutive points: the Methods write them in time order, and a month file holds a stretch of it.
		const months: Array<{ month: string; from: number; to: number }> = [];
		points.forEach((point, i) => {
			const previous = points[i - 1];
			if (previous !== undefined && compareText(previous.started_at, point.started_at) > 0) throw new Error(`Series ${id}: point ${i} started before point ${i - 1}: its points are not in time order`);
			const month = monthOf(point.started_at);
			const last = months[months.length - 1];
			if (last?.month === month) last.to = i + 1;
			else months.push({ month, from: i, to: i + 1 });
		});
		const oldest = (points[0] as (typeof points)[number]).started_at;
		const latest = (points[points.length - 1] as (typeof points)[number]).started_at;
		if (newest === null || compareText(latest, newest) > 0) newest = latest;
		const ofRuns = derived.runs_v1;
		const ofRequests = derived.requests_v1;
		recoverable(id, ofRuns, ofRequests);
		// The Series' identity, its address right after its id, and its Runs' count and span: the same at the head of its row and of its file.
		const identity = {
			benchmark: derived.identity.benchmark,
			params: derived.identity.params,
			build: derived.identity.build,
			target: derived.identity.target,
			service: derived.identity.service,
		};
		const head = {
			id,
			url: at(seriesPath(id)),
			...identity,
			runs: derived.runs.length,
			boots: new Set(points.map((point) => point.boot)).size,
			oldest_run_started_at: oldest,
			newest_run_started_at: latest,
		};
		/** A group's Runs, counted and not, and the starts of its oldest and newest, from its points (in time order): what its figures rest on. */
		const groupSpan = (what: string, members: ReadonlyArray<{ started_at: string; counted: boolean }>) => {
			const first = members[0];
			const last = members[members.length - 1];
			if (first === undefined || last === undefined) throw new Error(`Series ${id}: ${what} has no Run`);
			return { ...pointCounts(members), oldest_run_started_at: first.started_at, newest_run_started_at: last.started_at };
		};

		const runsCounts = ofRuns === undefined ? undefined : pointCounts(ofRuns.points);
		const runsPercentiles =
			ofRuns === undefined ? undefined : { time_per_repetition_ns: summary(ofRuns.percentiles.time_per_repetition_ns), bytes_per_second: summary(ofRuns.percentiles.bytes_per_second) };
		const requestsCounts = ofRequests === undefined ? undefined : pointCounts(ofRequests.points);
		rows.push({
			...head,
			derivations: {
				...(ofRuns === undefined
					? {}
					: {
							runs_v1: {
								method: sources.runsV1.method,
								...(runsCounts as { counted_runs: number; failed_runs: number }),
								groups: ofRuns.groups.length,
								percentiles: runsPercentiles as RowRunsV1["percentiles"],
							},
						}),
				...(ofRequests === undefined
					? {}
					: {
							requests_v1: {
								method: sources.requests.method,
								...(requestsCounts as { counted_runs: number; failed_runs: number }),
								groups: ofRequests.groups.length,
								pool: {
									runs: ofRequests.pool.runs,
									requests: ofRequests.pool.requests,
									failed: ofRequests.pool.failed,
									phases: Object.fromEntries(Object.entries(ofRequests.pool.phases).map(([phase, pooled]) => [phase, withoutHistogram(pooled as Stats)])),
								},
							},
						}),
			},
		});

		const runsPoints = ofRuns === undefined ? undefined : (link<RunsPoint>(id, ofRuns.runs, ofRuns.points) satisfies ApiRunsPoint[]);
		const requestsPoints = ofRequests === undefined ? undefined : (link<AsOfRunPoint>(id, ofRequests.runs, asOfRun(id, ofRequests)) satisfies ApiRequestsPoint[]);
		const entries: MonthEntry[] = [];
		for (const { month, from, to } of months) {
			const url = at(monthPath(id, month));
			const span = { runs: to - from, oldest_run_started_at: (points[from] as (typeof points)[number]).started_at, newest_run_started_at: (points[to - 1] as (typeof points)[number]).started_at };
			const bytes = encoder.encode(
				apiJson(
					{
						schema: SCHEMA_IDS["series-month"],
						schema_url: at(schemaPath("series-month")),
						index: at(INDEX_PATH),
						id,
						month,
						url,
						series_url: head.url,
						...identity,
						...span,
						derivations: {
							// The entry of the pair of points i and i + 1 is filed under the month of point i + 1.
							...(runsPoints === undefined || ofRuns === undefined
								? {}
								: { runs_v1: { method: sources.runsV1.method, points: runsPoints.slice(from, to), differed: ofRuns.differed.slice(Math.max(from - 1, 0), to - 1) } }),
							...(requestsPoints === undefined ? {} : { requests_v1: { method: sources.requests.method, points: requestsPoints.slice(from, to) } }),
						},
					},
					shapes["series-month"],
				),
			);
			files.set(monthPath(id, month), bytes);
			entries.push({ month, url, ...span, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
		}

		const runsV1 =
			ofRuns === undefined
				? undefined
				: {
						method: sources.runsV1.method,
						definitions: sources.runsV1.definitions,
						split_on: sources.runsV1.split_on,
						left_out: sources.runsV1.left_out,
						not_split_on: sources.runsV1.not_split_on,
						...runsCounts,
						percentiles: runsPercentiles,
						groups: ofRuns.groups.map((group) => ({
							id: group.id,
							facts: group.facts,
							...groupSpan(`runs v1's group ${group.id}`, ofRuns.points.filter((point) => point.group === group.id)),
							percentiles: { time_per_repetition_ns: summary(group.percentiles.time_per_repetition_ns), bytes_per_second: summary(group.percentiles.bytes_per_second) },
						})),
						sections: ofRuns.sections,
						newest_points: (runsPoints as ApiRunsPoint[]).slice(-NEWEST_RUNS),
					};
		const requestsV1 =
			ofRequests === undefined
				? undefined
				: {
						method: sources.requests.method,
						definitions: sources.requests.definitions,
						phases: sources.requests.phases,
						percentiles: sources.requests.percentiles,
						histogram: sources.requests.histogram,
						request_facts: sources.requests.request_facts,
						split_on: sources.requests.split_on,
						left_out: sources.requests.left_out,
						...requestsCounts,
						recorded: ofRequests.recorded,
						pool: ofRequests.pool,
						groups: ofRequests.groups.map((group) => ({
							id: group.id,
							facts: group.facts,
							...groupSpan(`requests v1's group ${group.id}`, ofRequests.points.filter((point) => point.group === group.id)),
							pool: group.pool,
						})),
						newest_points: (requestsPoints as ApiRequestsPoint[]).slice(-NEWEST_RUNS),
					};
		files.set(
			seriesPath(id),
			apiJson(
				{
					schema: SCHEMA_IDS.series,
					schema_url: at(schemaPath("series")),
					index: at(INDEX_PATH),
					...head,
					newest_runs: NEWEST_RUNS,
					months: entries,
					derivations: { ...(runsV1 === undefined ? {} : { runs_v1: runsV1 }), ...(requestsV1 === undefined ? {} : { requests_v1: requestsV1 }) },
				},
				shapes.series,
			),
		);
	}

	files.set(
		LIST_PATH,
		apiJson({
			schema: SCHEMA_IDS["series-list"],
			schema_url: at(schemaPath("series-list")),
			index: at(INDEX_PATH),
			url: at(LIST_PATH),
			count: rows.length,
			newest_run_started_at: newest,
			definition: SERIES_DEFINITION,
			runs_read: read.runs_read,
			unreadable: read.unreadable.map((run): Unreadable => ({ ...run, evidence: evidence(run.path) })),
			methods: {
				runs_v1: {
					method: sources.runsV1.method,
					definitions: sources.runsV1.definitions,
					split_on: sources.runsV1.split_on,
					left_out: sources.runsV1.left_out,
					not_split_on: sources.runsV1.not_split_on,
					sections: [...sources.runsV1.sections].sort((a, b) => compareText(a.section, b.section)),
				},
				requests_v1: {
					method: sources.requests.method,
					definitions: sources.requests.definitions,
					phases: sources.requests.phases,
					percentiles: sources.requests.percentiles,
					histogram: sources.requests.histogram,
					request_facts: sources.requests.request_facts,
					split_on: sources.requests.split_on,
					left_out: sources.requests.left_out,
				},
			},
			series: rows,
		}, shapes["series-list"]),
	);

	// Each benchmark's list of Series: its rows of the list, in the list's order (benchmark first), each as the list writes it. A Series of a
	// benchmark whose name the address does not take, or whose row is longer than ROW_BYTES, is in the list alone, and counted.
	const ofBenchmark = new Map<string, Row[]>();
	let inNoBenchmarkList = 0;
	for (const row of rows) {
		if (!BENCHMARK_FILE_NAME.test(row.benchmark)) {
			inNoBenchmarkList++;
			continue;
		}
		const known = ofBenchmark.get(row.benchmark);
		if (known === undefined) ofBenchmark.set(row.benchmark, [row]);
		else known.push(row);
	}
	const benchmarkEntries: Array<{ name: string; url: string; series: number; runs: number; newest_run_started_at: string | null }> = [];
	for (const [name, ofIt] of [...ofBenchmark].sort(([a], [b]) => compareText(a, b))) {
		// Of the rows of at most ROW_BYTES, in the list's order, as many as fit in LIST_BYTES; the first that does not, and every one after it, left out.
		const listed: Row[] = [];
		let used = 0;
		let full = false;
		for (const row of ofIt) {
			if (encoder.encode(JSON.stringify(row)).length > ROW_BYTES) continue;
			const bytes = listedBytes(row);
			if (full || used + bytes > LIST_BYTES) {
				full = true;
				continue;
			}
			used += bytes;
			listed.push(row);
		}
		inNoBenchmarkList += ofIt.length - listed.length;
		let newestListed: string | null = null;
		for (const row of listed) if (newestListed === null || compareText(row.newest_run_started_at, newestListed) > 0) newestListed = row.newest_run_started_at;
		const url = at(benchmarkPath(name));
		files.set(
			benchmarkPath(name),
			apiJson(
				{
					schema: SCHEMA_IDS.benchmark,
					schema_url: at(schemaPath("benchmark")),
					index: at(INDEX_PATH),
					url,
					benchmark: name,
					count: listed.length,
					left_out: ofIt.length - listed.length,
					newest_run_started_at: newestListed,
					series: listed,
				},
				shapes.benchmark,
			),
		);
		benchmarkEntries.push({ name, url, series: listed.length, runs: listed.reduce((total, row) => total + row.runs, 0), newest_run_started_at: newestListed });
	}
	// The table of contents' list of benchmarks: in name order, as many as fit in BENCHMARKS_LISTED_BYTES; every benchmark keeps its list all the same.
	const benchmarksListed: typeof benchmarkEntries = [];
	let listedSoFar = 0;
	for (const entry of benchmarkEntries) {
		const bytes = listedBytes(entry);
		if (listedSoFar + bytes > BENCHMARKS_LISTED_BYTES) break;
		listedSoFar += bytes;
		benchmarksListed.push(entry);
	}

	const prices = [...sources.prices].sort((a, b) => compareText(a.path, b.path));
	const priceEntries: Array<{ date: string; path: string; url: string }> = [];
	for (const price of prices) {
		const date = priceDate(price.path);
		if (files.has(pricePath(date))) throw new Error(`two price files for ${date}`);
		files.set(pricePath(date), price.bytes);
		priceEntries.push({ date, path: price.path, url: at(pricePath(date)) });
	}

	for (const { name } of API_SCHEMAS) {
		const bytes = sources.schemas.get(name);
		if (bytes === undefined) throw new Error(`no schema ${name}`);
		files.set(schemaPath(name), bytes);
	}

	const rounds = recentRounds(sources.bootFiles, series, at);

	files.set(
		INDEX_PATH,
		apiJson({
			schema: SCHEMA_IDS.index,
			schema_url: at(schemaPath("index")),
			url: at(INDEX_PATH),
			about: ABOUT,
			versioning: VERSIONING,
			figures: FIGURES,
			months: MONTHS,
			layout: LAYOUT,
			docs: sources.docs,
			newest_run_started_at: newest,
			recent_rounds: { about: ROUNDS, rounds: rounds.rounds, left_out: rounds.left_out },
			series: {
				url: at(LIST_PATH),
				schema_url: at(schemaPath("series-list")),
				count: rows.length,
				series_file_schema_url: at(schemaPath("series")),
				month_file_schema_url: at(schemaPath("series-month")),
				series_file_url_template: at(seriesPath("{id}")),
				about: SERIES_FILES,
				definition: SERIES_DEFINITION,
			},
			benchmarks: {
				about: BENCHMARKS,
				schema_url: at(schemaPath("benchmark")),
				benchmark_file_url_template: at(benchmarkPath("{benchmark}")),
				count: benchmarkEntries.length,
				unlisted: benchmarkEntries.length - benchmarksListed.length,
				left_out: inNoBenchmarkList,
				list: benchmarksListed,
			},
			prices: {
				schema_url: at(schemaPath("prices")),
				newest: priceEntries.length === 0 ? null : priceEntries[priceEntries.length - 1],
				files: priceEntries,
			},
			schemas: API_SCHEMAS.map(({ name, describes }) => ({ name, describes, url: at(schemaPath(name)) })),
			evidence: { about: EVIDENCE, blob_url_template: `${base}/blobs/sha256/{hex}` },
		}, shapes.index),
	);

	return new Map(
		[...files.entries()].sort(([a], [b]) => compareText(a, b)).map(([path, content]) => [path, typeof content === "string" ? encoder.encode(content) : content] as const),
	);
}

/**
 * Throws unless every list of Runs the tree leaves out of a Series file is
 * exactly what a reader recovers from the Series' points, in time order, by
 * the Method's own rule (methods/runs/v1/index.ts stat(), deriveSeries();
 * methods/requests/v1/index.ts deriveSeries()), for each Method that derives
 * the Series:
 *
 * - the Runs behind runs v1's percentiles of time per repetition, for the
 *   Series or a group: its counted points (every counted Run has a time per
 *   repetition, an infinite one written null included);
 * - behind its percentiles of bytes per second: its counted points whose
 *   bytes_per_repetition is not null (a Method v1 only observes a finite
 *   positive one, so null means none);
 * - a group's Runs, under either Method: the points of its letter;
 * - runs v1's differed: one entry per pair of consecutive points, from the
 *   earlier to the later, in order, which the month files file by the later.
 *
 * And a percentile is null exactly when no point qualifies, with count the
 * number that do.
 */
function recoverable(id: string, ofRuns: RunsDerivation | undefined, ofRequests: RequestsDerivation | undefined): void {
	const ids = (points: readonly { run: string }[]): string[] => points.map((point) => point.run);
	const same = (what: string, held: readonly string[] | undefined, recovered: readonly string[]): void => {
		if (canonicalJson(held ?? []) !== canonicalJson(recovered)) {
			throw new Error(`Series ${id}: ${what} lists other Runs than its points recover (${held?.length ?? 0} held, ${recovered.length} recovered); the tree leaves that list out, so it must be recoverable`);
		}
	};
	const stat = (what: string, held: Stat | null, recovered: string[]): void => {
		if (held === null) {
			if (recovered.length > 0) throw new Error(`Series ${id}: ${what} is null, yet ${recovered.length} of its points qualify`);
			return;
		}
		if (held.count !== held.runs.length) throw new Error(`Series ${id}: ${what} counts ${held.count} Runs and lists ${held.runs.length}`);
		same(what, held.runs, recovered);
	};
	if (ofRuns !== undefined) {
		const percentiles = (what: string, held: RunsDerivation["percentiles"], points: readonly RunsPoint[]): void => {
			stat(`runs v1's ${what}percentiles of time_per_repetition_ns`, held.time_per_repetition_ns, ids(points.filter((point) => point.counted)));
			stat(`runs v1's ${what}percentiles of bytes_per_second`, held.bytes_per_second, ids(points.filter((point) => point.counted && point.bytes_per_repetition !== null)));
		};
		percentiles("", ofRuns.percentiles, ofRuns.points);
		let grouped = 0;
		for (const group of ofRuns.groups) {
			const members = ofRuns.points.filter((point) => point.group === group.id);
			grouped += members.length;
			same(`runs v1's group ${group.id}`, group.runs, ids(members));
			percentiles(`group ${group.id}'s `, group.percentiles, members);
		}
		if (grouped !== ofRuns.points.length) throw new Error(`Series ${id}: runs v1's groups hold ${grouped} of its ${ofRuns.points.length} points`);
		if (ofRuns.differed.length !== Math.max(ofRuns.points.length - 1, 0)) throw new Error(`Series ${id}: runs v1 has ${ofRuns.differed.length} differed entries for ${ofRuns.points.length} points`);
		ofRuns.differed.forEach((entry, i) => {
			if (entry.from !== ofRuns.points[i]?.run || entry.to !== ofRuns.points[i + 1]?.run) throw new Error(`Series ${id}: runs v1's differed entry ${i} is not of points ${i} and ${i + 1}`);
		});
	}
	if (ofRequests !== undefined) {
		let requested = 0;
		for (const group of ofRequests.groups) {
			const members = ofRequests.points.filter((point) => point.group === group.id);
			requested += members.length;
			same(`requests v1's group ${group.id}`, group.runs, ids(members));
		}
		if (requested !== ofRequests.points.length) throw new Error(`Series ${id}: requests v1's groups hold ${requested} of its ${ofRequests.points.length} points`);
	}
}

/**
 * Requests v1's points as the tree writes them: each point's group_through as
 * it stood through that point's Run, named group_through_as_of_run, since it
 * is not always the Derivation's group_through. The Method writes a point's
 * group's pooled figures only when the Series has more than one group, so
 * when a Run that started later first brings a second group, every earlier point's
 * group_through turns from null into its group's figures, and would change
 * the month files of every earlier month. Before that first Run of a second
 * group, though, every Run is of the first group, and its group's figures are
 * the Series' own: through. The tree writes null there, whatever came later,
 * and a reader recovers the Derivation's value as through, for those points
 * only, when the Series has more than one group. Everywhere else the two are
 * the same, null included: null for a point of a group that has had no
 * counted Run yet, although through, the other groups' figures, is not.
 * Throws when the Derivation holds anything else.
 */
function asOfRun(id: string, derivation: RequestsDerivation): AsOfRunPoint[] {
	const points = derivation.points;
	const first = points.findIndex((point) => point.group !== points[0]?.group);
	return points.map((point, i) => {
		const { group_through: groupThrough, ...rest } = point;
		if (first < 0 && groupThrough !== null) throw new Error(`Series ${id}: requests v1's point ${i} holds a group_through in a Series of one group`);
		if (first >= 0 && i < first && canonicalJson(groupThrough) !== canonicalJson(point.through)) {
			throw new Error(`Series ${id}: requests v1's point ${i}, before the Series' first Run of a second group, holds a group_through other than its through`);
		}
		return { ...rest, group_through_as_of_run: first >= 0 && i < first ? null : groupThrough };
	});
}

function pointCounts(points: ReadonlyArray<{ counted: boolean }>): { counted_runs: number; failed_runs: number } {
	const counted = points.filter((point) => point.counted).length;
	return { counted_runs: counted, failed_runs: points.length - counted };
}

function summary(stat: Stat | null): StatSummary | null {
	return stat === null ? null : { count: stat.count, p5: stat.p5, p50: stat.p50, p95: stat.p95 };
}

function withoutHistogram(pooled: Stats & { histogram?: unknown }): Stats {
	const { histogram: _histogram, ...stats } = pooled;
	return stats;
}

/**
 * A file's text: JSON with a final newline. An object is written one member
 * per line, indented two spaces. An array of objects is written one object
 * per line, each whole on its line (a Series' row, a point, a group); any
 * other array is written on one line. Numbers are written as JSON.stringify
 * writes them, as the Derivations were, so each reads back as the same
 * number, digit for digit.
 *
 * The order of every object's members is fixed, whatever order the input
 * held them in: the members its schema lists come first, in the schema's
 * order (the order the files were designed in), and any other member, such as
 * a key of a free-form object (parameters, a group's facts, the Methods'
 * definitions, a Service's inputs), after them, in JavaScript's default
 * string order, by UTF-16 code unit (byte order for the ASCII names in use).
 * Without a schema every object's members are in that order. The order of
 * the schemas' properties thus fixes the files' bytes: tests/api-golden.test.ts
 * shows any change to it.
 */
export function apiJson(value: unknown, schema?: unknown): string {
	const root = isJson(schema) ? schema : {};
	return `${write(value, "", schema, root)}\n`;
}

type Json = Record<string, unknown>;

function isJson(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A schema with its $ref followed, within the same document. */
function follow(node: unknown, root: Json): Json | undefined {
	let current = node;
	for (let depth = 0; depth < 64; depth++) {
		if (!isJson(current)) return undefined;
		if (typeof current.$ref !== "string") return current;
		const ref = current.$ref;
		if (!ref.startsWith("#")) throw new Error(`a schema refers to ${ref}, outside itself`);
		current = ref
			.slice(1)
			.split("/")
			.filter((part) => part !== "")
			.map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
			.reduce<unknown>((at, part) => (isJson(at) ? at[part] : undefined), root);
	}
	throw new Error("a schema's $ref goes round in a circle");
}

/** branch()'s answers, by kind and schema node: a file has many objects of one schema. */
const branches = new Map<(schema: Json) => boolean, WeakMap<Json, Json | null>>();

/** The first schema among node and its anyOf or oneOf branches that is of the given kind. */
function branch(node: unknown, root: Json, kind: (schema: Json) => boolean): Json | undefined {
	if (!isJson(node)) return undefined;
	let known = branches.get(kind);
	if (known === undefined) {
		known = new WeakMap();
		branches.set(kind, known);
	}
	const cached = known.get(node);
	if (cached !== undefined) return cached ?? undefined;
	const found = findBranch(node, root, kind);
	known.set(node, found ?? null);
	return found;
}

function findBranch(node: unknown, root: Json, kind: (schema: Json) => boolean): Json | undefined {
	const schema = follow(node, root);
	if (schema === undefined) return undefined;
	if (kind(schema)) return schema;
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = schema[key];
		if (!Array.isArray(branches)) continue;
		for (const item of branches) {
			const found = branch(item, root, kind);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

const describesObject = (schema: Json): boolean => schema.type === "object" || isJson(schema.properties) || "additionalProperties" in schema;
const describesArray = (schema: Json): boolean => schema.type === "array" || "items" in schema || "prefixItems" in schema;

/** Where an object's members go: the members its schema lists, in order, with their schemas; and the schema of any other member. */
interface Layout {
	listed: string[];
	/** Each listed member's name as JSON. */
	quoted: string[];
	schemas: unknown[];
	isListed: ReadonlySet<string>;
	others: unknown;
}

const NO_SCHEMA: Layout = { listed: [], quoted: [], schemas: [], isListed: new Set(), others: undefined };
const layouts = new WeakMap<Json, Layout>();

function layoutOf(node: unknown, root: Json): Layout {
	const schema = branch(node, root, describesObject);
	if (schema === undefined) return NO_SCHEMA;
	let layout = layouts.get(schema);
	if (layout === undefined) {
		const properties = isJson(schema.properties) ? schema.properties : {};
		const listed = Object.keys(properties);
		layout = {
			listed,
			quoted: listed.map((key) => JSON.stringify(key)),
			schemas: listed.map((key) => properties[key]),
			isListed: new Set(listed),
			others: schema.additionalProperties,
		};
		layouts.set(schema, layout);
	}
	return layout;
}

/** An object's members in their written order, each with the schema it is written by. */
function members(value: Json, node: unknown, root: Json): Array<[string, unknown, unknown]> {
	const { listed, schemas, isListed, others } = layoutOf(node, root);
	const out: Array<[string, unknown, unknown]> = [];
	for (let i = 0; i < listed.length; i++) {
		const key = listed[i] as string;
		if (Object.hasOwn(value, key) && value[key] !== undefined) out.push([key, value[key], schemas[i]]);
	}
	const keys = Object.keys(value);
	if (keys.length === out.length) return out;
	const rest = keys.filter((key) => !isListed.has(key) && value[key] !== undefined).sort(compareText);
	for (const key of rest) out.push([key, value[key], others]);
	return out;
}

/** The schema of an array's item at index. */
function itemSchema(node: unknown, root: Json, index: number): unknown {
	const schema = branch(node, root, describesArray);
	if (schema === undefined) return undefined;
	if (Array.isArray(schema.prefixItems) && index < schema.prefixItems.length) return schema.prefixItems[index];
	return schema.items;
}

function write(value: unknown, indent: string, schema: unknown, root: Json): string {
	if (value === undefined) throw new Error("undefined has no JSON");
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (value.length > 0 && value.every(isJson)) {
			return `[\n${value.map((item, i) => `${inner}${line(item, itemSchema(schema, root, i), root)}`).join(",\n")}\n${indent}]`;
		}
		return line(value, schema, root);
	}
	const entries = members(value as Json, schema, root);
	if (entries.length === 0) return "{}";
	return `{\n${entries.map(([key, item, itemSchema]) => `${inner}${JSON.stringify(key)}: ${write(item, inner, itemSchema, root)}`).join(",\n")}\n${indent}}`;
}

/** A value on one line, as JSON.stringify writes it, with every object's members in their written order. */
function line(value: unknown, schema: unknown, root: Json): string {
	if (value === null || typeof value !== "object") {
		if (value === undefined) throw new Error("undefined has no JSON");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		const array = branch(schema, root, describesArray);
		const prefix = array !== undefined && Array.isArray(array.prefixItems) ? array.prefixItems : [];
		const items = array?.items;
		let out = "[";
		for (let i = 0; i < value.length; i++) {
			if (i > 0) out += ",";
			out += line(value[i], i < prefix.length ? prefix[i] : items, root);
		}
		return `${out}]`;
	}
	const object = value as Json;
	const { listed, quoted, schemas, isListed, others } = layoutOf(schema, root);
	let out = "{";
	let present = 0;
	for (let i = 0; i < listed.length; i++) {
		const key = listed[i] as string;
		if (!Object.hasOwn(object, key)) continue;
		present++;
		const item = object[key];
		if (item === undefined) continue;
		out += `${out.length > 1 ? "," : ""}${quoted[i]}:${line(item, schemas[i], root)}`;
	}
	const keys = Object.keys(object);
	if (keys.length > present) {
		for (const key of keys.filter((name) => !isListed.has(name)).sort(compareText)) {
			const item = object[key];
			if (item === undefined) continue;
			out += `${out.length > 1 ? "," : ""}${JSON.stringify(key)}:${line(item, others, root)}`;
		}
	}
	return `${out}}`;
}
