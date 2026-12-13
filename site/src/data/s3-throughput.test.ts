// The S3 throughput views: /op/s3_throughput, /op/s3_put_throughput and /compare/s3's throughput
// sections. Every selector is held to schedule.json (it matches the scheduled parameter set it
// names, and only that one), and every view is rendered twice: from the fixture tree, which holds
// no Series of either benchmark (each entry says why, with its pending reason), and from a tree
// given one synthetic Series per scheduled parameter set and machine type (each entry is filled).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareData, SHOWDOWNS, statusOf } from "./compare";
import { siteData } from "./index";
import { chooseFilter, dimValue, filtered, type OpData, opData, rangeDeadlineMs, setupNote } from "./ops";
import { S3_THROUGHPUT_VARIANTS, TIMETABLE_ROWS } from "./timetable";
import { readTree, type SeriesRow } from "./tree";
import { entryItems } from "../compare/said";
import { excerptId } from "../home/excerpts";
import { EXCERPTS } from "../home/excerpts";
import { badgeDims, groupName, isFig, rowBadges, rowCells, valueLabel } from "../op/said";

type Scalar = string | number | boolean;
type Scheduled = { name: string; builds: string[]; service?: string; scope?: string; instance_types?: string[]; params: Record<string, Scalar>[] };

const ROOT = join(import.meta.dir, "..", "..", "..");
const schedule = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as { targets: { instance_type: string }[]; benchmarks: Scheduled[] };
const BENCHMARKS = new Set(["s3_throughput", "s3_put_throughput"]);
const NEW_SECTIONS = ["get-put", "large-object", "key-pool", "tls", "small-rps", "soak"];

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const data = siteData(tree);
const machineOrder = data.machines.map((m) => m.instanceType);

/** Every parameter set schedule.json runs from the home Region for the two benchmarks, with its Service and machine type. */
const scheduled = schedule.benchmarks
	.filter((b) => BENCHMARKS.has(b.name) && b.scope !== "remote")
	.flatMap((b) => (b.instance_types ?? schedule.targets.map((t) => t.instance_type)).flatMap((type) => b.params.map((params) => ({ benchmark: b.name, service: b.service ?? null, type, params, builds: b.builds }))));

/** The scheduled parameter sets an entry's selector matches on TYPE, by timetable.ts's rule: every param it names, none of `without`. */
function matches(select: { benchmark: string; service?: string | null; params: Record<string, unknown>; without?: readonly string[] }, type: string) {
	return scheduled.filter(
		(s) =>
			s.benchmark === select.benchmark &&
			s.type === type &&
			s.service === (select.service ?? null) &&
			s.builds.includes("static") &&
			Object.entries(select.params).every(([k, v]) => s.params[k] === v) &&
			(select.without ?? []).every((k) => !(k in s.params)),
	);
}

/** The ops v1 metric a Series of these parameters gives. */
const metricOf = (benchmark: string, params: Record<string, Scalar>) =>
	benchmark === "s3_put_throughput" ? (params.mode === "mpu" ? "part_latency" : "put_latency") : Number(params.range_bytes ?? 0) > 0 ? "range_latency" : "get_latency";

/** A Series of one scheduled parameter set with three counted Runs, as the Methods would derive it. */
function synthetic(i: number, s: (typeof scheduled)[number]): SeriesRow {
	const id = `5300${i.toString(16).padStart(8, "0")}`;
	const rate = 1e9 + i * 1e6;
	const ns = 1e6 + i * 1e3;
	return {
		id,
		url: `https://api.ledgermath.com/v1/series/${id}.json`,
		benchmark: s.benchmark,
		params: { ...s.params },
		build: "static",
		target: { provider: "aws", instance_type: s.type, availability_zone_id: "use2-az3" },
		service: s.service,
		runs: 3,
		newest_run_started_at: "2026-12-08T03:00:00Z",
		derivations: {
			runs_v1: {
				counted_runs: 3,
				failed_runs: 0,
				groups: 1,
				percentiles: { time_per_repetition_ns: { p5: ns, p50: ns, p95: ns, count: 3 }, bytes_per_second: { p5: rate, p50: rate, p95: rate, count: 3 } },
			},
			ops_v1: {
				method: { name: "ops", version: 1 },
				counted_runs: 3,
				failed_runs: 0,
				groups: 1,
				pool: {
					runs: 3,
					metrics: { [metricOf(s.benchmark, s.params)]: { runs: 3, count: 4096, overflow: 0, p50_ns: ns, p90_ns: ns * 1.5, p95_ns: ns * 2, p99_ns: ns * 3, p99_9_ns: ns * 4 } },
					bytes_per_second: { runs: 3, min: rate, p50: rate, max: rate },
				},
			},
			economics_v1: { method: { name: "economics", version: 1 }, covered: true, figures: { usd_per_gb_s: 0.5 } },
		},
	};
}

