/**
 * The data API, version 1: a tree of small static JSON files cut from the
 * Derivations of Method runs v1 and Method requests v1 (and, when given, of
 * Method ops v1, Method requests v2, Method economics v1 and Method findings
 * v1), the price files and the boot summaries, laid out as it is served from
 * the API's host (ADR-0030):
 *
 *     v1/index.json                    the table of contents, what a Series is, and the newest rounds of boots
 *     v1/series.json                   one row per Series, what a Series is, the Run files read, and each Method's own words
 *     v1/benchmarks/<benchmark>.json   one benchmark's rows of the list, byte for byte in files of one update
 *     v1/findings.json                 the ranked list of Method findings v1's findings in full (when cut from findings v1)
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
 * The four Methods of 2026-12-02 add no kind of file, so a tree cut from
 * them needs no deploy of the edge first: under derivations in a Series file
 * each its block (ops_v1 and requests_v2 with their pools, histograms and
 * newest points; economics_v1, the Series' figures and the prices they cite,
 * without the Runs behind its basis, which are runs v1's counted points of
 * its group; findings_v1, the Series' findings); ops_v1's and requests_v2's
 * points in the month files (requests v2's group_through as of each Run, as
 * requests v1's); a summary of each in every row (at most ROW_METRICS of ops
 * v1's metrics); their words once in the list of every Series; and in the
 * table of contents each Method with its count of Series, and the first
 * findings (FINDINGS_LISTED, FINDINGS_LISTED_BYTES). A Run of a Series
 * requests v2 derives is failed in the rounds of boots when requests v2 does
 * not count it, as requests v1 decides for its own.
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

import { type EconomicsFile, type Figure, normalizeSeriesEconomics, type SeriesEconomics } from "../../methods/economics/v1";
import type { Finding, FindingsFile } from "../../methods/findings/v1";
import type { Finding as FindingV2, FindingsFile as FindingsV2File } from "../../methods/findings/v2";
import type { MetricSummary, DerivationsFile as OpsFile, SeriesDerivation as OpsDerivation, Point as OpsPoint, Pool as OpsPool } from "../../methods/ops/v1";
import type { DerivationsFile as ProbesFile, SeriesDerivation as ProbesDerivation, Point as ProbesPoint, Pool as ProbesPool } from "../../methods/probes/v1";
import type { DerivationsFile as RequestsFile, SeriesDerivation as RequestsDerivation, Point as RequestsPoint, Stats } from "../../methods/requests/v1/output";
import type { DerivationsFile as RequestsV2File, SeriesDerivation as RequestsV2Derivation, Point as RequestsV2Point } from "../../methods/requests/v2";
import { BENCHMARK_NAME, BENCHMARK_NAME_CHARACTERS } from "../../infra/runs/api-bucket";
import { isServedKey } from "../../infra/runs/public-blobs";
import { canonicalJson, compareText } from "../../methods/run";
import type { DerivationsFile as RunsFile, SeriesDerivation as RunsDerivation, Point as RunsPoint, Stat } from "../../methods/runs/v1/output";
import { type CitedRun, compareSeries, SERIES_DEFINITION, type SeriesIdentity, seriesId, type UnreadableRun } from "../../methods/series";
import { API_SCHEMAS } from "./api-schemas";
import {
	buildEconomicsWindows,
	buildOpsWindows,
	buildProbesWindows,
	buildRequestsWindows,
	buildRunsWindows,
	compactCpu,
	compactUnitFigures,
	type CompactCpu,
	type CompactOpMetric,
	ECONOMICS_UNIT_FIGURE_KEYS,
	type EconomicsUnitFigures,
	type OpsWindowPool,
	summarizeWindowFindingsV2,
	WINDOW_NAMES,
	windowBounds,
	type WindowName,
	type WindowRecords,
} from "./api-windows";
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
 * 4, since 2026-12-08: every Series file gains sliding-window × group
 * stratification (windows: 1d, 7d, 30d, 365d with by_group) across every
 * Method, the tree publishes compact per-window catalog files
 * (v1/windows/<window>.json) linked with sha256 and bytes from v1/index.json,
 * and Method findings v2 (dated full-timeline findings) is published at
 * v1/findings-v2.json and under derivations.findings_v2 beside findings_v1.
 * No month file's bytes changed.
 */
export const LAYOUT = 4;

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
	findings: "ledgermath.api.findings/1",
	"findings-v2": "ledgermath.api.findings/2",
	window: "ledgermath.api.window/1",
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
 * string a Run holds, can put a benchmark's list over its ceiling (1,024,000
 * bytes, scripts/lib/api-check.ts), which would stop every publish: its head
 * takes a few hundred bytes more. Raised from 250,000 on 2026-12-02 after the
 * 7x7 cross-Region S3 mesh brought http_get (250 Series, ~514 KB) and
 * s3_throughput (240 Series, ~422 KB) past 250 KB (~55 KB and ~40 KB gzipped).
 */
export const LIST_BYTES = 1_000_000;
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
/**
 * The most metrics of Method ops v1 a row gives (derivations.ops_v1.pool.metrics),
 * of those whose names take at most METRIC_NAME_CHARACTERS, in name order;
 * the rest are counted (metrics_left_out) and are in the Series' file. A
 * benchmark names its metrics, as many as it likes, so this bounds what a
 * benchmark's metrics can add to its row: net_region_mesh gives the most on
 * 2026-12-02, two.
 */
export const ROW_METRICS = 8;
/** The most characters of a metric's name a row gives it by (each a-z, 0-9 or _, one byte as written). */
export const METRIC_NAME_CHARACTERS = 64;
/**
 * The most findings of Method findings v1 the table of contents lists
 * (findings.list), in its rank order: of those whose entry takes at most
 * FINDING_BYTES, as many as fit in FINDINGS_LISTED_BYTES, each counted as its
 * bytes as JSON with no white space and 6 more, and FINDINGS_LISTED at most;
 * the first that does not fit and every one after it are counted (unlisted).
 * An entry's summary names its Series' benchmark and params, which its Runs
 * give, so these bound what the findings can add to the table of contents.
 * Every Series' findings, each in full, are in its file.
 */
export const FINDINGS_LISTED = 50;
export const FINDINGS_LISTED_BYTES = 24_000;
export const FINDING_BYTES = 2_048;
/**
 * The most bytes one finding entry (with its Series' file url) may take,
 * written as JSON with no white space, to be listed in v1/findings.json, and
 * the most bytes v1/findings.json gives its findings in all (each counted as
 * its bytes as JSON with no white space and 6 more). The first that does not
 * fit and every one after it, and any longer entry, are left out and counted
 * (left_out), and stay in their Series' files: so no number of findings and
 * no string a Run holds can put v1/findings.json over its 1,000,000-byte
 * ceiling.
 */
export const FINDINGS_FILE_FINDING_BYTES = 16_384;
export const FINDINGS_FILE_BYTES = 950_000;
/** The bytes a row of a list, or an entry of the table of contents' list of benchmarks, is counted as against its budget: as JSON with no white space, and 6 more. */
export const listedBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length + 6;

export const schemaPath = (name: SchemaName): string => `v1/schemas/${name}.schema.json`;
export const benchmarkPath = (name: string): string => `v1/benchmarks/${name}.json`;
export const seriesPath = (id: string): string => `v1/series/${id}.json`;
export const monthPath = (id: string, month: string): string => `v1/series/${id}/${month}.json`;
export const pricePath = (date: string): string => `v1/prices/${date}.json`;
export const INDEX_PATH = "v1/index.json";
export const LIST_PATH = "v1/series.json";
export const FINDINGS_PATH = "v1/findings.json";
export const FINDINGS_V2_PATH = "v1/findings-v2.json";
export const windowPath = (window: WindowName): string => `v1/windows/${window}.json`;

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
	"that is why no object in the schemas index, series-list, benchmark, findings, findings-v2, window, series and series-month forbids members it does not list. A new Method, or a new version of one, is a new key beside the old ones. " +
	"A change that would break a reader is published as v2, beside v1. The price files are the exception: each is the day's price file as LedgerMath keeps it, byte for byte, " +
	"and follows its own schema, ledgermath.prices/1, whose root and LedgerMath's own objects are closed (AWS's objects within it are open).";
