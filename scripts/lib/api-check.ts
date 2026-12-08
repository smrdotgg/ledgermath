/**
 * Checks a tree of the data API as it was written to disk (scripts/lib/api.ts),
 * against the Derivations it was cut from, the Runs repository checkout whose
 * evidence it links and the schemas this repository keeps. Every way it fails
 * is a problem; none, and the tree may be kept.
 *
 * It establishes what it checks from the files it opens, by its own reading
 * of the design (ADR-0030): it compares parsed values, member by member and
 * number by number, with what it expects of them, never with what the
 * generator would make of the Derivations. It takes one thing from the
 * generator, its serialiser (writerForm()), and only to hold each file's
 * bytes to the one text the generator writes for that file's own value; that
 * says nothing of the values, which are checked apart. A passing check
 * establishes all of this:
 *
 * - Every JSON file of the tree is strict JSON, as the strictest reader
 *   would read it (strict-json.ts): UTF-8, with no byte-order mark, no
 *   object holding a member name twice, so no two readers can read one file
 *   as two values, and no number a double does not hold exactly, so no
 *   reader's parse changes a figure.
 * - Every file the build writes (all but the price files and the schemas,
 *   which it copies byte for byte) is, byte for byte, what the build writes
 *   for the value it parses to: its members in the build's order, its white
 *   space, numbers and strings as the build writes them. So no file differs
 *   from its one canonical text whatever else is going on: a reordered
 *   object, a space added or a number respelt fails here, though the values
 *   are the same.
 * - The table of contents gives the layout this build writes (LAYOUT).
 * - The tree holds exactly the files it should: the table of contents, the
 *   list, one list per benchmark whose name the address takes (1 to 64
 *   characters, a lower-case letter, then lower-case letters, digits and
 *   underscores), the seven schemas, one Series file per Series of either file of
 *   Derivations, one month file per month in which a Run of that Series
 *   started (UTC, by the Run's start), and one per price file in the
 *   checkout; nothing else. Each is reached from the table of contents by
 *   following the links in the files, or is the list of a benchmark a row
 *   names, at the address the table of contents' template gives; and none is
 *   over its kind's ceiling of bytes (CEILINGS).
 * - Each schema in the tree is byte for byte this repository's and a valid
 *   JSON Schema, every kind of file in the tree is described by one schema
 *   the table of contents lists, and every file matches this repository's
 *   schema of its kind: a price file as the schema is written, the API's own
 *   files with every object closed, so a field the schema does not describe
 *   is a problem here although the published schemas leave objects open for
 *   the fields v1 may gain.
 * - Each month file holds every point of its month's Runs, each equal to
 *   the Derivations' (each Method's, under its key) with what the design
 *   adds (its Run file's sha256, evidence and boot_summary) and, for
 *   requests v1, the Derivation's group_through as it stood through the Run,
 *   as group_through_as_of_run (null before the Series' first Run of a
 *   second group, where the Derivation's is the point's through; the
 *   Derivation's everywhere else); and every one of runs v1's entries for a pair of
 *   consecutive Runs whose later Run started that month. Each Run of a Series
 *   is in exactly one month file, that of the month it started in; each
 *   entry for a pair is filed under the month of its later Run.
 * - Each Series file equals what the Derivations hold for its Series: its
 *   identity, its count of Runs and of the boots its points name, and the
 *   starts of its oldest and newest Run;
 *   newest_runs, the design's 12; its months, exactly the month files of the
 *   tree, each with its address, count of Runs, oldest and newest start, and
 *   the sha256 and size of the month file as the tree holds it;
 *   under derivations, one key per Method that derives the Series, and under
 *   each the Method's words and its summary, value for value (the
 *   percentiles and groups without their lists of Runs; counted and failed
 *   Runs counted from the points, for the Series and for each group, with
 *   each group's oldest and newest start); and the points of the newest 12 Runs,
 *   equal to the same points in the month files and to the Derivations'.
 * - What a Series file leaves out is recoverable from its month files: the
 *   Runs behind each of runs v1's percentiles are the counted points (of
 *   the group), with a bytes_per_repetition for bytes per second; a group's
 *   Runs are the points of its letter, under either Method.
 * - Each point's evidence is that point's: the Run file at its path is in
 *   the checkout, has the point's Run id, boot and start (so the month a
 *   point is filed under is its Run's own), and hashes to its sha256;
 *   evidence is that path's address; boot_summary is the address of that
 *   boot's summary in the checkout (of the regular files a round can read,
 *   each at the path its own contents give, the one of that boot that
 *   started first), or null when there is none, and never an address the
 *   API does not serve. Each Run file the list gives as unreadable is in the checkout with
 *   its sha256, named by its id, at the address its evidence gives.
 * - The list gives what a Series is in LedgerMath's words (the core
 *   definition, ADR-0038), the Run files read and those no Method could read
 *   (sorted by path, with their evidence), the same in both files of
 *   Derivations, once, at its top. Its words for each Method are its file of
 *   Derivations' (runs v1's sections sorted by name); its count and newest
 *   Run are right; it has one row per Series, in the order of benchmark,
 *   target (its provider, then the provider's fields: for aws, instance type
 *   and zone ID), service, params, build; and each row's url is the address
 *   of the file of its id, and agrees with that file on every field they
 *   share.
 * - Every Series is any Method's: each Series either file of Derivations
 *   holds is in the tree, its id the id of its key (benchmark, params,
 *   build, target, service), and where both Methods derive it they agree on
 *   its key, its Runs and their points' starts and boots.
 * - Each benchmark's list holds, of that benchmark's Series whose rows take
 *   at most 16,384 bytes written as JSON with no white space, in the list's
 *   order, as many as fit in 1,000,000 bytes (each row counted as its bytes and
 *   6 more), each the row its Series file makes (so the list's, byte for
 *   byte), and counts the rest as left out; its count and newest Run are
 *   right. The lists are exactly those of the benchmarks whose names the
 *   address takes, each reached from the table of contents, by its entry in
 *   benchmarks.list or as the list of a benchmark a row of the list of every
 *   Series names, at the address benchmarks.benchmark_file_url_template gives.
 * - The table of contents lists exactly the price files and the schemas the
 *   tree holds, with the newest price file marked, counts the Series right,
 *   gives every address as the base and the file's path, gives the templates
 *   of a Series file's address and a benchmark's list's as exactly the base
 *   and /v1/series/{id}.json and /v1/benchmarks/{benchmark}.json, gives, in
 *   name order and as many as fit in 16,000 bytes, each benchmark's list with
 *   its count of Series and of their Runs and its newest Run, counts the
 *   benchmarks with a list and those it does not name, counts the Series in
 *   no benchmark's list (a benchmark named otherwise, a row too long, a row
 *   past its list's budget), and gives the docs as an absolute https address
 *   with a host.
 * - The table of contents' recent_rounds holds, value for value, the newest
 *   rounds of boots and the boot summaries left out of them, as the
 *   checkout's boot summaries and the Derivations make them by the design
 *   (readCheckoutBoots(), expectedRounds()): of the regular files under
 *   boots/, listed by the bytes of their names, one the API does not serve
 *   (by its name, unopened), that cannot be read strictly, lacks what a round
 *   needs (an instance type of 1 to 64 letters, digits, dots, hyphens or
 *   underscores among it) or is not at the path its own contents give, a summary of a boot another
 *   started earlier, one listing a Run of another boot, or listing a Run
 *   twice or one another lists, is left out, with why; the rest in order of
 *   start, a new round after more than 40 minutes from the boot before, the
 *   newest 8, newest first, each listing its first 12 boots and counting
 *   all; each boot's Runs, failed builds and executions not run as its
 *   summary lists them, each Run failed when the Method that decides for its
 *   Series (requests v1 where it derives it, else runs v1) does not count
 *   it, in no Series when no Method has its point; each round its boots
 *   summed; how many are left out, and the newest 8 of them by path (written
 *   one byte a character, %XX for any other byte; over 120, cut with a
 *   digest of the whole: shownPath()); each
 *   address it gives a file of the checkout, of a shape the API serves; and
 *   its words begin with that rule and that count, word for word. No boot
 *   summary is itself a problem.
 * - Every link field, in its place in the files, names a file under the
 *   base: under v1/ a file of the tree, under runs/ or boots/ a file of the
 *   checkout. Only the blob address template is not a file; it is checked to
 *   be exactly the base and /blobs/sha256/{hex}. Strings elsewhere, such as a
 *   Run's parameters, are data and are not read as links.
 * - Each price file is byte for byte the checkout's, and, for a tree cut from
 *   economics v1, has the sha256 economics v1 records of the file it read at
 *   that path: every price a figure cites is the price the tree serves.
 *
 * checkStability() holds a tree, besides, to what its month files promise
 * against the tree before it: that a month file's bytes change only for the
 * four causes ADR-0030 gives (rule 9).
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";

import { isServedKey } from "../../infra/runs/public-blobs";
import { type EconomicsFile, normalizeSeriesEconomics } from "../../methods/economics/v1";
import type { FindingsFile } from "../../methods/findings/v1";
import type { FindingsFile as FindingsV2File } from "../../methods/findings/v2";
import type { DerivationsFile as OpsFile } from "../../methods/ops/v1";
import type { DerivationsFile as ProbesFile } from "../../methods/probes/v1";
import type { DerivationsFile as RequestsFile } from "../../methods/requests/v1/output";
import type { DerivationsFile as RequestsV2File } from "../../methods/requests/v2";
import type { DerivationsFile as RunsFile } from "../../methods/runs/v1/output";
import { SERIES_DEFINITION, TARGET_FIELDS } from "../../methods/series";
import { CORE_SERIES_SINCE_LAYOUT, LAYOUT, MONTH_FILES_WRITTEN_SO_SINCE_LAYOUT, writerForm, writtenSchemaOf } from "./api";
import {
	buildEconomicsWindows,
	buildOpsWindows,
	buildProbesWindows,
	buildRequestsWindows,
	buildRunsWindows,
	compactCpu,
	compactUnitFigures,
	ECONOMICS_UNIT_FIGURE_KEYS,
	summarizeWindowFindingsV2,
	WINDOW_NAMES,
	windowBounds,
	type WindowName,
	type WindowRecords,
} from "./api-windows";
import { PRICE_FILE_PATH } from "./prices";
import { parseStrictJson } from "./strict-json";

export interface CheckSources {
	/** The directory the tree was written to: it holds v1/. */
	tree: string;
	/** The Runs repository checkout the tree's evidence is checked against. */
	runs: string;
	base: string;
	/** Method runs v1's Derivations: every Series. */
	runsV1: RunsFile;
	/** Method requests v1's: the Series of requests that end in response_ended. */
	requests: RequestsFile;
	/** Method ops v1's, when the tree was cut from it: the tree must then hold its part, and must not otherwise. */
	ops?: OpsFile | null;
	/** Method requests v2's, likewise. */
	requestsV2?: RequestsV2File | null;
	/** Method probes v1's, likewise. */
	probes?: ProbesFile | null;
	/** Method economics v1's, likewise. */
	economics?: EconomicsFile | null;
	/** Method findings v1's, likewise. */
	findings?: FindingsFile | null;
	/** Method findings v2's, likewise. */
	findingsV2?: FindingsV2File | null;
	/** Optional reduced stream records (by Run id) when checking a tree built with --records. */
	records?: WindowRecords | null;
	/** Optional ISO-8601 UTC anchor for sliding windows; defaults to newest_run_started_at. */
	generatedAt?: string | null;
}

export interface CheckResult {
	problems: string[];
	files: number;
	series: number;
	/** Month files read. */
	months: number;
	/** Distinct Run files found in the checkout, read and hashed. */
	runFiles: number;
}

type Json = Record<string, unknown>;

const ROOT = resolve(import.meta.dir, "..", "..");

// The tree's layout, as ADR-0030 gives it.
const INDEX = "v1/index.json";
const LIST = "v1/series.json";
const FINDINGS_FILE = "v1/findings.json";
const FINDINGS_V2_FILE = "v1/findings-v2.json";
const windowFile = (window: WindowName): string => `v1/windows/${window}.json`;
const benchmarkFile = (name: string): string => `v1/benchmarks/${name}.json`;
const seriesFile = (id: string): string => `v1/series/${id}.json`;
const monthFile = (id: string, month: string): string => `v1/series/${id}/${month}.json`;
const priceFile = (date: string): string => `v1/prices/${date}.json`;
const schemaFile = (name: string): string => `v1/schemas/${name}.schema.json`;
/**
 * The schemas the tree serves, in the table of contents' order: the files each
 * describes, and the file of this repository it is. The events schema
 * describes no file of the tree but one line of a Run's stdout, which the
 * Methods' definitions name; no file of the tree is of its kind.
 */
const SCHEMAS = [
	{ name: "index", describes: "v1/index.json", source: "schemas/api/v1/index.schema.json", closed: true },
	{ name: "series-list", describes: "v1/series.json", source: "schemas/api/v1/series-list.schema.json", closed: true },
	{ name: "benchmark", describes: "v1/benchmarks/<benchmark>.json", source: "schemas/api/v1/benchmark.schema.json", closed: true },
	{ name: "findings", describes: "v1/findings.json", source: "schemas/api/v1/findings.schema.json", closed: true },
	{ name: "findings-v2", describes: "v1/findings-v2.json", source: "schemas/api/v1/findings-v2.schema.json", closed: true },
	{ name: "window", describes: "v1/windows/<window>.json", source: "schemas/api/v1/window.schema.json", closed: true },
	{ name: "series", describes: "v1/series/<id>.json", source: "schemas/api/v1/series.schema.json", closed: true },
	{ name: "series-month", describes: "v1/series/<id>/<yyyy-mm>.json", source: "schemas/api/v1/series-month.schema.json", closed: true },
	{ name: "prices", describes: "v1/prices/<yyyy-mm-dd>.json", source: "schemas/prices.schema.json", closed: false },
	{ name: "events", describes: "one line of a Run's stdout: the blob at blobs/sha256/<hex> that the Run file's stdout names", source: "schemas/events.schema.json", closed: false },
] as const;
type SchemaName = (typeof SCHEMAS)[number]["name"];
const SERIES_PATH = /^v1\/series\/([^/]+)\.json$/;
const BENCHMARK_PATH = /^v1\/benchmarks\/([^/]+)\.json$/;
const FINDINGS_PATH = /^v1\/findings\.json$/;
const FINDINGS_V2_PATH = /^v1\/findings-v2\.json$/;
const WINDOW_PATH = /^v1\/windows\/(?:1d|7d|30d|365d)\.json$/;
/** By the design: a benchmark has a list of its own when its name is 1 to 64 characters, a lower-case letter, then lower-case letters, digits and underscores. */
const BENCHMARK_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** By the design: a Series can be in its benchmark's list only when its row takes at most this many bytes written as JSON with no white space. */
const ROW_BYTES = 16_384;
/**
 * By the design: a benchmark's list holds, of those, in its order, as many as fit in this many bytes, each row counted as its bytes as JSON with
 * no white space and 6 more; the first that does not fit and every one after it are left out.
 */
const LIST_BYTES = 1_000_000;
/** By the design: the table of contents' list of benchmarks holds, in name order, as many entries as fit in this many bytes, each counted the same way. */
const BENCHMARKS_LISTED_BYTES = 16_000;
/** By the design: v1/findings.json holds findings whose entry (with url) takes at most FINDINGS_FILE_FINDING_BYTES, as many as fit in FINDINGS_FILE_BYTES. */
const FINDINGS_FILE_FINDING_BYTES = 16_384;
const FINDINGS_FILE_BYTES = 950_000;
/** The bytes a row or an entry is counted as against its budget: as JSON with no white space, and 6 more. */
const budgeted = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length + 6;
const MONTH_PATH = /^v1\/series\/([^/]+)\/([^/]+)\.json$/;
const TREE_PRICE = /^v1\/prices\/([0-9]{4})-([0-9]{2})-([0-9]{2})\.json$/;
const SCHEMA_PATH = /^v1\/schemas\/[^/]+\.schema\.json$/;
/** A Run's start as the Run schema writes it: UTC, to the nanosecond; its first seven characters are its month. */
const STARTED_AT = /^([0-9]{4}-(?:0[1-9]|1[0-2]))-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z$/;

/** How many of a Series' newest Runs its Series file repeats the points of, by the design. */
const NEWEST_RUNS = 12;

/** How many of the newest rounds of boots the table of contents gives, by the design. */
const RECENT_ROUNDS = 8;
/** By the design, a boot starts a new round when it started more than 40 minutes after the boot before it: in nanoseconds. */
const ROUND_GAP_NS = 40n * 60n * 1_000_000_000n;
/** How the table of contents' words for a round must begin, word for word: the rule and the count the check holds the rounds to. The rest explains. */
const ROUND_OPENING =
	"A round is the boots that belong together in time, worked out from the boot summaries alone, so the same boot summaries always give the same rounds: " +
	"the boots in order of their start, a boot starting a new round when it started more than 40 minutes after the boot before it. " +
	`rounds holds the newest ${RECENT_ROUNDS} rounds, newest first. `;
/** How many boot summaries left out of the rounds the table of contents lists, by the design; the rest are counted. */
const LEFT_OUT_LISTED = 8;
/** Why a boot summary is left out of the rounds, by the design: the first that applies, in this order, word for word. */
const LEFT_OUT_BECAUSE = {
	address: "the API does not serve its address: a boot summary is served only under its boot's id, a UUID, and a boot whose id could not be read writes unknown.json",
	json: "it is not strict JSON",
	schema: "it is not a ledgermath.boot/1 summary",
	boot: "it names no boot",
	start: "it gives no start that is a real UTC time written to the nanosecond",
	provider: "it gives no provider, or an instance type that is not 1 to 64 letters, digits, dots, hyphens or underscores",
	runs: "it gives no list of Runs, each with its id",
	lists: "it gives no list of failed builds or of executions not run",
	path: "its path is not the one its own contents give: the UTC day its boot started, then its boot's id",
	sameBoot: "another summary of the same boot, at its own path, started earlier",
	otherBoot: "it lists a Run whose point is of another boot",
	sharedRun: "it lists a Run twice, or one that another boot summary lists too",
} as const;
/** By the design: the most characters of an instance type a summary in a round gives (each a letter, digit, dot, hyphen or underscore); of a path a summary left out is listed by (shownPath()); the most boots a round lists. */
const INSTANCE_TYPE_CHARACTERS = 64;
const PATH_CHARACTERS = 120;
const BOOTS_LISTED = 12;

/** At most this many points of one Method's part are reported as differing; then how many more. */
const POINTS_SHOWN = 10;

/**
 * The most bytes a file of each kind may hold, chosen from the data of
 * 2026-11-19 with room to spare, and what to do when one is hit. A ceiling is
 * there to say a file has outgrown what a reader, an agent above all, should
 * fetch in one request: raise it only once that is decided, not to make the
 * check pass.
 *
 * Layout 2 (2026-11-25) added fields to three kinds that existed at layout 1,
 * and raised each of their ceilings by the most those fields can add, so that
 * no tree the layout-1 check accepted is refused for its size by the change
 * (tests/api-ceilings.test.ts derives each bound from the writer): the table
 * of contents gains at most 19,851 bytes (100,000 to 120,000); a row of the
 * list at most 25 bytes, against the 484 a layout-1 row takes at least as the
 * list writes it, so the list at most 4.9% (1,000,000 to 1,050,000); a group
 * of a Series file at most 177 bytes, against the 377 a layout-1 group takes
 * at least, and the file 29 for its boots, so a Series file at most 47%
 * (1,000,000 to 1,470,000). What one Run can add to the list, a Series file
 * or a month file is unbounded still: a string of any length in its params,
 * build, instance type or zone ID, which #81 is to bound.
 *
 * Layout 3 (2026-11-30, ADR-0038) did the same: the table of contents gains
 * what a Series is (definition) and longer words, at most 2,028 bytes
 * (120,000 to 123,000); a row of the list a target and a service for its
 * instance type and zone ID: with a target of aws, 39 bytes for a row of no
 * Service and 48 for one of s3_fixtures, the one Service today, against the
 * 494 a layout-2 row takes at least; and the list what a Series is, once,
 * 1,849 bytes, so the list at most 9.8% and that (1,050,000 to 1,155,000); a
 * Series file 64 bytes for its target and service, which its ceiling already
 * held. The Run files no Method could read are listed once, not once per
 * Method, which only shrinks the list. Those bounds are of aws and of
 * s3_fixtures: a longer provider's name, or a longer Service's, adds its
 * extra length to each of its rows, the Runs' strings again, #81's.
 *
 * The four Methods of 2026-12-02 (ops v1, requests v2, economics v1,
 * findings v1), published inside the kinds of file that existed, raised two
 * (tests/api-ceilings.test.ts derives each bound from the writer, every
 * count at 16 digits and every figure at 24 characters, the longest a double
 * is written). The table of contents gains the Methods (six at most) and the
 * first findings (at most FINDINGS_LISTED_BYTES of entries, whatever the
 * Runs hold) and longer words: at most 25,768 bytes (123,000 to 150,000). A
 * row of the list gains a summary of economics v1 (396 bytes at most) and of
 * findings v1 (322) for every Series, of ops v1 (3,723, at most ROW_METRICS
 * metrics) for a Series of operations and of requests v2 (3,343) for one of
 * requests v2; the list each Method's words once (34,507). For the 504
 * Series schedule.json made that day, 163 of operations and 30 of requests
 * v2 (a test holds schedule.json to those counts), that is 1,103,518 bytes
 * (1,155,000 to 2,259,000). A benchmark's list keeps its budget: its
 * largest, http_get's 64 rows, takes about 208 KB with the summaries, and
 * what does not fit is left out and counted, never refused. A Series file
 * gains each Method's part, with its pooled histograms, and a month file ops
 * v1's and requests v2's points: both stay far under their ceilings (a
 * month of four Runs a day of http_head's points takes about 0.55 MB).
 */
