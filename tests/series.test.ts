/**
 * The Series, LedgerMath's own (methods/series.ts, ADR-0038): which Runs make
 * one, read from the Run file alone; its id; which Run files can be read at
 * all; the order every list gives; and its words, as the data API publishes
 * them.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { canonicalJson, type Run, type RunFile } from "../methods/run";
import {
	compareSeries,
	partition,
	readRuns,
	SERIES_DEFINITION,
	type SeriesIdentity,
	seriesId,
	seriesIdentity,
	seriesKey,
	seriesKeyText,
	seriesTarget,
	TARGET_FIELDS,
} from "../methods/series";
import { wordRules } from "../scripts/lib/published-words";
import { HandMade } from "./hand-made-runs";
import { S3_FIXTURES } from "./hand-made-requests";

const ROOT = resolve(import.meta.dir, "..");

/** A Run's own copy, frozen at every depth: what reads it cannot change it. */
function frozen<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const item of Object.values(value)) frozen(item);
		Object.freeze(value);
	}
	return value;
}

const withProvider = (run: Run, provider: Run["provider"]): Run => ({ ...run, provider });

describe("a Series' key, read from the Run file alone", () => {
	test("for aws: benchmark, params, build, the target (provider, instance type, zone ID) and the Service's name", () => {
		const run = frozen(new HandMade().run({ startedAt: "2026-11-30T00:10:00Z", params: { size_bytes: 1024 }, service: S3_FIXTURES }));
		expect(seriesKey(run)).toEqual({
			benchmark: "memory_read",
			params: { size_bytes: 1024 },
			build: "static",
			target: { provider: "aws", instance_type: "c6i.8xlarge", availability_zone_id: "use2-az3" },
			service: "s3_fixtures",
		});
	});

	test("for aws, a field the box could not read is null in the target, and a Run of no Service has a null service", () => {
		const made = new HandMade();
		const run = made.run({ startedAt: "2026-11-30T00:10:00Z", instanceType: null });
		expect(seriesKey(run).target).toEqual({ provider: "aws", instance_type: null, availability_zone_id: "use2-az3" });
		const { availability_zone_id: _zone, ...lacking } = run.provider;
		expect(seriesTarget(lacking as Run["provider"])).toEqual({ provider: "aws", instance_type: null, availability_zone_id: null });
		expect(seriesKey(run).service).toBeNull();
	});

	test("for any other provider, unknown included: the provider alone, no field of aws in it, null or not", () => {
		const run = new HandMade().run({ startedAt: "2026-11-30T00:10:00Z" });
		expect(seriesKey(withProvider(run, { name: "unknown" })).target).toEqual({ provider: "unknown" });
		// A provider LedgerMath does not read yet, whose Runs carry fields of their own and fields named as aws's are: none is in its target.
		expect(seriesKey(withProvider(run, { name: "gcp", machine_type: "n2-standard-8", zone: "us-central1-a", instance_type: "n2" })).target).toEqual({ provider: "gcp" });
		// Names a plain object holds of itself are names like any other, never its own members.
		for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(seriesKey(withProvider(run, { name })).target).toEqual({ provider: name });
		expect(Object.keys(TARGET_FIELDS)).toEqual(["aws"]);
	});

	test("the Service's inputs are not in it: Runs of one Service set up anew, with another endpoint, are one Series", () => {
		const made = new HandMade();
		const before = made.run({ startedAt: "2026-11-30T00:10:00Z", service: S3_FIXTURES });
		const after = made.run({ startedAt: "2026-11-30T06:10:00Z", service: { ...S3_FIXTURES, inputs: { ...S3_FIXTURES.inputs, endpoint: "https://another-bucket.s3.us-east-2.amazonaws.com" } } });
		expect(before.service?.inputs.endpoint).not.toBe(after.service?.inputs.endpoint);
		expect(seriesKeyText(seriesKey(after))).toBe(seriesKeyText(seriesKey(before)));
		expect(seriesId(seriesKey(after))).toBe(seriesId(seriesKey(before)));
		// Another Service, or none, is another Series.
		const none = made.run({ startedAt: "2026-11-30T12:10:00Z" });
		const other = made.run({ startedAt: "2026-11-30T18:10:00Z", service: { ...S3_FIXTURES, name: "another_service" } });
		expect(new Set([before, none, other].map((run) => seriesId(seriesKey(run)))).size).toBe(3);
	});

	test("nothing of a Run is changed by reading its key, and nothing is fetched: the key comes from the Run's own fields", () => {
		const made = new HandMade();
		const run = frozen(made.run({ startedAt: "2026-11-30T00:10:00Z", service: S3_FIXTURES }));
		const text = JSON.stringify(run);
		expect(() => seriesKey(run)).not.toThrow();
		expect(JSON.stringify(run)).toBe(text);
		// A Run whose dumps and streams cannot be fetched still has its Series.
		expect(seriesId(seriesKey(run))).toMatch(/^[0-9a-f]{12}$/);
	});
});