export const FIGURES =
	"Every number is exactly as the Methods' Derivations hold it: nothing is rounded, and nothing is computed that the Derivations do not hold, " +
	"apart from counts of a Series' Runs (in all, in a month, in a group, counted and not) and of the boots they were made on, " +
	"the start times of its oldest and newest Run (in all, in a month, in a group), taken from its points, " +
	"the counts of each benchmark's Series and of their Runs and the start of their newest Run, and how many Series are in no benchmark's list (benchmarks), " +
	"each month file's sha256 and size in bytes, and the counts of each of the newest rounds of boots (recent_rounds), taken from the boot summaries and the points; " +
	"a row of a list and the table of contents give some of a Method's figures and words again, chosen (a few metrics, a few prices, the first findings), never changed, and count a Series' findings. " +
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
	"(c) as (a), and in that month and every later one the points after the late Run may change only what depends on earlier Runs: their group, and the through and group_through_as_of_run of requests v1 and requests v2 " +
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
	"A Run is failed when it is not counted by the Method of requests that derives its Series (Method requests v1 or Method requests v2, which derive no Series in common), for a Run of a Series of requests, or by Method runs v1, for a Run of any other Series: " +
	"so a Run of requests that exited 4, a request having failed, is failed only when that Method does not count it, though runs v1 does not count it either way, " +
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
/** What the table of contents lists of Method findings v1's findings, in the API's own words: v1/index.json's findings.about. */
export const FINDINGS =
	"Method findings v1 reads the figures of every Series and says what a reader should know of them, each finding by a fixed rule, ranked by severity, kind and size. " +
	`list gives, in that order, of the findings whose entry takes at most ${FINDING_BYTES} bytes written as JSON with no white space, as many as fit in ${FINDINGS_LISTED_BYTES} bytes, ` +
	`each counted as those bytes and 6 more, and ${FINDINGS_LISTED} at most: each with its id, kind, severity, Series and the address of the Series' file (url), and its summary. ` +
	"count is how many findings there are, and unlisted how many list does not give. " +
	"url gives the full ranked list of findings (v1/findings.json), and each Series' file gives its own findings in full, under derivations.findings_v1, with the figures each was read from and the rule's thresholds.";
/** What the table of contents lists of Method findings v2's findings, in the API's own words: v1/index.json's findings.about when findings v2 is published. */
export const FINDINGS_V2 =
	"Method findings v2 reads the figures of every Series and emits dated full-timeline findings (each with started_at and ended_at in UTC from its underlying Runs), ranked by severity, kind and size. " +
	`list gives, in that order, of the findings whose entry takes at most ${FINDING_BYTES} bytes written as JSON with no white space, as many as fit in ${FINDINGS_LISTED_BYTES} bytes, ` +
	`each counted as those bytes and 6 more, and ${FINDINGS_LISTED} at most: each with its id, kind, severity, started_at, ended_at, Series and the address of the Series' file (url), and its summary. ` +
	"count is how many findings there are, and unlisted how many list does not give. " +
	"url gives the full ranked list of findings (v1/findings-v2.json), and each Series' file gives its own findings in full, under derivations.findings_v2, with the figures each was read from and the rule's thresholds.";
/** What the sliding-window catalog files hold, in the API's own words: v1/index.json's windows.about. */
export const WINDOWS_ABOUT =
	"Four fixed sliding windows (1d, 7d, 30d and 365d) anchored to generated_at: a Run belongs to a window when its start time lies between generated_at minus the window length and generated_at, inclusive. " +
	"Each file (v1/windows/<window>.json) lists compact per-Method summaries for every Series in that window (without histograms or per-group breakdowns); each Series' file holds the full window and by_group stratification under every derivation's windows object.";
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
	/** Method requests v1's: the Series of requests that end in response_ended. */
	requests: RequestsFile;
	/** Method ops v1's, when it is given: the Series whose streams tally op_histograms. */
	ops?: OpsFile | null;
	/** Method requests v2's, when it is given: the Series of requests that end in http_op_ended, none of them requests v1's. */
	requestsV2?: RequestsV2File | null;
	/** Method probes v1's, when it is given: the Series whose streams emit ec2_probe events. */
	probes?: ProbesFile | null;
	/** Method economics v1's, when it is given: every Series of runs v1, priced. */
	economics?: EconomicsFile | null;
	/** Method findings v1's, when it is given: the findings read from runs v1's and economics v1's figures. */
	findings?: FindingsFile | null;
	/** Method findings v2's, when it is given: full-timeline dated findings read from runs v1's and economics v1's figures. */
	findingsV2?: FindingsV2File | null;
	/** Optional reduced stream records (by Run id) for exact histogram and probe pooling across arbitrary sliding windows and groups. */
	records?: WindowRecords | null;
	/** Optional ISO-8601 UTC anchor for sliding windows; defaults deterministically to newest_run_started_at. */
	generatedAt?: string | null;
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
	return {
		index: shape("index"),
		"series-list": shape("series-list"),
		benchmark: shape("benchmark"),
		findings: shape("findings"),
		"findings-v2": shape("findings-v2"),
		window: shape("window"),
		series: shape("series"),
		"series-month": shape("series-month"),
	};
}