export const CEILINGS: ReadonlyArray<{ kind: string; path: RegExp; bytes: number; whenHit: string }> = [
	{
		kind: "the table of contents",
		path: /^v1\/index\.json$/,
		bytes: 153_000,
		whenHit:
			"it was 6.3 KB with 9 price files on 2026-11-19, and 23.6 KB with 14 on 2026-11-24, once it gave the newest rounds of boots (13.3 KB for 8 rounds of five boots, about 300 bytes a boot: it grows with the boots a round holds, not with time; the summaries left out are at most 8 listed, each with one of a fixed few sentences); 30.7 KB with 15 on 2026-11-25, once it listed each benchmark's list (2.5 KB for 14 benchmarks, held to at most 16,000 bytes whatever the Runs hold, and 3.6 KB of words), when this ceiling rose from 100,000 by the 19,851 bytes layout 2 can add at most, on 2026-11-30 to 123,000 by the 2,028 layout 3 can add (what a Series is, and longer words), on 2026-12-02 to 150,000 by the 25,768 the four Methods can add (the Methods, the first findings, held to at most 24,000 bytes of entries whatever the Runs hold, and longer words), and at layout 4 to 153,000 by the 2,004 bytes sliding windows, findings v2 links and schemas add; each day's price file adds 124 bytes to its list, which brings it here about two years on; listing the price files by month, as the Series are, changes v1's shape (v2), so decide that with the maintainer; if the rounds grew, ask why a round holds so many boots before giving fewer",
	},
	{
		kind: "the list of Series",
		path: /^v1\/series\.json$/,
		bytes: 9_851_000,
		whenHit:
			"a row is about 1 KB, so this is about 1,000 Series (1,000,000 at layout 1, raised by the 4.9% at most a row's boots add, and by the 9.8% a row's target and service add, for aws and s3_fixtures, and what a Series is, once, at layout 3; a longer provider's or Service's name adds its extra length to each of its rows); on 2026-12-02 raised by the 1,103,518 bytes the four Methods' summaries can add at most to the 504 Series schedule.json made then, and their words, once, again by the 13,808 bytes economics v1's words can add once it read each EBS volume from the Runs (longer definitions, and its volumes, each distinct spec once: as many as one for each Series of the schedule on an EBS disk, 122 then, since two Series' newest groups can come from different boots, each spec at its widest), and again by 1,333,921 bytes for the full 7x7 global mesh (net_region_mesh) and 7x7 S3 mesh (s3_throughput and warm + aged read-once http_get across all 7 Regions: 967 scheduled Series total, 432 ops_v1), and on 2026-12-03 by 119,769 bytes for 74 more (hash at 1 MiB and 100 MiB, memory_write on every CPU, sort of 64 MiB, http_put of 16 MiB, and 256 KiB sequential disk_read_io_uring, whose 11 EBS Series add as many volume specs: 1,041 scheduled Series total, 446 ops_v1, 34 requests v2), and again by 4,706 bytes for economics v1's Regions, one for each of the 7 Regions the schedule's targets are in (us-east-2, and the remote targets' six), and on 2026-12-04 by 1,235,453 bytes for the six v2 targets running alongside v1 during the soak (c8gn.24xlarge with gp3/io2 EBS and c=128/256 S3 sweeps, c8i.24xlarge, c8a.24xlarge, c8gn.16xlarge with 16/32-stream peers, i8g.4xlarge, i7i.4xlarge, and i4g/i7i/i8g S3 throughput sweeps: 1,553 scheduled Series total, 641 ops_v1, 73 requests v2, 244 EBS volume specs), and on 2026-12-07 by 162,748 bytes for the us-east-2a and us-east-2b multi-AZ probes (c8i.2xlarge S3 Express, S3 Standard, and root EBS latency probes across all 3 AZs: 1,603 scheduled Series total, 657 ops_v1, 93 requests v2, 248 EBS volume specs), on 2026-12-07 by 119,424 bytes for Method probes v1 (862 bytes per row at most across 24 ec2_launch_probe Series covering every measured (instance_type, zone), its words once at 5,475 bytes, plus the 21 added Spot probe Series: 1,624 scheduled Series total, 678 ops_v1, 93 requests v2, 24 probes v1), at layout 4 by 635,792 bytes for Method findings v2 (387 bytes per row at most across 1,624 Series plus its words once at 7,304 bytes), on 2026-12-08 by 395,896 bytes for 82 s3_put_throughput Series (1,706 scheduled Series total, 760 ops_v1), on 2026-12-08 by 463,488 bytes for 96 new s3_throughput PR A Series (1 GiB/10 GiB Range GET, prefix pools, 4 KiB RPS, TLS vs HTTP, c=512, sustained 10 s, daily 6-minute soak: 1,802 scheduled Series total, 856 ops_v1, 93 requests v2, 24 probes v1), on 2026-12-08 by 13,260 bytes for the net_throughput overhaul (+12 net Series: 1,814 scheduled Series total), on 2026-12-08 by 106,080 bytes for 96 out-of-cache memory and parallel sort Series (1,910 scheduled Series total), on 2026-12-08 by 132,600 bytes for 120 modern compression and hashing Series (2,030 scheduled Series total), on 2026-12-08 by 96,964 bytes for the multi-queue NVMe and EBS io_uring overhaul (20 new disk_read_io_uring / disk_write_io_uring Series on i8g.4xlarge, i7i.4xlarge, and c8gn.24xlarge, adding 4 EBS volume specs: 2,050 scheduled Series total, 876 ops_v1, 93 requests v2, 24 probes v1, 252 EBS volume specs), on 2026-12-08 by 989,583 bytes for core-aware single-threaded CPU economics (compact cpu topology, per_physical_core and per_vcpu summary figures adding at most 482 bytes per row across 2,050 Series plus 1,483 bytes of definitions once), and on 2026-12-08 by 1,767,339 bytes for upgrading the 7x7 Regions matrix to c8gn.8xlarge while retaining the 438 retired historical c8i.2xlarge matrix Series (196 s3_throughput, 42 net_region_mesh, 6 remote ec2_launch_probe, 194 http_get) alongside the 2,109 active scheduled Series (2,547 published Series total: 1,135 ops_v1, 95 requests v2, 31 probes v1, 263 EBS volume specs); a schedule that makes more Series fails tests/api-ceilings.test.ts before it brings the list here; one Run's long params can bring it here sooner, which #81 is to bound; splitting the list (by benchmark, say) changes what v1/series.json holds, a v2 change, so decide it with the maintainer; each benchmark's list already holds its rows, so a reader seldom needs this one",
	},
	{
		kind: "a benchmark's list of Series",
		path: BENCHMARK_PATH,
		bytes: 1_024_000,
		whenHit:
			"the build gives a list's rows at most 1,000,000 bytes (LIST_BYTES in scripts/lib/api.ts, raised from 250,000 on 2026-12-02 for the 7x7 S3 mesh's 250 http_get and 240 s3_throughput Series), leaving out and counting what does not fit, and its head takes a few hundred, so no Runs bring it here: the build, its budget or its base address changed; when a list leaves many Series out, splitting it (by Region or instance type, say) changes what its address holds, a v2 change, so decide it with the maintainer",
	},
	{
		kind: "the list of findings",
		path: FINDINGS_PATH,
		bytes: 1_000_000,
		whenHit:
			"the build gives v1/findings.json's findings at most 950,000 bytes (FINDINGS_FILE_BYTES in scripts/lib/api.ts), leaving out and counting what does not fit, and its head and Method words take a few kilobytes, so no Runs bring it here: the build, its budget or its base address changed",
	},
	{
		kind: "the list of findings v2",
		path: FINDINGS_V2_PATH,
		bytes: 1_000_000,
		whenHit:
			"the build gives v1/findings-v2.json's findings at most 950,000 bytes (FINDINGS_FILE_BYTES in scripts/lib/api.ts), leaving out and counting what does not fit, and its head and Method words take a few kilobytes, so no Runs bring it here: the build, its budget or its base address changed",
	},
	{
		kind: "a sliding-window catalog",
		path: WINDOW_PATH,
		bytes: 9_118_000,
		whenHit:
			"each sliding-window catalog file holds one compact row per Series (without histograms, per-group breakdowns, method headers, or findings_v1 summaries), derived in tests/api-ceilings.test.ts from the window writer's header and per-row sizes for the 2,547 published Series (2,109 active scheduled + 438 retained historical c8i.2xlarge matrix Series: 522 requests_v1, 1,135 ops_v1, 95 requests v2, 31 probes v1, up to 8 groups per window)",
	},
	{
		kind: "a Series file",
		path: SERIES_PATH,
		bytes: 1_470_000,
		whenHit:
			"1,000,000 at layout 1, raised by the 47% at most a group's counts and starts, and the Series' boots, add; the number of points in it is bounded (newest_runs), and it was 302 KB at most, for http_get, on 2026-11-19, so its newest points or its summaries grew (or one Run's long strings, which #81 is to bound): more samples or requests per Run, more groups (one per change of the machine's split facts), more distinct values of a request fact, or many years of month entries; find which, and lower newest_runs or move the part that grew to the month files before raising this",
	},
	{
		kind: "a month file",
		path: MONTH_PATH,
		bytes: 5_000_000,
		whenHit:
			"a full month at four Runs a day is about 2.7 MB for http_get (up to 22 KB a Run on 2026-11-19) and 0.56 MB for the others (up to 4.5 KB a Run); more Runs a day or larger points brought it here: a smaller unit than a month is a v2 change, so decide with the maintainer whether to raise this or split",
	},
	{
		kind: "a price file",
		path: TREE_PRICE,
		bytes: 1_000_000,
		whenHit: "it is LedgerMath's price file of the day, byte for byte (39 KB on 2026-11-19): the price rules (scripts/lib/price-rules.ts) now keep far more records; look there first",
	},
	{
		kind: "a schema",
		path: SCHEMA_PATH,
		bytes: 256_000,
		whenHit: "a schema this large is past what a reader takes in at once: split what it describes into $defs it shares, or ask why it grew",
	},
];

/**
 * A schema with every object that lists its properties, and says nothing of
 * others, closed to others: what the check validates the API's own files
 * against, so that every field they hold is one the schema describes. A
 * predicate (if, not) is left as written: it tests a value, and closed it
 * would never hold of an object with any other member (a finding's kind
 * beside its id), so its then would never apply.
 */
export function closeSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(closeSchema);
	if (typeof schema !== "object" || schema === null) return schema;
	const out: Json = {};
	for (const [key, value] of Object.entries(schema as Json)) out[key] = key === "const" || key === "enum" || key === "if" || key === "not" ? value : closeSchema(value);
	if (isObject(out.properties) && !("additionalProperties" in out) && !("patternProperties" in out) && !("unevaluatedProperties" in out)) out.additionalProperties = false;
	return out;
}

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** JSON with every object's keys in JavaScript's default string order, by UTF-16 code unit: one text for one value, whatever order its members came in. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		return `{${Object.keys(value)
			.sort(byText)
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

/** An absolute https address with a host and no user name or password, as WHATWG's URL parser reads it. */
export function isHttpsAddress(value: unknown): boolean {
	if (typeof value !== "string" || !URL.canParse(value)) return false;
	const url = new URL(value);
	return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "" && value.toLowerCase().startsWith(`https://${url.host}`);
}

/** A value as a problem shows it: its JSON, cut short. */
function show(value: unknown): string {
	if (value === undefined) return "absent";
	const text = JSON.stringify(value);
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** A name as a problem shows it: as it is when it is a string. */
const named = (value: unknown): string => (typeof value === "string" ? value : show(value));

const pointer = (at: string, key: string | number): string => `${at}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;

/**
 * Where a value read from the tree first differs from the value expected of
 * it, as a JSON Pointer with what each holds there; null when they are the
 * same value. Objects are compared member by member, whatever their order;
 * arrays item by item; strings, numbers, booleans and null by value. Both
 * sides are parsed JSON, so a number is the same number only when it was
 * written with the same value.
 */
export function difference(actual: unknown, expected: unknown, at = ""): string | null {
	const here = at === "" ? "/" : at;
	if (Array.isArray(expected) || Array.isArray(actual)) {
		if (!Array.isArray(actual) || !Array.isArray(expected)) return `${here} is ${show(actual)}, not ${show(expected)}`;
		for (let i = 0; i < Math.min(actual.length, expected.length); i++) {
			const found = difference(actual[i], expected[i], pointer(at, i));
			if (found !== null) return found;
		}
		return actual.length === expected.length ? null : `${here} has ${actual.length} items, not ${expected.length}`;
	}
	if (isObject(expected) || isObject(actual)) {
		if (!isObject(actual) || !isObject(expected)) return `${here} is ${show(actual)}, not ${show(expected)}`;
		for (const key of Object.keys(expected)) {
			if (!Object.hasOwn(actual, key)) return `${pointer(at, key)} is absent, not ${show(expected[key])}`;
			const found = difference(actual[key], expected[key], pointer(at, key));
			if (found !== null) return found;
		}
		for (const key of Object.keys(actual)) if (!Object.hasOwn(expected, key)) return `${pointer(at, key)} is ${show(actual[key])}, where nothing is expected`;
		return null;
	}
	return actual === expected ? null : `${here} is ${show(actual)}, not ${show(expected)}`;
}

/** Every file under directory, by its path from it with forward slashes, in path order. */
function listFiles(directory: string): string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort(byText);
}

/** A path inside a directory: relative, forward slashes, no empty, "." or ".." parts. */
function isInside(path: string): boolean {
	return path.length > 0 && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The name of the file at path, without .json. */
const fileName = (path: string): string => (path.split("/").pop() ?? "").replace(/\.json$/, "");

/** The files a schema's `describes` names, as a pattern: each <placeholder> one path segment's worth of characters. */
function describedBy(describes: string): RegExp {
	const parts = describes.split(/<[^>]+>/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${parts.join("[^/]+")}$`);
}

/** A Run file as the checkout holds it: the sha256 of its bytes, and what they parse to, if JSON. */
interface RunFileRead {
	sha256: string;
	record: unknown;
}

type RunsDerivation = RunsFile["derivations"][number];
type RequestsDerivation = RequestsFile["derivations"][number];
type OpsDerivation = OpsFile["derivations"][number];
type RequestsV2Derivation = RequestsV2File["derivations"][number];
type ProbesDerivation = ProbesFile["derivations"][number];
type SeriesEconomics = EconomicsFile["derivations"][number];
type Finding = FindingsFile["findings"][number];
type FindingV2 = FindingsV2File["findings"][number];
type PointDerivation = RunsDerivation | RequestsDerivation | OpsDerivation | RequestsV2Derivation | ProbesDerivation;
type CitedRun = RunsDerivation["runs"][number];
type AnyPoint = PointDerivation["points"][number];
/** The Methods whose Derivations hold a point per Run, by key, in the order the files give them, with their names in words. */
const POINT_KEYS = ["runs_v1", "requests_v1", "ops_v1", "requests_v2", "probes_v1"] as const;
type PointKey = (typeof POINT_KEYS)[number];
const WORDS: Readonly<Record<PointKey | "economics_v1" | "findings_v1" | "findings_v2", string>> = {
	runs_v1: "runs v1",
	requests_v1: "requests v1",
	ops_v1: "ops v1",
	requests_v2: "requests v2",
	probes_v1: "probes v1",
	economics_v1: "economics v1",
	findings_v1: "findings v1",
	findings_v2: "findings v2",
};
/** By the design: the most metrics of ops v1 a row gives, of names of at most this many characters, in name order; the rest counted. */
const ROW_METRICS = 8;
const METRIC_NAME_CHARACTERS = 64;
/** By the design: the figures of economics v1 a row gives, each a covered figure's value or null. */
const ROW_ECONOMICS = ["usd_per_hour", "total_usd_per_hour", "usd_per_gb_s", "usd_per_10k_iops", "usd_per_1m_ops", "compute_usd_per_1m_ops", "transfer_usd_per_gb"] as const;
/** By the design: the core-aware figures of economics v1 a row gives under per_physical_core and per_vcpu. */
const ROW_UNIT_ECONOMICS = ECONOMICS_UNIT_FIGURE_KEYS;
/** By the design: what a row counts a Series' findings by. */
const FINDING_SEVERITIES = ["high", "medium", "info"] as const;
const FINDING_KINDS = ["code_or_kernel_shift", "cloud_drift", "multimodal_levels", "best_value"] as const;
const FINDING_V2_KINDS = ["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"] as const;
/** By the design: the table of contents lists, of the findings whose entry takes at most FINDING_BYTES, in rank order, as many as fit in FINDINGS_LISTED_BYTES (each counted as its bytes and 6 more), FINDINGS_LISTED at most. */
const FINDINGS_LISTED = 50;
const FINDINGS_LISTED_BYTES = 24_000;
const FINDING_BYTES = 2_048;

/**
 * A Series' id by the design (ADR-0038): the first 12 lower-case hex digits
 * of the sha256 of the UTF-8 bytes of its key, an object of benchmark,
 * params, build, target and service, as canonical JSON (every object's
 * members sorted by name, in byte order, with no white space).
 */
function idOfKey(series: { benchmark: unknown; params: unknown; build: unknown; target: unknown; service: unknown }): string {
	return createHash("sha256")
		.update(canonical({ benchmark: series.benchmark, params: series.params, build: series.build, target: series.target, service: series.service }))
		.digest("hex")
		.slice(0, 12);
}

/**
 * The order of the rows of a list, by the design: benchmark; the target's
 * provider, then its fields in the order the provider's target lists them
 * (for aws, instance type, then zone ID), then the whole target; service;
 * params; build; id. A null is the empty text.
 */
function listOrder(series: { id: string; benchmark: string; params: unknown; build: string; target: Record<string, string | null>; service: string | null }): string[] {
	const provider = String(series.target.provider);
	const fields = Object.hasOwn(TARGET_FIELDS, provider) ? (TARGET_FIELDS[provider] as readonly string[]) : [];
	return [series.benchmark, provider, ...fields.map((field) => series.target[field] ?? ""), canonical(series.target), series.service ?? "", canonical(series.params), series.build, series.id];
}