describe("a Series' id", () => {
	test("is the first 12 lower-case hex digits of the SHA-256 of the UTF-8 bytes of the key's canonical JSON", () => {
		const key = {
			benchmark: "memory_read",
			params: { threads: 1, size_bytes: 1073741824, path: "scalar" },
			build: "static",
			target: { provider: "aws", instance_type: "c6i.8xlarge", availability_zone_id: "use2-az3" },
			service: null,
		};
		const text =
			'{"benchmark":"memory_read","build":"static","params":{"path":"scalar","size_bytes":1073741824,"threads":1},"service":null,"target":{"availability_zone_id":"use2-az3","instance_type":"c6i.8xlarge","provider":"aws"}}';
		expect(seriesKeyText(key)).toBe(text);
		expect(seriesKeyText(key)).toBe(canonicalJson(key));
		expect(seriesId(key)).toBe(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex").slice(0, 12));
		// Pinned: a change to how a key is written or hashed changes every Series' id, which the data API promises not to do within a layout.
		expect(seriesId(key)).toBe("fc7a6dc0f0f1");
		expect(seriesId({ benchmark: "http_get", params: { object_bytes: 4096 }, build: "static", target: { provider: "unknown" }, service: "s3_fixtures" })).toBe("e92f77c17a75");
	});

	test("does not depend on the order a Run wrote its params in, nor on members of the key beyond its five", () => {
		const a = { benchmark: "b", params: { x: 1, y: "z" }, build: "static", target: { provider: "aws", instance_type: "m5.large", availability_zone_id: "use2-az3" }, service: null };
		const b = { ...a, params: { y: "z", x: 1 } };
		expect(seriesId(b)).toBe(seriesId(a));
		expect(seriesId({ ...a, extra: "ignored" } as typeof a)).toBe(seriesId(a));
		expect(seriesIdentity(a)).toEqual({ id: seriesId(a), ...a });
		expect(Object.keys(seriesIdentity(a))).toEqual(["id", "benchmark", "params", "build", "target", "service"]);
	});
});

describe("which Run files can be read", () => {
	test("only those that validate against the Run schema; the rest are listed by path, with why, before any Method runs", () => {
		const made = new HandMade();
		made.run({ startedAt: "2026-11-30T00:10:00Z" });
		const broken: RunFile[] = [
			{ path: "runs/2026/11/30/zz-not-a-run.json", sha256: "a".repeat(64), record: { schema: "something else" } },
			{ path: "runs/2026/11/30/aa-not-a-run.json", sha256: "b".repeat(64), record: null },
		];
		const { runs, unreadable } = readRuns([...broken, ...made.files]);
		expect(runs.map(({ file }) => file.path)).toEqual(made.files.map((file) => file.path));
		expect(unreadable.map((run) => [run.id, run.path, run.sha256])).toEqual([
			["aa-not-a-run", "runs/2026/11/30/aa-not-a-run.json", "b".repeat(64)],
			["zz-not-a-run", "runs/2026/11/30/zz-not-a-run.json", "a".repeat(64)],
		]);
		for (const run of unreadable) expect(run.reason).toEqual(expect.any(String));
	});

	test("the Runs read fall into Series by their keys, every Run of a Series together", () => {
		const made = new HandMade();
		made.run({ startedAt: "2026-11-30T00:10:00Z" });
		made.run({ startedAt: "2026-11-30T06:10:00Z" });
		made.run({ startedAt: "2026-11-30T06:20:00Z", instanceType: "m5.large" });
		made.run({ startedAt: "2026-11-30T06:30:00Z", service: S3_FIXTURES });
		const series = partition(readRuns(made.files).runs);
		expect([...series.values()].map(({ runs }) => runs.length).sort()).toEqual([1, 1, 2]);
		for (const [text, { key, runs }] of series) {
			expect(seriesKeyText(key)).toBe(text);
			for (const { run } of runs) expect(seriesKeyText(seriesKey(run))).toBe(text);
		}
	});
});

describe("the order every list of Series gives", () => {
	test("benchmark; the target's provider, then for aws instance type and zone ID; service; params; build; id", () => {
		const aws = (instance: string | null, zone: string | null) => ({ provider: "aws", instance_type: instance, availability_zone_id: zone });
		const make = (benchmark: string, target: SeriesIdentity["target"], service: string | null, params: Record<string, string | number | boolean>, build: string): SeriesIdentity =>
			seriesIdentity({ benchmark, params, build, target, service });
		const expected = [
			make("a", aws(null, null), null, {}, "static"),
			make("a", aws("c6i.8xlarge", "use2-az1"), null, {}, "static"),
			make("a", aws("c6i.8xlarge", "use2-az3"), null, {}, "static"),
			// params by their canonical JSON, in byte order: {"n":1} before {}.
			make("a", aws("c6i.8xlarge", "use2-az3"), "s3_fixtures", { n: 1 }, "dynamic"),
			make("a", aws("c6i.8xlarge", "use2-az3"), "s3_fixtures", { n: 1 }, "static"),
			make("a", aws("c6i.8xlarge", "use2-az3"), "s3_fixtures", {}, "static"),
			make("a", aws("m5.large", "use2-az1"), null, {}, "static"),
			make("a", { provider: "unknown" }, null, {}, "static"),
			make("b", aws(null, null), null, {}, "static"),
		];
		const shuffled = [...expected].reverse();
		shuffled.push(shuffled.shift() as SeriesIdentity);
		expect(shuffled.sort(compareSeries).map((series) => series.id)).toEqual(expected.map((series) => series.id));
	});
});

describe("what a Series is, in LedgerMath's words", () => {
	test("names each field of the key, in the key's order, and says how the id is made", () => {
		expect(SERIES_DEFINITION.key.map(({ field }) => field)).toEqual(["benchmark", "params", "build", "target", "service"]);
		expect(SERIES_DEFINITION.id).toContain("SHA-256");
		expect(SERIES_DEFINITION.about).toContain("the same for every Method");
		for (const { what } of SERIES_DEFINITION.key) expect(what.length).toBeGreaterThan(20);
	});

	test("names nothing a reader of the data API alone cannot fetch: no file, document, function or option of this repository", () => {
		const { referencesIn } = wordRules(ROOT);
		const words = [SERIES_DEFINITION.about, SERIES_DEFINITION.id, ...SERIES_DEFINITION.key.map(({ what }) => what)];
		expect(words.flatMap((text) => referencesIn(text))).toEqual([]);
	});
});