const filled = [...data.series.filter((row) => !BENCHMARKS.has(row.benchmark)), ...scheduled.map((s, i) => synthetic(i, s))];

describe("every S3 throughput selector matches schedule.json", () => {
	const entries = SHOWDOWNS.flatMap((show) => show.sections.flatMap((section) => section.entries.map((entry) => ({ show: show.slug, section: section.key, entry }))))
		.filter(({ entry }) => "benchmark" in entry.select && BENCHMARKS.has(entry.select.benchmark));

	test("there are entries of both benchmarks, the new sections' among them", () => {
		expect(entries.some(({ entry }) => "benchmark" in entry.select && entry.select.benchmark === "s3_put_throughput")).toBe(true);
		for (const key of NEW_SECTIONS) expect(entries.some(({ section }) => section === key)).toBe(true);
	});

	test("each entry matches exactly one scheduled parameter set on its first machine type, and at most one on any other", () => {
		for (const { show, section, entry } of entries) {
			const select = entry.select as Parameters<typeof matches>[0];
			const first = matches(select, entry.machines[0]!);
			expect(first.length, `${show}/${section} "${entry.label}" on ${entry.machines[0]} matched ${first.length} scheduled parameter sets`).toBe(1);
			for (const type of entry.machines) expect(matches(select, type).length, `${show}/${section} "${entry.label}" on ${type}`).toBeLessThanOrEqual(1);
		}
	});

	test("each S3 throughput timetable row matches at most one scheduled parameter set per machine type of its Reference stack, its plain GETs alone", () => {
		const rows = TIMETABLE_ROWS.filter((row) => BENCHMARKS.has(row.benchmark));
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(row.without).toEqual(S3_THROUGHPUT_VARIANTS);
			for (const type of row.ref) {
				const hits = matches(row as Parameters<typeof matches>[0], type);
				expect(hits.length, `${row.key} on ${type}`).toBeLessThanOrEqual(1);
				for (const hit of hits) for (const key of S3_THROUGHPUT_VARIANTS) expect(key in hit.params).toBe(false);
			}
		}
	});
});