export function checkApi(sources: CheckSources): CheckResult {
	const problems: string[] = [];
	const base = sources.base.replace(/\/+$/, "");
	const address = (path: string): string => `${base}/${path}`;
	const files = listFiles(sources.tree);
	const held = new Set(files);
	const read = (path: string): Buffer => readFileSync(join(sources.tree, ...path.split("/")));
	/** Files of the tree that could not be read: their links are not known, so which files are reached is not either. */
	let unreadable = 0;
	/**
	 * A file of the tree, read as strictly as its strictest reader would, every
	 * number exactly (strict-json.ts); undefined, and a problem, when it cannot
	 * be. A file the build writes must besides be, byte for byte, what the
	 * build writes for the value it parses to (writerForm()).
	 */
	const parse = (path: string): unknown => {
		const bytes = read(path);
		let value: unknown;
		try {
			value = parseStrictJson(bytes, { exactNumbers: true });
		} catch (error) {
			problems.push(`${path} is not strict JSON: ${error instanceof Error ? error.message : String(error)}`);
			unreadable++;
			return undefined;
		}
		if (writtenSchemaOf(path) !== undefined) {
			const off = notWriterForm(path, bytes.toString("utf8"), value);
			if (off !== null) problems.push(`${path} ${off}`);
		}
		return value;
	};
	/** A problem for each member of `actual` that differs from the same member of `expected`, the members `expected` gives. */
	const compare = (where: string, actual: Json, expected: Json, against: string): void => {
		for (const [key, value] of Object.entries(expected)) {
			const found = difference(actual[key], value, `/${key}`);
			if (found !== null) problems.push(`${where}: ${found}, as ${against}`);
		}
	};
	/** A problem when an object's members are not exactly these. */
	const members = (where: string, value: Json, keys: readonly string[]): void => {
		const missing = keys.filter((key) => !Object.hasOwn(value, key));
		const extra = Object.keys(value).filter((key) => !keys.includes(key));
		if (missing.length > 0) problems.push(`${where} lacks ${missing.join(", ")}`);
		if (extra.length > 0) problems.push(`${where} holds ${extra.join(", ")}, which it should not`);
	};

	// The Derivations, by Series, and whether they hold together as the build requires. A Series is LedgerMath's own (ADR-0038): the tree
	// holds every Series any Method derives, each Method that derives one must agree on its key, its Runs and their points' starts and
	// boots, and its id must be its key's.
	const runsV1 = new Map<string, RunsDerivation>();
	const requestsV1 = new Map<string, RequestsDerivation>();
	const opsV1 = new Map<string, OpsDerivation>();
	const requestsV2 = new Map<string, RequestsV2Derivation>();
	const probesV1 = new Map<string, ProbesDerivation>();
	const byKey: Record<PointKey, Map<string, PointDerivation>> = { runs_v1: runsV1, requests_v1: requestsV1, ops_v1: opsV1, requests_v2: requestsV2, probes_v1: probesV1 };
	/** Each point-bearing Method's file the check was given, by key, in POINT_KEYS' order. */
	const pointFiles: Array<{ key: PointKey; file: { method: { name: string; version: number }; runs_read: number; unreadable: RunsFile["unreadable"]; derivations: readonly PointDerivation[] } }> = [
		{ key: "runs_v1", file: sources.runsV1 },
		{ key: "requests_v1", file: sources.requests },
		...(sources.ops ? [{ key: "ops_v1" as const, file: sources.ops }] : []),
		...(sources.requestsV2 ? [{ key: "requests_v2" as const, file: sources.requestsV2 }] : []),
		...(sources.probes ? [{ key: "probes_v1" as const, file: sources.probes }] : []),
	];
	const methodOf = new Map(pointFiles.map(({ key, file }) => [key, file.method] as const));
	const idOk = (name: string, derivation: PointDerivation): void => {
		const { id } = derivation.series;
		if (idOfKey(derivation.series) !== id) problems.push(`${name}'s Series ${id} is not the id of its key (benchmark, params, build, target, service): that is ${idOfKey(derivation.series)}`);
	};
	for (const { key, file } of pointFiles) {
		const name = WORDS[key];
		const map = byKey[key];
		for (const derivation of file.derivations) {
			const id = derivation.series.id;
			if (map.has(id)) problems.push(`${name}'s Derivations have Series ${id} twice`);
			map.set(id, derivation);
			idOk(name, derivation);
			const firstKey = POINT_KEYS.slice(0, POINT_KEYS.indexOf(key)).find((one) => byKey[one].has(id));
			const other = firstKey === undefined ? undefined : byKey[firstKey].get(id);
			if (firstKey === undefined || other === undefined) continue;
			const pair = `${WORDS[firstKey]} and ${name}`;
			if (canonical(other.runs) !== canonical(derivation.runs)) problems.push(`${pair} cite different Runs for Series ${id}`);
			if (canonical(other.series) !== canonical(derivation.series)) problems.push(`${pair} describe Series ${id} differently`);
			const points = derivation.points as ReadonlyArray<{ started_at: string; boot: string }>;
			const otherPoints = other.points as ReadonlyArray<{ started_at: string; boot: string }>;
			if (points.length !== otherPoints.length || points.some((point, i) => point.started_at !== otherPoints[i]?.started_at || point.boot !== otherPoints[i]?.boot)) {
				problems.push(`${pair} give Series ${id} points of other starts or boots`);
			}
		}
	}
	// Each version of requests derives the Series whose requests end in its own events: none is derived by both.
	for (const id of requestsV2.keys()) if (requestsV1.has(id)) problems.push(`requests v1 and requests v2 both derive Series ${id}: no Series' requests are given twice`);
	// Which Run files can be read is decided before any Method runs: every Method given the same Runs reports the same.
	const byPath = (list: RunsFile["unreadable"]) => [...list].sort((a, b) => byText(a.path, b.path));
	for (const { key, file } of pointFiles.slice(1)) {
		if (sources.runsV1.runs_read !== file.runs_read || canonical(byPath(sources.runsV1.unreadable)) !== canonical(byPath(file.unreadable))) {
			problems.push(`runs v1 and ${WORDS[key]} read different Run files, or could not read different ones: every Method is given the same Runs, and which can be read is decided before any of them runs`);
		}
	}
	const ids = [...new Set(pointFiles.flatMap(({ key }) => [...byKey[key].keys()]))].sort(byText);
	/** Each Series' Derivation that gives its identity and its Runs: the first Method's that derives it, runs v1's for every Series it derives (the Methods agree, above). */
	const lead = (id: string): PointDerivation => byKey[POINT_KEYS.find((key) => byKey[key].has(id)) as PointKey].get(id) as PointDerivation;
	// Economics v1 prices every Series of runs v1, and findings v1 reads every one; each is checked against runs v1's.
	const economicsV1 = new Map<string, SeriesEconomics>();
	for (const derivation of sources.economics?.derivations ?? []) {
		const id = derivation.series.id;
		if (economicsV1.has(id)) problems.push(`economics v1's Derivations have Series ${id} twice`);
		economicsV1.set(id, normalizeSeriesEconomics(derivation));
		const of = runsV1.get(id);
		if (of === undefined) problems.push(`economics v1 prices Series ${id}, which runs v1 does not derive`);
		else if (canonical(of.series) !== canonical(derivation.series)) problems.push(`runs v1 and economics v1 describe Series ${id} differently`);
	}
	if (sources.economics) for (const id of runsV1.keys()) if (!economicsV1.has(id)) problems.push(`economics v1 does not price Series ${id} of runs v1: it prices every one, covered or not`);
	/** Each Series' findings, as findings v1 lists them under it, in its rank order; every Series of runs v1 has a list, empty or not. */
	const findingsV1 = new Map<string, Finding[]>();
	if (sources.findings) {
		const byId = new Map<string, Finding>();
		for (const finding of sources.findings.findings) {
			if (byId.has(finding.id)) problems.push(`findings v1 holds the finding ${finding.id} twice`);
			byId.set(finding.id, finding);
		}
		for (const id of runsV1.keys()) findingsV1.set(id, []);
		for (const [id, listed] of Object.entries(sources.findings.by_series)) {
			if (!runsV1.has(id)) problems.push(`findings v1 lists findings of Series ${id}, which runs v1 does not derive`);
			findingsV1.set(
				id,
				listed.flatMap((one) => {
					const finding = byId.get(one);
					if (finding === undefined) problems.push(`findings v1 lists the finding ${one} under Series ${id}, and holds no such finding`);
					return finding === undefined ? [] : [finding];
				}),
			);
		}
	}
	const findingsV2 = new Map<string, FindingV2[]>();
	if (sources.findingsV2) {
		const byId = new Map<string, FindingV2>();
		for (const finding of sources.findingsV2.findings) {
			if (byId.has(finding.id)) problems.push(`findings v2 holds the finding ${finding.id} twice`);
			byId.set(finding.id, finding);
		}
		for (const id of runsV1.keys()) findingsV2.set(id, []);
		for (const [id, listed] of Object.entries(sources.findingsV2.by_series)) {
			if (!runsV1.has(id)) problems.push(`findings v2 lists findings of Series ${id}, which runs v1 does not derive`);
			findingsV2.set(
				id,
				listed.flatMap((one) => {
					const finding = byId.get(one);
					if (finding === undefined) problems.push(`findings v2 lists the finding ${one} under Series ${id}, and holds no such finding`);
					return finding === undefined ? [] : [finding];
				}),
			);
		}
	}
	const span = new Map<string, { oldest: string; newest: string }>();
	/** Each Series' months, in order: each the indexes of the Derivation's points whose Run started that month, in the Derivation's order. */
	const monthsOf = new Map<string, Map<string, number[]>>();
	let newest: string | null = null;
	for (const id of ids) {
		const points = lead(id).points;
		const starts = points.map((point) => point.started_at).sort(byText);
		if (starts.length === 0) {
			problems.push(`Series ${id} has no Run in its Derivation`);
			continue;
		}
		const oldest = starts[0] as string;
		const latest = starts[starts.length - 1] as string;
		span.set(id, { oldest, newest: latest });
		if (newest === null || byText(latest, newest) > 0) newest = latest;
		const months = new Map<string, number[]>();
		points.forEach((point, i) => {
			const month = STARTED_AT.exec(point.started_at)?.[1];
			if (month === undefined) {
				problems.push(`Series ${id}: the Derivation's point ${i} started at ${show(point.started_at)}, not a Run's start as the Run schema writes it`);
				return;
			}
			months.set(month, [...(months.get(month) ?? []), i]);
		});
		monthsOf.set(id, new Map([...months].sort(([a], [b]) => byText(a, b))));
	}

	// The files the tree should hold, and no others.
	const checkoutPrices = listFiles(join(sources.runs, "prices"))
		.map((path) => `prices/${path}`)
		.filter((path) => PRICE_FILE_PATH.test(path));
	const dateOf = (path: string): string => path.replace(PRICE_FILE_PATH, "$1-$2-$3");
	// The price files economics v1 read are the ones the tree copies: the list of every Series leaves its list of them out.
	if (sources.economics) {
		const read = sources.economics.price_files.map((file) => file.path).sort(byText);
		const copied = [...checkoutPrices].sort(byText);
		if (canonical(read) !== canonical(copied)) problems.push(`economics v1 read the price files ${show(read)}, but the checkout holds ${show(copied)}: the list of every Series leaves out the files it read, which must be those the table of contents lists`);
	}
	const ofWhich = (id: string): string => WORDS[POINT_KEYS.find((key) => byKey[key].has(id)) as PointKey];
	/** Each benchmark that has a list of its own, by the design: its name is one the address takes. Its Series, in the Derivations' id order. */
	const byBenchmark = new Map<string, string[]>();
	/** Series of a benchmark whose name the address does not take: in no benchmark's list. */
	let unnamed = 0;
	for (const id of ids) {
		const name = lead(id).series.benchmark;
		if (typeof name !== "string" || !BENCHMARK_NAME.test(name)) {
			unnamed++;
			continue;
		}
		byBenchmark.set(name, [...(byBenchmark.get(name) ?? []), id]);
	}
	const benchmarkNames = [...byBenchmark.keys()].sort(byText);
	const generatedAt = sources.generatedAt ?? newest;
	const boundsMap = windowBounds(generatedAt);

	const expected = new Map<string, string>([
		[INDEX, "the table of contents"],
		[LIST, "the list of Series"],
		...benchmarkNames.map((name) => [benchmarkFile(name), `the list of benchmark ${name}`] as [string, string]),
		...(sources.findings ? ([[FINDINGS_FILE, "the list of findings"]] as Array<[string, string]>) : []),
		...(sources.findingsV2 ? ([[FINDINGS_V2_FILE, "the list of findings v2"]] as Array<[string, string]>) : []),
		...WINDOW_NAMES.map((w) => [windowFile(w), `the sliding-window catalog ${w}`] as [string, string]),
		...SCHEMAS.map(({ name }) => [schemaFile(name), `the schema ${name}`] as [string, string]),
		...ids.map((id) => [seriesFile(id), `Series ${id} of ${ofWhich(id)}`] as [string, string]),
		...ids.flatMap((id) => [...(monthsOf.get(id)?.keys() ?? [])].map((month) => [monthFile(id, month), `the month ${month} of Series ${id}`] as [string, string])),
		...checkoutPrices.map((path) => [priceFile(dateOf(path)), `the price file ${path}`] as [string, string]),
	]);
	for (const [path, what] of expected) if (!held.has(path)) problems.push(`${path} is missing: ${what} has no file in the tree`);
	for (const path of files) {
		if (expected.has(path)) continue;
		const series = SERIES_PATH.exec(path);
		const month = MONTH_PATH.exec(path);
		const benchmark = BENCHMARK_PATH.exec(path);
		if (path === FINDINGS_FILE) problems.push(`${path} is in the tree, but the check was given no file of findings v1's Derivations`);
		else if (path === FINDINGS_V2_FILE) problems.push(`${path} is in the tree, but the check was given no file of findings v2's Derivations`);
		else if (benchmark) problems.push(`${path} is in the tree, but no Series of either file of Derivations is of a benchmark named ${benchmark[1]} that the address takes`);
		else if (series) problems.push(`${path} is in the tree, but Series ${series[1]} is in neither file of Derivations`);
		else if (month && monthsOf.has(month[1] as string)) problems.push(`${path} is in the tree, but no Run of Series ${month[1]} started in ${month[2]}`);
		else if (month) problems.push(`${path} is in the tree, but Series ${month[1]} is in neither file of Derivations`);
		else problems.push(`${path} is in the tree, but is no file the tree should hold`);
	}

	// No file over its kind's ceiling.
	for (const path of files) {
		const ceiling = CEILINGS.find((kind) => kind.path.test(path));
		if (ceiling === undefined) continue;
		const size = statSync(join(sources.tree, ...path.split("/"))).size;
		if (size > ceiling.bytes) problems.push(`${path} is ${size} bytes, over the ceiling of ${ceiling.bytes} for ${ceiling.kind}: ${ceiling.whenHit}`);
	}

	// The schemas: this repository's, byte for byte in the tree, each a valid JSON Schema; and this repository's are what every file is validated against.
	const ajv = new Ajv2020({ strict: true, allErrors: true });
	const validators = new Map<SchemaName, ValidateFunction>();
	for (const { name, source, closed } of SCHEMAS) {
		const bytes = readFileSync(join(ROOT, source));
		if (held.has(schemaFile(name))) {
			if (!read(schemaFile(name)).equals(bytes)) problems.push(`${schemaFile(name)} is not byte for byte ${source} of this repository`);
			const published = parse(schemaFile(name));
			if (published !== undefined && !ajv.validateSchema(published as object)) {
				problems.push(`${schemaFile(name)} is not a valid JSON Schema: ${ajv.errorsText(ajv.errors)}`);
			}
		}
		try {
			const schema: unknown = parseStrictJson(bytes, { exactNumbers: true });
			validators.set(name, ajv.compile((closed ? closeSchema(schema) : schema) as object));
		} catch (error) {
			problems.push(`${source} of this repository is not a schema the check can use: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const validate = (path: string, value: unknown, name: SchemaName): void => {
		const validator = validators.get(name);
		if (validator === undefined || validator(value)) return;
		const errors = (validator.errors ?? []).slice(0, 5).map((error) => {
			const extra = (error.params as { additionalProperty?: string }).additionalProperty;
			return `${error.instancePath || "/"} ${error.message ?? "is invalid"}${extra === undefined ? "" : `: ${extra}`}`;
		});
		problems.push(`${path} does not match ${schemaFile(name)}: ${errors.join("; ")}${(validator.errors?.length ?? 0) > 5 ? `; and ${(validator.errors?.length ?? 0) - 5} more` : ""}`);
	};

	// Link fields: each names a file under the base, checked once per address; and each link to a file of the tree is a step a reader can take from the file that holds it.
	const linked = new Set<string>();
	const steps = new Map<string, Set<string>>();
	const link = (from: string, url: unknown, { mustBeUnderBase = true } = {}): void => {
		if (typeof url !== "string") return; // the schema says what type it must be
		const under = url.startsWith(`${base}/`);
		const path = under ? url.slice(base.length + 1) : "";
		if (under && held.has(path)) {
			let next = steps.get(from);
			if (next === undefined) {
				next = new Set();
				steps.set(from, next);
			}
			next.add(path);
		}
		if (linked.has(url)) return;
		if (!under && !mustBeUnderBase) return;
		linked.add(url);
		if (!under) problems.push(`${from} links ${url}, which is not under the base ${base}`);
		else if (path.startsWith("v1/")) {
			if (!held.has(path)) problems.push(`${from} links ${url}, which is not a file of the tree`);
		} else if (path.startsWith("runs/") || path.startsWith("boots/")) {
			const full = join(sources.runs, ...path.split("/"));
			// A boot summary is read only as a regular file, never through a symbolic link, by the build and the check alike.
			const file = existsSync(full) && (path.startsWith("boots/") ? lstatSync(full) : statSync(full)).isFile();
			if (!isInside(path) || !file) problems.push(`${from} links ${url}, which is not a file of the Runs repository checkout ${sources.runs}`);
		} else problems.push(`${from} links ${url}, under the base but neither in the tree nor evidence`);
	};

	// The evidence, as the checkout holds it.
	const runFiles = new Map<string, RunFileRead | null>();
	const openRun = (path: string): RunFileRead | null => {
		let found = runFiles.get(path);
		if (found === undefined) {
			const full = join(sources.runs, ...path.split("/"));
			if (!isInside(path) || !path.startsWith("runs/") || !existsSync(full) || !statSync(full).isFile()) found = null;
			else {
				const bytes = readFileSync(full);
				let record: unknown;
				try {
					record = JSON.parse(bytes.toString("utf8"));
				} catch {
					record = undefined;
				}
				found = { sha256: createHash("sha256").update(bytes).digest("hex"), record };
			}
			runFiles.set(path, found);
		}
		return found;
	};
	/**
	 * Each boot's summary in the checkout, by its boot: of the regular files
	 * under boots/ a round can read (readCheckoutBoots(): of a served shape, at
	 * the path its own contents give, with what a round needs), the one of the
	 * boot that started first. No summary is a problem of the tree: the table of
	 * contents lists those no round holds.
	 */
	const checkoutBoots = readCheckoutBoots(sources.runs);
	const summaries = new Map<string, { path: string; nanos: bigint }>();
	for (const boot of checkoutBoots.readable) {
		const known = summaries.get(boot.boot);
		if (known === undefined || boot.nanos < known.nanos) summaries.set(boot.boot, { path: boot.path, nanos: boot.nanos });
	}
	/** The address of a boot's summary: null when the checkout has none. */
	const summaryOf = (boot: string): string | null => {
		const found = summaries.get(boot);
		return found === undefined ? null : address(found.path);
	};

	/** A point's evidence is its own: its Run file's id, boot, start and sha256, the address of its path, and its boot's summary. */
	const checkEvidence = (where: string, point: Json): void => {
		const { run, path, sha256, evidence, boot, boot_summary: bootSummary, started_at: startedAt } = point;
		if (typeof path !== "string" || typeof run !== "string") return; // the schema says so
		if (evidence !== address(path)) problems.push(`${where}: evidence is ${named(evidence)}, not ${address(path)}, the address of its path`);
		const file = openRun(path);
		if (file === null) {
			problems.push(`${where}: evidence ${String(evidence)} names a Run file that is not in the Runs repository checkout ${sources.runs}`);
			checkSummary(where, boot, bootSummary);
			return;
		}
		if (file.sha256 !== sha256) problems.push(`${where}: the Run file ${path} in the checkout has sha256 ${file.sha256}, not ${String(sha256)}`);
		const record = isObject(file.record) ? file.record : {};
		if (record.id !== run) problems.push(`${where}: the Run file ${path} in the checkout is Run ${named(record.id)}, not ${run}`);
		if (record.boot !== boot) problems.push(`${where}: the Run file ${path} in the checkout is of boot ${named(record.boot)}, not ${named(boot)}`);
		// The point's start, which files it under its month, is its Run file's own, not only the Derivation's copy of it.
		if (record.started_at !== startedAt) problems.push(`${where}: the Run file ${path} in the checkout started at ${named(record.started_at)}, not ${named(startedAt)}: the point's month must be its Run's own`);
		checkSummary(where, typeof record.boot === "string" ? record.boot : boot, bootSummary);
	};
	/** A point's boot_summary is the address of its boot's summary in the checkout, or null when there is none; and never an address the API does not serve. */
	const checkSummary = (where: string, boot: unknown, bootSummary: unknown): void => {
		if (typeof bootSummary === "string") {
			const path = bootSummary.startsWith(`${base}/`) ? bootSummary.slice(base.length + 1) : bootSummary;
			if (!isServedKey(path)) problems.push(`${where}: boot_summary is ${bootSummary}, an address the API does not serve`);
		}
		if (typeof boot !== "string") return; // the schema says so
		const summary = summaryOf(boot);
		if (bootSummary === summary) return;
		if (summary === null) problems.push(`${where}: boot_summary is ${named(bootSummary)}, but the checkout ${sources.runs} holds no summary of boot ${boot}`);
		else problems.push(`${where}: boot_summary is ${named(bootSummary)}, not ${summary}, the address of the summary of boot ${boot}`);
	};
	/** An unreadable Run file is in the checkout with its sha256, named by its id, at its evidence. */
	const checkUnreadable = (where: string, run: Json): void => {
		const { id, path, sha256, evidence } = run;
		if (typeof path !== "string") return; // the schema says so
		if (evidence !== address(path)) problems.push(`${where}: evidence is ${named(evidence)}, not ${address(path)}, the address of its path`);
		if (id !== fileName(path)) problems.push(`${where}: its id is ${named(id)}, but its Run file is named ${fileName(path)}.json`);
		const file = openRun(path);
		if (file === null) problems.push(`${where}: evidence ${String(evidence)} names a Run file that is not in the Runs repository checkout ${sources.runs}`);
		else if (file.sha256 !== sha256) problems.push(`${where}: the Run file ${path} in the checkout has sha256 ${file.sha256}, not ${String(sha256)}`);
	};

	// The table of contents.
	/** The schemas the table of contents lists; undefined when it could not be read. */
	let listedSchemas: Json[] | undefined;
	/** The table of contents, read: its benchmarks are checked once the Series files have said what each row is. */
	let indexValue: Json | undefined;
	if (held.has(INDEX)) {
		const index = parse(INDEX);
		if (index !== undefined) {
			validate(INDEX, index, "index");
			const value = isObject(index) ? index : {};
			if (value.url !== address(INDEX)) problems.push(`${INDEX} says its address is ${String(value.url)}, not ${address(INDEX)}: the tree was built for another base`);
			const prices = files
				.map((path) => TREE_PRICE.exec(path))
				.filter((match): match is RegExpExecArray => match !== null)
				.map((match) => ({ date: `${match[1]}-${match[2]}-${match[3]}`, path: `prices/${match[1]}/${match[2]}/${match[3]}/aws.json`, url: address(match[0]) }));
			const ofIndex = (key: string): Json => (isObject(value[key]) ? value[key] : {});
			indexValue = value;
			compare(
				INDEX,
				value,
				{
					schema: "ledgermath.api.index/1",
					schema_url: address(schemaFile("index")),
					layout: LAYOUT,
					newest_run_started_at: newest,
					series: {
						url: address(LIST),
						schema_url: address(schemaFile("series-list")),
						count: ids.length,
						series_file_schema_url: address(schemaFile("series")),
						month_file_schema_url: address(schemaFile("series-month")),
						// Not a file: the address of a Series' file with its id left out, which the Series files' own addresses fill in.
						series_file_url_template: `${base}/v1/series/{id}.json`,
						// Words, which must be there (the published schema leaves them optional, for files written before layout 2).
						about: typeof ofIndex("series").about === "string" ? ofIndex("series").about : "the words of where the Series are listed",
						// What a Series is: LedgerMath's own words, the same for every Method (ADR-0038).
						definition: SERIES_DEFINITION,
					},
					schemas: SCHEMAS.filter(({ name }) => held.has(schemaFile(name))).map(({ name, describes }) => ({ name, describes, url: address(schemaFile(name)) })),
				},
				"the tree and the Derivations make it",
			);
			const ofPrices = ofIndex("prices");
			compare(`${INDEX}: prices`, ofPrices, { schema_url: address(schemaFile("prices")), files: prices, newest: prices[prices.length - 1] ?? null }, "the price files in the tree make it");
			// The newest rounds of boots and the summaries left out of them: as the checkout's boot summaries and the Derivations make them, and each
			// address given a file of the checkout, and one the API serves.
			const ofRounds = ofIndex("recent_rounds");
			const expectedOfRounds = expectedRounds(checkoutBoots, runsV1, new Map<string, RequestsDerivation | RequestsV2Derivation>([...requestsV1, ...requestsV2]), address);
			for (const key of ["rounds", "left_out"] as const) {
				const found = difference(ofRounds[key], expectedOfRounds[key], `/recent_rounds/${key}`);
				if (found !== null) problems.push(`${INDEX}: ${found}, as the boot summaries of the checkout and the Derivations make it`);
			}
			if (typeof ofRounds.about !== "string" || !ofRounds.about.startsWith(ROUND_OPENING)) problems.push(`${INDEX}: recent_rounds.about does not begin, word for word, with the rule and the count the rounds are held to: ${JSON.stringify(ROUND_OPENING.trim())}`);
			const leftOut = isObject(ofRounds.left_out) && Array.isArray(ofRounds.left_out.summaries) ? ofRounds.left_out.summaries.filter(isObject) : [];
			const roundBoots = (Array.isArray(ofRounds.rounds) ? ofRounds.rounds : []).filter(isObject).flatMap((round) => (Array.isArray(round.by_boot) ? round.by_boot : []).filter(isObject));
			for (const entry of [...roundBoots, ...leftOut]) {
				if (typeof entry.boot_summary !== "string") continue;
				link(INDEX, entry.boot_summary);
				const path = entry.boot_summary.startsWith(`${base}/`) ? entry.boot_summary.slice(base.length + 1) : entry.boot_summary;
				if (!isServedKey(path)) problems.push(`${INDEX}: recent_rounds links ${entry.boot_summary}, an address the API does not serve`);
			}
			const ofEvidence = ofIndex("evidence");
			if (ofEvidence.blob_url_template !== `${base}/blobs/sha256/{hex}`) {
				problems.push(`${INDEX}: evidence.blob_url_template is ${show(ofEvidence.blob_url_template)}, not ${base}/blobs/sha256/{hex}`);
			}
			const ofSeries = ofIndex("series");
			for (const url of [value.schema_url, value.url, ofSeries.url, ofSeries.schema_url, ofSeries.series_file_schema_url, ofSeries.month_file_schema_url, ofPrices.schema_url]) link(INDEX, url);
			if (isObject(ofPrices.newest)) link(INDEX, ofPrices.newest.url);
			for (const entry of Array.isArray(ofPrices.files) ? ofPrices.files : []) if (isObject(entry)) link(INDEX, entry.url);
			listedSchemas = (Array.isArray(value.schemas) ? value.schemas : []).filter(isObject);
			for (const entry of listedSchemas) link(INDEX, entry.url);
			// The Methods the tree is cut from, each with how many Series it derives; the sliding windows; and findings (v2 when present, else v1).
			const ofWindows = ofIndex("windows");
			const expectedWindows: Json = { schema_url: address(schemaFile("window")), generated_at: generatedAt };
			for (const w of WINDOW_NAMES) {
				const wPath = windowFile(w);
				if (held.has(wPath)) {
					const wBytes = read(wPath);
					expectedWindows[w] = { url: address(wPath), sha256: createHash("sha256").update(wBytes).digest("hex"), bytes: wBytes.length };
				}
			}
			compare(`${INDEX}: windows`, ofWindows, expectedWindows, "the sliding-window catalog files in the tree make it");
			if (typeof ofWindows.about !== "string") problems.push(`${INDEX}: windows.about is ${show(ofWindows.about)}, not the words of what the sliding-window catalogs hold`);
			link(INDEX, ofWindows.schema_url);
			for (const w of WINDOW_NAMES) if (isObject(ofWindows[w])) link(INDEX, (ofWindows[w] as Json).url);

			const seriesOf = (map: ReadonlyMap<string, unknown>): number => map.size;
			const expectedMethods: Json[] = [
				...pointFiles.map(({ key, file }) => ({ key, method: file.method, series: seriesOf(byKey[key]) })),
				...(sources.economics ? [{ key: "economics_v1", method: sources.economics.method, series: economicsV1.size }] : []),
				...(sources.findings ? [{ key: "findings_v1", method: sources.findings.method, series: runsV1.size }] : []),
				...(sources.findingsV2 ? [{ key: "findings_v2", method: sources.findingsV2.method, series: runsV1.size }] : []),
			];
			compare(INDEX, value, { methods: expectedMethods }, "the files of Derivations make it");
			if (sources.findingsV2) {
				const list: Json[] = [];
				let used = 0;
				let full = false;
				for (const finding of sources.findingsV2.findings) {
					const entry = {
						id: finding.id,
						kind: finding.kind,
						severity: finding.severity,
						started_at: finding.started_at,
						ended_at: finding.ended_at,
						series_id: finding.series_id,
						url: address(seriesFile(finding.series_id)),
						summary: finding.summary,
					};
					if (new TextEncoder().encode(JSON.stringify(entry)).length > FINDING_BYTES) continue;
					if (full || list.length >= FINDINGS_LISTED || used + budgeted(entry) > FINDINGS_LISTED_BYTES) {
						full = true;
						continue;
					}
					used += budgeted(entry);
					list.push(entry);
				}
				const ofFindings = ofIndex("findings");
				compare(
					`${INDEX}: findings`,
					ofFindings,
					{
						url: address(FINDINGS_V2_FILE),
						schema_url: address(schemaFile("findings-v2")),
						...(sources.findings ? { v1_url: address(FINDINGS_FILE), v1_schema_url: address(schemaFile("findings")) } : {}),
						count: sources.findingsV2.findings.length,
						unlisted: sources.findingsV2.findings.length - list.length,
						list,
					},
					"findings v2's file of Derivations makes it",
				);
				if (typeof ofFindings.about !== "string") problems.push(`${INDEX}: findings.about is ${show(ofFindings.about)}, not the words of what the findings listed are`);
				for (const url of [ofFindings.url, ofFindings.schema_url, ...(sources.findings ? [ofFindings.v1_url, ofFindings.v1_schema_url] : [])]) link(INDEX, url);
				for (const entry of Array.isArray(ofFindings.list) ? ofFindings.list : []) if (isObject(entry)) link(INDEX, entry.url);
			} else if (sources.findings) {
				const list: Json[] = [];
				let used = 0;
				let full = false;
				for (const finding of sources.findings.findings) {
					const entry = { id: finding.id, kind: finding.kind, severity: finding.severity, series_id: finding.series_id, url: address(seriesFile(finding.series_id)), summary: finding.summary };
					if (new TextEncoder().encode(JSON.stringify(entry)).length > FINDING_BYTES) continue;
					if (full || list.length >= FINDINGS_LISTED || used + budgeted(entry) > FINDINGS_LISTED_BYTES) {
						full = true;
						continue;
					}
					used += budgeted(entry);
					list.push(entry);
				}
				const ofFindings = ofIndex("findings");
				compare(
					`${INDEX}: findings`,
					ofFindings,
					{ url: address(FINDINGS_FILE), schema_url: address(schemaFile("findings")), count: sources.findings.findings.length, unlisted: sources.findings.findings.length - list.length, list },
					"findings v1's file of Derivations makes it",
				);
				if (typeof ofFindings.about !== "string") problems.push(`${INDEX}: findings.about is ${show(ofFindings.about)}, not the words of what the findings listed are`);
				for (const url of [ofFindings.url, ofFindings.schema_url]) link(INDEX, url);
				for (const entry of Array.isArray(ofFindings.list) ? ofFindings.list : []) if (isObject(entry)) link(INDEX, entry.url);
			} else if (value.findings !== undefined) problems.push(`${INDEX} holds findings, but the check was given no file of findings Derivations`);
			// The schema's pattern says what an address for the docs is written as; WHATWG's URL parser must read it as https with a host too.
			if (!isHttpsAddress(value.docs)) problems.push(`${INDEX}: docs is ${show(value.docs)}, not an absolute https address with a host`);
			link(INDEX, value.docs, { mustBeUnderBase: false });
		}
	}
	// Every file of the tree is of a kind one schema the table of contents lists describes, or is one of those schemas.
	if (listedSchemas !== undefined) {
		const kinds = listedSchemas.filter((entry) => typeof entry.describes === "string").map((entry) => ({ name: String(entry.name), pattern: describedBy(entry.describes as string) }));
		const schemaFiles = new Set(listedSchemas.map((entry) => (typeof entry.url === "string" && entry.url.startsWith(`${base}/`) ? entry.url.slice(base.length + 1) : "")));
		for (const path of files) {
			if (schemaFiles.has(path)) continue;
			if (SCHEMA_PATH.test(path)) {
				problems.push(`${path} is a schema, but ${INDEX} does not list it`);
				continue;
			}
			const by = kinds.filter((kind) => kind.pattern.test(path)).map((kind) => kind.name);
			if (by.length === 0) problems.push(`${path} is of no kind of file a schema listed in ${INDEX} describes`);
			else if (by.length > 1) problems.push(`${path} is described by ${by.length} schemas listed in ${INDEX}: ${by.join(", ")}`);
		}
	}

	/**
	 * A Derivation's point as the tree writes it: with its Run file's sha256
	 * after its path, without evidence and boot_summary (checkEvidence sees to
	 * those), and requests v1's group_through as it stood through the Run, as
	 * group_through_as_of_run. The two differ only on the points before the
	 * first point whose group differs from the first point's, in a Series of
	 * more than one group: the Derivation's is that point's through there, and
	 * the tree's null. Everywhere else they are the same, null included.
	 */
	const expectedPoints = (id: string, name: string, method: PointDerivation): Array<Json | undefined> => {
		const first = method.points.findIndex((point) => point.group !== method.points[0]?.group);
		return method.points.map((derived: AnyPoint, i) => {
			const cited: CitedRun | undefined = method.runs[i];
			if (cited === undefined || cited.id !== derived.run || cited.path !== derived.path) {
				problems.push(`${name}'s Derivation of Series ${id} cites another Run at ${i} than its point ${i}`);
				return undefined;
			}
			if (!("group_through" in derived)) return { ...derived, sha256: cited.sha256 };
			const { group_through: groupThrough, ...rest } = derived;
			const beforeSplit = first >= 0 && i < first;
			// Before the Series' first Run of a second group the tree writes null: the Derivation's value must then be its through, or the tree would lose it.
			if (beforeSplit && canonical(groupThrough) !== canonical(derived.through)) {
				problems.push(`${name}'s Derivation of Series ${id} holds, at point ${i}, before the Series' first Run of a second group, a group_through other than its through: the tree's null would lose it`);
			}
			return { ...rest, sha256: cited.sha256, group_through_as_of_run: beforeSplit ? null : groupThrough };
		});
	};
	/** Points read from the tree against the points expected of them, each compared without evidence and boot_summary; and each point's evidence. */
	const comparePoints = (where: string, file: string, read: unknown[], want: Array<Json | undefined>, against: string, offset = 0): void => {
		if (read.length !== want.length) problems.push(`${where}: /points has ${read.length} items, not ${want.length}, as ${against}`);
		let differing = 0;
		read.forEach((point, i) => {
			const expectedPoint = want[i];
			if (!isObject(point) || expectedPoint === undefined) return;
			const { evidence: _evidence, boot_summary: _bootSummary, ...own } = point;
			const found = difference(own, expectedPoint);
			if (found !== null && ++differing <= POINTS_SHOWN) problems.push(`${where}: point ${i + offset}: ${found}, as ${against}`);
			checkEvidence(`${where}'s point ${String(point.run)}`, point);
			link(file, point.evidence);
			if (point.boot_summary !== null) link(file, point.boot_summary);
		});
		if (differing > POINTS_SHOWN) problems.push(`${where}: and ${differing - POINTS_SHOWN} more points differ`);
	};
	const summaryOfStat = (stat: unknown): unknown => {
		if (!isObject(stat)) return stat;
		const { count, p5, p50, p95 } = stat;
		return { count, p5, p50, p95 };
	};
	const percentileSummaries = (percentiles: RunsDerivation["percentiles"]): Json => ({
		time_per_repetition_ns: summaryOfStat(percentiles.time_per_repetition_ns),
		bytes_per_second: summaryOfStat(percentiles.bytes_per_second),
	});
	const counts = (points: readonly AnyPoint[]): Json => {
		const counted = points.filter((point) => point.counted).length;
		return { counted_runs: counted, failed_runs: points.length - counted };
	};

	// The month files and the Series files, each against its Derivations; and what its row should say, read from the Series file.
	const rowsOfFiles = new Map<string, Json>();
	const expectedWindowRowsBySeries = new Map<string, Record<WindowName, Json>>();
	let seriesFiles = 0;
	let monthFiles = 0;
	for (const id of ids) {
		const derivation = lead(id);
		const ofRuns = runsV1.get(id);
		const ofRequests = requestsV1.get(id);
		const ofOps = opsV1.get(id);
		const ofRequestsV2 = requestsV2.get(id);
		const ofProbes = probesV1.get(id);
		const ofEconomics = economicsV1.get(id);
		const ofFindings = findingsV1.get(id);
		const ofFindingsV2 = findingsV2.get(id);
		const months = monthsOf.get(id) ?? new Map<string, number[]>();
		const methods: Array<{ key: PointKey; name: string; method: PointDerivation }> = POINT_KEYS.flatMap((key) => {
			const method = byKey[key].get(id);
			return method === undefined ? [] : [{ key, name: WORDS[key], method }];
		});
		const identity = {
			benchmark: derivation.series.benchmark,
			params: derivation.series.params,
			build: derivation.series.build,
			target: derivation.series.target,
			service: derivation.series.service,
		};
		const wanted = new Map(methods.map(({ key, name, method }) => [key, expectedPoints(id, name, method)] as const));
		/** Each Method's points as the month files hold them, by Run id, with the months each is in; whether every month file was read. */
		const readPoints = new Map<string, Map<string, { point: Json; months: string[] }>>(methods.map(({ key }) => [key, new Map()] as const));
		const pointsInOrder = new Map<string, Json[]>(methods.map(({ key }) => [key, []] as const));
		let allMonthsRead = true;
		/** Months whose file is there but could not be read: their problems are reported, and their Runs are not reported again as in no month file. */
		const unread = new Set<string>();

		// Its month files: those the Derivations make, and any other the tree holds for it.
		const heldMonths = files
			.map((path) => MONTH_PATH.exec(path))
			.filter((match): match is RegExpExecArray => match !== null && match[1] === id)
			.map((match) => match[2] as string);
		for (const month of [...new Set([...months.keys(), ...heldMonths])].sort(byText)) {
			const path = monthFile(id, month);
			if (!held.has(path)) {
				allMonthsRead = false;
				continue;
			}
			const file = parse(path);
			if (file === undefined || !isObject(file)) {
				if (file !== undefined) validate(path, file, "series-month");
				allMonthsRead = false;
				unread.add(month);
				continue;
			}
			monthFiles++;
			validate(path, file, "series-month");
			const indexes = months.get(month) ?? [];
			const ofMonth = indexes.map((i) => derivation.points[i] as AnyPoint);
			compare(
				path,
				file,
				{
					schema: "ledgermath.api.series-month/1",
					schema_url: address(schemaFile("series-month")),
					index: address(INDEX),
					id,
					month,
					url: address(path),
					series_url: address(seriesFile(id)),
					...identity,
					runs: indexes.length,
					...(ofMonth.length === 0
						? {}
						: {
								oldest_run_started_at: ofMonth.map((point) => point.started_at).sort(byText)[0],
								newest_run_started_at: ofMonth.map((point) => point.started_at).sort(byText)[ofMonth.length - 1],
							}),
				},
				"its Derivations and the base make it",
			);
			for (const url of [file.schema_url, file.index, file.url, file.series_url]) link(path, url);
			const derivations = isObject(file.derivations) ? file.derivations : {};
			members(`${path}: derivations`, derivations, methods.map(({ key }) => key));
			for (const { key, name, method } of methods) {
				const block = derivations[key];
				if (!isObject(block)) {
					allMonthsRead = false;
					unread.add(month);
					continue;
				}
				const where = `${path}: ${key}`;
				members(where, block, key === "runs_v1" ? ["method", "points", "differed"] : ["method", "points"]);
				compare(where, block, { method: methodOf.get(key) }, `${name}'s file of Derivations holds it`);
				const points = Array.isArray(block.points) ? block.points : [];
				const want = wanted.get(key) as Array<Json | undefined>;
				comparePoints(where, path, points, indexes.map((i) => want[i]), `${name}'s Derivation of Series ${id} holds it for ${month}`);
				const byRun = readPoints.get(key) as Map<string, { point: Json; months: string[] }>;
				for (const point of points) {
					if (!isObject(point) || typeof point.run !== "string") continue;
					const known = byRun.get(point.run);
					if (known === undefined) byRun.set(point.run, { point, months: [month] });
					else known.months.push(month);
					(pointsInOrder.get(key) as Json[]).push(point);
				}
				if (key === "runs_v1") {
					// The entry of a pair of consecutive Runs is filed under the month of its later Run.
					const series = method as RunsDerivation;
					const startOf = new Map(series.points.map((point) => [point.run, point.started_at] as const));
					const filed = series.differed.filter((entry) => STARTED_AT.exec(startOf.get(entry.to) ?? "")?.[1] === month);
					const differed = Array.isArray(block.differed) ? block.differed : [];
					const found = difference(differed, filed, "/differed");
					if (found !== null) problems.push(`${where}: ${found}, as runs v1's Derivation of Series ${id} holds the entries whose later Run started in ${month}`);
					for (const entry of differed) {
						if (!isObject(entry) || typeof entry.to !== "string") continue;
						const later = STARTED_AT.exec(startOf.get(entry.to) ?? "")?.[1];
						if (later !== month) problems.push(`${where}: the entry from ${named(entry.from)} to ${entry.to} is filed under ${month}, but ${entry.to} ${later === undefined ? "is no Run of the Series" : `started in ${later}`}: an entry is filed under the month of its later Run`);
					}
				}
			}
		}
		// Each Run of the Series is in exactly one month file, that of the month it started in.
		for (const { key, name, method } of methods) {
			const byRun = readPoints.get(key) as Map<string, { point: Json; months: string[] }>;
			const cited = new Set(method.points.map((point) => point.run));
			for (const point of method.points) {
				const month = STARTED_AT.exec(point.started_at)?.[1];
				const found = byRun.get(point.run);
				if (found === undefined) {
					if (month !== undefined && held.has(monthFile(id, month)) && !unread.has(month)) problems.push(`Series ${id}: ${name}'s Run ${point.run}, which started in ${month}, is in no month file`);
				} else if (found.months.length > 1) problems.push(`Series ${id}: ${name}'s Run ${point.run} is in ${found.months.length} month files: ${found.months.join(", ")}`);
				else if (found.months[0] !== month) problems.push(`Series ${id}: ${name}'s Run ${point.run} started in ${month ?? show(point.started_at)}, but is in the month file of ${found.months[0]}`);
			}
			for (const [run, { months: where }] of byRun) if (!cited.has(run)) problems.push(`Series ${id}: the month file of ${where.join(", ")} holds a ${name} point of Run ${run}, which its Derivation does not cite`);
		}
		// What the Series file leaves out is what its month files' points recover.
		if (allMonthsRead) {
			const runsOf = (points: readonly Json[]): string[] => points.map((point) => String(point.run));
			const recovered = (what: string, held: readonly string[] | undefined, points: readonly Json[], rule: string): void => {
				const found = difference(held ?? [], runsOf(points));
				if (found !== null) problems.push(`${seriesFile(id)}: ${what} lists other Runs in its Derivation than ${rule} of the month files (${found}), so the Series file cannot leave it out`);
			};
			if (ofRuns !== undefined) {
				const points = pointsInOrder.get("runs_v1") as Json[];
				const timed = (members: Json[]) => members.filter((point) => point.counted === true);
				const bytes = (members: Json[]) => members.filter((point) => point.counted === true && point.bytes_per_repetition !== null);
				const stats = (label: string, percentiles: RunsDerivation["percentiles"], members: Json[]): void => {
					recovered(`runs v1's ${label}percentiles of time_per_repetition_ns`, percentiles.time_per_repetition_ns?.runs, timed(members), "the counted points");
					recovered(`runs v1's ${label}percentiles of bytes_per_second`, percentiles.bytes_per_second?.runs, bytes(members), "the counted points with a bytes_per_repetition");
				};
				stats("", ofRuns.percentiles, points);
				for (const group of ofRuns.groups) {
					const ofGroup = points.filter((point) => point.group === group.id);
					recovered(`runs v1's group ${group.id}`, group.runs, ofGroup, `the points of group ${group.id}`);
					stats(`group ${group.id}'s `, group.percentiles, ofGroup);
				}
			}
			for (const [key, of] of [
				["requests_v1", ofRequests],
				["ops_v1", ofOps],
				["requests_v2", ofRequestsV2],
				["probes_v1", ofProbes],
			] as const) {
				if (of === undefined) continue;
				const points = pointsInOrder.get(key) as Json[];
				for (const group of of.groups) recovered(`${WORDS[key]}'s group ${group.id}`, group.runs, points.filter((point) => point.group === group.id), `the points of group ${group.id}`);
			}
			// The Runs behind economics v1's basis: runs v1's counted points of the group it names, as runs v1 cites them.
			if (ofEconomics !== undefined && ofRuns !== undefined) {
				const points = pointsInOrder.get("runs_v1") as Json[];
				const behind = ofEconomics.group_id === null ? [] : points.filter((point) => point.counted === true && point.group === ofEconomics.group_id);
				recovered(`economics v1's basis`, ofEconomics.runs.map((run) => run.id), behind, `the counted points of runs v1's group ${String(ofEconomics.group_id)}`);
				const cited = new Map(ofRuns.runs.map((run) => [run.id, run] as const));
				for (const run of ofEconomics.runs) if (canonical(cited.get(run.id)) !== canonical(run)) problems.push(`${seriesFile(id)}: economics v1 cites Run ${run.id} otherwise than runs v1 does`);
			}
		}

		// The Series file.
		const path = seriesFile(id);
		if (!held.has(path)) continue;
		const file = parse(path);
		if (file === undefined) continue;
		seriesFiles++;
		validate(path, file, "series");
		if (!isObject(file)) continue;
		const times = span.get(id);
		const monthEntries = [...months].map(([month, indexes]) => {
			const starts = indexes.map((i) => (derivation.points[i] as AnyPoint).started_at).sort(byText);
			const entry: Json = { month, url: address(monthFile(id, month)), runs: indexes.length, oldest_run_started_at: starts[0], newest_run_started_at: starts[starts.length - 1] };
			// The month file's sha256 and size, as the tree holds it: what a reader's copy is compared with.
			if (held.has(monthFile(id, month))) {
				const bytes = read(monthFile(id, month));
				entry.sha256 = createHash("sha256").update(bytes).digest("hex");
				entry.bytes = bytes.length;
			}
			return entry;
		});
		compare(
			path,
			file,
			{
				schema: "ledgermath.api.series/1",
				schema_url: address(schemaFile("series")),
				index: address(INDEX),
				id,
				url: address(path),
				...identity,
				runs: derivation.runs.length,
				boots: new Set(derivation.points.map((point) => point.boot)).size,
				...(times === undefined ? {} : { oldest_run_started_at: times.oldest, newest_run_started_at: times.newest }),
				newest_runs: NEWEST_RUNS,
				months: monthEntries,
			},
			"its Derivations and the base make it",
		);
		for (const url of [file.schema_url, file.index, file.url]) link(path, url);
		// Its months are exactly the month files the tree holds for it.
		const listed = (Array.isArray(file.months) ? file.months : []).filter(isObject);
		for (const entry of listed) link(path, entry.url);
		const listedPaths = new Set(listed.map((entry) => (typeof entry.url === "string" && entry.url.startsWith(`${base}/`) ? entry.url.slice(base.length + 1) : String(entry.url))));
		for (const month of heldMonths) if (!listedPaths.has(monthFile(id, month))) problems.push(`${path} does not list its month file ${monthFile(id, month)} among its months`);
		const derivations = isObject(file.derivations) ? file.derivations : {};
		members(`${path}: derivations`, derivations, [
			...methods.map(({ key }) => key),
			...(ofEconomics !== undefined && sources.economics ? ["economics_v1"] : []),
			...(ofFindings !== undefined && sources.findings ? ["findings_v1"] : []),
			...(ofFindingsV2 !== undefined && sources.findingsV2 ? ["findings_v2"] : []),
		]);
		const runsWindows = ofRuns === undefined ? undefined : buildRunsWindows(ofRuns, boundsMap);
		const requestsWindows = ofRequests === undefined ? undefined : buildRequestsWindows(ofRequests, boundsMap, sources.records?.requestsV1);
		const opsWindows = ofOps === undefined || !sources.ops ? undefined : buildOpsWindows(ofOps, boundsMap, sources.records);
		const requestsV2Windows = ofRequestsV2 === undefined || !sources.requestsV2 ? undefined : buildRequestsWindows(ofRequestsV2, boundsMap, sources.records?.requestsV2);
		const probesWindows = ofProbes === undefined || !sources.probes ? undefined : buildProbesWindows(ofProbes, boundsMap, sources.records);
		const economicsWindows = ofEconomics === undefined || !sources.economics || runsWindows === undefined ? undefined : buildEconomicsWindows(ofEconomics, runsWindows);

		const seriesWindowRows = {} as Record<WindowName, Json>;
		for (const w of WINDOW_NAMES) {
			const leadW = runsWindows?.[w] ?? requestsWindows?.[w] ?? opsWindows?.[w] ?? requestsV2Windows?.[w] ?? probesWindows?.[w];
			if (leadW === undefined) continue;
			const opsCompactPool = (pool: NonNullable<typeof opsWindows>[WindowName]["pool"]): Json => {
				const names = Object.keys(pool.metrics);
				const listedMetrics = names.filter((name) => name.length <= METRIC_NAME_CHARACTERS).sort(byText).slice(0, ROW_METRICS);
				return {
					runs: pool.runs,
					metrics: Object.fromEntries(listedMetrics.map((name) => [name, pool.metrics[name]])),
					metrics_left_out: names.length - listedMetrics.length,
					bytes_per_second: pool.bytes_per_second,
				};
			};
			seriesWindowRows[w] = {
				id,
				url: address(path),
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
									pool: opsCompactPool(opsWindows[w].pool),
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
			};
		}
		expectedWindowRowsBySeries.set(id, seriesWindowRows);

		/** What a group's figures rest on, from the Method's points of its letter: its Runs counted and not, and the starts of its oldest and newest. */
		const restsOn = (name: string, points: readonly AnyPoint[], letter: string): Json => {
			const ofGroup = points.filter((point) => point.group === letter);
			const starts = ofGroup.map((point) => point.started_at).sort(byText);
			if (starts.length === 0) problems.push(`${path}: ${name}'s group ${letter} has no point in its Derivation of Series ${id}`);
			return { ...counts(ofGroup), oldest_run_started_at: starts[0], newest_run_started_at: starts[starts.length - 1] };
		};
		const parts: Record<string, Json> = {
			...(ofRuns === undefined
				? {}
				: {
						runs_v1: {
							method: sources.runsV1.method,
							definitions: sources.runsV1.definitions,
							split_on: sources.runsV1.split_on,
							left_out: sources.runsV1.left_out,
							not_split_on: sources.runsV1.not_split_on,
							...counts(ofRuns.points),
							percentiles: percentileSummaries(ofRuns.percentiles),
							groups: ofRuns.groups.map((group) => ({ id: group.id, facts: group.facts, ...restsOn("runs v1", ofRuns.points, group.id), percentiles: percentileSummaries(group.percentiles) })),
							sections: ofRuns.sections,
							windows: runsWindows,
						},
					}),
			...(ofRequests === undefined
				? {}
				: {
						requests_v1: {
							method: sources.requests.method,
							definitions: sources.requests.definitions,
							phases: sources.requests.phases,
							percentiles: sources.requests.percentiles,
							histogram: sources.requests.histogram,
							request_facts: sources.requests.request_facts,
							split_on: sources.requests.split_on,
							left_out: sources.requests.left_out,
							...counts(ofRequests.points),
							recorded: ofRequests.recorded,
							pool: ofRequests.pool,
							groups: ofRequests.groups.map((group) => ({ id: group.id, facts: group.facts, ...restsOn("requests v1", ofRequests.points, group.id), pool: group.pool })),
							windows: requestsWindows,
						},
					}),
			...(ofOps === undefined || !sources.ops
				? {}
				: {
						ops_v1: {
							method: sources.ops.method,
							definitions: sources.ops.definitions,
							percentiles: sources.ops.percentiles,
							histogram: sources.ops.histogram,
							split_on: sources.ops.split_on,
							left_out: sources.ops.left_out,
							...counts(ofOps.points),
							pool: ofOps.pool,
							groups: ofOps.groups.map((group) => ({ id: group.id, facts: group.facts, ...restsOn("ops v1", ofOps.points, group.id), pool: group.pool })),
							windows: opsWindows,
						},
					}),
			...(ofRequestsV2 === undefined || !sources.requestsV2
				? {}
				: {
						requests_v2: {
							method: sources.requestsV2.method,
							definitions: sources.requestsV2.definitions,
							phases: sources.requestsV2.phases,
							percentiles: sources.requestsV2.percentiles,
							histogram: sources.requestsV2.histogram,
							request_facts: sources.requestsV2.request_facts,
							split_on: sources.requestsV2.split_on,
							left_out: sources.requestsV2.left_out,
							...counts(ofRequestsV2.points),
							recorded: ofRequestsV2.recorded,
							pool: ofRequestsV2.pool,
							groups: ofRequestsV2.groups.map((group) => ({ id: group.id, facts: group.facts, ...restsOn("requests v2", ofRequestsV2.points, group.id), pool: group.pool })),
							windows: requestsV2Windows,
						},
					}),
			...(ofProbes === undefined || !sources.probes
				? {}
				: {
						probes_v1: {
							method: sources.probes.method,
							definitions: sources.probes.definitions,
							split_on: sources.probes.split_on,
							left_out: sources.probes.left_out,
							...counts(ofProbes.points),
							pool: ofProbes.pool,
							groups: ofProbes.groups.map((group) => ({ id: group.id, facts: group.facts, ...restsOn("probes v1", ofProbes.points, group.id), pool: group.pool })),
							windows: probesWindows,
						},
					}),
		};
		for (const { key, name } of methods) {
			const block = derivations[key];
			if (!isObject(block)) continue;
			const where = `${path}: ${key}`;
			const expectedParts = parts[key] as Json;
			members(where, block, [...Object.keys(expectedParts), "newest_points"]);
			compare(where, block, expectedParts, `${name}'s Derivation of Series ${id} holds it`);
			// The newest points: the Derivation's last NEWEST_RUNS, and the same points, value for value, as the month files hold them.
			const newestPoints = Array.isArray(block.newest_points) ? block.newest_points : [];
			const want = wanted.get(key) as Array<Json | undefined>;
			const from = Math.max(want.length - NEWEST_RUNS, 0);
			comparePoints(`${where}: newest_points`, path, newestPoints, want.slice(from), `${name}'s Derivation of Series ${id} holds its newest ${NEWEST_RUNS}`, from);
			const byRun = readPoints.get(key) as Map<string, { point: Json; months: string[] }>;
			newestPoints.forEach((point: unknown, i: number) => {
				if (!isObject(point) || typeof point.run !== "string") return;
				const inMonth = byRun.get(point.run);
				if (inMonth === undefined) return; // reported above
				const found = difference(point, inMonth.point);
				if (found !== null) problems.push(`${where}: newest_points/${i}, Run ${point.run}, is not its point in the month file of ${inMonth.months[0]}: ${found}`);
			});
		}
		// economics v1's and findings v1's parts, which hold no point: each the Derivation's, with the Method's words.
		const judged: Array<[string, Json | undefined, string]> = [
			[
				"economics_v1",
				ofEconomics === undefined || !sources.economics
					? undefined
					: {
							method: sources.economics.method,
							definitions: sources.economics.definitions,
							constants: sources.economics.constants,
							region: ofEconomics.region,
							group_id: ofEconomics.group_id,
							series_run_count: ofEconomics.series_run_count,
							group_run_count: ofEconomics.group_run_count,
							derived_by: ofEconomics.derived_by,
							profile: ofEconomics.profile,
							volume: ofEconomics.volume,
							cpu: ofEconomics.cpu,
							cpu_by_group: ofEconomics.cpu_by_group,
							basis: ofEconomics.basis,
							covered: ofEconomics.covered,
							reason: ofEconomics.reason,
							ratios: ofEconomics.ratios,
							per_physical_core: ofEconomics.per_physical_core,
							per_vcpu: ofEconomics.per_vcpu,
							...(economicsWindows === undefined ? {} : { windows: economicsWindows }),
						},
				"economics v1's Derivation of the Series holds it",
			],
			[
				"findings_v1",
				ofFindings === undefined || !sources.findings
					? undefined
					: { method: sources.findings.method, definitions: sources.findings.definitions, thresholds: sources.findings.thresholds, inputs: sources.findings.inputs, findings: ofFindings },
				"findings v1's file lists them under the Series",
			],
			[
				"findings_v2",
				ofFindingsV2 === undefined || !sources.findingsV2
					? undefined
					: { method: sources.findingsV2.method, definitions: sources.findingsV2.definitions, thresholds: sources.findingsV2.thresholds, inputs: sources.findingsV2.inputs, findings: ofFindingsV2 },
				"findings v2's file lists them under the Series",
			],
		];
		for (const [key, expectedBlock, against] of judged) {
			const block = derivations[key];
			if (expectedBlock === undefined || !isObject(block)) continue;
			members(`${path}: ${key}`, block, Object.keys(expectedBlock));
			compare(`${path}: ${key}`, block, expectedBlock, against);
		}
		try {
			rowsOfFiles.set(id, rowOf(file));
		} catch {
			// The file is too broken to say what its row should be; its problems are reported above.
		}
	}

	/** The order of the rows of a list, by the design (listOrder()). */
	const byListOrder = (a: string, b: string): number => {
		const x = listOrder(lead(a).series);
		const y = listOrder(lead(b).series);
		for (let i = 0; i < Math.max(x.length, y.length); i++) {
			const by = byText(x[i] ?? "", y[i] ?? "");
			if (by !== 0) return by;
		}
		return 0;
	};

	// The list.
	/** Each row of the list, by Series id: what each benchmark's list must repeat. */
	const rowsOfList = new Map<string, Json>();
	if (held.has(LIST)) {
		const list = parse(LIST);
		if (list !== undefined) {
			validate(LIST, list, "series-list");
			const value = isObject(list) ? list : {};
			compare(
				LIST,
				value,
				{
					schema: "ledgermath.api.series-list/1",
					schema_url: address(schemaFile("series-list")),
					index: address(INDEX),
					url: address(LIST),
					count: ids.length,
					newest_run_started_at: newest,
					// What a Series is, LedgerMath's own words; and the Run files read and those no Method could read, the same for every Method.
					definition: SERIES_DEFINITION,
					runs_read: sources.runsV1.runs_read,
					unreadable: byPath(sources.runsV1.unreadable).map((run) => ({ ...run, evidence: address(run.path) })),
				},
				"the tree and the Derivations make it",
			);
			for (const url of [value.schema_url, value.index, value.url]) link(LIST, url);
			for (const run of Array.isArray(value.unreadable) ? value.unreadable : []) {
				if (!isObject(run)) continue;
				checkUnreadable(`${LIST}: the unreadable Run ${String(run.id)}`, run);
				link(LIST, run.evidence);
			}
			const methods = isObject(value.methods) ? value.methods : {};
			members(`${LIST}: methods`, methods, [
				"runs_v1",
				"requests_v1",
				...(sources.ops ? ["ops_v1"] : []),
				...(sources.requestsV2 ? ["requests_v2"] : []),
				...(sources.probes ? ["probes_v1"] : []),
				...(sources.economics ? ["economics_v1"] : []),
				...(sources.findings ? ["findings_v1"] : []),
				...(sources.findingsV2 ? ["findings_v2"] : []),
			]);
			const words: Array<[string, Json, string]> = [
				[
					"runs_v1",
					{
						method: sources.runsV1.method,
						definitions: sources.runsV1.definitions,
						split_on: sources.runsV1.split_on,
						left_out: sources.runsV1.left_out,
						not_split_on: sources.runsV1.not_split_on,
						sections: [...sources.runsV1.sections].sort((a, b) => byText(a.section, b.section)),
					},
					"runs v1's file of Derivations",
				],
				[
					"requests_v1",
					{
						method: sources.requests.method,
						definitions: sources.requests.definitions,
						phases: sources.requests.phases,
						percentiles: sources.requests.percentiles,
						histogram: sources.requests.histogram,
						request_facts: sources.requests.request_facts,
						split_on: sources.requests.split_on,
						left_out: sources.requests.left_out,
					},
					"requests v1's file of Derivations",
				],
				...(sources.ops
					? ([["ops_v1", { method: sources.ops.method, definitions: sources.ops.definitions, percentiles: sources.ops.percentiles, histogram: sources.ops.histogram, split_on: sources.ops.split_on, left_out: sources.ops.left_out }, "ops v1's file of Derivations"]] as Array<[string, Json, string]>)
					: []),
				...(sources.requestsV2
					? ([
							[
								"requests_v2",
								{
									method: sources.requestsV2.method,
									definitions: sources.requestsV2.definitions,
									phases: sources.requestsV2.phases,
									percentiles: sources.requestsV2.percentiles,
									histogram: sources.requestsV2.histogram,
									request_facts: sources.requestsV2.request_facts,
									split_on: sources.requestsV2.split_on,
									left_out: sources.requestsV2.left_out,
								},
								"requests v2's file of Derivations",
							],
						] as Array<[string, Json, string]>)
					: []),
				...(sources.probes
					? ([["probes_v1", { method: sources.probes.method, definitions: sources.probes.definitions, split_on: sources.probes.split_on, left_out: sources.probes.left_out }, "probes v1's file of Derivations"]] as Array<[string, Json, string]>)
					: []),
				// The price files economics v1 read are left out: they are the ones the table of contents lists (the build refuses others).
				...(sources.economics
					? ([["economics_v1", { method: sources.economics.method, definitions: sources.economics.definitions, constants: sources.economics.constants, volumes: sources.economics.volumes, regions: sources.economics.regions }, "economics v1's file of Derivations"]] as Array<[string, Json, string]>)
					: []),
				...(sources.findings
					? ([["findings_v1", { method: sources.findings.method, definitions: sources.findings.definitions, thresholds: sources.findings.thresholds, inputs: sources.findings.inputs }, "findings v1's file of Derivations"]] as Array<[string, Json, string]>)
					: []),
				...(sources.findingsV2
					? ([["findings_v2", { method: sources.findingsV2.method, definitions: sources.findingsV2.definitions, thresholds: sources.findingsV2.thresholds, inputs: sources.findingsV2.inputs }, "findings v2's file of Derivations"]] as Array<[string, Json, string]>)
					: []),
			];
			for (const [key, expectedWords, against] of words) {
				const header = methods[key];
				if (!isObject(header)) continue;
				members(`${LIST}: methods.${key}`, header, Object.keys(expectedWords));
				compare(`${LIST}: methods.${key}`, header, expectedWords, `${against} holds it`);
			}

			const rows = Array.isArray(value.series) ? value.series : [];
			const rowIds = new Set<string>();
			for (const row of rows) {
				const id = isObject(row) ? String(row.id) : "";
				if (rowIds.has(id)) problems.push(`${LIST} has Series ${id} twice`);
				rowIds.add(id);
				if (!runsV1.has(id) && !requestsV1.has(id)) problems.push(`${LIST} has a row for Series ${id}, which is in neither file of Derivations`);
				if (!isObject(row)) continue;
				rowsOfList.set(id, row);
				link(LIST, row.url);
				if (row.url !== address(seriesFile(id))) problems.push(`${LIST}: the row of Series ${id} has url ${show(row.url)}, not ${address(seriesFile(id))}, the address of its file`);
				const ofFile = rowsOfFiles.get(id);
				const found = ofFile === undefined ? null : difference(row, ofFile);
				if (found !== null) problems.push(`${LIST}: the row of Series ${id} differs from its file ${seriesFile(id)}: ${found}`);
			}
			for (const id of ids) if (!rowIds.has(id)) problems.push(`${LIST} has no row for Series ${id} of ${ofWhich(id)}`);
			const inOrder = ids.filter((id) => rowIds.has(id)).sort(byListOrder);
			const listed = rows.map((row: unknown) => (isObject(row) ? String(row.id) : "")).filter((id: string) => inOrder.includes(id));
			if (listed.join("\n") !== inOrder.join("\n")) problems.push(`${LIST}: the rows are not in the order of benchmark, target, service, params, build`);
		}
	}

	// Each benchmark's list: the rows of its Series that take at most ROW_BYTES written as JSON with no white space, in the list's order, each the
	// Series' row as its file makes it (and so as the list holds it, byte for byte, both being written by the same definition of a row); and the
	// table of contents' entry of it. A row is measured as its Series file makes it, or, when that file could not be read, as the list holds it.
	const rowOfSeries = (id: string): Json | undefined => rowsOfFiles.get(id) ?? rowsOfList.get(id);
	const rowBytes = (id: string): number | undefined => {
		const row = rowOfSeries(id);
		return row === undefined ? undefined : new TextEncoder().encode(JSON.stringify(row)).length;
	};
	const benchmarkEntries: Json[] = [];
	let inNoBenchmarkList = unnamed;
	for (const name of benchmarkNames) {
		const all = [...(byBenchmark.get(name) ?? [])].sort(byListOrder);
		// Of the rows of at most ROW_BYTES, in order, as many as fit in LIST_BYTES; the first that does not, and every one after it, left out.
		const listed: string[] = [];
		let used = 0;
		let full = false;
		for (const id of all) {
			if ((rowBytes(id) ?? 0) > ROW_BYTES) continue;
			const row = rowOfSeries(id);
			const bytes = row === undefined ? 0 : budgeted(row);
			if (full || used + bytes > LIST_BYTES) {
				full = true;
				continue;
			}
			used += bytes;
			listed.push(id);
		}
		const leftOut = all.length - listed.length;
		inNoBenchmarkList += leftOut;
		const newestListed = listed.map((id) => span.get(id)?.newest).filter((time): time is string => time !== undefined).sort(byText).at(-1) ?? null;
		const path = benchmarkFile(name);
		benchmarkEntries.push({ name, url: address(path), series: listed.length, runs: listed.reduce((total, id) => total + lead(id).runs.length, 0), newest_run_started_at: newestListed });
		if (!held.has(path)) continue;
		const file = parse(path);
		if (file === undefined) continue;
		validate(path, file, "benchmark");
		const value = isObject(file) ? file : {};
		compare(
			path,
			value,
			{ schema: "ledgermath.api.benchmark/1", schema_url: address(schemaFile("benchmark")), index: address(INDEX), url: address(path), benchmark: name, count: listed.length, left_out: leftOut, newest_run_started_at: newestListed },
			"the tree and the Derivations make it",
		);
		for (const url of [value.schema_url, value.index, value.url]) link(path, url);
		const rows = (Array.isArray(value.series) ? value.series : []).filter(isObject);
		const ofRows = rows.map((row) => String(row.id));
		if (ofRows.join("\n") !== listed.join("\n")) {
			problems.push(
				`${path} lists the Series ${show(ofRows)}, not ${show(listed)}: of the Series of benchmark ${name} whose rows take at most ${ROW_BYTES} bytes written as JSON with no white space, in the order of target, service, params, build, as many as fit in ${LIST_BYTES} bytes`,
			);
		}
		for (const row of rows) {
			link(path, row.url);
			const want = rowOfSeries(String(row.id));
			const found = want === undefined ? null : difference(row, want);
			if (found !== null) problems.push(`${path}: the row of Series ${String(row.id)} is not the one its file ${seriesFile(String(row.id))} makes, as ${LIST} holds it: ${found}`);
		}
	}
	if (indexValue !== undefined) {
		// In name order, as many entries as fit in BENCHMARKS_LISTED_BYTES; every benchmark keeps its list all the same.
		const listedEntries: Json[] = [];
		let listedSoFar = 0;
		for (const entry of benchmarkEntries) {
			if (listedSoFar + budgeted(entry) > BENCHMARKS_LISTED_BYTES) break;
			listedSoFar += budgeted(entry);
			listedEntries.push(entry);
		}
		const ofBenchmarks = isObject(indexValue.benchmarks) ? indexValue.benchmarks : {};
		compare(
			`${INDEX}: benchmarks`,
			ofBenchmarks,
			{
				schema_url: address(schemaFile("benchmark")),
				benchmark_file_url_template: `${base}/v1/benchmarks/{benchmark}.json`,
				count: benchmarkEntries.length,
				unlisted: benchmarkEntries.length - listedEntries.length,
				left_out: inNoBenchmarkList,
				list: listedEntries,
			},
			"the tree and the Derivations make it",
		);
		if (typeof ofBenchmarks.about !== "string") problems.push(`${INDEX}: benchmarks.about is ${show(ofBenchmarks.about)}, not the words of what a benchmark's list holds`);
		link(INDEX, ofBenchmarks.schema_url);
		for (const entry of Array.isArray(ofBenchmarks.list) ? ofBenchmarks.list : []) if (isObject(entry)) link(INDEX, entry.url);
		// A list is reached, too, as the list of a benchmark a row names, at the address the template gives: so a list the table of contents does
		// not name is reached, from the list of every Series, whose rows name every benchmark. No file links a list but the table of contents.
		if (ofBenchmarks.benchmark_file_url_template === `${base}/v1/benchmarks/{benchmark}.json`) {
			let next = steps.get(LIST);
			if (next === undefined) {
				next = new Set();
				steps.set(LIST, next);
			}
			for (const row of rowsOfList.values()) {
				if (typeof row.benchmark !== "string" || !BENCHMARK_NAME.test(row.benchmark)) continue;
				const path = benchmarkFile(row.benchmark);
				if (held.has(path)) next.add(path);
			}
		}
	}

	// The list of findings: Method findings v1's findings in full, in rank order, with each finding's Series' file url, bounded by FINDINGS_FILE_FINDING_BYTES and FINDINGS_FILE_BYTES.
	if (sources.findings && held.has(FINDINGS_FILE)) {
		const file = parse(FINDINGS_FILE);
		if (file !== undefined) {
			validate(FINDINGS_FILE, file, "findings");
			const value = isObject(file) ? file : {};
			const listed: Json[] = [];
			let used = 0;
			let full = false;
			for (const finding of sources.findings.findings) {
				const entry: Json = { ...finding, url: address(seriesFile(finding.series_id)) };
				if (new TextEncoder().encode(JSON.stringify(entry)).length > FINDINGS_FILE_FINDING_BYTES) continue;
				const bytes = budgeted(entry);
				if (full || used + bytes > FINDINGS_FILE_BYTES) {
					full = true;
					continue;
				}
				used += bytes;
				listed.push(entry);
			}
			const tally = (keys: readonly string[], field: string): Json => Object.fromEntries(keys.map((key) => [key, listed.filter((finding) => finding[field] === key).length]));
			compare(
				FINDINGS_FILE,
				value,
				{
					schema: "ledgermath.api.findings/1",
					schema_url: address(schemaFile("findings")),
					index: address(INDEX),
					url: address(FINDINGS_FILE),
					method: sources.findings.method,
					definitions: sources.findings.definitions,
					thresholds: sources.findings.thresholds,
					inputs: sources.findings.inputs,
					count: listed.length,
					left_out: sources.findings.findings.length - listed.length,
					by_severity: tally(FINDING_SEVERITIES, "severity"),
					by_kind: tally(FINDING_KINDS, "kind"),
					findings: listed,
				},
				"findings v1's file of Derivations makes it",
			);
			for (const url of [value.schema_url, value.index, value.url]) link(FINDINGS_FILE, url);
			for (const entry of Array.isArray(value.findings) ? value.findings : []) if (isObject(entry)) link(FINDINGS_FILE, entry.url);
		}
	}

	// The list of findings v2: Method findings v2's dated findings in full, in rank order, with each finding's Series' file url.
	if (sources.findingsV2 && held.has(FINDINGS_V2_FILE)) {
		const file = parse(FINDINGS_V2_FILE);
		if (file !== undefined) {
			validate(FINDINGS_V2_FILE, file, "findings-v2");
			const value = isObject(file) ? file : {};
			const listed: Json[] = [];
			let used = 0;
			let full = false;
			for (const finding of sources.findingsV2.findings) {
				const entry: Json = { ...finding, url: address(seriesFile(finding.series_id)) };
				if (new TextEncoder().encode(JSON.stringify(entry)).length > FINDINGS_FILE_FINDING_BYTES) continue;
				const bytes = budgeted(entry);
				if (full || used + bytes > FINDINGS_FILE_BYTES) {
					full = true;
					continue;
				}
				used += bytes;
				listed.push(entry);
			}
			const tally = (keys: readonly string[], field: string): Json => Object.fromEntries(keys.map((key) => [key, listed.filter((finding) => finding[field] === key).length]));
			compare(
				FINDINGS_V2_FILE,
				value,
				{
					schema: "ledgermath.api.findings/2",
					schema_url: address(schemaFile("findings-v2")),
					index: address(INDEX),
					url: address(FINDINGS_V2_FILE),
					method: sources.findingsV2.method,
					definitions: sources.findingsV2.definitions,
					thresholds: sources.findingsV2.thresholds,
					inputs: sources.findingsV2.inputs,
					count: listed.length,
					left_out: sources.findingsV2.findings.length - listed.length,
					by_severity: tally(FINDING_SEVERITIES, "severity"),
					by_kind: tally(FINDING_V2_KINDS, "kind"),
					findings: listed,
				},
				"findings v2's file of Derivations makes it",
			);
			for (const url of [value.schema_url, value.index, value.url]) link(FINDINGS_V2_FILE, url);
			for (const entry of Array.isArray(value.findings) ? value.findings : []) if (isObject(entry)) link(FINDINGS_V2_FILE, entry.url);
		}
	}

	// The four sliding-window catalog files (v1/windows/1d.json, 7d.json, 30d.json, 365d.json).
	const orderedIds = [...ids].sort(byListOrder);
	for (const w of WINDOW_NAMES) {
		const path = windowFile(w);
		if (!held.has(path)) continue;
		const file = parse(path);
		if (file === undefined) continue;
		validate(path, file, "window");
		const value = isObject(file) ? file : {};
		const bounds = boundsMap[w];
		if (expectedWindowRowsBySeries.size === orderedIds.length) {
			const expectedSeriesRows = orderedIds.map((id) => expectedWindowRowsBySeries.get(id)?.[w]).filter((row): row is Json => row !== undefined);
			compare(
				path,
				value,
				{
					schema: "ledgermath.api.window/1",
					schema_url: address(schemaFile("window")),
					index: address(INDEX),
					url: address(path),
					layout: LAYOUT,
					generated_at: generatedAt,
					window: w,
					start: bounds.start,
					end: bounds.end,
					series_count: expectedSeriesRows.length,
					series: expectedSeriesRows,
				},
				"the Derivations and sliding window bounds make it",
			);
		}
		for (const url of [value.schema_url, value.index, value.url]) link(path, url);
		for (const entry of Array.isArray(value.series) ? value.series : []) if (isObject(entry)) link(path, entry.url);
	}

	const readByEconomics = sources.economics ? new Map(sources.economics.price_files.map((file) => [file.path, file.sha256])) : null;
	for (const path of checkoutPrices) {
		const at = priceFile(dateOf(path));
		if (!held.has(at)) continue;
		if (!read(at).equals(readFileSync(join(sources.runs, ...path.split("/"))))) problems.push(`${at} is not byte for byte ${path} of the checkout`);
		if (readByEconomics !== null && readByEconomics.has(path)) {
			const recorded = readByEconomics.get(path);
			const served = `sha256:${createHash("sha256").update(read(at)).digest("hex")}`;
			if (recorded !== served) {
				problems.push(`${at} has sha256 ${served}, but economics v1 read ${path} as ${show(recorded)}: the prices its figures cite may not be the prices the tree serves`);
			}
		}
		const value = parse(at);
		if (value !== undefined) validate(at, value, "prices");
	}

	// Every file is reached from the table of contents by following links: known only when every file could be read.
	if (held.has(INDEX) && unreadable === 0) {
		const reached = new Set([INDEX]);
		const queue = [INDEX];
		while (queue.length > 0) {
			for (const next of steps.get(queue.pop() as string) ?? []) {
				if (reached.has(next)) continue;
				reached.add(next);
				queue.push(next);
			}
		}
		for (const path of files) if (!reached.has(path)) problems.push(`${path} is in the tree, but no link leads to it from ${INDEX}`);
	}

	return { problems, files: files.length, series: seriesFiles, months: monthFiles, runFiles: [...runFiles.values()].filter((file) => file !== null).length };
}

