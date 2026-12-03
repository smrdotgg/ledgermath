// The Run inspector's pure parts: where a Run's evidence is (address.ts), how its records read
// (parse.ts), how its files are fetched (fetch.ts), and which Runs /runs lists (data/runs.ts).
// Run with `bun test` inside site/.

import { afterEach, describe, expect, test } from "bun:test";
import { RUN_PAGE, RUN_PAGE_ADDRESS } from "../../deploy/vercel-config";
import { RUN_ID as SERVED_RUN_ID } from "../../../infra/runs/public-blobs";
import { recentRuns } from "../data/runs";
import { blobUrl, bootDays, candidateDays, dayOf, isDay, readLookup, RUN_ID, RUN_ID_SOURCE, runFileUrl, runPath, uuidMilliseconds } from "./address";
import { fetchCapped, FetchProblem, firstFound } from "./fetch";
import { bytesSaid, durationSaid, exitSaid, readDumpIndex, readDumpSection, readEvents, sectionMentions } from "./parse";

// A real Run's: started 2026-12-02T20:53:26.290818584Z.
const ID = "01a23888-9a92-7b99-89f3-1daeb662c2e5";

describe("address", () => {
	test("a Run's ID is the served shape's, and the host's rewrite takes exactly a Run's address to the inspector's page", () => {
		expect(RUN_ID_SOURCE).toBe(SERVED_RUN_ID);
		expect(RUN_PAGE_ADDRESS).toBe(`^/runs/${RUN_ID_SOURCE}/?$`);
		expect(RUN_PAGE).toBe("/runs/index.html");
		expect(RUN_ID.test(ID)).toBe(true);
		for (const bad of ["01a23888-9a92-6b99-89f3-1daeb662c2e5", "01a23888-9a92-7b99-c9f3-1daeb662c2e5", ID.toUpperCase(), `${ID}x`]) expect([bad, RUN_ID.test(bad)]).toEqual([bad, false]);
	});

	test("reads the day from the UUIDv7's 48-bit millisecond timestamp", () => {
		expect(new Date(uuidMilliseconds(ID)).toISOString()).toBe("2026-12-02T20:53:26.290Z");
		expect(candidateDays(ID)).toEqual(["2026/12/02", "2026/12/03", "2026/12/01"]);
		expect(runFileUrl("2026/12/02", ID)).toBe(`https://api.ledgermath.com/runs/2026/12/02/${ID}.json`);
		expect(runPath(ID)).toBe(`/runs/${ID}`);
	});

	test("asks only the day the address names, when it names a real one", () => {
		expect(candidateDays(ID, "2026/12/03")).toEqual(["2026/12/03"]);
		expect(candidateDays(ID, "2026/02/30")).toEqual(["2026/12/02", "2026/12/03", "2026/12/01"]);
		expect(candidateDays(ID, "nonsense")[0]).toBe("2026/12/02");
	});

	test("crosses months, years and leap days", () => {
		// 2024-12-31T23:59:59.999Z, minted a moment before midnight.
		const id = `${(Date.UTC(2024, 11, 31, 23, 59, 59, 999)).toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2")}-7000-8000-000000000000`;
		expect(RUN_ID.test(id)).toBe(true);
		expect(candidateDays(id)).toEqual(["2024/12/31", "2025/01/01", "2024/12/30"]);
		expect(bootDays("2024/03/01")).toEqual(["2024/03/01", "2024/02/29", "2024/02/28"]);
		expect(isDay("2024/02/29")).toBe(true);
		expect(isDay("2025/02/29")).toBe(false);
		expect(dayOf(0)).toBe("1970/01/01");
	});

	test("names a blob's address only for a blob's name", () => {
		expect(blobUrl(`sha256:${"a".repeat(64)}`)).toBe(`https://api.ledgermath.com/blobs/sha256/${"a".repeat(64)}`);
		for (const bad of [`sha256:${"a".repeat(63)}`, `sha1:${"a".repeat(64)}`, null, 7]) expect(blobUrl(bad)).toBeNull();
	});

	test("reads a pasted ID, a Run file's address, or a Run's address here", () => {
		expect(readLookup(`  ${ID.toUpperCase()} `)).toEqual({ id: ID, day: null });
		expect(readLookup(`https://api.ledgermath.com/runs/2026/12/02/${ID}.json`)).toEqual({ id: ID, day: "2026/12/02" });
		expect(readLookup(`runs/2026/12/02/${ID}.json`)).toEqual({ id: ID, day: "2026/12/02" });
		expect(readLookup(`https://ledgermath.com/runs/${ID}?date=2026/12/03`)).toEqual({ id: ID, day: "2026/12/03" });
		expect(readLookup(`/runs/${ID}`)).toEqual({ id: ID, day: null });
		expect("problem" in readLookup("")).toBe(true);
		expect("problem" in readLookup("hello")).toBe(true);
		expect(readLookup("53cbed37-f318-4931-94c2-83de67ae5bd1")).toEqual({ problem: expect.stringContaining("not a version 7") });
		expect(readLookup(`https://api.ledgermath.com/runs/2026/13/02/${ID}.json`)).toEqual({ problem: expect.stringContaining("not a day") });
	});
});