describe("/compare/s3's throughput sections", () => {
	const empty = compareData(data.series, data.region, machineOrder).find((s) => s.slug === "s3")!;
	const full = compareData(filled, data.region, machineOrder).find((s) => s.slug === "s3")!;

	test("with no Series of either benchmark, every new entry shows a dash in each column and says what it awaits", () => {
		for (const key of NEW_SECTIONS) {
			const section = empty.sections.find((s) => s.key === key)!;
			expect(section.entries.length).toBeGreaterThan(0);
			expect(section.sweep).toBeNull();
			for (const item of entryItems(empty, section)) {
				expect(item.entry.id).toBeNull();
				expect(item.entry.why).toMatch(/^no Series yet: .*awaiting its first Run$/);
				for (const column of section.columns) {
					const cell = item.cells[column];
					expect(isFig(cell)).toBe(false);
					if (!isFig(cell)) expect(cell.why).toBe(item.entry.why!);
				}
			}
		}
		const soak = empty.sections.find((s) => s.key === "soak")!.entries.find((e) => e.preferred === "m6id.2xlarge")!;
		expect(soak.why).toContain("weekly 6-minute soak on m6id.2xlarge");
		const put = empty.sections.find((s) => s.key === "get-put")!.entries.find((e) => e.benchmark === "s3_put_throughput")!;
		expect(put.why).toContain("s3_put_throughput is scheduled here");
		const status = statusOf(empty);
		expect(status.live).toBeLessThan(status.total);
		expect(status.pending.some((p) => p.includes("awaiting its first Run"))).toBe(true);
	});

	test("once each scheduled parameter set has a Series, every new entry takes its own, on its own machine type, with a rate, a P50 and a P99", () => {
		for (const key of NEW_SECTIONS) {
			const section = full.sections.find((s) => s.key === key)!;
			const ids = new Set<string>();
			for (const item of entryItems(full, section)) {
				expect(item.entry.id, `${key} "${item.entry.label}"`).not.toBeNull();
				expect(item.entry.machine).toBe(item.entry.preferred);
				expect(item.row!.type).toBe(item.entry.preferred);
				ids.add(item.entry.id!);
				for (const column of ["rate", "p50", "p99", "tail", "cost"] as const) expect(isFig(item.cells[column]), `${key} "${item.entry.label}" ${column}`).toBe(true);
			}
			expect(ids.size).toBe(section.entries.length);
		}
	});

	test("a Range GET is read by range_latency and a Multipart Upload by part_latency, beside GETs and PUTs of the same showdown", () => {
		const large = full.sections.find((s) => s.key === "large-object")!;
		for (const item of entryItems(full, large)) expect(item.row!.metric).toBe(item.entry.benchmark === "s3_put_throughput" ? "part_latency" : "range_latency");
		const getPut = full.sections.find((s) => s.key === "get-put")!;
		for (const item of entryItems(full, getPut)) expect(item.row!.metric).toBe(item.entry.benchmark === "s3_put_throughput" ? "put_latency" : "get_latency");
	});

	test("the plain 16 MiB GETs keep their own Series when HTTP, CRC32C and warmed variants exist on the same machine type", () => {
		const tls = full.sections.find((s) => s.key === "tls")!;
		const plain = entryItems(full, tls).find((it) => it.entry.label === "GET, HTTPS, SHA-256")!;
		for (const key of S3_THROUGHPUT_VARIANTS) expect(key in plain.row!.p || key in full.ops.s3_throughput!.fixed).toBe(false);
		const throughput = full.sections.find((s) => s.key === "throughput")!;
		for (const entry of throughput.entries) {
			const row = full.ops.s3_throughput!.rows.find((r) => r.id === entry.id)!;
			for (const key of S3_THROUGHPUT_VARIANTS) expect(key in row.p).toBe(false);
		}
		// The sweeps walk the plain GETs and the PUTs alone.
		expect(throughput.sweep!.op.rows.every((r) => S3_THROUGHPUT_VARIANTS.every((key) => !(key in r.p)))).toBe(true);
		const putSweep = full.sections.find((s) => s.key === "get-put")!.sweep!;
		expect(putSweep.op.benchmark).toBe("s3_put_throughput");
		expect(new Set(putSweep.op.rows.map((r) => r.p.concurrency ?? putSweep.op.fixed.concurrency)).size).toBeGreaterThan(2);
	});

	test("the soak's row says its 6-minute window; the short and 10-second windows say theirs", () => {
		const soak = full.sections.find((s) => s.key === "soak")!;
		const windows = entryItems(full, soak).map((it) => full.ops.s3_throughput!.rows.find((r) => r.id === it.entry.id)!.p.duration_ms ?? full.ops.s3_throughput!.fixed.duration_ms);
		expect(windows).toEqual([360000, 3000, 3000, 10000, 10000, 10000]);
	});
});