/** A start written yyyy-mm-ddThh:mm:ss.nnnnnnnnnZ, in nanoseconds since 1970 UTC; null when it is not so written or not a real time. */
function nanosSince1970(time: unknown): bigint | null {
	const match = typeof time === "string" ? /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{9})Z$/.exec(time) : null;
	if (match === null) return null;
	const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
	const ms = Date.UTC(year, month - 1, day, hour, minute, second);
	const back = new Date(ms);
	const real = back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day && back.getUTCHours() === hour && back.getUTCMinutes() === minute && back.getUTCSeconds() === second;
	return real ? BigInt(ms) * 1_000_000n + BigInt(match[7] as string) : null;
}

/**
 * The newest rounds of boots and the boot summaries left out of them, by the
 * design, from the checkout's boot summaries and the Derivations, never from
 * the build. No summary is a problem of the tree: one the rounds cannot be
 * told from is left out, with the first reason that applies
 * (LEFT_OUT_BECAUSE): an address the API does not serve (the shared list of
 * served shapes the edge is made from), bytes that are not strict JSON, not
 * ledgermath.boot/1, no boot, no start that is a real time to the nanosecond,
 * no provider with an instance type that is a string or none, no list of Runs
 * each with its id, no lists of failed builds and executions not run; then,
 * among the rest, every summary of a boot two or more name; every one listing
 * a Run whose point is of another boot; and, of the rest, every one listing a
 * Run twice, or one another lists. The rest, in order of start then path, a
 * boot starting a new round when it started more than 40 minutes after the
 * boot before it; the newest RECENT_ROUNDS, newest first. A boot's figures are
 * its summary's (its Runs, failed builds and executions not run) and, for
 * each Run it lists, its point's: failed when the Method of requests that
 * derives its Series (requests v1 or requests v2) does not count it, if one
 * does, else when runs v1 does not;
 * in no Series when no Method has a point of it. A round's figures are its
 * boots' summed. Those left out: how many, and the newest LEFT_OUT_LISTED by
 * path, newest first, each with its path, its address when served, and why.
 */