describe("parse", () => {
	test("says how the binary ended, never judging a code other than 0", () => {
		expect(exitSaid({ code: 0 })).toMatchObject({ tone: "ok", label: "exited 0" });
		expect(exitSaid({ code: 4 })).toMatchObject({ tone: "code", label: "exited 4" });
		expect(exitSaid({ signal: 9, timeout_seconds: 600 })).toMatchObject({ tone: "stopped", label: "timed out after 600 s" });
		expect(exitSaid({ signal: 11 })).toMatchObject({ tone: "stopped", label: "killed by signal 11 (SIGSEGV)" });
		expect(exitSaid({ code: 0, runner_signal: 15 })).toMatchObject({ tone: "stopped", detail: expect.stringContaining("15 (SIGTERM)") });
		expect(exitSaid(undefined).label).toBe("no exit recorded");
	});

	test("measures the Run to the nanosecond", () => {
		expect(durationSaid("2026-12-02T20:53:26.290818584Z", "2026-12-02T20:53:31.986556394Z")).toEqual({ short: "5.696 s", exact: "5.695737810 s" });
		expect(durationSaid("2026-12-02T23:59:59.999999999Z", "2026-12-03T00:00:00.000000001Z")).toEqual({ short: "0.000 ms", exact: "0.000000002 s" });
		expect(durationSaid("2026-12-02T20:00:00.000000000Z", "2026-12-02T21:30:00.000000000Z")?.short).toBe("1.50 h");
		expect(durationSaid("nope", "2026-12-02T20:00:00.000000000Z")).toBeNull();
		expect(bytesSaid(116_714)).toBe("116,714 bytes (114 KiB)");
		expect(bytesSaid(1)).toBe("1 byte");
	});

	const line = (o: unknown) => JSON.stringify(o);
	test("reads a stream: kinds, samples and warmups, checksum, and the lines that stand out", () => {
		const text = [
			line({ event: "started", t: 0, schema: "ledgermath.events/1", wall_utc: "x", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20 }),
			line({ event: "sample_started", t: 1, sample: 0, warmup: true, repetitions: 1 }),
			line({ event: "sample_ended", t: 2, sample: 0 }),
			line({ event: "sample_started", t: 3, sample: 1, warmup: false, repetitions: 1 }),
			line({ event: "response_headers", t: 4, request: 1, status: 403 }),
			line({ event: "request_failed", t: 5, request: 1, phase: "connect", error: "refused", detail: "ECONNREFUSED" }),
			line({ event: "sample_ended", t: 6, sample: 1 }),
			"not json",
			"[1,2]",
			line({ event: "observed", t: 7, values: { requests_failed: 1, failures: {}, ended_early: null, statuses: { "200": 3, "403": 1 } } }),
			line({ event: "verified", t: 8, checksum: "0x0123456789abcdef" }),
			line({ event: "finished", t: 9 }),
			"",
		].join("\n");
		const read = readEvents(text);
		expect(read.count).toBe(12);
		expect(read.samples).toBe(2);
		expect(read.warmups).toBe(1);
		expect(read.checksum).toBe("0x0123456789abcdef");
		expect(read.clock).toBe("CLOCK_MONOTONIC_RAW");
		expect(read.order).toEqual([]);
		expect(read.kinds[0]).toEqual(["sample_ended", 2]);
		expect(read.flagged.map((l) => [l.n, l.flag?.split(":")[0]])).toEqual([
			[5, "response_headers"],
			[6, "request_failed"],
			[8, "not JSON"],
			[9, "not a JSON object"],
			[10, "observed requests_failed = 1, statuses 403 ×1"],
		]);
		expect(read.flagged[1]!.flag).toBe("request_failed: connect, refused, ECONNREFUSED");
	});

	test("drops the half line at a cut, and says what the stream's order lacks", () => {
		const cut = readEvents(`${line({ event: "started", t: 0 })}\n${line({ event: "x", t: 1 })}\n{"event":"hal`, true);
		expect(cut.count).toBe(2);
		expect(cut.cut).toBe(true);
		expect(cut.order).toEqual([]);
		expect(readEvents(`${line({ event: "x", t: 0 })}`).order).toEqual(["the first line is not started", "the last line is not finished"]);
		expect(readEvents("").order).toEqual(["the stream is empty"]);
		expect(readEvents(line({ event: "started", t: 0, quick: true })).quick).toBe(true);
	});

	test("reads a dump's index and its sections as the runner writes them", () => {
		const index = readDumpIndex({ schema: "ledgermath.dump/1", taken_at: "2026-12-02T20:53:25.299609830Z", sections: { lscpu: "sha256:a", kernel: "sha256:b", odd: 3 } });
		expect(index).toEqual({ takenAt: "2026-12-02T20:53:25.299609830Z", sections: [["lscpu", "sha256:a"], ["kernel", "sha256:b"]] });
		expect(() => readDumpIndex({ schema: "x" })).toThrow("no sections");
		const entries = readDumpSection({
			"/proc/loadavg": "0.16 0.10\n",
			"/proc/missing": null,
			"$ lscpu -J": { exit: 0, stdout: "{}", stderr: "" },
			"$ nvme list": { error: "No such file" },
			"http://169.254.169.254/x": { a: 1 },
		});
		expect(entries.map((e) => e.kind)).toEqual(["text", "unread", "command", "error", "json"]);
		expect(sectionMentions(entries, "loadavg")).toBe(true);
		expect(sectionMentions(entries, "such file")).toBe(true);
		expect(sectionMentions(entries, "zzz")).toBe(false);
		expect(readDumpSection([1])[0]!.kind).toBe("json");
	});
});