describe("/op/s3_throughput and /op/s3_put_throughput", () => {
	const get = opData("s3_throughput", filled, data.region, machineOrder);
	const put = opData("s3_put_throughput", filled, data.region, machineOrder);

	test("s3_throughput filters by its variants in words, the key pool's size said by its key mode, the sweep walked last", () => {
		const keys = get.dims.map((d) => d.key);
		for (const key of ["service", "object_bytes", "range_bytes", "key_mode", "scheme", "checksum", "duration_ms", "concurrency"]) expect(keys).toContain(key);
		expect(keys).not.toContain("key_pool_size");
		expect(keys).not.toContain("auth");
		expect(keys.at(-1)).toBe("concurrency");
		// Its params in the reader's order: what is moved, how it is keyed, then how it is sent and checked.
		expect(keys.filter((k) => ["object_bytes", "range_bytes", "key_mode", "scheme", "checksum", "duration_ms"].includes(k))).toEqual(["object_bytes", "range_bytes", "key_mode", "scheme", "checksum", "duration_ms"]);
		const values = (key: string) => get.dims.find((d) => d.key === key)!.values.map((v) => valueLabel(key, v));
		expect(values("range_bytes")).toEqual(["whole object", "8 MiB ranges", "16 MiB ranges", "64 MiB ranges"]);
		expect(values("key_mode")).toEqual(["single key", "one prefix", "spread prefixes"]);
		expect(values("scheme")).toEqual(["HTTP", "HTTPS"]);
		expect(values("checksum")).toEqual(["CRC32C", "SHA-256"]);
		// A Range GET's duration_ms sets its deadline, not a window: it stands under "one full object".
		expect(values("duration_ms")).toEqual(["one full object", "1.5 s window", "2 s window", "3 s window", "10 s window", "6 min window"]);
		expect(values("concurrency")).toContain("512 conns");
		expect(values("object_bytes")).toEqual(["4 KiB", "16 MiB", "64 MiB", "1 GiB", "10 GiB"]);
	});

	test("its window is a filter only where it tells apart Series alike in every other filter: the plain 16 MiB sweeps' windows follow their Service", () => {
		const plain = filled.filter((row) => row.benchmark === "s3_throughput" && row.params.object_bytes === 16777216 && S3_THROUGHPUT_VARIANTS.every((key) => !(key in row.params)));
		const op = opData("s3_throughput", plain, data.region, machineOrder);
		expect(new Set(op.rows.map((r) => r.p.duration_ms)).size).toBeGreaterThan(1);
		expect(op.dims.map((d) => d.key)).not.toContain("duration_ms");
		for (const row of op.rows) expect(row.note).toBeUndefined();
		// Where a 3 s and a 10 s window ran on one machine type with the same object, keys and connections, it is.
		expect(get.dims.map((d) => d.key)).toContain("duration_ms");
	});

	test("a Series that leaves out scheme, checksum, range_bytes or key_mode stands under the benchmark's own value of it", () => {
		const plain = get.rows.find((r) => !("checksum" in r.p) && !("scheme" in r.p) && !("range_bytes" in r.p) && !("key_mode" in r.p))!;
		expect(dimValue(get, plain, "scheme")).toBe("https");
		expect(dimValue(get, plain, "checksum")).toBe("sha256");
		expect(dimValue(get, plain, "range_bytes")).toBe(0);
		expect(dimValue(get, plain, "key_mode")).toBe("single");
		// Its own params are the Series', none filled in.
		expect("scheme" in plain.p).toBe(false);
	});

	test("s3_throughput opens on the plain 16 MiB GET sweep from S3 Standard", () => {
		expect(get.defaults).toMatchObject({ service: "s3_fixtures", object_bytes: 16777216, range_bytes: 0, key_mode: "single", scheme: "https", checksum: "sha256", concurrency: "*" });
		const shown = get.rows.filter((row) => get.dims.every((dim) => get.defaults[dim.key] === "*" || dimValue(get, row, dim.key) === get.defaults[dim.key]));
		expect(shown.length).toBeGreaterThan(0);
		for (const row of shown) for (const key of S3_THROUGHPUT_VARIANTS) expect(key in row.p).toBe(false);
		expect(get.checked.length).toBeGreaterThan(0);
	});

	test("a Range GET row shows its range_latency percentiles beside the whole-object GETs' get_latency", () => {
		const range = get.rows.find((r) => Number(r.p.range_bytes ?? 0) > 0)!;
		expect(range.metric).toBe("range_latency");
		expect(range.q?.[0]).not.toBeNull();
		const whole = get.rows.find((r) => !("range_bytes" in r.p))!;
		expect(whole.metric).toBe("get_latency");
		for (const row of [range, whole]) for (const cell of Object.values(rowCells(get, row))) expect(isFig(cell)).toBe(true);
	});

	test("s3_put_throughput filters by mode, object, part, keys, scheme and payload in words, and opens on the 16 MiB PUT sweep to S3 Standard", () => {
		expect(put.title).toBe("S3 PUT throughput");
		expect(put.sweep).toBe("concurrency");
		const keys = put.dims.map((d) => d.key);
		for (const key of ["service", "mode", "object_bytes", "part_bytes", "key_mode", "scheme", "payload_hash", "concurrency"]) expect(keys).toContain(key);
		expect(keys).not.toContain("auth");
		expect(keys.filter((k) => !["service", "arch", "concurrency"].includes(k))).toEqual(["mode", "object_bytes", "part_bytes", "key_mode", "scheme", "payload_hash"]);
		const values = (key: string) => put.dims.find((d) => d.key === key)!.values.map((v) => valueLabel(key, v));
		expect(values("service")).toEqual(["S3 Express One Zone", "S3 Standard, scratch"]);
		expect(values("mode")).toEqual(["multipart upload", "PUT"]);
		expect(values("part_bytes")).toEqual(["one PUT", "16 MiB parts", "64 MiB parts"]);
		expect(values("payload_hash")).toEqual(["CRC32C payload", "SHA-256 payload", "unsigned payload"]);
		expect(values("key_mode")).toEqual(["one prefix", "spread prefixes"]);
		expect(put.defaults).toMatchObject({ service: "s3_scratch", mode: "put", object_bytes: 16777216, part_bytes: null, key_mode: "spread_prefix", scheme: "https", payload_hash: "unsigned", concurrency: "*" });
		const mpu = put.rows.find((r) => r.p.mode === "mpu")!;
		expect(mpu.metric).toBe("part_latency");
		expect(put.rows.find((r) => r.p.mode === "put")!.metric).toBe("put_latency");
		// With every dim open, a Multipart Upload's badges say what it is in words.
		const open = Object.fromEntries(put.dims.map((d) => [d.key, "*" as const]));
		const badges = rowBadges(put, mpu, badgeDims(put, open));
		expect(badges).toContain("multipart upload");
		expect(badges.some((b) => b.endsWith("MiB parts"))).toBe(true);
		expect(groupName(put, mpu, open)).not.toMatch(/_/);
	});

	test("a Range GET's duration_ms is its hard deadline, not a window: its Window value is null, said as one full object, and its note says the deadline", () => {
		const ranges = get.rows.filter((r) => Number(r.p.range_bytes ?? 0) > 0);
		expect(ranges.length).toBeGreaterThan(0);
		for (const row of ranges) {
			const params = { ...get.fixed, ...row.p };
			expect(typeof params.duration_ms).toBe("number");
			expect(dimValue(get, row, "duration_ms")).toBeNull();
			// s3_throughput.c: max(duration_ms, timeout_ms) + timeout_ms.
			const deadline = Math.max(Number(params.duration_ms), Number(params.timeout_ms)) + Number(params.timeout_ms);
			expect(rangeDeadlineMs(params)).toBe(deadline);
			expect(row.note).toBe(`${deadline / 1000} s deadline`);
			const badges = rowBadges(get, row, badgeDims(get, Object.fromEntries(get.dims.map((d) => [d.key, "*" as const]))));
			expect(badges).toContain("one full object");
			expect(badges.some((b) => b.endsWith("window"))).toBe(false);
		}
		// The 1 GiB ranges as scheduled: a 30 s duration_ms and a 15 s timeout; the 10 GiB: 60 s and 30 s.
		expect(new Set(ranges.map((r) => r.note))).toEqual(new Set(["45 s deadline", "90 s deadline"]));
		// A timed whole-object GET keeps its window, and no deadline note.
		const timed = get.rows.filter((r) => !(Number(r.p.range_bytes ?? 0) > 0));
		for (const row of timed) {
			expect(dimValue(get, row, "duration_ms")).toBe((row.p.duration_ms ?? get.fixed.duration_ms) as number);
			expect(row.note ?? "").not.toMatch(/deadline/);
		}
		expect(valueLabel("duration_ms", null)).toBe("one full object");
		expect(valueLabel("duration_ms", 3000)).toBe("3 s window");
		expect(rangeDeadlineMs({ duration_ms: 3000, timeout_ms: 10000 })).toBeNull();
		expect(rangeDeadlineMs({ range_bytes: 16777216, duration_ms: 3000, timeout_ms: 10000 })).toBe(20000);
		expect(rangeDeadlineMs({ range_bytes: 16777216, duration_ms: 30000 })).toBe(35000);
	});

	test("a setup param that still tells rows apart is said in words", () => {
		expect(setupNote("duration_ms", 10000)).toBe("10 s window");
		expect(setupNote("warmup_ms", 1500)).toBe("1.5 s warmup");
		expect(setupNote("duration_ms", 360000)).toBe("6 min window");
		expect(setupNote("budget_seconds", 120)).toBe("budget_seconds 120");
		expect(setupNote("warmup_ms", null)).toBe("warmup_ms none");
	});

	test("each page's measured code: the GET loop, and a PUT's or a Multipart Upload's timed path by its mode", () => {
		expect(EXCERPTS[excerptId("s3_throughput", { ...get.fixed, ...get.rows[0]!.p }, false)!]).toBeDefined();
		for (const row of put.rows) {
			const id = excerptId("s3_put_throughput", { ...put.fixed, ...row.p }, false)!;
			expect(id).toBe(row.p.mode === "mpu" ? "s3-put-throughput-mpu" : "s3-put-throughput");
			expect(EXCERPTS[id]).toBeDefined();
		}
	});
});