function expectedRounds(checkout: CheckoutBoots, runsV1: ReadonlyMap<string, RunsDerivation>, requestsV1: ReadonlyMap<string, RequestsDerivation | RequestsV2Derivation>, address: (path: string) => string): { rounds: Json[]; left_out: Json } {
	let boots = [...checkout.readable];
	const because = new Map(checkout.because);
	// Each Run's point: every Method that derives its Series gives its boot; the Method of requests that derives the Series (requests v1 or requests v2,
	// which derive no Series in common), where one does, says whether the Run counts, else runs v1.
	const pointOf = new Map<string, { boot: string; counted: boolean }>();
	for (const derivations of [requestsV1, runsV1]) for (const derivation of derivations.values()) for (const point of derivation.points) pointOf.set(point.run, { boot: point.boot, counted: point.counted });
	// Then what the summaries say together, each test over every summary still in: a later summary of one boot, a Run of another boot, a Run listed twice.
	const drop = (why: string, out: (boot: CheckoutBoot) => boolean): void => {
		const dropped = boots.filter(out);
		for (const boot of dropped) because.set(boot.path, why);
		boots = boots.filter((boot) => !dropped.includes(boot));
	};
	const firstOf = new Map<string, bigint>();
	for (const boot of boots) if (!firstOf.has(boot.boot) || boot.nanos < (firstOf.get(boot.boot) as bigint)) firstOf.set(boot.boot, boot.nanos);
	drop(LEFT_OUT_BECAUSE.sameBoot, (boot) => boot.nanos !== firstOf.get(boot.boot));
	drop(LEFT_OUT_BECAUSE.otherBoot, (boot) => boot.runs.some((run) => { const point = pointOf.get(run); return point !== undefined && point.boot !== boot.boot; }));
	const listings = new Map<string, number>();
	for (const boot of boots) for (const run of boot.runs) listings.set(run, (listings.get(run) ?? 0) + 1);
	drop(LEFT_OUT_BECAUSE.sharedRun, (boot) => boot.runs.some((run) => (listings.get(run) ?? 0) > 1));
	return roundsOf(boots, because, pointOf, requestsV1, address);
}