describe("fetch", () => {
	const real = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = real;
	});
	const answer = (map: Record<string, Response | Error>) => {
		const asked: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			asked.push(url);
			expect(init).toMatchObject({ mode: "cors", credentials: "omit" });
			const a = map[url];
			if (a instanceof Error) throw a;
			return a ?? new Response("<Error/>", { status: 403 });
		}) as typeof fetch;
		return asked;
	};

	test("asks each day in turn while the API says there is no such file (403 or 404)", async () => {
		const urls = candidateDays(ID).map((d) => runFileUrl(d, ID));
		const asked = answer({ [urls[0]!]: new Response("", { status: 404 }), [urls[2]!]: new Response(JSON.stringify({ id: ID })) });
		expect(await firstFound(urls, 1 << 20)).toEqual({ url: urls[2]!, json: { id: ID } });
		expect(asked).toEqual(urls);
	});

	test("says not found when no day has it, and stops at once on any other problem", async () => {
		const urls = candidateDays(ID).map((d) => runFileUrl(d, ID));
		answer({});
		const missing = await firstFound(urls, 1 << 20).catch((e) => e);
		expect(missing).toBeInstanceOf(FetchProblem);
		expect(missing.missing).toBe(true);
		const asked = answer({ [urls[0]!]: new TypeError("Failed to fetch") });
		const down = await firstFound(urls, 1 << 20).catch((e) => e);
		expect(down.status).toBeNull();
		expect(down.missing).toBe(false);
		expect(asked).toEqual([urls[0]!]);
		answer({ [urls[0]!]: new Response("", { status: 500 }) });
		expect((await firstFound(urls, 1 << 20).catch((e) => e)).status).toBe(500);
	});

	test("reads no more of a body than its cap, and says it cut it", async () => {
		answer({ "https://x/big": new Response("0123456789".repeat(1000)) });
		const capped = await fetchCapped("https://x/big", 25);
		expect(capped).toEqual({ text: "0123456789012345678901234", bytes: 25, cut: true });
		answer({ "https://x/small": new Response("hello") });
		expect(await fetchCapped("https://x/small", 25)).toEqual({ text: "hello", bytes: 5, cut: false });
	});
});

describe("recentRuns", () => {
	const series = (benchmark: string, points: object[], method = "runs_v1") => ({ benchmark, target: { instance_type: "c8i.2xlarge", availability_zone_id: "use2-az1" }, derivations: { [method]: { newest_points: points } } });
	const point = (run: string, started_at: string, counted = true, failure: string | null = null) => ({ run, started_at, counted, failure });
	const id = (n: number) => `01a23888-9a92-7b99-89f3-${String(n).padStart(12, "0")}`;
	test("the newest Run of each benchmark, newest first, from the Method that derives each Series", () => {
		const runs = recentRuns([
			series("hash", [point(id(1), "2026-12-02T10:00:00.000000000Z"), point(id(2), "2026-12-02T12:00:00.000000000Z")]),
			series("hash", [point(id(3), "2026-12-02T11:00:00.000000000Z")]),
			series("http_get", [point(id(4), "2026-12-02T13:00:00.000000000Z", false, "exit code 4")], "requests_v1"),
			series("sort", [point("not-a-run", "2026-12-02T14:00:00.000000000Z")]),
			null,
			{ benchmark: "x" },
		]);
		expect(runs.map((r) => [r.benchmark, r.id, r.counted, r.failure])).toEqual([
			["http_get", id(4), false, "exit code 4"],
			["hash", id(2), true, null],
		]);
		expect(runs[0]).toMatchObject({ instanceType: "c8i.2xlarge", az: "use2-az1" });
		expect(recentRuns([])).toEqual([]);
	});
});