describe("the soak section's rows say their windows", () => {
	test("as badges in the op pages' words", () => {
		const full = compareData(filled, data.region, machineOrder).find((s) => s.slug === "s3")!;
		const soak = full.sections.find((s) => s.key === "soak")!;
		expect(soak.entries.map((e) => e.badges.at(-1))).toEqual(["6 min window", "3 s window", "3 s window", "10 s window", "10 s window", "10 s window"]);
	});
});

describe("a filter pill never empties the table", () => {
	const get = opData("s3_throughput", filled, data.region, machineOrder);
	const put = opData("s3_put_throughput", filled, data.region, machineOrder);

	test("PUT → multipart upload shows the scheduled uploads; → PUT returns to the 16 MiB PUTs it opened on", () => {
		const opening = filtered(put, put.defaults);
		expect(opening.length).toBeGreaterThan(0);
		// The bare choice would leave the 16 MiB object and one PUT set: no Series.
		expect(filtered(put, { ...put.defaults, mode: "mpu" })).toHaveLength(0);
		const mpu = chooseFilter(put, put.defaults, "mode", "mpu");
		const uploads = filtered(put, mpu);
		expect(uploads.length).toBeGreaterThan(0);
		for (const row of uploads) expect(row.p.mode).toBe("mpu");
		expect(mpu).toMatchObject({ service: "s3_scratch", mode: "mpu", object_bytes: 1073741824, part_bytes: 67108864, key_mode: "spread_prefix", scheme: "https", payload_hash: "unsigned", concurrency: "*" });
		const back = chooseFilter(put, mpu, "mode", "put");
		expect(back).toEqual(put.defaults);
		expect(filtered(put, back).map((r) => r.id)).toEqual(opening.map((r) => r.id));
	});

	test("a whole-object GET's Object to 1 GiB takes the CRC32C GETs it was scheduled with; a Range to the 10 GiB object; a Window back to whole objects", () => {
		const big = chooseFilter(get, get.defaults, "object_bytes", 1073741824);
		expect(filtered(get, big).length).toBeGreaterThan(0);
		expect(big).toMatchObject({ object_bytes: 1073741824, range_bytes: 0, checksum: "crc32c", service: "s3_fixtures" });
		const ranged = chooseFilter(get, get.defaults, "range_bytes", 16777216);
		expect(filtered(get, ranged).length).toBeGreaterThan(0);
		expect(ranged).toMatchObject({ range_bytes: 16777216, object_bytes: 10737418240, checksum: "crc32c" });
		// A window picked while a Range GET is set: back to whole objects, the 16 MiB one the page opened on.
		const windowed = chooseFilter(get, { ...ranged, duration_ms: null }, "duration_ms", 3000);
		expect(filtered(get, windowed).length).toBeGreaterThan(0);
		expect(windowed).toMatchObject({ duration_ms: 3000, range_bytes: 0 });
		// A Range GET picked while a window is set: the window moves to "one full object".
		const fromWindow = chooseFilter(get, windowed, "range_bytes", 67108864);
		expect(filtered(get, fromWindow).length).toBeGreaterThan(0);
		expect(fromWindow.duration_ms).toBeNull();
		// A choice that already shows Series is taken as it is.
		expect(chooseFilter(get, get.defaults, "concurrency", 64)).toEqual({ ...get.defaults, concurrency: 64 });
	});

	test("from the opening filter and from each pill's result, every pill of both pages shows Series", () => {
		for (const op of [get, put] as OpData[]) {
			for (const dim of op.dims) {
				for (const v of ["*" as const, ...dim.values]) {
					const after = chooseFilter(op, op.defaults, dim.key, v);
					expect(after[dim.key], `${op.benchmark} ${dim.key}=${JSON.stringify(v)}`).toBe(v);
					expect(filtered(op, after).length, `${op.benchmark} ${dim.key}=${JSON.stringify(v)}`).toBeGreaterThan(0);
					for (const dim2 of op.dims) for (const w of dim2.values) expect(filtered(op, chooseFilter(op, after, dim2.key, w)).length, `${op.benchmark} ${dim.key}=${JSON.stringify(v)} then ${dim2.key}=${JSON.stringify(w)}`).toBeGreaterThan(0);
				}
			}
		}
	});
});