/** A boot summary of the checkout a round can read, by the design. */
interface CheckoutBoot {
	path: string;
	boot: string;
	startedAt: string;
	nanos: bigint;
	instanceType: string | null;
	runs: string[];
	buildFailures: number;
	notRun: number;
}

/** The checkout's boot summaries a round can read, each on its own, and why each other regular file under boots/ cannot be. */
interface CheckoutBoots {
	readable: CheckoutBoot[];
	because: Map<string, string>;
}

/**
 * A path written from the bytes of its name, by the design: a byte of
 * printable ASCII but %, " and \ as itself, any other as % and two upper-case
 * hex digits. Applied to a text's UTF-8 bytes with keepPercent, a % stays.
 */
function writtenPath(bytes: Uint8Array, keepPercent = false): string {
	return [...bytes].map((byte) => ((byte >= 0x20 && byte <= 0x7e && byte !== 0x22 && byte !== 0x5c && (byte !== 0x25 || keepPercent)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
}

/**
 * Every regular file under a directory, each by its path from the
 * directory's parent as writtenPath() writes its bytes: no symbolic link, of
 * whatever it names, and no directory. Names are read as bytes, never decoded,
 * so a name that is not UTF-8 is a file like any other.
 */
function regularFiles(directory: string): Array<{ path: string; full: Buffer }> {
	if (!existsSync(directory)) return [];
	const out: Array<{ path: string; full: Buffer }> = [];
	const visit = (here: Buffer, path: Buffer): void => {
		for (const name of readdirSync(here, { encoding: "buffer" }) as unknown as Buffer[]) {
			const full = Buffer.concat([here, Buffer.from("/"), name]);
			const named = Buffer.concat([path, Buffer.from("/"), name]);
			const stat = lstatSync(full);
			if (stat.isFile()) out.push({ path: writtenPath(named), full });
			else if (stat.isDirectory()) visit(full, named);
		}
	};
	visit(Buffer.from(directory), Buffer.from(directory.split(sep).pop() ?? ""));
	return out.sort((a, b) => byText(a.path, b.path));
}

/**
 * The checkout's boot summaries by the design, each on its own, never by the
 * build's code: every regular file under boots/ (no symbolic link and no
 * directory, whatever its name), read as a round reads it, or left out with
 * the first reason that applies (LEFT_OUT_BECAUSE): an address the API does
 * not serve (the shared list of served shapes the edge is made from), bytes
 * that are not strict JSON, not ledgermath.boot/1, no boot, no start that is
 * a real time to the nanosecond, no provider with an instance type that is a
 * string of at most 64 characters or none, no list of Runs each with its id,
 * no lists of failed builds and executions not run, or a path that is not
 * boots/<the UTC day of its own start>/<its own boot>.json.
 */
function readCheckoutBoots(runs: string): CheckoutBoots {
	const readable: CheckoutBoot[] = [];
	const because = new Map<string, string>();
	for (const { path, full } of regularFiles(join(runs, "boots"))) {
		const why = ((): string | CheckoutBoot => {
			// By its name alone: a file at an address the API does not serve is not opened.
			if (!isServedKey(path)) return LEFT_OUT_BECAUSE.address;
			let summary: unknown;
			try {
				summary = parseStrictJson(readFileSync(full));
			} catch {
				return LEFT_OUT_BECAUSE.json;
			}
			if (!isObject(summary) || summary.schema !== "ledgermath.boot/1") return LEFT_OUT_BECAUSE.schema;
			if (typeof summary.boot !== "string") return LEFT_OUT_BECAUSE.boot;
			const nanos = nanosSince1970(summary.started_at);
			if (nanos === null) return LEFT_OUT_BECAUSE.start;
			const provider = isObject(summary.provider) ? summary.provider : undefined;
			const instanceType = provider === undefined ? undefined : (provider.instance_type ?? null);
			const madeOf = typeof instanceType === "string" && instanceType.length >= 1 && instanceType.length <= INSTANCE_TYPE_CHARACTERS && [...instanceType].every((character) => /[A-Za-z0-9._-]/.test(character));
			if (instanceType === undefined || (instanceType !== null && !madeOf)) return LEFT_OUT_BECAUSE.provider;
			const listed = Array.isArray(summary.runs) ? summary.runs : undefined;
			if (listed === undefined || !listed.every((run) => isObject(run) && typeof run.id === "string")) return LEFT_OUT_BECAUSE.runs;
			if (!Array.isArray(summary.build_failures) || !Array.isArray(summary.not_run)) return LEFT_OUT_BECAUSE.lists;
			const start = summary.started_at as string;
			const [date] = start.split("T") as [string];
			if (path !== `boots/${date.replaceAll("-", "/")}/${summary.boot}.json`) return LEFT_OUT_BECAUSE.path;
			return {
				path,
				boot: summary.boot,
				startedAt: summary.started_at as string,
				nanos,
				instanceType: instanceType as string | null,
				runs: listed.map((run) => (run as Json).id as string),
				buildFailures: summary.build_failures.length,
				notRun: summary.not_run.length,
			};
		})();
		if (typeof why === "string") because.set(path, why);
		else readable.push(why);
	}
	return { readable, because };
}

/** A path as the table of contents lists a summary left out by, by the design: written one byte a character (writtenPath(), a % kept), whole up to 120, else its first 101, "..." and the first 16 hex digits of the SHA-256 of the whole. */
function shownPath(path: string): string {
	const written = writtenPath(new TextEncoder().encode(path), true);
	if (written.length <= PATH_CHARACTERS) return written;
	const digest = createHash("sha256").update(written).digest("hex").slice(0, 16);
	return `${written.slice(0, PATH_CHARACTERS - 3 - 16)}...${digest}`;
}

/**
 * The rounds of the boots a round holds, by the design: in order of start
 * then path, a boot starting a new round when it started more than 40 minutes
 * after the boot before it; the newest RECENT_ROUNDS, newest first, each
 * listing its first BOOTS_LISTED boots and counting all. And those left out:
 * how many, and the newest LEFT_OUT_LISTED by path, each with its path as
 * shown, its address when served, and why.
 */
function roundsOf(
	inRounds: readonly CheckoutBoot[],
	because: ReadonlyMap<string, string>,
	pointOf: ReadonlyMap<string, { boot: string; counted: boolean }>,
	requestsV1: ReadonlyMap<string, RequestsDerivation | RequestsV2Derivation>,
	address: (path: string) => string,
): { rounds: Json[]; left_out: Json } {
	const boots = [...inRounds].sort((a, b) => (a.nanos < b.nanos ? -1 : a.nanos > b.nanos ? 1 : byText(a.path, b.path)));
	const rounds: CheckoutBoot[][] = [];
	boots.forEach((boot, i) => {
		const before = boots[i - 1];
		if (before === undefined || boot.nanos - before.nanos > ROUND_GAP_NS) rounds.push([boot]);
		else (rounds[rounds.length - 1] as CheckoutBoot[]).push(boot);
	});

	const requestsCounted = new Map<string, boolean>();
	for (const derivation of requestsV1.values()) for (const point of derivation.points) requestsCounted.set(point.run, point.counted);
	const figures = (boot: CheckoutBoot): Json => {
		let failed = 0;
		let inNoSeries = 0;
		for (const run of boot.runs) {
			const counted = requestsCounted.has(run) ? requestsCounted.get(run) : pointOf.get(run)?.counted;
			if (counted === undefined) inNoSeries++;
			else if (!counted) failed++;
		}
		return {
			boot_summary: address(boot.path),
			instance_type: boot.instanceType,
			started_at: boot.startedAt,
			runs: boot.runs.length,
			failed_runs: failed,
			runs_in_no_series: inNoSeries,
			build_failures: boot.buildFailures,
			not_run: boot.notRun,
		};
	};
	const newest = rounds.slice(Math.max(rounds.length - RECENT_ROUNDS, 0)).reverse();
	const out = newest.map((round) => {
		const byBoot = round.map(figures);
		const total = (key: string): number => byBoot.reduce((sum, boot) => sum + (boot[key] as number), 0);
		return {
			started_at: (round[0] as CheckoutBoot).startedAt,
			boots: round.length,
			runs: total("runs"),
			failed_runs: total("failed_runs"),
			runs_in_no_series: total("runs_in_no_series"),
			build_failures: total("build_failures"),
			not_run: total("not_run"),
			instance_types: round.slice(0, BOOTS_LISTED).map((boot) => boot.instanceType),
			by_boot: byBoot.slice(0, BOOTS_LISTED),
		};
	});
	const leftOut = [...because.keys()].sort((a, b) => byText(b, a));
	return {
		rounds: out,
		left_out: {
			count: leftOut.length,
			summaries: leftOut.slice(0, LEFT_OUT_LISTED).map((path) => ({ path: shownPath(path), boot_summary: isServedKey(path) ? address(path) : null, why: because.get(path) })),
		},
	};
}

/**
 * The row a Series file makes, by the design: every field the row shares
 * with the file, with the file's value, and each Method's summary made from
 * the file's own: its counts of counted and failed Runs, how many groups it
 * has, and its percentiles or pooled figures without the histograms behind
 * them (for ops v1, at most ROW_METRICS metrics, those of names of at most
 * METRIC_NAME_CHARACTERS, in name order, and how many it leaves out); for
 * economics v1, whether the instance is priced and the values of the
 * figures ROW_ECONOMICS names; for findings v1, how many findings, by
 * severity and by kind.
 */
function rowOf(file: Json): Json {
	const derivations = file.derivations as Json;
	const row: Json = {
		id: file.id,
		url: file.url,
		benchmark: file.benchmark,
		params: file.params,
		build: file.build,
		target: file.target,
		service: file.service,
		runs: file.runs,
		boots: file.boots,
		oldest_run_started_at: file.oldest_run_started_at,
		newest_run_started_at: file.newest_run_started_at,
		derivations: {},
	};
	const runs = derivations.runs_v1 as Json | undefined;
	if (runs !== undefined) {
		(row.derivations as Json).runs_v1 = {
			method: runs.method,
			counted_runs: runs.counted_runs,
			failed_runs: runs.failed_runs,
			groups: (runs.groups as unknown[]).length,
			percentiles: runs.percentiles,
		};
	}
	const withoutHistograms = (of: Json): Json =>
		Object.fromEntries(
			Object.entries(of).map(([name, pooled]) => {
				const { histogram: _histogram, ...stats } = pooled as Json;
				return [name, stats];
			}),
		);
	for (const key of ["requests_v1", "requests_v2"] as const) {
		const requests = derivations[key] as Json | undefined;
		if (requests === undefined) continue;
		const pool = requests.pool as Json;
		(row.derivations as Json)[key] = {
			method: requests.method,
			counted_runs: requests.counted_runs,
			failed_runs: requests.failed_runs,
			groups: (requests.groups as unknown[]).length,
			pool: { runs: pool.runs, requests: pool.requests, failed: pool.failed, phases: withoutHistograms(pool.phases as Json) },
		};
	}
	// ops v1: at most ROW_METRICS metrics, of names of at most METRIC_NAME_CHARACTERS, in name order, without their histograms; the rest counted.
	const ops = derivations.ops_v1 as Json | undefined;
	if (ops !== undefined) {
		const pool = ops.pool as Json;
		const metrics = pool.metrics as Json;
		const names = Object.keys(metrics);
		const listed = names.filter((name) => name.length <= METRIC_NAME_CHARACTERS).sort(byText).slice(0, ROW_METRICS);
		(row.derivations as Json).ops_v1 = {
			method: ops.method,
			counted_runs: ops.counted_runs,
			failed_runs: ops.failed_runs,
			groups: (ops.groups as unknown[]).length,
			pool: { runs: pool.runs, metrics: withoutHistograms(Object.fromEntries(listed.map((name) => [name, metrics[name]]))), metrics_left_out: names.length - listed.length, bytes_per_second: pool.bytes_per_second },
		};
	}
	// probes v1: the pool as-is (fixed shape, no histograms).
	const probes = derivations.probes_v1 as Json | undefined;
	if (probes !== undefined) {
		(row.derivations as Json).probes_v1 = {
			method: probes.method,
			counted_runs: probes.counted_runs,
			failed_runs: probes.failed_runs,
			groups: (probes.groups as unknown[]).length,
			pool: probes.pool,
		};
	}
	// economics v1: whether the instance is priced, each of ROW_ECONOMICS' figures' values, compact CPU topology, and core-aware summary figures.
	const economics = derivations.economics_v1 as Json | undefined;
	if (economics !== undefined) {
		const ratios = economics.ratios as Json;
		const value = (figure: unknown): unknown => (isObject(figure) && figure.covered === true ? figure.value : null);
		const cpu = isObject(economics.cpu)
			? { vcpus: economics.cpu.vcpus, physical_cores: economics.cpu.physical_cores, threads_per_core: economics.cpu.threads_per_core }
			: null;
		const unitFigures = (block: unknown): unknown =>
			isObject(block) ? Object.fromEntries(ROW_UNIT_ECONOMICS.map((name) => [name, value(block[name])])) : null;
		(row.derivations as Json).economics_v1 = {
			method: economics.method,
			covered: economics.covered,
			figures: Object.fromEntries(ROW_ECONOMICS.map((name) => [name, value(ratios[name])])),
			cpu,
			per_physical_core: unitFigures(economics.per_physical_core),
			per_vcpu: unitFigures(economics.per_vcpu),
		};
	}
	// findings v1: how many, by severity and by kind.
	const findings = derivations.findings_v1 as Json | undefined;
	if (findings !== undefined) {
		const list = (findings.findings as Json[]).filter(isObject);
		const counted = (keys: readonly string[], member: string): Json => Object.fromEntries(keys.map((key) => [key, list.filter((finding) => finding[member] === key).length]));
		(row.derivations as Json).findings_v1 = { method: findings.method, count: list.length, by_severity: counted(FINDING_SEVERITIES, "severity"), by_kind: counted(FINDING_KINDS, "kind") };
	}
	// findings v2: how many, by severity and by kind.
	const findingsV2Block = derivations.findings_v2 as Json | undefined;
	if (findingsV2Block !== undefined) {
		const list = (findingsV2Block.findings as Json[]).filter(isObject);
		const counted = (keys: readonly string[], member: string): Json => Object.fromEntries(keys.map((key) => [key, list.filter((finding) => finding[member] === key).length]));
		(row.derivations as Json).findings_v2 = { method: findingsV2Block.method, count: list.length, by_severity: counted(FINDING_SEVERITIES, "severity"), by_kind: counted(FINDING_V2_KINDS, "kind") };
	}
	return row;
}

/**
 * Null when `text`, a file of the tree at `path`, is exactly what the build
 * writes for `value`, the value it parses to (writerForm()); otherwise where
 * it first differs. A file that is has no freedom left: its members are in
 * the build's order and its white space, numbers and strings are written as
 * the build writes them, so two such files differ in bytes only where their
 * values differ.
 */
export function notWriterForm(path: string, text: string, value: unknown): string | null {
	const want = writerForm(path, value);
	if (want === text) return null;
	let at = 0;
	while (at < text.length && at < want.length && text.charCodeAt(at) === want.charCodeAt(at)) at++;
	const line = text.slice(0, at).split("\n").length;
	return `is not what the build writes for its own values (its members in the build's order, its white space, numbers and strings as the build writes them): it first differs at character ${at} (line ${line}), ${show(text.slice(at, at + 40))} where the build writes ${show(want.slice(at, at + 40))}`;
}

/** How a tree was written, as its table of contents says: its layout (null for a tree that gives none, written before layout was) and the base it was built for. */
export interface TreeLayout {
	layout: number | null;
	base: string;
}

/** A tree's layout and base, from its v1/index.json; a sentence saying why when there is no tree of the data API to read them from. */
export function readLayout(directory: string): TreeLayout | string {
	if (!existsSync(directory)) return `${directory} does not exist`;
	if (!statSync(directory).isDirectory()) return `${directory} is not a directory`;
	if (listFiles(directory).length === 0) return `${directory} is empty`;
	const at = join(directory, ...INDEX.split("/"));
	if (!existsSync(at)) return `${directory} holds no ${INDEX}, so it is not a tree of the data API`;
	let index: unknown;
	try {
		index = parseStrictJson(readFileSync(at));
	} catch (error) {
		return `${directory}'s ${INDEX} is not strict JSON (${error instanceof Error ? error.message : String(error)}), so it is not a tree of the data API`;
	}
	if (!isObject(index) || typeof index.url !== "string" || !index.url.endsWith(`/${INDEX}`)) return `${directory}'s ${INDEX} gives no address of its own, so it is not a tree of the data API`;
	const layout = index.layout;
	return { layout: typeof layout === "number" && Number.isInteger(layout) && layout >= 1 ? layout : null, base: index.url.slice(0, -(INDEX.length + 1)) };
}

/** A layout as a sentence names it. */
const layoutName = (layout: number | null): string => (layout === null ? "none (it was written before layout was)" : String(layout));

/**
 * Why a tree of this layout is not whole: each month file its Series files
 * list must be in it with the size and sha256 listed, and nothing else;
 * each Series its list has must have its file, and nothing else; the list and
 * the table of contents must count them right. A tree that is not whole is
 * no baseline: a month file that is not there cannot be compared, and a
 * Series that is not there cannot be missed.
 */
function wholeness(directory: string): string[] {
	const out: string[] = [];
	const files = listFiles(directory);
	const held = new Set(files);
	const open = (path: string): unknown => {
		try {
			return parseStrictJson(readFileSync(join(directory, ...path.split("/"))));
		} catch (error) {
			out.push(`${path} is not strict JSON: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
	const seriesIds = files.map((path) => SERIES_PATH.exec(path)?.[1]).filter((id): id is string => id !== undefined);
	const index = held.has(INDEX) ? open(INDEX) : undefined;
	const list = held.has(LIST) ? open(LIST) : undefined;
	if (!held.has(LIST)) out.push(`${LIST} is missing`);
	else if (isObject(list)) {
		const rows = (Array.isArray(list.series) ? list.series : []).filter(isObject).map((row) => String(row.id));
		for (const id of rows) if (!seriesIds.includes(id)) out.push(`${seriesFile(id)} is missing, though ${LIST} has a row for Series ${id}`);
		for (const id of seriesIds) if (!rows.includes(id)) out.push(`${seriesFile(id)} is there, but ${LIST} has no row for Series ${id}`);
		if (list.count !== rows.length) out.push(`${LIST} counts ${show(list.count)} Series and has ${rows.length} rows`);
		const counted = isObject(index) && isObject(index.series) ? index.series.count : undefined;
		if (counted !== rows.length) out.push(`${INDEX} counts ${show(counted)} Series, and ${LIST} has ${rows.length} rows`);
	} else if (list !== undefined) out.push(`${LIST} is not an object`);
	const listed = new Set<string>();
	for (const id of seriesIds) {
		const file = open(seriesFile(id));
		if (file === undefined) continue;
		const months = isObject(file) && Array.isArray(file.months) ? file.months : undefined;
		if (months === undefined || months.length === 0) {
			out.push(`${seriesFile(id)} lists no months`);
			continue;
		}
		for (const entry of months) {
			if (!isObject(entry) || typeof entry.month !== "string" || !/^[0-9]{4}-[0-9]{2}$/.test(entry.month)) {
				out.push(`${seriesFile(id)} lists a month that is not one: ${show(entry)}`);
				continue;
			}
			const path = monthFile(id, entry.month);
			listed.add(path);
			if (!held.has(path)) {
				out.push(`${path} is missing, though ${seriesFile(id)} lists it`);
				continue;
			}
			const bytes = readFileSync(join(directory, ...path.split("/")));
			if (bytes.length !== entry.bytes) out.push(`${path} is ${bytes.length} bytes, not ${show(entry.bytes)} as ${seriesFile(id)} lists it`);
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			if (sha256 !== entry.sha256) out.push(`${path} has sha256 ${sha256}, not ${show(entry.sha256)} as ${seriesFile(id)} lists it`);
		}
	}
	for (const path of files) if (MONTH_PATH.test(path) && !listed.has(path)) out.push(`${path} is there, but no Series file lists it`);
	return out;
}

/** The Series a tree published, by id, each with the Runs of its points, as well as the tree can be read; and how it was read. */
interface Published {
	series: Map<string, Set<string>>;
	/** The files whose points were read: month files (this layout's), and Series files holding points (the layout before the split). */
	monthFiles: number;
	seriesFilesWithPoints: number;
	/** Files that could not be read, whose Runs are therefore not known. */
	unread: string[];
}

/**
 * Every Series and Run a tree published, read whatever its layout: the
 * Series from its Series files and its list; the Runs from every Method's
 * points, in its month files (since the split by month) and in its Series
 * files (before it, a Series file held derivations.<key>.points). A Series
 * file's newest_points repeat its month files' and are not read.
 */
function publishedIn(directory: string): Published {
	const out: Published = { series: new Map(), monthFiles: 0, seriesFilesWithPoints: 0, unread: [] };
	const files = listFiles(directory);
	const runsOf = (id: string): Set<string> => {
		let runs = out.series.get(id);
		if (runs === undefined) {
			runs = new Set();
			out.series.set(id, runs);
		}
		return runs;
	};
	const open = (path: string): unknown => {
		try {
			return parseStrictJson(readFileSync(join(directory, ...path.split("/"))));
		} catch {
			out.unread.push(path);
			return undefined;
		}
	};
	const points = (file: unknown): string[] => {
		const derivations = isObject(file) && isObject(file.derivations) ? file.derivations : {};
		return Object.values(derivations).flatMap((block) => (isObject(block) && Array.isArray(block.points) ? block.points : []).filter(isObject).map((point) => String(point.run)));
	};
	if (files.includes(LIST)) {
		const list = open(LIST);
		for (const row of isObject(list) && Array.isArray(list.series) ? list.series : []) if (isObject(row) && typeof row.id === "string") runsOf(row.id);
	}
	for (const path of files) {
		const series = SERIES_PATH.exec(path);
		const month = MONTH_PATH.exec(path);
		if (series !== null) {
			const runs = runsOf(series[1] as string);
			const held = points(open(path));
			if (held.length > 0) out.seriesFilesWithPoints++;
			for (const run of held) runs.add(run);
		} else if (month !== null) {
			const file = open(path);
			if (file === undefined) continue;
			out.monthFiles++;
			const runs = runsOf(month[1] as string);
			for (const run of points(file)) runs.add(run);
		}
	}
	return out;
}

/** One of the four causes for which a month file's bytes may change (ADR-0030, rule 9). */
export type Cause = "a" | "b" | "c" | "d";

export const CAUSES: Readonly<Record<Cause, string>> = {
	a: "a Run that started in its month was added",
	b: "a boot summary that was missing arrived",
	c: "a Run arrived late, before a Run of its Series already in the files, in its month or an earlier one",
	d: "a Method first applies to its Series",
};

export interface StabilityResult {
	/** Whether the month files were compared: only with a previous tree of this layout and base. `none` says why not. */
	compared: boolean;
	none?: string;
	/** Whether a human declared a new baseline (--allow-no-previous). */
	newBaseline: boolean;
	/** Whether the month files were compared with a previous tree of an earlier layout that writes them alike (under a new baseline). */
	acrossLayouts?: boolean;
	/**
	 * Whether the new baseline crossed the change of the Series' key (a previous tree of a layout before
	 * CORE_SERIES_SINCE_LAYOUT, this one of that layout or later): its Series ids were not held, and every Run it published was, wherever it now is.
	 */
	rekeyed?: boolean;
	/** The two trees' layouts, as their tables of contents give them, when they could be read. */
	layouts: { previous?: number | null; current?: number | null };
	problems: string[];
	/** Month files in both trees, and how many of them are byte for byte the same. */
	inBoth: number;
	unchanged: number;
	/** Month files of this tree the previous one did not have. */
	added: number;
	/** Each month file that changed, with each cause that explains it and what it changed. */
	explained: Array<{ path: string; causes: Array<{ cause: Cause; detail: string }> }>;
	/** With a new baseline declared and month files not compared: what the previous tree was read as having published, all of which must still be here. */
	published?: { series: number; runs: number; monthFiles: number; seriesFilesWithPoints: number; unread: number };
}

/**
 * What a Run that arrives late may change, by Method, in a point published
 * after it in its Series (placed after it, by start then Run id, in its
 * month or a later one): the fields that depend on earlier Runs, and nothing
 * else.
 *
 * - group: a group's letter is given in the order each group first appears,
 *   so a late Run of a group not seen before it moves every later letter on
 *   (runs v1, requests v1, ops v1 and requests v2 letter their groups alike);
 * - requests v1's and requests v2's through: the Series' pooled figures
 *   through the point, pooling every counted Run that started at or before
 *   it. Its counts are checked besides (throughProblem()): unchanged when no
 *   late Run before the point is counted, else risen by exactly what the
 *   counted ones add;
 * - requests v1's and requests v2's group_through_as_of_run: its group's
 *   pooled figures as they stood through the point, the same way, for a
 *   group the late Run may join, split or start.
 *
 * Nothing else of an ops v1 point depends on another Run: its figures are
 * its own Run's.
 *
 * Any other change to such a point fails, as does any change to a point
 * placed before every Run added late.
 */
export const LATE_RUN_MAY_CHANGE: Readonly<Record<string, readonly string[]>> = {
	runs_v1: ["group"],
	requests_v1: ["group", "through", "group_through_as_of_run"],
	ops_v1: ["group"],
	requests_v2: ["group", "through", "group_through_as_of_run"],
	probes_v1: ["group"],
};

/** The Methods whose points carry through, the Series' pooled figures through each Run, whose counts a late Run is checked against (throughProblem()). */
const POOLED_THROUGH: readonly string[] = ["requests_v1", "requests_v2"];

/**
 * What a Run that arrives late may change in runs v1's pair entry of the
 * Run right after it: its earlier Run (from), now the late Run, and what the
 * entry compares between the two (facts and sections). Its later Run (to)
 * stays.
 */
export const LATE_RUN_MAY_CHANGE_IN_PAIR: readonly string[] = ["from", "facts", "sections"];

/** What the comparison cannot establish, said with every comparison it makes. */
export const NOT_ESTABLISHED =
	"not established by this comparison: that a cumulative figure a late Run changed is right beyond its counts (a percentile of requests v1's through or group_through_as_of_run, a group's letter): " +
	"that is the Method's doing, and the check against the Derivations establishes only that the tree equals them";

/** A point's place in its Series: by start, then Run id, as both Methods order them. */
const placeOf = (point: Json): string => `${String(point.started_at)}\u0000${String(point.run)}`;

/** requests v1's pooled counts as through holds them; null pools nothing. */
interface PooledCounts {
	runs: number;
	requests: number;
	failed: number;
	failures: Map<string, number>;
}

function pooledCounts(through: unknown): PooledCounts | string {
	if (through === null) return { runs: 0, requests: 0, failed: 0, failures: new Map() };
	if (!isObject(through)) return `through is ${show(through)}, not an object or null`;
	const { runs, requests, failed, failures } = through;
	if (typeof runs !== "number" || typeof requests !== "number" || typeof failed !== "number" || !Array.isArray(failures)) return `through is ${show(through)}, without its counts`;
	const byKind = new Map<string, number>();
	for (const failure of failures) {
		if (!isObject(failure) || typeof failure.count !== "number") return `through holds a failure that is not one: ${show(failure)}`;
		const key = `${String(failure.phase)} ${String(failure.kind)}`;
		byKind.set(key, (byKind.get(key) ?? 0) + failure.count);
	}
	return { runs, requests, failed, failures: byKind };
}

/**
 * Holds a tree to the promise its month files make (ADR-0030, rule 9),
 * against the tree before it (`previous`, the tree readers were last served):
 * a month file's bytes change only when (a) a Run that started in that month
 * is added, (b) a boot summary that was missing arrives, (c) a Run arrives
 * late, having started before a Run of the Series already in the files, in
 * that month or an earlier one, or (d) a Method first applies to the Series.
 *
 * The comparison is made only with a previous tree of the same layout (the
 * layout its table of contents gives, LAYOUT in scripts/lib/api.ts) and base,
 * and then always, strictly. A previous tree that is missing, empty, of
 * another layout or built for another base is a problem, unless a human
 * declared a new baseline (`newBaseline`, --allow-no-previous): nothing
 * automatic may. Even then, when the previous tree can be read well enough
 * to list the Series and Runs it published (publishedIn(), whatever its
 * layout), every one of them must be in this tree; `published` says how
 * many were read and how. The one exception is the change of the Series'
 * key (ADR-0038): from a previous tree of a layout before
 * CORE_SERIES_SINCE_LAYOUT to this one of it or later, every Series has a
 * new id, so its Series ids are not held (`rekeyed`), but every Run it
 * published must still be in a month file of this tree, whatever Series it
 * is now in. A previous tree of that layout or later is held as before,
 * Series ids and Runs alike.
 *
 * A previous tree of the same layout must be whole (wholeness()): every
 * month file its Series files list there with the size and sha256 listed,
 * and nothing more; one that is not is a problem, not a baseline. Every
 * Series it has must be in this tree, and every month file of it too. One
 * whose bytes are the same passes, but for what follows a counted late Run
 * (below). One that changed passes only when both its files are exactly
 * what the build writes for their values (notWriterForm()), so that no byte
 * changed but where a value did, and every value that changed is explained,
 * from the two trees, by one of the four causes:
 *
 * - (a) and (c): a point of a Run this tree's Series holds and the previous
 *   one's did not, filed under its own month; late, (c), when it is placed
 *   (by start, then Run id) before a Run of the Series the previous tree
 *   held. It brings its pair entry and the month's runs and span. A late Run
 *   may also change, in its month and every later one, on a point placed
 *   after it, what LATE_RUN_MAY_CHANGE lists and nothing else, and in the
 *   pair entry of the Run right after it, what LATE_RUN_MAY_CHANGE_IN_PAIR
 *   lists, the entry then coming from the late Run. Where the consequence
 *   can be checked without redoing the Method it is: on every published
 *   point after a late Run, changed or not, requests v1's through is
 *   unchanged when no late Run before it is counted, and its counts (runs,
 *   requests, failed and failures) have risen by exactly what the counted
 *   ones add, as this tree's points of them state (throughProblem()). That a
 *   changed percentile is right is not established (NOT_ESTABLISHED).
 * - (b): a point's boot_summary that turned from null into an address, and
 *   nothing else of that point.
 * - (d): a Method's block, present under its key in this tree's month file
 *   and in no month file nor the Series file of that Series in `previous`.
 *
 * Anything else is a problem: a figure, a fact or a field that changed, a
 * boot summary that went or changed, a block that went, a published Run that
 * is no longer in its month file, a byte that changed with no value. Month
 * files only this tree holds are new and pass (the check against the
 * Derivations sees to them).
 */
export function checkStability(previous: string, tree: string, options: { newBaseline?: boolean } = {}): StabilityResult {
	const problems: string[] = [];
	const result: StabilityResult = { compared: false, newBaseline: options.newBaseline === true, layouts: {}, problems, inBoth: 0, unchanged: 0, added: 0, explained: [] };
	const current = readLayout(tree);
	if (typeof current === "string") {
		problems.push(`this tree cannot be compared with the one before it: ${current}`);
		return result;
	}
	result.layouts.current = current.layout;
	const prior = readLayout(previous);
	if (typeof prior !== "string") result.layouts.previous = prior.layout;
	const none =
		typeof prior === "string"
			? prior
			: prior.layout !== current.layout
				? `${previous} is a tree of layout ${layoutName(prior.layout)}, this tree of layout ${layoutName(current.layout)}`
				: prior.base !== current.base
					? `${previous} was built for ${prior.base}, this tree for ${current.base}`
					: null;
	if (none !== null) {
		result.none = none;
		if (!result.newBaseline) {
			problems.push(
				`no previous tree of this layout to compare this one with: ${none}. Only a human may declare a new baseline (--allow-no-previous; in the runs workflow, its input new_baseline), for the first build of a new layout or once the last tree kept has expired`,
			);
			return result;
		}
		// A new baseline: the month files are not compared, but nothing the previous tree published may be missing.
		/** Files of the previous tree that could not be read or parsed: the Series and Runs it published are read from the rest. */
		let unread: number | undefined;
		// Across the change of the Series' key (ADR-0038): a tree of a layout before CORE_SERIES_SINCE_LAYOUT keyed its Series on benchmark,
		// params, build, instance type and zone ID, and every Series has a new id since, so its Series ids are not held; its Runs are, every one.
		const rekeyed =
			typeof prior !== "string" && prior.layout !== null && prior.layout < CORE_SERIES_SINCE_LAYOUT && current.layout !== null && current.layout >= CORE_SERIES_SINCE_LAYOUT;
		if (existsSync(previous) && statSync(previous).isDirectory()) {
			const was = publishedIn(previous);
			unread = was.unread.length;
			const is = publishedIn(tree);
			let runs = 0;
			if (rekeyed) {
				result.rekeyed = true;
				const everywhere = new Set<string>();
				for (const now of is.series.values()) for (const run of now) everywhere.add(run);
				const gone = new Set<string>();
				for (const published of was.series.values()) {
					runs += published.size;
					for (const run of published) if (!everywhere.has(run)) gone.add(run);
				}
				const listed = [...gone].sort(byText);
				if (listed.length > 0) {
					problems.push(
						`${listed.length} Run${listed.length === 1 ? "" : "s"} published in the previous tree ${previous} ${listed.length === 1 ? "is" : "are"} in no month file of this one (${listed.slice(0, 5).join(", ")}${listed.length > 5 ? ", ..." : ""}): ` +
							`the Series were keyed anew at layout ${CORE_SERIES_SINCE_LAYOUT}, so a Series id published before it may go, but a published Run never disappears, a new baseline or not`,
					);
				}
			} else {
				for (const [id, published] of [...was.series].sort(([a], [b]) => byText(a, b))) {
					runs += published.size;
					const now = is.series.get(id);
					if (now === undefined || !existsSync(join(tree, ...seriesFile(id).split("/")))) {
						problems.push(`Series ${id} was published in the previous tree ${previous} and is not in this one: a published Series never disappears, a new baseline or not`);
						continue;
					}
					const gone = [...published].filter((run) => !now.has(run)).sort(byText);
					if (gone.length > 0) problems.push(`Series ${id}: ${gone.length} Run${gone.length === 1 ? "" : "s"} published in the previous tree ${previous} ${gone.length === 1 ? "is" : "are"} in no month file of this one (${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ", ..." : ""}): a published Run never disappears, a new baseline or not`);
				}
			}
			result.published = { series: was.series.size, runs, monthFiles: was.monthFiles, seriesFilesWithPoints: was.seriesFilesWithPoints, unread: was.unread.length };
		}
		// The layout rose, and the new one writes month files as the previous tree's did (MONTH_FILES_WRITTEN_SO_SINCE_LAYOUT): its month files
		// are still compared, strictly, when it is of this base, every file of it was read and parsed, and it is whole. The new baseline lets the
		// rest of the tree change, not a month file. A previous tree broken in any way is a plain new baseline, as before: the new baseline is
		// the way out of a broken previous tree, and only what could be read of it is held (the Series and Runs it published, above).
		const monthsAsBefore =
			typeof prior !== "string" &&
			prior.base === current.base &&
			prior.layout !== null &&
			current.layout !== null &&
			prior.layout < current.layout &&
			prior.layout >= MONTH_FILES_WRITTEN_SO_SINCE_LAYOUT;
		if (!monthsAsBefore || unread !== 0) return result;
		let whole: boolean;
		try {
			whole = wholeness(previous).length === 0;
		} catch {
			whole = false;
		}
		if (!whole) return result;
		result.acrossLayouts = true;
	}
	const broken = wholeness(previous);
	if (broken.length > 0) {
		result.none = `${previous} is not whole`;
		for (const why of broken) problems.push(`the previous tree ${previous} is not whole, so it is no baseline: ${why}`);
		return result;
	}
	result.compared = true;
	for (const path of listFiles(previous)) {
		const series = SERIES_PATH.exec(path);
		if (series !== null && !existsSync(join(tree, ...path.split("/")))) problems.push(`Series ${series[1]} was published in the previous tree and is not in this one: a published Series never disappears`);
	}
	const months = (directory: string): string[] => listFiles(directory).filter((path) => MONTH_PATH.test(path));
	const wasMonths = months(previous);
	const isMonths = months(tree);
	const now = new Set(isMonths);
	const before = new Set(wasMonths);
	result.added = isMonths.filter((path) => !before.has(path)).length;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	/** A file's bytes, text and value; the value is undefined, and a problem, when it is not strict JSON. */
	const open = (directory: string, which: string, path: string): { bytes: Buffer; text: string; value: unknown } | undefined => {
		const bytes = readFileSync(join(directory, ...path.split("/")));
		try {
			const value = parseStrictJson(bytes);
			return { bytes, text: decoder.decode(bytes), value };
		} catch (error) {
			problems.push(`${path} of the ${which} tree is not strict JSON: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
	const blocksOf = (value: unknown): Json => (isObject(value) && isObject(value.derivations) ? value.derivations : {});
	const pointsOf = (block: unknown): Json[] => (isObject(block) && Array.isArray(block.points) ? block.points.filter(isObject) : []);
	/**
	 * A month file's points by Run, across every Method that derives its Series: a Series may be derived by runs v1, by requests v1 or by
	 * both (layout 3), and each Method's points are of the same Runs, so the first Method's point of a Run stands for it (runs v1's, when present).
	 */
	const runPointsOf = (blocks: Json): Map<string, Json> => {
		const runs = new Map<string, Json>();
		for (const block of Object.values(blocks)) for (const point of pointsOf(block)) if (!runs.has(String(point.run))) runs.set(String(point.run), point);
		return runs;
	};
	/** The same value, members in the same order: both files are what the build writes for their values, so this is the order the build writes. */
	const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
	const order = (a: Json, b: Json): boolean => same(Object.keys(a), Object.keys(b));

	const bySeries = new Map<string, { was: string[]; is: string[] }>();
	for (const [list, side] of [[wasMonths, "was"], [isMonths, "is"]] as const) {
		for (const path of list) {
			const id = (MONTH_PATH.exec(path) as RegExpExecArray)[1] as string;
			const entry = bySeries.get(id) ?? { was: [], is: [] };
			entry[side].push(path);
			bySeries.set(id, entry);
		}
	}
	for (const path of wasMonths) if (!now.has(path)) problems.push(`${path} was in the previous tree and is not in this one: a month file, once written, stays`);

	for (const [id, paths] of [...bySeries].sort(([a], [b]) => byText(a, b))) {
		const was = new Map(paths.was.map((path) => [path, open(previous, "previous", path)] as const));
		const is = new Map(paths.is.map((path) => [path, open(tree, "this", path)] as const));
		// The Series as each tree holds it: its Runs, from whichever Methods derive it (runs v1, requests v1 or both), and the Methods that derive it.
		const runsOf = (files: Map<string, { value: unknown } | undefined>): Map<string, Json> => {
			const runs = new Map<string, Json>();
			for (const file of files.values()) for (const [run, point] of runPointsOf(blocksOf(file?.value))) if (!runs.has(run)) runs.set(run, point);
			return runs;
		};
		const wasRuns = runsOf(was);
		const isRuns = runsOf(is);
		const added = new Set([...isRuns.keys()].filter((run) => !wasRuns.has(run)));
		const lastPublished = [...wasRuns.values()].map(placeOf).sort(byText).pop();
		const isLate = (run: string): boolean => {
			const point = isRuns.get(run);
			return added.has(run) && point !== undefined && lastPublished !== undefined && byText(placeOf(point), lastPublished) < 0;
		};
		const earliestAdded = [...added].map((run) => placeOf(isRuns.get(run) as Json)).sort(byText)[0];
		/** Whether a Run added in this tree is placed before this point: then a late Run may have changed it. */
		const afterAdded = (point: Json): boolean => earliestAdded !== undefined && byText(earliestAdded, placeOf(point)) < 0;
		/** Each Run's predecessor in the Series as this tree holds it, by start then Run id. */
		const predecessor = new Map<string, string>();
		[...isRuns.values()]
			.sort((a, b) => byText(placeOf(a), placeOf(b)))
			.forEach((point, i, sorted) => {
				if (i > 0) predecessor.set(String(point.run), String((sorted[i - 1] as Json).run));
			});
		/** Each Method of requests' points as this tree holds them, by its key, then by Run id. */
		const isRequestsOf = new Map<string, Map<string, Json>>(POOLED_THROUGH.map((key) => [key, new Map()] as const));
		for (const file of is.values()) for (const key of POOLED_THROUGH) for (const point of pointsOf(blocksOf(file?.value)[key])) isRequestsOf.get(key)?.set(String(point.run), point);
		/**
		 * Why the through of a Method of requests (`key`: requests v1 or v2) on a
		 * published point (`was` before, `point` now) is not what the Runs added
		 * late before it make it; null when it is, or when no Run was added
		 * before it. Unchanged when none of them is counted; else its runs,
		 * requests, failed and failures risen by exactly what the counted ones
		 * add, as their points in this tree state it (counted, succeeded,
		 * failed, failures: what the Method pools).
		 */
		const throughProblem = (key: string, was: Json, point: Json): string | null => {
			const isRequests = isRequestsOf.get(key) ?? new Map<string, Json>();
			const place = placeOf(point);
			const late = [...added].map((run) => isRequests.get(run)).filter((one): one is Json => one !== undefined && byText(placeOf(one), place) < 0);
			if (late.length === 0) return null;
			const counted = late.filter((one) => one.counted === true);
			const lateRuns = late.map((one) => String(one.run)).sort(byText).join(", ");
			if (counted.length === 0) {
				if (same(was.through, point.through)) return null;
				return `through is ${show(point.through)}, where it was ${show(was.through)}, but no Run added before it is counted (${lateRuns}), so the Series' pooled figures through it cannot have changed`;
			}
			const before = pooledCounts(was.through);
			const after = pooledCounts(point.through);
			if (typeof before === "string") return `in the previous file, ${before}`;
			if (typeof after === "string") return after;
			const want: PooledCounts = { runs: before.runs + counted.length, requests: before.requests, failed: before.failed, failures: new Map(before.failures) };
			for (const one of counted) {
				if (typeof one.succeeded !== "number" || typeof one.failed !== "number" || !Array.isArray(one.failures)) return `Run ${String(one.run)}, added late before it, gives no counts of its requests`;
				want.requests += one.succeeded;
				want.failed += one.failed;
				for (const failure of one.failures.filter(isObject)) {
					const key = `${String(failure.phase)} ${String(failure.kind)}`;
					want.failures.set(key, (want.failures.get(key) ?? 0) + (typeof failure.count === "number" ? failure.count : Number.NaN));
				}
			}
			const off: string[] = [];
			for (const count of ["runs", "requests", "failed"] as const) if (after[count] !== want[count]) off.push(`through.${count} is ${after[count]}, not ${want[count]}`);
			const kinds = [...new Set([...want.failures.keys(), ...after.failures.keys()])].sort(byText);
			for (const kind of kinds) if (after.failures.get(kind) !== want.failures.get(kind)) off.push(`through.failures counts ${after.failures.get(kind) ?? 0} of ${kind}, not ${want.failures.get(kind) ?? 0}`);
			if (off.length === 0) return null;
			return `${off.join("; ")}: it pooled ${before.runs} counted Runs before, and the ${counted.length} counted Run${counted.length === 1 ? "" : "s"} added late before it (of ${lateRuns}) add exactly what their points state`;
		};
		const wasMethods = new Set<string>();
		for (const file of was.values()) for (const key of Object.keys(blocksOf(file?.value))) wasMethods.add(key);
		const seriesPath = seriesFile(id);
		if (existsSync(join(previous, ...seriesPath.split("/")))) {
			try {
				for (const key of Object.keys(blocksOf(parseStrictJson(readFileSync(join(previous, ...seriesPath.split("/"))))))) wasMethods.add(key);
			} catch {
				problems.push(`${seriesPath} of the previous tree is not strict JSON, so which Methods derived Series ${id} is not known from it`);
			}
		}

		for (const path of paths.was) {
			const old = was.get(path);
			if (!now.has(path)) continue;
			result.inBoth++;
			const current = is.get(path);
			if (old === undefined || current === undefined) continue;
			if (old.bytes.equals(current.bytes)) {
				result.unchanged++;
				// Unchanged, it must not have had to change: no counted Run was added late before any of its points, and none right before a Run of its pair entries.
				const should = `${path} did not change since the previous tree, but a Run added late before it should have changed it`;
				for (const key of POOLED_THROUGH) {
					for (const point of pointsOf(blocksOf(current.value)[key])) {
						const wrong = throughProblem(key, point, point);
						if (wrong !== null) problems.push(`${should}: /derivations/${key}: the point of Run ${String(point.run)}: ${wrong}`);
					}
				}
				const ofSeries = blocksOf(current.value).runs_v1;
				for (const entry of (isObject(ofSeries) && Array.isArray(ofSeries.differed) ? ofSeries.differed : []).filter(isObject)) {
					const right = predecessor.get(String(entry.to));
					if (right !== undefined && right !== String(entry.from) && added.has(right)) problems.push(`${should}: /derivations/runs_v1: the pair entry to ${named(entry.to)} is from ${named(entry.from)}, but the Run right before it is now ${right}, added late`);
				}
				continue;
			}
			const unexplained = (what: string): void => {
				problems.push(`${path} changed since the previous tree in a way none of the four causes explains: ${what}`);
			};
			const oldForm = notWriterForm(path, old.text, old.value);
			const newForm = notWriterForm(path, current.text, current.value);
			if (oldForm !== null) unexplained(`the previous file ${oldForm}`);
			if (newForm !== null) unexplained(`this file ${newForm}`);
			if (oldForm !== null || newForm !== null || !isObject(old.value) || !isObject(current.value)) continue;
			const causes = new Map<Cause, string[]>();
			const because = (cause: Cause, detail: string): void => {
				causes.set(cause, [...(causes.get(cause) ?? []), detail]);
			};
			const problemsBefore = problems.length;
			const month = (MONTH_PATH.exec(path) as RegExpExecArray)[2] as string;

			const wasBlocks = blocksOf(old.value);
			const isBlocks = blocksOf(current.value);
			// The Runs this month gained: each a Run its Series did not have, filed under the month it started in.
			const wasHeld = runPointsOf(wasBlocks);
			const gained = [...runPointsOf(isBlocks)].filter(([run]) => !wasHeld.has(run)).map(([, point]) => point);
			if (!order(old.value, current.value)) unexplained(`its members are ${show(Object.keys(current.value))}, where they were ${show(Object.keys(old.value))}`);
			for (const key of Object.keys(old.value)) {
				if (key === "derivations" || same(old.value[key], current.value[key])) continue;
				if (["runs", "oldest_run_started_at", "newest_run_started_at"].includes(key) && gained.length > 0) continue;
				unexplained(`/${key} is ${show(current.value[key])}, where it was ${show(old.value[key])}`);
			}
			const wasKeys = Object.keys(wasBlocks);
			const isKeys = Object.keys(isBlocks);
			for (const key of wasKeys) if (!isKeys.includes(key)) unexplained(`/derivations/${key} is gone: a Method that derives a Series goes on deriving it`);
			if (!same(isKeys.filter((key) => wasKeys.includes(key)), wasKeys.filter((key) => isKeys.includes(key)))) unexplained(`/derivations holds its Methods in another order: ${show(isKeys)}, where it was ${show(wasKeys)}`);
			for (const key of isKeys) {
				if (wasKeys.includes(key)) continue;
				if (wasMethods.has(key)) unexplained(`/derivations/${key} is new to this month file, but the previous tree's Series ${id} was already derived by it`);
				else because("d", `${key} first derives the Series`);
			}

			for (const key of wasKeys.filter((name) => isKeys.includes(name))) {
				const wasBlock = wasBlocks[key];
				const isBlock = isBlocks[key];
				const at = `/derivations/${key}`;
				if (!isObject(wasBlock) || !isObject(isBlock)) {
					if (!same(wasBlock, isBlock)) unexplained(`${at} is ${show(isBlock)}, where it was ${show(wasBlock)}`);
					continue;
				}
				if (!order(wasBlock, isBlock)) unexplained(`${at}'s members are ${show(Object.keys(isBlock))}, where they were ${show(Object.keys(wasBlock))}`);
				for (const member of Object.keys(wasBlock)) {
					if (member === "points" || member === "differed" || same(wasBlock[member], isBlock[member])) continue;
					unexplained(`${at}/${member} is ${show(isBlock[member])}, where it was ${show(wasBlock[member])}`);
				}
				// The points: every published one still here, in the same order, each the same but for what a cause changes.
				const wasPoints = pointsOf(wasBlock);
				const isPoints = pointsOf(isBlock);
				const wasIds = wasPoints.map((point) => String(point.run));
				const isById = new Map(isPoints.map((point) => [String(point.run), point] as const));
				for (const run of wasIds) if (!isById.has(run)) unexplained(`${at}: Run ${run}, published in this month file, is no longer in it: a published Run never disappears`);
				if (!same(isPoints.map((point) => String(point.run)).filter((run) => wasIds.includes(run)), wasIds.filter((run) => isById.has(run)))) unexplained(`${at}: the published points are in another order`);
				for (const point of isPoints) {
					const run = String(point.run);
					if (wasIds.includes(run)) continue;
					if (!added.has(run)) unexplained(`${at}: Run ${run} is new to this month file, but the previous tree already held it in another`);
					else if (typeof point.started_at !== "string" || point.started_at.slice(0, 7) !== month) unexplained(`${at}: Run ${run}, added, started at ${show(point.started_at)}, not in ${month}`);
					else if (key === "runs_v1" || !isBlocks.runs_v1) because(isLate(run) ? "c" : "a", isLate(run) ? `Run ${run}, added late` : `Run ${run}`);
				}
				const allowed = LATE_RUN_MAY_CHANGE[key] ?? [];
				for (const was of wasPoints) {
					const run = String(was.run);
					const point = isById.get(run);
					if (point === undefined) continue;
					// A Method of requests' through, changed or not: what the Runs added late before it make it.
					const wrongThrough = POOLED_THROUGH.includes(key) ? throughProblem(key, was, point) : null;
					if (wrongThrough !== null) unexplained(`${at}: the point of Run ${run}, after a Run added late: ${wrongThrough}`);
					if (same(was, point)) continue;
					if (!order(was, point)) {
						unexplained(`${at}: the point of Run ${run} holds its members in another order`);
						continue;
					}
					for (const member of Object.keys(was)) {
						if (same(was[member], point[member])) continue;
						if (member === "boot_summary" && was[member] === null && typeof point[member] === "string") because("b", `Run ${run}'s boot_summary arrived`);
						else if (allowed.includes(member) && afterAdded(was)) {
							if (!(member === "through" && wrongThrough !== null)) because("c", `${key} Run ${run}'s ${member}, after a Run added late`);
						} else unexplained(`${at}: the point of Run ${run}: ${member} is ${show(point[member])}, where it was ${show(was[member])}`);
					}
				}
				// The pair entries: each the same, or the entry of the Run right after a late Run, now from it.
				if (!("differed" in wasBlock)) continue;
				const wasEntries = (Array.isArray(wasBlock.differed) ? wasBlock.differed : []).filter(isObject);
				const isEntries = (Array.isArray(isBlock.differed) ? isBlock.differed : []).filter(isObject);
				const wasByTo = new Map(wasEntries.map((entry) => [String(entry.to), entry] as const));
				const isTo = isEntries.map((entry) => String(entry.to));
				for (const entry of wasEntries) if (!isTo.includes(String(entry.to))) unexplained(`${at}: the pair entry from ${named(entry.from)} to ${named(entry.to)} is gone`);
				if (!same(isTo.filter((to) => wasByTo.has(to)), wasEntries.map((entry) => String(entry.to)).filter((to) => isTo.includes(to)))) unexplained(`${at}: the published pair entries are in another order`);
				for (const entry of isEntries) {
					const to = String(entry.to);
					const from = String(entry.from);
					const was = wasByTo.get(to);
					if (was !== undefined && same(was, entry)) continue;
					if (was === undefined && added.has(to)) continue; // the added Run's own entry: (a) or (c), above
					// The entry of the Run right after a late Run: now from the late Run, its predecessor, and only what LATE_RUN_MAY_CHANGE_IN_PAIR lists changed.
					const fromLate = isLate(from) && predecessor.get(to) === from;
					const onlyListed = was === undefined || (from !== String(was.from) && order(was, entry) && Object.keys(was).every((member) => LATE_RUN_MAY_CHANGE_IN_PAIR.includes(member) || same(was[member], entry[member])));
					if (fromLate && onlyListed) because("c", `the pair entry of Run ${to}, now from Run ${from}, added late`);
					else unexplained(`${at}: the pair entry to ${to} is ${show(entry)}, where it was ${show(was)}`);
				}
			}
			if (problems.length === problemsBefore && causes.size === 0) unexplained("its bytes changed, but no value in it did");
			if (problems.length === problemsBefore) {
				result.explained.push({ path, causes: [...causes].sort(([a], [b]) => byText(a, b)).map(([cause, details]) => ({ cause, detail: details.join("; ") })) });
			}
		}
	}
	return result;
}

/** What a stability check found, for a human: the comparison made, then each month file that changed, by cause, and what the comparison cannot establish. */
export function describeStability(result: StabilityResult, previous: string): string[] {
	const layouts = `layout ${layoutName(result.layouts.current ?? null)} here${result.layouts.previous === undefined ? "" : `, ${layoutName(result.layouts.previous)} there`}`;
	if (!result.compared) {
		const lines = [`past months: not compared with ${previous}: ${result.none ?? "none given"} (${layouts})`];
		if (!result.newBaseline) return lines;
		lines.push("  a new baseline was declared by hand (--allow-no-previous): this tree is the baseline the next is compared with");
		const published = result.published;
		if (published === undefined) lines.push("  published Series and Runs: none to compare, there being no previous tree to read");
		else {
			const reading = [published.monthFiles > 0 ? `${published.monthFiles} month files` : "", published.seriesFilesWithPoints > 0 ? `${published.seriesFilesWithPoints} Series files holding points` : ""].filter((part) => part !== "").join(" and ");
			lines.push(
				result.rekeyed === true
					? `  published Runs: the previous tree, read from ${reading === "" ? "no file holding points" : reading}${published.unread > 0 ? ` (${published.unread} files unreadable)` : ""}, published ${published.series} Series and ${published.runs} Runs; ` +
							`its Series were keyed before layout ${CORE_SERIES_SINCE_LAYOUT}, when every Series' id changed, so its Series ids are not held, and ${result.problems.length === 0 ? "every one of its Runs is in this tree" : "not every one of its Runs is in this tree"}`
					: `  published Series and Runs: the previous tree, read from ${reading === "" ? "no file holding points" : reading}${published.unread > 0 ? ` (${published.unread} files unreadable)` : ""}, published ${published.series} Series and ${published.runs} Runs; ` +
							`${result.problems.length === 0 ? "every one is in this tree" : "not every one is in this tree"}`,
			);
		}
		return lines;
	}
	const lines = [
		`past months: compared with ${previous} (${layouts}): ${result.inBoth} month files in both, ${result.unchanged} the same byte for byte, ${result.explained.length} changed for a cause, ${result.added} new`,
	];
	if (result.acrossLayouts === true) {
		lines.push(
			`  a new baseline was declared by hand (--allow-no-previous) for the change of layout, which writes month files as the layout there did: only the other files were let change, and every month file was held to the four causes`,
		);
	}
	for (const cause of ["a", "b", "c", "d"] as const) {
		const files = result.explained.filter((file) => file.causes.some((one) => one.cause === cause));
		if (files.length === 0) continue;
		lines.push(`  (${cause}) ${CAUSES[cause]}: ${files.length} month file${files.length === 1 ? "" : "s"}`);
		for (const file of files) lines.push(`      ${file.path}: ${file.causes.find((one) => one.cause === cause)?.detail}`);
	}
	lines.push(`  ${NOT_ESTABLISHED}`);
	return lines;
}