/** The schema a file of the tree is written by, from its path; undefined for a file the build copies (a price file, a schema) or no file of the tree. */
export function writtenSchemaOf(path: string): WrittenSchema | undefined {
	if (path === INDEX_PATH) return "index";
	if (path === LIST_PATH) return "series-list";
	if (path === FINDINGS_PATH) return "findings";
	if (path === FINDINGS_V2_PATH) return "findings-v2";
	if (/^v1\/windows\/(?:1d|7d|30d|365d)\.json$/.test(path)) return "window";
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
export function readDerivations<T extends { method: { name: string; version: number } }>(path: string, name: T["method"]["name"], version = 1): T {
	let value: unknown;
	try {
		value = parseStrictJson(new Uint8Array(readFileSync(path)), { exactNumbers: true });
	} catch (error) {
		throw new Error(`${path} cannot be read exactly: ${error instanceof Error ? error.message : String(error)}`);
	}
	const file = value as { schema?: unknown; method?: { name?: unknown; version?: unknown }; derivations?: unknown; findings?: unknown } | null;
	if (file === null || typeof file !== "object" || file.schema !== "ledgermath.derivations/1") throw new Error(`${path} is not a ledgermath.derivations/1 file`);
	// Every Method's file lists its Derivations; findings v1's lists its findings.
	const list = name === "findings" ? file.findings : file.derivations;
	if (file.method?.name !== name || file.method.version !== version || !Array.isArray(list)) {
		throw new Error(`${path} is not the output of Method ${name} version ${version}, the version of it the API is cut from`);
	}
	return file as unknown as T;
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

/** One metric of Method ops v1 pooled, as a row gives it: its figures without the histogram behind them. */
type RowMetric = MetricSummary & { runs: number };

interface RowOpsV1 {
	method: OpsFile["method"];
	counted_runs: number;
	failed_runs: number;
	groups: number;
	pool: {
		runs: number;
		/** At most ROW_METRICS metrics, those of names of at most METRIC_NAME_CHARACTERS, in name order. */
		metrics: Record<string, RowMetric>;
		/** The pool's metrics not in metrics. */
		metrics_left_out: number;
		bytes_per_second: OpsPool["bytes_per_second"];
	};
}

interface RowRequestsV2 {
	method: RequestsV2File["method"];
	counted_runs: number;
	failed_runs: number;
	groups: number;
	pool: { runs: number; requests: number; failed: number; phases: Partial<Record<string, Stats>> };
}

interface RowProbesV1 {
	method: ProbesFile["method"];
	counted_runs: number;
	failed_runs: number;
	groups: number;
	pool: ProbesPool;
}

/** The figures a row gives of Method economics v1's Derivation of a Series: each covered figure's value, null when it is not covered or does not apply. */
export const ROW_ECONOMICS = ["usd_per_hour", "total_usd_per_hour", "usd_per_gb_s", "usd_per_10k_iops", "usd_per_1m_ops", "compute_usd_per_1m_ops", "transfer_usd_per_gb"] as const;
/** The core-aware figures a row gives for single-threaded CPU Series under per_physical_core and per_vcpu. */
export const ROW_UNIT_ECONOMICS = ECONOMICS_UNIT_FIGURE_KEYS;

interface RowEconomicsV1 {
	method: EconomicsFile["method"];
	covered: boolean;
	figures: Record<(typeof ROW_ECONOMICS)[number], number | null>;
	cpu: CompactCpu | null;
	per_physical_core: EconomicsUnitFigures | null;
	per_vcpu: EconomicsUnitFigures | null;
}

/** The severities and kinds of Method findings v1 and v2, in their order: what a row counts a Series' findings by. */
export const FINDING_SEVERITIES = ["high", "medium", "info"] as const;
export const FINDING_KINDS = ["code_or_kernel_shift", "cloud_drift", "multimodal_levels", "best_value"] as const;
export const FINDING_V2_KINDS = ["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"] as const;

interface RowFindingsV1 {
	method: FindingsFile["method"];
	count: number;
	by_severity: Record<(typeof FINDING_SEVERITIES)[number], number>;
	by_kind: Record<(typeof FINDING_KINDS)[number], number>;
}

interface RowFindingsV2 {
	method: FindingsV2File["method"];
	count: number;
	by_severity: Record<(typeof FINDING_SEVERITIES)[number], number>;
	by_kind: Record<(typeof FINDING_V2_KINDS)[number], number>;
}

export interface Row extends SeriesIdentity {
	url: string;
	runs: number;
	/** The distinct boots its points name. */
	boots: number;
	oldest_run_started_at: string;
	newest_run_started_at: string;
	/** Each Method that derives the Series: runs v1 derives every one, requests v1 and v2 the Series of requests, ops v1 those of operations, probes v1 those of ec2_probe events, economics v1, findings v1 and findings v2 every Series of runs v1. */
	derivations: {
		runs_v1?: RowRunsV1;
		requests_v1?: RowRequestsV1;
		ops_v1?: RowOpsV1;
		requests_v2?: RowRequestsV2;
		probes_v1?: RowProbesV1;
		economics_v1?: RowEconomicsV1;
		findings_v1?: RowFindingsV1;
		findings_v2?: RowFindingsV2;
	};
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
/** A point of requests v2 as the tree writes it: as requests v1's, its group_through as it stood through its own Run (asOfRun()). */
type AsOfRunV2Point = Omit<RequestsV2Point, "group_through"> & { group_through_as_of_run: RequestsV2Point["group_through"] };
type ApiOpsPoint = Pick<OpsPoint, "run" | "path"> & Linked & Omit<OpsPoint, "run" | "path">;
type ApiProbesPoint = Pick<ProbesPoint, "run" | "path"> & Linked & Omit<ProbesPoint, "run" | "path">;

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
 * it lists, its point's: failed when the Method of requests that derives its
 * Series does not count it (requests v1 or requests v2, which derive no
 * Series in common), or runs v1, for any other; in no Series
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
	// Each Run's point: its boot, and whether the Method that decides for its Series counts it (the Method of requests that derives the Series,
	// requests v1 or requests v2, which derive no Series in common, else runs v1).
	const points = new Map<string, { boot: string; counted: boolean }>();
	for (const derived of series.values()) {
		const decides = derived.requests_v1 ?? derived.requests_v2 ?? derived.runs_v1;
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
	/** The points of the first Method that gave it (runs v1, then requests v1, ops v1, requests v2, probes v1): every Method's points are of the same Runs, in the same order, with the same starts and boots. */
	points: ReadonlyArray<{ run: string; path: string; started_at: string; boot: string }>;
	runs_v1?: RunsDerivation;
	requests_v1?: RequestsDerivation;
	ops_v1?: OpsDerivation;
	requests_v2?: RequestsV2Derivation;
	probes_v1?: ProbesDerivation;
}

/** The Methods whose Derivations hold a point per Run, by their key in the tree, in the order the tree gives them. */
export const POINT_METHODS = ["runs_v1", "requests_v1", "ops_v1", "requests_v2", "probes_v1"] as const;
export type PointMethod = (typeof POINT_METHODS)[number];
/** Each such Method's name in words. */
export const METHOD_WORDS: Readonly<Record<PointMethod | "economics_v1" | "findings_v1", string>> = {
	runs_v1: "runs v1",
	requests_v1: "requests v1",
	ops_v1: "ops v1",
	requests_v2: "requests v2",
	probes_v1: "probes v1",
	economics_v1: "economics v1",
	findings_v1: "findings v1",
};

type PointDerivation = RunsDerivation | RequestsDerivation | OpsDerivation | RequestsV2Derivation | ProbesDerivation;

/** Each point-bearing Method's file given, by key, in POINT_METHODS' order. */
function pointFiles(sources: Pick<ApiSources, "runsV1" | "requests" | "ops" | "requestsV2" | "probes">): Array<{ key: PointMethod; file: { runs_read: number; unreadable: readonly UnreadableRun[]; derivations: readonly PointDerivation[] } }> {
	return [
		{ key: "runs_v1" as const, file: sources.runsV1 },
		{ key: "requests_v1" as const, file: sources.requests },
		...(sources.ops ? [{ key: "ops_v1" as const, file: sources.ops }] : []),
		...(sources.requestsV2 ? [{ key: "requests_v2" as const, file: sources.requestsV2 }] : []),
		...(sources.probes ? [{ key: "probes_v1" as const, file: sources.probes }] : []),
	];
}

/**
 * Every Series any Method derives, by id: the tree holds each one, whichever
 * Methods derive it. Throws when a Method gives a Series without a key of
 * LedgerMath's (a target and a service), one whose id is not 12 hex digits or
 * not its key's (seriesId(): the Series is LedgerMath's own, and no Method
 * names one otherwise), a Series twice, or when two Methods that derive one
 * Series give it different keys, cite different Runs for it, or give points
 * of other starts or boots; or when requests v1 and requests v2 both derive
 * one Series, which neither version does (each claims the Series whose
 * requests end in its own events), so that no Series' requests are given
 * twice.
 */
export function derivedSeries(sources: Pick<ApiSources, "runsV1" | "requests" | "ops" | "requestsV2" | "probes">): Map<string, DerivedSeries> {
	const derived = new Map<string, DerivedSeries>();
	const take = (slot: PointMethod, derivation: PointDerivation): void => {
		const name = METHOD_WORDS[slot];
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
		const other = METHOD_WORDS[POINT_METHODS.find((one) => known[one] !== undefined) as PointMethod];
		if (canonicalJson(known.identity) !== canonicalJson(derivation.series)) throw new Error(`${other} and ${name} describe Series ${id} differently`);
		if (canonicalJson(known.runs) !== canonicalJson(derivation.runs)) throw new Error(`${other} and ${name} cite different Runs for Series ${id}`);
		const points: ReadonlyArray<{ started_at: string; boot: string }> = derivation.points;
		if (points.length !== known.points.length || points.some((point, i) => point.started_at !== known.points[i]?.started_at || point.boot !== known.points[i]?.boot)) {
			throw new Error(`${other} and ${name} give Series ${id} points of other starts or boots`);
		}
		if ((slot === "requests_v2" && known.requests_v1 !== undefined) || (slot === "requests_v1" && known.requests_v2 !== undefined)) {
			throw new Error(`requests v1 and requests v2 both derive Series ${id}: each version derives only the Series whose requests end in its own events, so that no Series' requests are given twice`);
		}
		(known as unknown as Record<PointMethod, PointDerivation>)[slot] = derivation;
	};
	for (const { key, file } of pointFiles(sources)) for (const derivation of file.derivations) take(key, derivation);
	return derived;
}

/**
 * The Run files the Methods read, and those no Method could read: which Run
 * files can be read is decided before any Method runs (methods/series.ts,
 * readRuns()), so every Method given the same Runs reports the same. Throws
 * when two do not.
 */
export function runFilesRead(sources: Pick<ApiSources, "runsV1" | "requests" | "ops" | "requestsV2" | "probes">): { runs_read: number; unreadable: UnreadableRun[] } {
	const sorted = (list: readonly UnreadableRun[]): UnreadableRun[] => [...list].sort((a, b) => compareText(a.path, b.path));
	const runs = sorted(sources.runsV1.unreadable);
	for (const { key, file } of pointFiles(sources).slice(1)) {
		if (sources.runsV1.runs_read !== file.runs_read || canonicalJson(runs) !== canonicalJson(sorted(file.unreadable))) {
			throw new Error(
				`runs v1 read ${sources.runsV1.runs_read} Run files, ${sources.runsV1.unreadable.length} unreadable, and ${METHOD_WORDS[key]} ${file.runs_read}, ${file.unreadable.length} unreadable: ` +
					"the Methods are given the same Runs, and which can be read is decided before any of them runs",
			);
		}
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
	const economicsOf = economicsBySeries(sources, series);
	const findingsOf = findingsBySeries(sources, series);
	const findingsV2Of = findingsV2BySeries(sources, series);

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
	const link = <P extends RunsPoint | AsOfRunPoint | OpsPoint | AsOfRunV2Point | ProbesPoint>(id: string, cited: readonly CitedRun[], points: readonly P[]) =>
		points.map((point, i) => {
			const run = cited[i];
			if (run === undefined || run.id !== point.run || run.path !== point.path) throw new Error(`Series ${id}: point ${i} is not the Run cited at ${i}`);
			const { run: runId, path, ...rest } = point;
			return { run: runId, path, sha256: run.sha256, evidence: evidence(path), boot_summary: bootSummary(point.boot), ...rest };
		});

	const ordered = [...series.values()].sort((a, b) => compareSeries(a.identity, b.identity));
	let newest: string | null = null;
	for (const derived of ordered) {
		const latest = derived.points[derived.points.length - 1]?.started_at;
		if (latest !== undefined && (newest === null || compareText(latest, newest) > 0)) newest = latest;
	}
	const generatedAt = sources.generatedAt ?? newest;
	const boundsMap = windowBounds(generatedAt);
	const windowRows: Record<WindowName, Json[]> = { "1d": [], "7d": [], "30d": [], "365d": [] };
	const rows: Row[] = [];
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
		const ofRuns = derived.runs_v1;
		const ofRequests = derived.requests_v1;
		const ofOps = derived.ops_v1;
		const ofRequestsV2 = derived.requests_v2;
		const ofProbes = derived.probes_v1;
		const ofEconomics = economicsOf.get(id);
		// Findings v1 and v2 read every Series of runs v1: one with no finding has an empty list.
		const ofFindings = sources.findings && ofRuns !== undefined ? (findingsOf.get(id) ?? []) : undefined;
		const ofFindingsV2 = sources.findingsV2 && ofRuns !== undefined ? (findingsV2Of.get(id) ?? []) : undefined;
		recoverable(id, ofRuns, ofRequests);
		recoverableToo(id, ofRuns, ofOps, ofRequestsV2, ofProbes, ofEconomics);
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
		const opsCounts = ofOps === undefined ? undefined : pointCounts(ofOps.points);
		const requestsV2Counts = ofRequestsV2 === undefined ? undefined : pointCounts(ofRequestsV2.points);
		const probesCounts = ofProbes === undefined ? undefined : pointCounts(ofProbes.points);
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
				...(ofOps === undefined || !sources.ops
					? {}
					: { ops_v1: { method: sources.ops.method, ...(opsCounts as { counted_runs: number; failed_runs: number }), groups: ofOps.groups.length, pool: opsRowPool(ofOps.pool) } }),
				...(ofRequestsV2 === undefined || !sources.requestsV2
					? {}
					: {
							requests_v2: {
								method: sources.requestsV2.method,
								...(requestsV2Counts as { counted_runs: number; failed_runs: number }),
								groups: ofRequestsV2.groups.length,
								pool: {
									runs: ofRequestsV2.pool.runs,
									requests: ofRequestsV2.pool.requests,
									failed: ofRequestsV2.pool.failed,
									phases: Object.fromEntries(Object.entries(ofRequestsV2.pool.phases).map(([phase, pooled]) => [phase, withoutHistogram(pooled as Stats)])),
								},
							},
						}),
				...(ofProbes === undefined || !sources.probes
					? {}
					: { probes_v1: { method: sources.probes.method, ...(probesCounts as { counted_runs: number; failed_runs: number }), groups: ofProbes.groups.length, pool: ofProbes.pool } }),
				...(ofEconomics === undefined || !sources.economics ? {} : { economics_v1: economicsRow(sources.economics.method, ofEconomics) }),
				...(ofFindings === undefined || !sources.findings ? {} : { findings_v1: findingsRow(sources.findings.method, ofFindings) }),
				...(ofFindingsV2 === undefined || !sources.findingsV2 ? {} : { findings_v2: findingsV2Row(sources.findingsV2.method, ofFindingsV2) }),
			},
		});

		const runsPoints = ofRuns === undefined ? undefined : (link<RunsPoint>(id, ofRuns.runs, ofRuns.points) satisfies ApiRunsPoint[]);
		const requestsPoints = ofRequests === undefined ? undefined : (link<AsOfRunPoint>(id, ofRequests.runs, asOfRun(id, "requests v1", ofRequests.points)) satisfies ApiRequestsPoint[]);
		const opsPoints = ofOps === undefined ? undefined : (link<OpsPoint>(id, ofOps.runs, ofOps.points) satisfies ApiOpsPoint[]);
		const requestsV2Points = ofRequestsV2 === undefined ? undefined : link<AsOfRunV2Point>(id, ofRequestsV2.runs, asOfRun(id, "requests v2", ofRequestsV2.points));
		const probesPoints = ofProbes === undefined ? undefined : (link<ProbesPoint>(id, ofProbes.runs, ofProbes.points) satisfies ApiProbesPoint[]);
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
							...(opsPoints === undefined || !sources.ops ? {} : { ops_v1: { method: sources.ops.method, points: opsPoints.slice(from, to) } }),
							...(requestsV2Points === undefined || !sources.requestsV2 ? {} : { requests_v2: { method: sources.requestsV2.method, points: requestsV2Points.slice(from, to) } }),
							...(probesPoints === undefined || !sources.probes ? {} : { probes_v1: { method: sources.probes.method, points: probesPoints.slice(from, to) } }),
						},
					},
					shapes["series-month"],
				),
			);
			files.set(monthPath(id, month), bytes);
			entries.push({ month, url, ...span, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
		}

		const runsWindows = ofRuns === undefined ? undefined : buildRunsWindows(ofRuns, boundsMap);
		const requestsWindows = ofRequests === undefined ? undefined : buildRequestsWindows(ofRequests, boundsMap, sources.records?.requestsV1);
		const opsWindows = ofOps === undefined || !sources.ops ? undefined : buildOpsWindows(ofOps, boundsMap, sources.records);
		const requestsV2Windows = ofRequestsV2 === undefined || !sources.requestsV2 ? undefined : buildRequestsWindows(ofRequestsV2, boundsMap, sources.records?.requestsV2);
		const probesWindows = ofProbes === undefined || !sources.probes ? undefined : buildProbesWindows(ofProbes, boundsMap, sources.records);
		const economicsWindows = ofEconomics === undefined || !sources.economics || runsWindows === undefined ? undefined : buildEconomicsWindows(ofEconomics, runsWindows);

		for (const w of WINDOW_NAMES) {
			const leadW = runsWindows?.[w] ?? requestsWindows?.[w] ?? opsWindows?.[w] ?? requestsV2Windows?.[w] ?? probesWindows?.[w];
			if (leadW === undefined) continue;
			windowRows[w].push({
				id,
				url: head.url,
				...identity,
				runs: leadW.runs,
				counted_runs: leadW.counted_runs,
				failed_runs: leadW.failed_runs,
				groups: leadW.groups,
				derivations: {
					...(runsWindows === undefined
						? {}
						: {
								runs_v1: {
									method: sources.runsV1.method,
									runs: runsWindows[w].runs,
									counted_runs: runsWindows[w].counted_runs,
									failed_runs: runsWindows[w].failed_runs,
									groups: runsWindows[w].groups,
									percentiles: runsWindows[w].percentiles,
								},
							}),
					...(requestsWindows === undefined
						? {}
						: {
								requests_v1: {
									method: sources.requests.method,
									runs: requestsWindows[w].runs,
									counted_runs: requestsWindows[w].counted_runs,
									failed_runs: requestsWindows[w].failed_runs,
									groups: requestsWindows[w].groups,
									pool: {
										runs: requestsWindows[w].pool.runs,
										requests: requestsWindows[w].pool.requests,
										failed: requestsWindows[w].pool.failed,
										phases: requestsWindows[w].pool.phases,
									},
								},
							}),
					...(opsWindows === undefined || !sources.ops
						? {}
						: {
								ops_v1: {
									method: sources.ops.method,
									runs: opsWindows[w].runs,
									counted_runs: opsWindows[w].counted_runs,
									failed_runs: opsWindows[w].failed_runs,
									groups: opsWindows[w].groups,
									pool: opsWindowRowPool(opsWindows[w].pool),
								},
							}),
					...(requestsV2Windows === undefined || !sources.requestsV2
						? {}
						: {
								requests_v2: {
									method: sources.requestsV2.method,
									runs: requestsV2Windows[w].runs,
									counted_runs: requestsV2Windows[w].counted_runs,
									failed_runs: requestsV2Windows[w].failed_runs,
									groups: requestsV2Windows[w].groups,
									pool: {
										runs: requestsV2Windows[w].pool.runs,
										requests: requestsV2Windows[w].pool.requests,
										failed: requestsV2Windows[w].pool.failed,
										phases: requestsV2Windows[w].pool.phases,
									},
								},
							}),
					...(probesWindows === undefined || !sources.probes
						? {}
						: {
								probes_v1: {
									method: sources.probes.method,
									runs: probesWindows[w].runs,
									counted_runs: probesWindows[w].counted_runs,
									failed_runs: probesWindows[w].failed_runs,
									groups: probesWindows[w].groups,
									pool: probesWindows[w].pool,
								},
							}),
					...(economicsWindows === undefined || !sources.economics
						? {}
						: {
								economics_v1: {
									method: sources.economics.method,
									covered: economicsWindows[w].covered,
									basis_runs: economicsWindows[w].basis_runs,
									figures: economicsWindows[w].figures,
									cpu: economicsWindows[w].cpu,
									per_physical_core: compactUnitFigures(economicsWindows[w].per_physical_core),
									per_vcpu: compactUnitFigures(economicsWindows[w].per_vcpu),
								},
							}),
					...(ofFindingsV2 === undefined || !sources.findingsV2 ? {} : { findings_v2: summarizeWindowFindingsV2(ofFindingsV2, boundsMap[w]) }),
				},
			});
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
						windows: runsWindows,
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
						windows: requestsWindows,
					};
		const opsV1 =
			ofOps === undefined || !sources.ops
				? undefined
				: {
						method: sources.ops.method,
						definitions: sources.ops.definitions,
						percentiles: sources.ops.percentiles,
						histogram: sources.ops.histogram,
						split_on: sources.ops.split_on,
						left_out: sources.ops.left_out,
						...opsCounts,
						pool: ofOps.pool,
						groups: ofOps.groups.map((group) => ({
							id: group.id,
							facts: group.facts,
							...groupSpan(`ops v1's group ${group.id}`, ofOps.points.filter((point) => point.group === group.id)),
							pool: group.pool,
						})),
						newest_points: (opsPoints as ApiOpsPoint[]).slice(-NEWEST_RUNS),
						windows: opsWindows,
					};
		const requestsV2 =
			ofRequestsV2 === undefined || !sources.requestsV2
				? undefined
				: {
						method: sources.requestsV2.method,
						definitions: sources.requestsV2.definitions,
						phases: sources.requestsV2.phases,
						percentiles: sources.requestsV2.percentiles,
						histogram: sources.requestsV2.histogram,
						request_facts: sources.requestsV2.request_facts,
						split_on: sources.requestsV2.split_on,
						left_out: sources.requestsV2.left_out,
						...requestsV2Counts,
						recorded: ofRequestsV2.recorded,
						pool: ofRequestsV2.pool,
						groups: ofRequestsV2.groups.map((group) => ({
							id: group.id,
							facts: group.facts,
							...groupSpan(`requests v2's group ${group.id}`, ofRequestsV2.points.filter((point) => point.group === group.id)),
							pool: group.pool,
						})),
						newest_points: (requestsV2Points as NonNullable<typeof requestsV2Points>).slice(-NEWEST_RUNS),
						windows: requestsV2Windows,
					};
		const probesV1 =
			ofProbes === undefined || !sources.probes
				? undefined
				: {
						method: sources.probes.method,
						definitions: sources.probes.definitions,
						split_on: sources.probes.split_on,
						left_out: sources.probes.left_out,
						...probesCounts,
						pool: ofProbes.pool,
						groups: ofProbes.groups.map((group) => ({
							id: group.id,
							facts: group.facts,
							...groupSpan(`probes v1's group ${group.id}`, ofProbes.points.filter((point) => point.group === group.id)),
							pool: group.pool,
						})),
						newest_points: (probesPoints as ApiProbesPoint[]).slice(-NEWEST_RUNS),
						windows: probesWindows,
					};
		const economicsV1 =
			ofEconomics === undefined || !sources.economics
				? undefined
				: { ...economicsBlock(sources.economics, ofEconomics), ...(economicsWindows === undefined ? {} : { windows: economicsWindows }) };
		const findingsV1 =
			ofFindings === undefined || !sources.findings
				? undefined
				: { method: sources.findings.method, definitions: sources.findings.definitions, thresholds: sources.findings.thresholds, inputs: sources.findings.inputs, findings: ofFindings };
		const findingsV2 =
			ofFindingsV2 === undefined || !sources.findingsV2
				? undefined
				: { method: sources.findingsV2.method, definitions: sources.findingsV2.definitions, thresholds: sources.findingsV2.thresholds, inputs: sources.findingsV2.inputs, findings: ofFindingsV2 };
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
					derivations: {
						...(runsV1 === undefined ? {} : { runs_v1: runsV1 }),
						...(requestsV1 === undefined ? {} : { requests_v1: requestsV1 }),
						...(opsV1 === undefined ? {} : { ops_v1: opsV1 }),
						...(requestsV2 === undefined ? {} : { requests_v2: requestsV2 }),
						...(probesV1 === undefined ? {} : { probes_v1: probesV1 }),
						...(economicsV1 === undefined ? {} : { economics_v1: economicsV1 }),
						...(findingsV1 === undefined ? {} : { findings_v1: findingsV1 }),
						...(findingsV2 === undefined ? {} : { findings_v2: findingsV2 }),
					},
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
				...methodHeaders(sources),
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

	// The list of findings: Method findings v1 (v1/findings.json) and Method findings v2 (v1/findings-v2.json), bounded by FINDINGS_FILE_FINDING_BYTES and FINDINGS_FILE_BYTES.
	if (sources.findings) {
		files.set(FINDINGS_PATH, apiJson(findingsDocument(sources.findings, series, at), shapes.findings));
	}
	if (sources.findingsV2) {
		files.set(FINDINGS_V2_PATH, apiJson(findingsV2Document(sources.findingsV2, series, at), shapes["findings-v2"]));
	}

	// Compact per-window catalog files (v1/windows/1d.json, 7d.json, 30d.json, 365d.json).
	const windowLinks: Record<WindowName, { url: string; sha256: string; bytes: number }> = {} as Record<WindowName, { url: string; sha256: string; bytes: number }>;
	for (const w of WINDOW_NAMES) {
		const path = windowPath(w);
		const url = at(path);
		const bounds = boundsMap[w];
		const bytes = encoder.encode(
			apiJson(
				{
					schema: SCHEMA_IDS.window,
					schema_url: at(schemaPath("window")),
					index: at(INDEX_PATH),
					url,
					layout: LAYOUT,
					generated_at: generatedAt,
					window: w,
					start: bounds.start,
					end: bounds.end,
					series_count: windowRows[w].length,
					series: windowRows[w],
				},
				shapes.window,
			),
		);
		files.set(path, bytes);
		windowLinks[w] = { url, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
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
			windows: {
				about: WINDOWS_ABOUT,
				schema_url: at(schemaPath("window")),
				generated_at: generatedAt,
				"1d": windowLinks["1d"],
				"7d": windowLinks["7d"],
				"30d": windowLinks["30d"],
				"365d": windowLinks["365d"],
			},
			evidence: { about: EVIDENCE, blob_url_template: `${base}/blobs/sha256/{hex}` },
			methods: methodEntries(sources, series, economicsOf),
			...(sources.findingsV2
				? {
						findings: findingsFeedV2(
							sources.findingsV2,
							series,
							at,
							sources.findings ? at(FINDINGS_PATH) : undefined,
							sources.findings ? at(schemaPath("findings")) : undefined,
						),
					}
				: sources.findings
					? { findings: findingsFeed(sources.findings, series, at) }
					: {}),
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
 * Throws unless what the tree leaves out of a Series file is recoverable for
 * the Methods beside runs v1 and requests v1 (recoverable() holds those):
 *
 * - a group's Runs, under ops v1 or requests v2: the points of its letter,
 *   every point in one group;
 * - the Runs behind economics v1's basis: runs v1's counted points of the
 *   group economics v1 names (group_id), as runs v1 cites them, in order;
 *   none when it names none. Those are the Runs behind that group's
 *   percentiles of time per repetition, which economics v1 reads.
 */
function recoverableToo(id: string, ofRuns: RunsDerivation | undefined, ofOps: OpsDerivation | undefined, ofRequestsV2: RequestsV2Derivation | undefined, ofProbes: ProbesDerivation | undefined, ofEconomics: SeriesEconomics | undefined): void {
	const ids = (points: readonly { run: string }[]): string[] => points.map((point) => point.run);
	const methods: Array<[string, OpsDerivation | RequestsV2Derivation | ProbesDerivation | undefined]> = [
		["ops v1", ofOps],
		["requests v2", ofRequestsV2],
		["probes v1", ofProbes],
	];
	for (const [name, method] of methods) {
		if (method === undefined) continue;
		const points: ReadonlyArray<{ run: string; group: string }> = method.points;
		let grouped = 0;
		for (const group of method.groups) {
			const members = points.filter((point) => point.group === group.id);
			grouped += members.length;
			if (canonicalJson(group.runs) !== canonicalJson(ids(members))) {
				throw new Error(`Series ${id}: ${name}'s group ${group.id} lists other Runs than its points recover (${group.runs.length} held, ${members.length} recovered); the tree leaves that list out, so it must be recoverable`);
			}
		}
		if (grouped !== points.length) throw new Error(`Series ${id}: ${name}'s groups hold ${grouped} of its ${points.length} points`);
	}
	if (ofEconomics !== undefined) {
		if (ofRuns === undefined) throw new Error(`Series ${id}: economics v1 prices it, but runs v1 does not derive it`);
		const behind = ofEconomics.group_id === null ? [] : ofRuns.points.flatMap((point, i) => (point.counted && point.group === ofEconomics.group_id ? [ofRuns.runs[i]] : []));
		if (canonicalJson(ofEconomics.runs) !== canonicalJson(behind)) {
			throw new Error(
				`Series ${id}: economics v1 cites other Runs (${ofEconomics.runs.length}) than runs v1's counted points of its group ${String(ofEconomics.group_id)} (${behind.length}); the tree leaves that list out, so it must be recoverable`,
			);
		}
	}
}

/**
 * Economics v1's Derivation of each Series, by id. Throws when it prices a
 * Series runs v1 does not derive, a Series twice, or one it describes
 * otherwise than runs v1; when it leaves out a Series of runs v1 (it prices
 * every one, covered or not); or when the price files it read are not the
 * ones the tree copies, which the table of contents lists: the list of every
 * Series leaves out economics v1's list of the files it read, which must
 * therefore be those, each the very bytes it read (the sha256 it records of
 * each), so that every price a figure cites is the price the tree serves.
 */
function economicsBySeries(sources: Pick<ApiSources, "economics" | "prices">, series: ReadonlyMap<string, DerivedSeries>): Map<string, SeriesEconomics> {
	const out = new Map<string, SeriesEconomics>();
	const file = sources.economics;
	if (!file) return out;
	for (const derivation of file.derivations) {
		const id = derivation.series.id;
		const known = series.get(id);
		if (known?.runs_v1 === undefined) throw new Error(`economics v1 prices Series ${JSON.stringify(id)}, which runs v1 does not derive: it prices every Series of runs v1, and no other`);
		if (out.has(id)) throw new Error(`economics v1 has Series ${id} twice`);
		if (canonicalJson(known.identity) !== canonicalJson(derivation.series)) throw new Error(`runs v1 and economics v1 describe Series ${id} differently`);
		out.set(id, normalizeSeriesEconomics(derivation));
	}
	for (const [id, known] of series) if (known.runs_v1 !== undefined && !out.has(id)) throw new Error(`economics v1 does not price Series ${id} of runs v1: it prices every Series of runs v1, covered or not`);
	const read = file.price_files.map((one) => one.path).sort(compareText);
	const copied = sources.prices.map((one) => one.path).sort(compareText);
	if (canonicalJson(read) !== canonicalJson(copied)) {
		throw new Error(
			`economics v1 read ${read.length} price files (${read.join(", ") || "none"}), and the tree copies ${copied.length} (${copied.join(", ") || "none"}): ` +
				"the list of every Series leaves out the files economics v1 read, which must be the ones the table of contents lists",
		);
	}
	const bytesOf = new Map(sources.prices.map((one) => [one.path, one.bytes]));
	for (const one of file.price_files) {
		const copiedHash = `sha256:${createHash("sha256").update(bytesOf.get(one.path) as Uint8Array).digest("hex")}`;
		if (one.sha256 !== copiedHash) {
			throw new Error(
				`economics v1 read ${one.path} as ${String(one.sha256)}, and the tree would copy other bytes at that path (${copiedHash}): ` +
					"the prices its figures cite may not be the prices the tree serves, so derive economics v1 again from the price files the tree copies",
			);
		}
	}
	return out;
}

/**
 * Findings v1's findings of each Series, by id, in its rank order: those its
 * by_series lists. Throws when it lists a finding of a Series runs v1 does
 * not derive, names a finding it does not hold, holds one id twice, or does
 * not list a finding under its Series (and a best_value under its
 * runner-up's too).
 */
function findingsBySeries(sources: Pick<ApiSources, "findings">, series: ReadonlyMap<string, DerivedSeries>): Map<string, Finding[]> {
	const out = new Map<string, Finding[]>();
	const file = sources.findings;
	if (!file) return out;
	const byId = new Map<string, Finding>();
	for (const finding of file.findings) {
		if (byId.has(finding.id)) throw new Error(`findings v1 holds the finding ${finding.id} twice`);
		byId.set(finding.id, finding);
	}
	for (const [id, listed] of Object.entries(file.by_series)) {
		if (series.get(id)?.runs_v1 === undefined) throw new Error(`findings v1 lists findings of Series ${JSON.stringify(id)}, which runs v1 does not derive`);
		out.set(
			id,
			listed.map((one) => {
				const finding = byId.get(one);
				if (finding === undefined) throw new Error(`findings v1 lists the finding ${JSON.stringify(one)} under Series ${id}, and holds no such finding`);
				return finding;
			}),
		);
	}
	for (const finding of file.findings) {
		for (const id of [finding.series_id, ...(finding.kind === "best_value" ? [finding.runner_up.series_id] : [])]) {
			if (!(file.by_series[id] ?? []).includes(finding.id)) throw new Error(`findings v1 does not list its finding ${finding.id} under Series ${id}, which it is of`);
		}
	}
	return out;
}

/** Findings v2's findings of each Series, by id, in its rank order. */
function findingsV2BySeries(sources: Pick<ApiSources, "findingsV2">, series: ReadonlyMap<string, DerivedSeries>): Map<string, FindingV2[]> {
	const out = new Map<string, FindingV2[]>();
	const file = sources.findingsV2;
	if (!file) return out;
	const byId = new Map<string, FindingV2>();
	for (const finding of file.findings) {
		if (byId.has(finding.id)) throw new Error(`findings v2 holds the finding ${finding.id} twice`);
		byId.set(finding.id, finding);
	}
	for (const [id, listed] of Object.entries(file.by_series)) {
		if (series.get(id)?.runs_v1 === undefined) throw new Error(`findings v2 lists findings of Series ${JSON.stringify(id)}, which runs v1 does not derive`);
		out.set(
			id,
			listed.map((one) => {
				const finding = byId.get(one);
				if (finding === undefined) throw new Error(`findings v2 lists the finding ${JSON.stringify(one)} under Series ${id}, and holds no such finding`);
				return finding;
			}),
		);
	}
	for (const finding of file.findings) {
		for (const id of [finding.series_id, ...(finding.kind === "best_value" ? [finding.runner_up.series_id] : [])]) {
			if (!(file.by_series[id] ?? []).includes(finding.id)) throw new Error(`findings v2 does not list its finding ${finding.id} under Series ${id}, which it is of`);
		}
	}
	return out;
}

/** Method ops v1's window pool as a compact window-catalog row gives it: at most ROW_METRICS metrics of at most METRIC_NAME_CHARACTERS, in name order, plus metrics_left_out. */
function opsWindowRowPool(pool: OpsWindowPool): { runs: number; metrics: Record<string, CompactOpMetric>; metrics_left_out: number; bytes_per_second: OpsPool["bytes_per_second"] } {
	const names = Object.keys(pool.metrics);
	const listed = names
		.filter((name) => name.length <= METRIC_NAME_CHARACTERS)
		.sort(compareText)
		.slice(0, ROW_METRICS);
	return {
		runs: pool.runs,
		metrics: Object.fromEntries(listed.map((name) => [name, pool.metrics[name] as CompactOpMetric])),
		metrics_left_out: names.length - listed.length,
		bytes_per_second: pool.bytes_per_second,
	};
}

/** Method ops v1's pool as a row gives it: its counts, at most ROW_METRICS metrics without their histograms (those of names of at most METRIC_NAME_CHARACTERS, in name order), how many it leaves out, and the bytes per second. */
function opsRowPool(pool: OpsPool): RowOpsV1["pool"] {
	const names = Object.keys(pool.metrics);
	const listed = names
		.filter((name) => name.length <= METRIC_NAME_CHARACTERS)
		.sort(compareText)
		.slice(0, ROW_METRICS);
	return {
		runs: pool.runs,
		metrics: Object.fromEntries(listed.map((name) => [name, withoutHistogram(pool.metrics[name] as OpsPool["metrics"][string])])),
		metrics_left_out: names.length - listed.length,
		bytes_per_second: pool.bytes_per_second,
	};
}

/** A figure's value when it is covered; null when it is not, or does not apply. */
const figureValue = (figure: Figure | null): number | null => (figure !== null && figure.covered ? figure.value : null);

/** Method economics v1's Derivation of a Series as a row gives it: whether the instance is priced, each of ROW_ECONOMICS' figures' values, compact CPU topology, and core-aware summary figures. */
function economicsRow(method: EconomicsFile["method"], of: SeriesEconomics): RowEconomicsV1 {
	return {
		method,
		covered: of.covered,
		figures: Object.fromEntries(ROW_ECONOMICS.map((name) => [name, figureValue(of.ratios[name])])) as RowEconomicsV1["figures"],
		cpu: compactCpu(of.cpu),
		per_physical_core: compactUnitFigures(of.per_physical_core),
		per_vcpu: compactUnitFigures(of.per_vcpu),
	};
}

/** A Series' findings as a row gives them: how many, by severity and by kind. */
function findingsRow(method: FindingsFile["method"], of: readonly Finding[]): RowFindingsV1 {
	const count = <K extends string>(keys: readonly K[], of_: (finding: Finding) => string): Record<K, number> =>
		Object.fromEntries(keys.map((key) => [key, of.filter((finding) => of_(finding) === key).length])) as Record<K, number>;
	return { method, count: of.length, by_severity: count(FINDING_SEVERITIES, (finding) => finding.severity), by_kind: count(FINDING_KINDS, (finding) => finding.kind) };
}

/** A Series' findings v2 as a row gives them: how many, by severity and by kind. */
function findingsV2Row(method: FindingsV2File["method"], of: readonly FindingV2[]): RowFindingsV2 {
	const count = <K extends string>(keys: readonly K[], of_: (finding: FindingV2) => string): Record<K, number> =>
		Object.fromEntries(keys.map((key) => [key, of.filter((finding) => of_(finding) === key).length])) as Record<K, number>;
	return { method, count: of.length, by_severity: count(FINDING_SEVERITIES, (finding) => finding.severity), by_kind: count(FINDING_V2_KINDS, (finding) => finding.kind) };
}

/** Method economics v1's Derivation of a Series as its file gives it: the Method's words and constants, then the Derivation without its Series (the file's own) and the Runs behind its basis (recoverableToo()). */
function economicsBlock(file: EconomicsFile, of: SeriesEconomics) {
	const { method: _method, series: _series, runs: _runs, ...rest } = of;
	return { method: file.method, definitions: file.definitions, constants: file.constants, ...rest };
}

/** The words of each Method given beside runs v1 and requests v1, as the list of every Series gives them: economics v1's without the price files it read (the table of contents lists them, economicsBySeries()). */
function methodHeaders(sources: Pick<ApiSources, "ops" | "requestsV2" | "probes" | "economics" | "findings" | "findingsV2">) {
	const { ops, requestsV2, probes, economics, findings, findingsV2 } = sources;
	return {
		...(ops ? { ops_v1: { method: ops.method, definitions: ops.definitions, percentiles: ops.percentiles, histogram: ops.histogram, split_on: ops.split_on, left_out: ops.left_out } } : {}),
		...(requestsV2
			? {
					requests_v2: {
						method: requestsV2.method,
						definitions: requestsV2.definitions,
						phases: requestsV2.phases,
						percentiles: requestsV2.percentiles,
						histogram: requestsV2.histogram,
						request_facts: requestsV2.request_facts,
						split_on: requestsV2.split_on,
						left_out: requestsV2.left_out,
					},
				}
			: {}),
		...(probes ? { probes_v1: { method: probes.method, definitions: probes.definitions, split_on: probes.split_on, left_out: probes.left_out } } : {}),
		...(economics ? { economics_v1: { method: economics.method, definitions: economics.definitions, constants: economics.constants, volumes: economics.volumes, regions: economics.regions } } : {}),
		...(findings ? { findings_v1: { method: findings.method, definitions: findings.definitions, thresholds: findings.thresholds, inputs: findings.inputs } } : {}),
		...(findingsV2 ? { findings_v2: { method: findingsV2.method, definitions: findingsV2.definitions, thresholds: findingsV2.thresholds, inputs: findingsV2.inputs } } : {}),
	};
}

/** Each Method the tree is cut from, by its key, with how many Series it derives: v1/index.json's methods. */
function methodEntries(sources: ApiSources, series: ReadonlyMap<string, DerivedSeries>, economicsOf: ReadonlyMap<string, SeriesEconomics>): Array<{ key: string; method: { name: string; version: number }; series: number }> {
	const count = (key: PointMethod): number => [...series.values()].filter((derived) => derived[key] !== undefined).length;
	return [
		{ key: "runs_v1", method: sources.runsV1.method, series: count("runs_v1") },
		{ key: "requests_v1", method: sources.requests.method, series: count("requests_v1") },
		...(sources.ops ? [{ key: "ops_v1", method: sources.ops.method, series: count("ops_v1") }] : []),
		...(sources.requestsV2 ? [{ key: "requests_v2", method: sources.requestsV2.method, series: count("requests_v2") }] : []),
		...(sources.probes ? [{ key: "probes_v1", method: sources.probes.method, series: count("probes_v1") }] : []),
		...(sources.economics ? [{ key: "economics_v1", method: sources.economics.method, series: economicsOf.size }] : []),
		...(sources.findings ? [{ key: "findings_v1", method: sources.findings.method, series: count("runs_v1") }] : []),
		...(sources.findingsV2 ? [{ key: "findings_v2", method: sources.findingsV2.method, series: count("runs_v1") }] : []),
	];
}

/** v1/index.json's findings: Method findings v1's, in its rank order, as many as FINDINGS_LISTED, FINDINGS_LISTED_BYTES and FINDING_BYTES let it list, and how many it does not. */
function findingsFeed(file: FindingsFile, series: ReadonlyMap<string, DerivedSeries>, at: (path: string) => string) {
	const encoder = new TextEncoder();
	const list: Array<{ id: string; kind: string; severity: string; series_id: string; url: string; summary: string }> = [];
	let used = 0;
	let full = false;
	for (const finding of file.findings) {
		if (!series.has(finding.series_id)) throw new Error(`findings v1's finding ${finding.id} is of Series ${finding.series_id}, which no Method derives`);
		const entry = { id: finding.id, kind: finding.kind, severity: finding.severity, series_id: finding.series_id, url: at(seriesPath(finding.series_id)), summary: finding.summary };
		if (encoder.encode(JSON.stringify(entry)).length > FINDING_BYTES) continue;
		const bytes = listedBytes(entry);
		if (full || list.length >= FINDINGS_LISTED || used + bytes > FINDINGS_LISTED_BYTES) {
			full = true;
			continue;
		}
		used += bytes;
		list.push(entry);
	}
	return { about: FINDINGS, url: at(FINDINGS_PATH), schema_url: at(schemaPath("findings")), count: file.findings.length, unlisted: file.findings.length - list.length, list };
}

/** v1/index.json's findings when Method findings v2 is published: points url to v1/findings-v2.json and keeps v1_url when findings v1 is also published. */
function findingsFeedV2(
	file: FindingsV2File,
	series: ReadonlyMap<string, DerivedSeries>,
	at: (path: string) => string,
	v1Url?: string,
	v1SchemaUrl?: string,
) {
	const encoder = new TextEncoder();
	const list: Array<{ id: string; kind: string; severity: string; started_at: string; ended_at: string; series_id: string; url: string; summary: string }> = [];
	let used = 0;
	let full = false;
	for (const finding of file.findings) {
		if (!series.has(finding.series_id)) throw new Error(`findings v2's finding ${finding.id} is of Series ${finding.series_id}, which no Method derives`);
		const entry = {
			id: finding.id,
			kind: finding.kind,
			severity: finding.severity,
			started_at: finding.started_at,
			ended_at: finding.ended_at,
			series_id: finding.series_id,
			url: at(seriesPath(finding.series_id)),
			summary: finding.summary,
		};
		if (encoder.encode(JSON.stringify(entry)).length > FINDING_BYTES) continue;
		const bytes = listedBytes(entry);
		if (full || list.length >= FINDINGS_LISTED || used + bytes > FINDINGS_LISTED_BYTES) {
			full = true;
			continue;
		}
		used += bytes;
		list.push(entry);
	}
	return {
		about: FINDINGS_V2,
		url: at(FINDINGS_V2_PATH),
		schema_url: at(schemaPath("findings-v2")),
		...(v1Url !== undefined ? { v1_url: v1Url } : {}),
		...(v1SchemaUrl !== undefined ? { v1_schema_url: v1SchemaUrl } : {}),
		count: file.findings.length,
		unlisted: file.findings.length - list.length,
		list,
	};
}

/** v1/findings.json: the full ranked list of Method findings v1's findings, each with its Series' file url, bounded by FINDINGS_FILE_FINDING_BYTES and FINDINGS_FILE_BYTES. */
function findingsDocument(file: FindingsFile, series: ReadonlyMap<string, DerivedSeries>, at: (path: string) => string) {
	const encoder = new TextEncoder();
	const listed: Array<Finding & { url: string }> = [];
	let used = 0;
	let full = false;
	for (const finding of file.findings) {
		if (!series.has(finding.series_id)) throw new Error(`findings v1's finding ${finding.id} is of Series ${finding.series_id}, which no Method derives`);
		const entry: Finding & { url: string } = { ...finding, url: at(seriesPath(finding.series_id)) };
		if (encoder.encode(JSON.stringify(entry)).length > FINDINGS_FILE_FINDING_BYTES) continue;
		const bytes = listedBytes(entry);
		if (full || used + bytes > FINDINGS_FILE_BYTES) {
			full = true;
			continue;
		}
		used += bytes;
		listed.push(entry);
	}
	const tally = <K extends string>(keys: readonly K[], of_: (finding: Finding) => string): Record<K, number> =>
		Object.fromEntries(keys.map((key) => [key, listed.filter((finding) => of_(finding) === key).length])) as Record<K, number>;
	return {
		schema: SCHEMA_IDS.findings,
		schema_url: at(schemaPath("findings")),
		index: at(INDEX_PATH),
		url: at(FINDINGS_PATH),
		method: file.method,
		definitions: file.definitions,
		thresholds: file.thresholds,
		inputs: file.inputs,
		count: listed.length,
		left_out: file.findings.length - listed.length,
		by_severity: tally(FINDING_SEVERITIES, (finding) => finding.severity),
		by_kind: tally(FINDING_KINDS, (finding) => finding.kind),
		findings: listed,
	};
}

/** v1/findings-v2.json: the full ranked list of Method findings v2's dated findings, each with its Series' file url, bounded by FINDINGS_FILE_FINDING_BYTES and FINDINGS_FILE_BYTES. */
function findingsV2Document(file: FindingsV2File, series: ReadonlyMap<string, DerivedSeries>, at: (path: string) => string) {
	const encoder = new TextEncoder();
	const listed: Array<FindingV2 & { url: string }> = [];
	let used = 0;
	let full = false;
	for (const finding of file.findings) {
		if (!series.has(finding.series_id)) throw new Error(`findings v2's finding ${finding.id} is of Series ${finding.series_id}, which no Method derives`);
		const entry: FindingV2 & { url: string } = { ...finding, url: at(seriesPath(finding.series_id)) };
		if (encoder.encode(JSON.stringify(entry)).length > FINDINGS_FILE_FINDING_BYTES) continue;
		const bytes = listedBytes(entry);
		if (full || used + bytes > FINDINGS_FILE_BYTES) {
			full = true;
			continue;
		}
		used += bytes;
		listed.push(entry);
	}
	const tally = <K extends string>(keys: readonly K[], of_: (finding: FindingV2) => string): Record<K, number> =>
		Object.fromEntries(keys.map((key) => [key, listed.filter((finding) => of_(finding) === key).length])) as Record<K, number>;
	return {
		schema: SCHEMA_IDS["findings-v2"],
		schema_url: at(schemaPath("findings-v2")),
		index: at(INDEX_PATH),
		url: at(FINDINGS_V2_PATH),
		method: file.method,
		definitions: file.definitions,
		thresholds: file.thresholds,
		inputs: file.inputs,
		count: listed.length,
		left_out: file.findings.length - listed.length,
		by_severity: tally(FINDING_SEVERITIES, (finding) => finding.severity),
		by_kind: tally(FINDING_V2_KINDS, (finding) => finding.kind),
		findings: listed,
	};
}

/**
 * Requests v1's points as the tree writes them, and requests v2's alike (its
 * group_through is made by the same rule): each point's group_through as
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
function asOfRun<P extends { group: string; through: unknown; group_through: unknown }>(id: string, name: string, points: readonly P[]): Array<Omit<P, "group_through"> & { group_through_as_of_run: P["group_through"] }> {
	const first = points.findIndex((point) => point.group !== points[0]?.group);
	return points.map((point, i) => {
		const { group_through: groupThrough, ...rest } = point;
		if (first < 0 && groupThrough !== null) throw new Error(`Series ${id}: ${name}'s point ${i} holds a group_through in a Series of one group`);
		if (first >= 0 && i < first && canonicalJson(groupThrough) !== canonicalJson(point.through)) {
			throw new Error(`Series ${id}: ${name}'s point ${i}, before the Series' first Run of a second group, holds a group_through other than its through`);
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

function withoutHistogram<T extends object>(pooled: T & { histogram?: unknown }): Omit<T, "histogram"> {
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