describe("S3 Express never reads as cheaper per TB than its EC2 time says", () => {
	// The synthetic Series price machine time only (usd_per_gb_s); an Express one with its fee priced adds it.
	const withFee = filled.map((row) => (row.service === "s3_express" && row.benchmark === "s3_throughput" ? { ...row, derivations: { ...row.derivations, economics_v1: { method: { name: "economics", version: 1 }, covered: true, figures: { usd_per_gb_s: 0.5, transfer_usd_per_gb: 0.0005 } } } } : row));
	const full = compareData(withFee, data.region, machineOrder).find((s) => s.slug === "s3")!;
	const section = full.sections.find((s) => s.key === "throughput")!;

	test("every throughput row's unit cost carries a per-TB line: Standard EC2 alone, Express with its fee", () => {
		const items = entryItems(full, section).filter((it) => it.row && isFig(it.cells.cost));
		expect(items.length).toBeGreaterThan(0);
		for (const it of items) {
			const t = it.perTb!;
			if (it.row!.service === "s3_express") {
				expect(t.unit).toBe("/TB with Express fee");
				expect(t.title).toContain("S3 Express One Zone retrieval charge");
			} else expect(t.unit).toBe("/TB EC2");
		}
	});

	test("the op page's rows say the same", () => {
		const op = opData("s3_throughput", withFee, data.region, machineOrder);
		const express = op.rows.find((r) => r.service === "s3_express")!;
		expect(rowCells(op, express).perTb!.short).toBe("$0.605");
		expect(rowCells(op, op.rows.find((r) => r.service === "s3_fixtures")!).perTb!.unit).toBe("/TB EC2");
	});
});
