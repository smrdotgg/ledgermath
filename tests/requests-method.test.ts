import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { codeDigest, memoryRecords, recordDigest, SCHEMA_FILES, withoutAnnotations } from "../methods/records";
import * as requests from "../methods/requests/v1";
import {
	atOrAbove,
	binLower,
	binOf,
	binValue,
	binWidth,
	exactStats,
	leastCount,
	percentileOfSorted,
	supports,
	TALLY_PRECISION,
	TallySum,
	tallyOf,
	tallyStats,
} from "../methods/requests/v1/numbers";
import type { DerivationsFile, SeriesDerivation } from "../methods/requests/v1/output";
import { REQUESTS_RECORD, REQUESTS_RECORD_KEY, type RequestsRecord, type RunPhase, reduceRequests } from "../methods/requests/v1/record";
import { addressBlock, CAPPED_FACT_VALUE, MAX_FACT_VALUES, readRequests } from "../methods/requests/v1/requests";
import { buildApi, DEFAULT_BASE, DEFAULT_DOCS, readApiSchemas, seriesPath } from "../scripts/lib/api";
import { CEILINGS } from "../scripts/lib/api-check";
import { readStream, type RunEvent, type RunFile, schemaValidators } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import { failureText, outcome, REASON_CHARACTERS, SHOWN_REASONS } from "../methods/runs/v1/facts";
import { percentile } from "../methods/runs/v1/numbers";
import { RUNS_RECORD, RUNS_RECORD_KEY } from "../methods/runs/v1/record";
import { DEFAULT_PHASES, HandMade, rampRequests, requestRun, requestStream, S3_FIXTURES } from "./hand-made-requests";

// Each test derives a few hundred hand-made requests; a loaded machine can take longer than bun's five-second default.
setDefaultTimeout(120_000);

const ROOT = resolve(import.meta.dir, "..");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const events = (text: string) => readStream(bytes(text)).events;

async function derived(made: HandMade): Promise<DerivationsFile> {
	return requests.derive(made.files, await requests.gather(made.files, made.fetch));
}

function only(file: DerivationsFile): SeriesDerivation {
	expect(file.derivations.length).toBe(1);
	return file.derivations[0] as SeriesDerivation;
}

/** A tiny deterministic generator, so "random" times are the same on every machine. */
function lcg(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

describe("one request's phases, from the event timestamps", () => {
	test("over a new connection: each of the eight phases is the difference of the two clock reads the binary's README names", () => {
		const phases = { dns: 211_111, connect: 1_266_409, tls: 2_191_250, send: 7_864, first_byte: 28_477_054, headers: 6_237, body: 9_819 };
		const read = readRequests(events(requestStream({ connection: "new", requests: [{ phases, address: "3.5.92.92" }] })));
		expect(read.problems).toEqual([]);
		expect(read.succeeded.length).toBe(1);
		const total = Object.values(phases).reduce((a, b) => a + b, 0);
		expect(read.succeeded[0]?.phases).toEqual({ ...phases, total });
		expect(read.succeeded[0]?.facts).toEqual({
			address_block: "3.5.0.0/16",
			cipher: "TLS_AES_128_GCM_SHA256",
			tls_version: "TLSv1.3",
			tls_group: "X25519MLKEM768",
			method: "GET",
			target: "/http_get/v1/4096",
			signing: "AWS4-HMAC-SHA256",
		});
	});

	test("the README's real exchange gives its own table: 0.21, 1.27, 2.19, 0.01, 28.48, 0.01 and 32.17 ms", () => {
		// benchmarks/http_get/README.md, "A real exchange": the one counted request's events, its fields trimmed.
		const text = [
			{ event: "started", t: 327318500000000, schema: "ledgermath.events/1", wall_utc: "2026-11-11T11:53:12.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20 },
			{ event: "sample_started", t: 327318522624393, sample: 1, warmup: false, repetitions: 1 },
			{ event: "name_resolved", t: 327318522831979, request: 1, address: "3.5.92.92" },
			{ event: "connection_opened", t: 327318524098388, connection: 1, request: 1, address: "3.5.92.92", port: 443 },
			{ event: "connection_secured", t: 327318526289638, connection: 1, tls: "TLSv1.3", cipher: "TLS_AES_128_GCM_SHA256", group: "X25519MLKEM768" },
			{ event: "request_sent", t: 327318526297502, request: 1, connection: 1 },
			{ event: "first_byte", t: 327318554774556, request: 1 },
			{ event: "response_headers", t: 327318554780793, request: 1, status: 200 },
			{ event: "response_ended", t: 327318554790612, request: 1, bytes: 5545, fixture: "match", s3_checksum: "match" },
			{ event: "sample_ended", t: 327318554790612, sample: 1 },
			{ event: "connection_closed", t: 327318554850258, connection: 1, reason: "done" },
			{ event: "verified", t: 327318554900000, checksum: "0x0000000000000001" },
			{ event: "finished", t: 327318554910000 },
		]
			.map((event) => JSON.stringify(event))
			.join("\n");
		const read = readRequests(events(text));
		expect(read.problems).toEqual([]);
		const ms = (ns: number | undefined): string => ((ns as number) / 1e6).toFixed(2);
		const p = read.succeeded[0]?.phases ?? {};
		expect([p.dns, p.connect, p.tls, p.send, p.first_byte, p.body, p.total].map(ms)).toEqual(["0.21", "1.27", "2.19", "0.01", "28.48", "0.01", "32.17"]);
		expect(p.headers).toBe(6_237);
	});

	test("over a reused connection: only send (from sample_started), first byte, headers, body and total; the connection opened before the sample gives the facts", () => {
		const phases = { send: 52_000, first_byte: 21_800_000, headers: 6_000, body: 17_000 };
		const stream = requestStream({
			connection: "reused",
			requests: Array.from({ length: 5 }, () => ({ phases })),
			requestsPerConnection: 3,
			reusedAddresses: ["16.12.64.242", "3.5.111.20"],
		});
		const read = readRequests(events(stream));
		expect(read.problems).toEqual([]);
		expect(read.succeeded.length).toBe(5);
		for (const request of read.succeeded) expect(request.phases).toEqual({ ...phases, total: 52_000 + 21_800_000 + 6_000 + 17_000 });
		// The warmup and the first two counted requests went over the first connection; S3 closes after 3.
		expect(read.succeeded.map((request) => request.facts.address_block)).toEqual(["16.12.0.0/16", "16.12.0.0/16", "3.5.0.0/16", "3.5.0.0/16", "3.5.0.0/16"]);
	});

	test("a 2xx request whose events are out of their order, or whose sample_ended is not its last clock read, breaks the contract", () => {
		const good = events(requestStream({ connection: "new", requests: [{}] }));
		const swapped = good.map((event) => ({ ...event }));
		const firstByte = swapped.findIndex((event) => event.event === "first_byte" && event.request === 1);
		const headers = swapped.findIndex((event) => event.event === "response_headers" && event.request === 1);
		[swapped[firstByte], swapped[headers]] = [swapped[headers] as (typeof swapped)[number], swapped[firstByte] as (typeof swapped)[number]];
		expect(readRequests(swapped).problems.join()).toContain("sample 1: a request that neither failed (request_failed) nor has a complete response's events in order");
		const late = good.map((event) => (event.event === "sample_ended" && event.sample === 1 ? { ...event, t: event.t + 1 } : event));
		expect(readRequests(late).problems).toEqual(["sample 1: sample_ended is not at response_ended's t"]);
	});

	test("a request one of whose lines was withheld is counted apart, in no time; a withheld certificate line changes nothing", () => {
		const good = events(requestStream({ connection: "new", requests: [{}, {}] }));
		const replace = (name: string, sample: number) =>
			good.map((event) => (event.event === name && (name === "certificate" || event.request === sample) ? { event: "line_withheld", t: event.t, withheld_event: name, withheld_bytes: 900 } : event));
		const headers = readRequests(replace("response_headers", 2));
		expect(headers.problems).toEqual([]);
		expect(headers.succeeded.length).toBe(1);
		expect(headers.failed).toEqual([{ phase: "record", kind: "line_withheld_response_headers" }]);
		const certificate = readRequests(replace("certificate", 0));
		expect(certificate.problems).toEqual([]);
		expect(certificate.failed).toEqual([]);
		expect(certificate.succeeded.length).toBe(2);
	});

	test("the address block is the /16 of an IPv4 address; anything else is kept whole", () => {
		expect(addressBlock("52.219.176.66")).toBe("52.219.0.0/16");
		expect(addressBlock("2600:1f16::1")).toBe("2600:1f16::1");
	});
});

describe("percentiles, and the rule for which a count supports", () => {
	const ramp = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

	test("a percentile is reported only when n × (1000 − q) ≥ 1000", () => {
		expect([500, 900, 950, 990, 999].map(leastCount)).toEqual([2, 10, 20, 100, 1000]);
		expect(supports(99, 990)).toBe(false);
		expect(supports(100, 990)).toBe(true);
		expect(supports(999, 999)).toBe(false);
		expect(supports(1000, 999)).toBe(true);
		const forty = exactStats(ramp(40));
		expect(forty.p95).not.toBeNull();
		expect(forty.p99).toBeNull();
		expect(forty["p99.9"]).toBeNull();
		expect(forty.at_or_above.p99).toBeUndefined();
		const one = exactStats([5]);
		expect([one.count, one.min, one.max, one.p50]).toEqual([1, 5, 5, null]);
	});

	test("200 requests: the 99th percentile is R type 7's, and rests on the 2 requests ranked at or above it", () => {
		const stats = exactStats([...ramp(200)].reverse());
		// h = 199 × 0.99 = 197.01: x[197] + 0.01 × (x[198] − x[197]) = 198.01.
		expect(stats.p99).toBeCloseTo(198.01, 10);
		expect(stats.at_or_above.p99).toBe(2);
		expect(stats.p50).toBe(100.5);
		expect(stats.at_or_above.p50).toBe(100);
		expect(stats["p99.9"]).toBeNull();
		expect(atOrAbove(100, 990)).toBe(1);
		expect(atOrAbove(1000, 999)).toBe(1);
		expect(atOrAbove(101, 990)).toBe(2);
		// The same rule as Method runs v1's percentile for whole percents.
		expect(percentileOfSorted(ramp(11), 950)).toBe(percentile(ramp(11), 95));
	});
});

describe("the histogram", () => {
	test("every time falls in exactly one bin, bins are contiguous, and no bin is wider than 1/64 of its least time", () => {
		let previousEnd = 0;
		for (let bin = 0; bin < 64 * 40; bin++) {
			expect(binLower(bin)).toBe(previousEnd);
			previousEnd = binLower(bin) + binWidth(bin);
			if (bin >= 128) expect(binWidth(bin) * 64).toBeLessThanOrEqual(binLower(bin));
			expect(binOf(binLower(bin))).toBe(bin);
			expect(binOf(binLower(bin) + binWidth(bin) - 1)).toBe(bin);
			expect(Math.abs(binValue(bin) - binLower(bin)) / Math.max(1, binLower(bin))).toBeLessThanOrEqual(TALLY_PRECISION);
		}
		expect(binOf(127)).toBe(127);
		expect(binOf(128)).toBe(128);
		expect(binOf(129)).toBe(128);
		expect(binOf(10_000_000_000)).toBe(binOf(10_000_000_000 + 1));
	});

	test("tallies of different Runs add: the sum is the tally of every time together", () => {
		const next = lcg(7);
		const runs = Array.from({ length: 5 }, () => Array.from({ length: 200 }, () => Math.floor(20_000_000 * (1 + 2 * next() ** 4))));
		const sum = new TallySum();
		for (const values of runs) sum.add(tallyOf(values));
		expect(sum.tally()).toEqual(tallyOf(runs.flat()));
	});

	test("a percentile read from a tally is within 0.78% of the exact one", () => {
		const next = lcg(11);
		for (const n of [2, 10, 37, 200, 1000, 5000]) {
			const values = Array.from({ length: n }, () => Math.floor(150_000 + 60_000_000 * next() ** 6));
			const exact = exactStats(values);
			const read = tallyStats(tallyOf(values));
			expect([read.count, read.min, read.max]).toEqual([exact.count, exact.min, exact.max]);
			expect(read.at_or_above).toEqual(exact.at_or_above);
			for (const name of ["p50", "p90", "p95", "p99", "p99.9"] as const) {
				if (exact[name] === null) {
					expect(read[name]).toBeNull();
					continue;
				}
				expect(Math.abs((read[name] as number) - (exact[name] as number)) / (exact[name] as number)).toBeLessThanOrEqual(TALLY_PRECISION);
			}
		}
	});
});

describe("Method requests v1 over Runs", () => {
	test("a Series of requests: each Run's statistics exactly, pooled across Runs from the tallies, every Run cited", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:35:00Z", stream: { connection: "new", requests: rampRequests(200, 20_000_000, 100_000) } });
		requestRun(made, { startedAt: "2026-11-12T03:35:00Z", stream: { connection: "new", requests: rampRequests(200, 21_000_000, 100_000) } });
		made.run({ startedAt: "2026-11-11T21:30:00Z" }); // memory_read: not a Series of requests
		const file = await derived(made);
		const s = only(file);
		expect(file.method).toEqual({ name: "requests", version: 1 });
		expect(s.series.benchmark).toBe("http_get");
		expect(s.runs.map((run) => run.path)).toEqual(s.points.map((point) => point.path));
		expect(s.runs.every((run) => /^[0-9a-f]{64}$/.test(run.sha256))).toBe(true);
		const [first, second] = s.points;
		expect(first?.counted).toBe(true);
		expect(first?.phases.total?.min).toBe(20_000_000);
		expect(first?.phases.total?.max).toBe(20_000_000 + 199 * 100_000);
		expect(first?.phases.total?.p50).toBe(20_000_000 + 99.5 * 100_000);
		expect(first?.phases.total?.p99).toBeCloseTo(20_000_000 + 197.01 * 100_000, 3);
		expect(first?.phases.dns?.count).toBe(200);
		expect(second?.phases.total?.min).toBe(21_000_000);
		const pooled = s.pool.phases.total;
		expect(pooled?.count).toBe(400);
		expect(pooled?.min).toBe(20_000_000);
		expect(pooled?.max).toBe(21_000_000 + 199 * 100_000);
		const exact = exactStats([...rampRequests(200, 20_000_000, 100_000), ...rampRequests(200, 21_000_000, 100_000)].map((_, i) => (i < 200 ? 20_000_000 + i * 100_000 : 21_000_000 + (i - 200) * 100_000)));
		for (const name of ["p50", "p90", "p95", "p99"] as const) expect(Math.abs((pooled?.[name] as number) / (exact[name] as number) - 1)).toBeLessThanOrEqual(TALLY_PRECISION);
		expect(pooled?.["p99.9"]).toBeNull();
		expect(pooled?.histogram.reduce((sum, [, n]) => sum + n, 0)).toBe(400);
		// The figures as they stood at each Run: the first Run's own pool, then everything.
		expect(first?.through?.runs).toBe(1);
		expect(first?.through?.phases.total).toEqual(tallyStats(tallyOf(Array.from({ length: 200 }, (_, i) => 20_000_000 + i * 100_000))));
		const { histogram: _histogram, ...withoutHistogram } = pooled as NonNullable<typeof pooled>;
		expect(second?.through?.phases.total).toEqual(withoutHistogram);
		expect(second?.group_through).toBeNull();
	});

	test("a reused connection's Series has no name lookup, connect or TLS phase", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:36:00Z", stream: { connection: "reused", requests: Array.from({ length: 30 }, () => ({})), requestsPerConnection: 100 } });
		const s = only(await derived(made));
		expect(Object.keys(s.pool.phases)).toEqual(["send", "first_byte", "headers", "body", "total"]);
		expect(s.pool.phases.first_byte?.min).toBe(DEFAULT_PHASES.first_byte);
	});

	test("a Run that exited 4 counts: its failed requests are counted by phase and kind and in no time, its succeeded requests are in the figures", async () => {
		const made = new HandMade();
		const stream = {
			connection: "new" as const,
			requests: [
				...rampRequests(17),
				{ fail: { phase: "first_byte" as const, error: "timeout" } },
				{ status: 503 },
				{ fail: { phase: "connect" as const, error: "refused" } },
			],
			warmup: { status: 403 },
		};
		requestRun(made, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 4 }, stream });
		const s = only(await derived(made));
		const [point] = s.points;
		expect(point?.counted).toBe(true);
		expect(point?.exit_code).toBe(4);
		expect([point?.counted_requests, point?.succeeded, point?.failed]).toEqual([20, 17, 3]);
		expect(point?.failures).toEqual([
			{ phase: "connect", kind: "refused", count: 1 },
			{ phase: "first_byte", kind: "timeout", count: 1 },
			{ phase: "response", kind: "status_503", count: 1 },
		]);
		expect(point?.warmup_failure).toEqual({ phase: "response", kind: "status_403" });
		expect(point?.phases.total?.count).toBe(17);
		expect(point?.phases.total?.max).toBe(10_000_000 + 16 * 1_000_000);
		expect(s.pool.failed).toBe(3);
		expect(s.pool.failures.map((f) => f.count)).toEqual([1, 1, 1]);
		// Method runs v1 keeps the same Run out: it counts only exit 0.
		const v1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		expect(v1.derivations[0]?.points[0]?.failure).toBe("exit code 4");
	});

	test("a reused connection whose setup failed outside any sample counts the setup apart", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:36:00Z", exit: { code: 4 }, stream: { connection: "reused", requests: [{}, {}, {}], setupFailure: { phase: "tls", error: "reset" } } });
		const [point] = only(await derived(made)).points;
		expect(point?.counted).toBe(true);
		expect(point?.setups_failed).toEqual([{ phase: "tls", kind: "reset", count: 1 }]);
		expect(point?.failed).toBe(0);
	});

	test("a Run cut short, one killed, one whose stream stops, and an exit 0 with a failed request are shown, with why, in no figure", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 4 }, stream: { connection: "new", requests: rampRequests(20), endedEarlyAfter: 12 } });
		requestRun(made, { startedAt: "2026-11-12T21:35:00Z", exit: { signal: 9, timeout_seconds: 300 }, stream: { connection: "new", requests: rampRequests(20), crashAfter: 7 } });
		requestRun(made, { startedAt: "2026-11-13T21:35:00Z", exit: { code: 0 }, stream: { connection: "new", requests: [...rampRequests(19), { fail: { phase: "body", error: "eof" } }] } });
		requestRun(made, { startedAt: "2026-11-14T21:35:00Z", exit: { code: 1 }, stream: { connection: "new", requests: [...rampRequests(19), { mismatch: true }] } });
		requestRun(made, { startedAt: "2026-11-15T21:35:00Z", stream: { connection: "new", requests: rampRequests(20) } });
		requestRun(made, { startedAt: "2026-11-16T21:35:00Z", samples: 19, stream: { connection: "new", requests: rampRequests(20) } });
		const s = only(await derived(made));
		const [short, killed, lying, mismatched, good, extra] = s.points;
		expect(extra?.failure).toBe("expected 19 counted samples, found 20");
		expect(short?.counted).toBe(false);
		expect(short?.failure).toBe("expected 20 counted samples, found 12: the Run was cut short");
		expect(killed?.counted).toBe(false);
		expect(killed?.failure).toContain("killed by signal 9 (the runner's 300 s timeout)");
		expect(killed?.failure).toContain('the last event must be "finished"');
		expect(lying?.failure).toBe("exit code 0, which says every request succeeded, but 1 counted request failed");
		expect(mismatched?.failure).toContain("exit code 1");
		expect(mismatched?.failure).toContain("sample 20: a 200 response whose body did not match");
		expect(good?.counted).toBe(true);
		expect(s.pool.runs).toBe(1);
		expect(s.pool.phases.total?.count).toBe(20);
		for (const point of [short, killed, lying, mismatched]) expect([point?.succeeded, point?.failed, Object.keys(point?.phases ?? {}).length]).toEqual([0, 0, 0]);
		expect(short?.through).toBeNull();
		expect(good?.through?.runs).toBe(1);
	});

	test("the pooled figures are broken down by the server's address block and the cipher, where more than one occurs", async () => {
		const made = new HandMade();
		const near = { address: "52.219.176.66", phases: { connect: 150_000, first_byte: 20_000_000 } };
		const far = { address: "3.5.133.225", phases: { connect: 800_000, first_byte: 24_000_000 } };
		const chacha = { ...far, cipher: "TLS_CHACHA20_POLY1305_SHA256" };
		requestRun(made, { startedAt: "2026-11-11T21:35:00Z", stream: { connection: "new", requests: [...Array(30).fill(near), ...Array(60).fill(far)] } });
		requestRun(made, { startedAt: "2026-11-12T21:35:00Z", stream: { connection: "new", requests: [...Array(10).fill(chacha), ...Array(80).fill(far)] } });
		const s = only(await derived(made));
		expect(s.pool.by.map((b) => b.fact)).toEqual(["address_block", "cipher"]);
		const [blocks, ciphers] = s.pool.by;
		expect(blocks?.values.map((v) => [v.value, v.runs, v.requests])).toEqual([
			["3.5.0.0/16", 2, 150],
			["52.219.0.0/16", 1, 30],
		]);
		expect(blocks?.values[1]?.phases.connect?.max).toBe(150_000);
		expect(blocks?.values[0]?.phases.connect?.min).toBe(800_000);
		expect(blocks?.values[1]?.phases.first_byte?.p50).toBe(20_000_000);
		expect(ciphers?.values.map((v) => [v.value, v.runs, v.requests])).toEqual([
			["TLS_AES_128_GCM_SHA256", 2, 170],
			["TLS_CHACHA20_POLY1305_SHA256", 1, 10],
		]);
		// One value only: no breakdown.
		expect(s.pool.by.some((b) => b.fact === "tls_version")).toBe(false);
	});

	test("groups are runs v1's, with the same letters, and each has its pool and its own figures through each Run", async () => {
		const made = new HandMade();
		["Xeon 8259CL", "Xeon 8375C", "Xeon 8259CL"].forEach((processor, i) =>
			requestRun(made, { startedAt: `2026-11-1${i + 1}T21:35:00Z`, processor, stream: { connection: "new", requests: rampRequests(20, 10_000_000 + i * 1_000_000) } }),
		);
		const s = only(await derived(made));
		const v1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		expect(s.points.map((point) => point.group)).toEqual(v1.derivations[0]?.points.map((point) => point.group) as string[]);
		expect(s.groups.map((group) => [group.id, group.runs.length, group.pool.runs])).toEqual([
			["A", 2, 2],
			["B", 1, 1],
		]);
		expect(s.points[2]?.group_through?.runs).toBe(2);
		expect(s.points[2]?.through?.runs).toBe(3);
		expect(s.points[1]?.group_through?.phases.total?.min).toBe(11_000_000);
	});

	test("a request may fail in each phase, over a new connection or a reused one, and its Run counts", async () => {
		for (const [connection, phases] of [
			["new", ["dns", "connect", "tls", "send", "first_byte", "headers", "body"]],
			["reused", ["send", "first_byte", "headers", "body"]],
		] as const) {
			for (const phase of phases) {
				const made = new HandMade();
				requestRun(made, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 4 }, stream: { connection, requests: [{}, { fail: { phase, error: "timeout" } }, {}] } });
				const [point] = only(await derived(made)).points;
				if (point?.counted !== true) throw new Error(`${connection} ${phase}: ${point?.failure}`);
				expect([point.succeeded, point.failed, point.failures]).toEqual([2, 1, [{ phase, kind: "timeout", count: 1 }]]);
			}
		}
	});

	test("a failed request is held to the same order and identity up to its failure, and a request on a closed connection breaks the contract: such a Run is in no figure", async () => {
		/** A Run whose stream is edited, derived. */
		async function edited(spec: Parameters<typeof requestStream>[0], edit: (events: RunEvent[]) => RunEvent[], exit = { code: 4 }) {
			const made = new HandMade();
			const text = `${edit(events(requestStream(spec))).map((event) => JSON.stringify(event)).join("\n")}\n`;
			made.run({ startedAt: "2026-11-11T21:35:00Z", benchmark: "http_get", binary: "http_get", params: requestRunParams(), samples: spec.requests.length, exit, stdout: text });
			return only(await derived(made)).points[0];
		}
		const failing = { connection: "new" as const, requests: [{}, { fail: { phase: "body" as const, error: "eof" } }] };
		const cases: Array<[string, Parameters<typeof requestStream>[0], (events: RunEvent[]) => RunEvent[], string]> = [
			["a failed sample with first_byte twice", failing, (es) => es.flatMap((e) => (e.event === "first_byte" && e.request === 2 ? [e, e] : [e])), "sample 2: a request that failed in phase body after"],
			[
				"a failed sample with its headers before its first byte",
				failing,
				(es) => {
					const a = es.findIndex((e) => e.event === "first_byte" && e.request === 2);
					const b = es.findIndex((e) => e.event === "response_headers" && e.request === 2);
					const out = [...es];
					[out[a], out[b]] = [out[b] as RunEvent, out[a] as RunEvent];
					return out;
				},
				"sample 2: a request that failed in phase body after",
			],
			["a failure naming another request", failing, (es) => es.map((e) => (e.event === "request_failed" ? { ...e, request: 999 } : e)), "sample 2: request_failed names request 999, not the sample's 2"],
			[
				"a failure in a phase the request had passed",
				failing,
				(es) => es.map((e) => (e.event === "request_failed" ? { ...e, phase: "dns" } : e)),
				"sample 2: a request that failed in phase dns after name_resolved, connection_opened, connection_secured, request_sent, first_byte, response_headers",
			],
			[
				"a request on a kept connection already closed",
				{ connection: "reused", requests: [{}, {}] },
				(es) => es.flatMap((e) => (e.event === "sample_started" && e.sample === 1 ? [{ event: "connection_closed", t: e.t, connection: 0, reason: "end_of_run" }, e] : [e])),
				"sample 1: request_sent names connection 0, which a connection_closed before it closed",
			],
			["every request naming request 0", { connection: "new", requests: [{}, {}] }, (es) => es.map((e) => ("request" in e ? { ...e, request: 0 } : e)), "sample 1: name_resolved names request 0, not the sample's 1"],
		];
		for (const [what, spec, edit, reason] of cases) {
			const point = await edited(spec, edit);
			if (point?.counted !== false) throw new Error(`${what}: counted`);
			expect(point.failure).toContain(reason);
			expect([point.succeeded, point.failed, Object.keys(point.phases).length]).toEqual([0, 0, 0]);
		}
	});

	test("a Run whose counted requests that succeeded went over a new connection and over a reused one is failed, with why, and stops no Method", async () => {
		// Sample 1 opens connection 1 and keeps it; sample 2 sends its request over it: each in its own connection's order.
		const list = events(requestStream({ connection: "new", requests: [{}, {}] }));
		const firstEnd = list.findIndex((e) => e.event === "sample_ended" && e.sample === 1);
		const secondSent = list.findIndex((e) => e.event === "request_sent" && e.request === 2);
		list.splice(firstEnd + 1, secondSent - firstEnd - 1, list.find((e) => e.event === "sample_started" && e.sample === 2) as RunEvent);
		(list.find((e) => e.event === "request_sent" && e.request === 2) as RunEvent).connection = 1;
		const text = `${list.map((e) => JSON.stringify(e)).join("\n")}\n`;
		const reason =
			"its counted requests that succeeded do not all have the same phases (1 with dns, connect, tls, send, first_byte, headers, body, total; 1 with send, first_byte, headers, body, total): " +
			"one over a new connection has dns, connect and tls, one over a reused connection does not, and a Run's figures are of requests that all have the same phases";
		// Each sample alone reads as one request; only the two together cannot be one Run's figures.
		expect(readRequests(events(text)).problems).toEqual([]);
		expect(readRequests(events(text)).succeeded.map((request) => Object.keys(request.phases).length)).toEqual([8, 5]);
		// The record holds the reason and reads back. Before the rule, its record held two successes, did not read back, and the Method stopped.
		const record = reduceRequests(bytes(text));
		expect(record.problems).toEqual([reason]);
		expect([record.succeeded, record.failed, record.phases]).toEqual([0, 0, {}]);
		expect(REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(record))))).not.toBeNull();
		expect(requests.failures({ samples: 2, exit: { code: 0 } } as never, record)).toEqual([reason]);
		// Derived beside a Run that counts: shown failed, with the reason, and in no figure; the other Run's figures are as alone.
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:30:00Z", stream: { connection: "new", requests: [{}, {}] } });
		// The Service its Runs measured, as requestRun gives it: a Run of no Service, or of another, is another Series.
		made.run({ startedAt: "2026-11-11T21:35:00Z", benchmark: "http_get", binary: "http_get", params: requestRunParams(), samples: 2, exit: { code: 0 }, stdout: text, service: S3_FIXTURES });
		const derivation = only(await derived(made));
		const [counted, mixed] = derivation.points;
		expect([counted?.counted, mixed?.counted, mixed?.failure]).toEqual([true, false, reason]);
		const alone = new HandMade();
		requestRun(alone, { startedAt: "2026-11-11T21:30:00Z", stream: { connection: "new", requests: [{}, {}] } });
		expect(derivation.pool).toEqual(only(await derived(alone)).pool);
	});

	test("an exit 0 whose stream holds a failed warmup request or a failed setup of a kept connection contradicts its Run: in no figure; with exit 4 it counts", async () => {
		const warmup = { connection: "new" as const, requests: [{}, {}], warmup: { fail: { phase: "tls" as const, error: "reset" } } };
		const setup = { connection: "reused" as const, requests: [{}, {}], setupFailure: { phase: "tls", error: "reset" } };
		for (const [stream, words] of [
			[warmup, "exit code 0, which says every request succeeded, but the warmup request failed (tls reset)"],
			[setup, "exit code 0, which says every request succeeded, but 1 setup of a kept connection failed"],
		] as const) {
			const zero = new HandMade();
			requestRun(zero, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 0 }, stream });
			const [failed] = only(await derived(zero)).points;
			expect(failed?.counted).toBe(false);
			expect(failed?.failure).toBe(words);
			const four = new HandMade();
			requestRun(four, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 4 }, stream });
			expect(only(await derived(four)).points[0]?.counted).toBe(true);
		}
	});

	test("a Run with a timestamp past 2^53 − 1 ns is in no figure: the parser rounded it", async () => {
		const small = events(requestStream({ connection: "new", requests: [{ phases: { dns: 1, connect: 1, tls: 1, send: 1, first_byte: 1, headers: 1, body: 1 } }] }));
		const text = `${small.map((e) => JSON.stringify({ ...e, t: "T" }).replace('"t":"T"', `"t":${String(BigInt(e.t) + (1n << 54n))}`)).join("\n")}\n`;
		const record = reduceRequests(bytes(text));
		expect(record.problems[0]).toMatch(/^line 1: t is \d+ ns, past 2\^53 − 1 \(about 104 days on the clock\), which a JavaScript number does not hold exactly/);
		expect(record.phases).toEqual({});
		const made = new HandMade();
		made.run({ startedAt: "2026-11-11T21:35:00Z", benchmark: "http_get", binary: "http_get", params: requestRunParams(), samples: 1, stdout: text });
		const [point] = only(await derived(made)).points;
		expect(point?.counted).toBe(false);
		expect(point?.failure).toContain("past 2^53 − 1");
	});

	test("a Series is the Method's from its streams alone: a broken stream beside request Runs is shown failed; alone it is not a Series of requests", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-11-11T21:35:00Z", stream: { connection: "new", requests: rampRequests(5) } });
		made.run({ startedAt: "2026-11-12T21:35:00Z", benchmark: "http_get", binary: "http_get", params: requestRunParams(), samples: 5, stdout: "not json\n", service: S3_FIXTURES });
		made.run({ startedAt: "2026-11-12T21:36:00Z", benchmark: "http_get", binary: "http_get", params: { ...requestRunParams(), object_bytes: 7 }, samples: 5, stdout: "not json\n", service: S3_FIXTURES });
		// A benchmark of another name whose samples are requests is one too: no list of names.
		requestRun(made, { startedAt: "2026-11-11T21:37:00Z", benchmark: "https_get_elsewhere", stream: { connection: "new", requests: rampRequests(5) } });
		const file = await derived(made);
		expect(file.derivations.map((d) => [d.series.benchmark, d.points.length])).toEqual([
			["http_get", 2],
			["https_get_elsewhere", 1],
		]);
		expect(file.derivations[0]?.points[1]?.failure).toBe("stdout line 1 is not an event: not JSON; no events");
	});

	test("the same Runs give the same bytes, whatever order the files come in", async () => {
		const made = new HandMade();
		for (let i = 0; i < 6; i++) requestRun(made, { startedAt: `2026-11-1${i}T21:35:00Z`, stream: { connection: i % 2 === 0 ? "new" : "reused", requests: rampRequests(25, 10_000_000 + i * 10_000) } });
		const first = requests.serialize(await derived(made));
		const shuffled: RunFile[] = [...made.files].reverse();
		expect(requests.serialize(requests.derive(shuffled, await requests.gather(shuffled, made.fetch)))).toBe(first);
		expect(first.endsWith("}\n")).toBe(true);
		expect(JSON.parse(first)).toEqual(JSON.parse(JSON.stringify(await derived(made))));
	});
});

describe("the reduced record of a Run, kept between runs", () => {
	async function made(): Promise<HandMade> {
		const m = new HandMade();
		requestRun(m, { startedAt: "2026-11-11T21:35:00Z", exit: { code: 4 }, stream: { connection: "new", requests: [...rampRequests(30), { status: 500 }], warmup: { fail: { phase: "dns", error: "timeout" } } } });
		requestRun(m, { startedAt: "2026-11-11T21:36:00Z", stream: { connection: "reused", requests: rampRequests(30), requestsPerConnection: 7, reusedAddresses: ["16.12.64.242", "3.5.111.20"] } });
		requestRun(m, { startedAt: "2026-11-12T21:35:00Z", exit: { code: 4 }, stream: { connection: "new", requests: rampRequests(30), endedEarlyAfter: 4 } });
		m.run({ startedAt: "2026-11-11T21:30:00Z" });
		m.run({ startedAt: "2026-11-11T21:31:00Z", samplesNs: [1, 2, 3], crashAfter: 1, exit: { signal: 9 } });
		return m;
	}

	test("no stream a Run counts by makes a record that does not read back, however its events are dropped, doubled, moved, renumbered or spliced", () => {
		// A record that does not read back stops the whole Method (records.ts), so a Run must be failed, with why, instead.
		const random = lcg(76);
		const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
		const specs: Array<Parameters<typeof requestStream>[0]> = [];
		for (const connection of ["new", "reused"] as const) {
			specs.push({ connection, requests: [{}, {}, {}] }, { connection, requests: [{}, { status: 503 }, {}] }, { connection, requests: [{}, {}], warmup: { fail: { phase: "first_byte", error: "timeout" } } });
			for (const phase of ["dns", "connect", "tls", "send", "first_byte", "headers", "body"] as const) specs.push({ connection, requests: [{}, { fail: { phase, error: "reset" } }, {}] });
		}
		specs.push({ connection: "reused", requests: [{}, {}, {}, {}], requestsPerConnection: 2 }, { connection: "reused", requests: [{}, {}], setupFailure: { phase: "tls", error: "reset" } });
		const bases = specs.map((spec) => events(requestStream(spec)));
		let counted = 0;
		for (let k = 0; k < 3000; k++) {
			const list: RunEvent[] = pick(bases).map((e) => ({ ...e }));
			for (let m = 1 + Math.floor(random() * 3); m > 0; m--) {
				const i = Math.floor(random() * list.length);
				const e = list[i] as RunEvent;
				const kind = pick(["drop", "double", "move", "connection", "t", "status", "request", "splice", "closed", "withheld"] as const);
				if (kind === "drop") list.splice(i, 1);
				else if (kind === "double") list.splice(i, 0, { ...e });
				else if (kind === "move") list.splice(Math.min(list.length - 1, i + 1), 0, ...list.splice(i, 1));
				else if (kind === "connection" && "connection" in e) e.connection = pick([0, 1, 2, 99, "1", null]);
				else if (kind === "t") e.t = Math.max(0, e.t + pick([-1, 1, -1000, 1000]));
				else if (kind === "status" && e.event === "response_headers") e.status = pick([200, 301, 404, 500, 200.5, "200"]);
				else if (kind === "request" && "request" in e) e.request = pick([0, 1, 2, "1"]);
				else if (kind === "closed") list.splice(i, 0, { event: "connection_closed", t: e.t, connection: pick([0, 1, 2]), reason: "done", requests: 1 });
				else if (kind === "withheld") list.splice(i, 0, { event: "line_withheld", t: e.t, withheld_event: pick(["first_byte", "certificate"]) });
				else if (kind === "splice") {
					// The next request reuses the connection of the one before: its own connection's events are dropped.
					const end = list.findIndex((x, j) => j >= i && x.event === "sample_ended");
					const start = list.findIndex((x, j) => j > end && x.event === "sample_started");
					const sent = list.findIndex((x, j) => j > start && x.event === "request_sent");
					const before = list.slice(0, Math.max(end, 0)).findLast((x) => x.event === "request_sent");
					if (end >= 0 && start > end && sent > start && before !== undefined) {
						(list[sent] as RunEvent).connection = before.connection;
						list.splice(end + 1, sent - end - 1, list[start] as RunEvent);
					}
				}
			}
			const record = reduceRequests(bytes(`${list.map((e) => JSON.stringify(e)).join("\n")}\n`));
			for (const code of [0, 4]) {
				if (requests.failures({ samples: Math.max(record.counted ?? 1, 1), exit: { code } } as never, record).length > 0) continue;
				counted++;
				expect(REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(record))))).not.toBeNull();
			}
		}
		// Enough of them count for the search to mean something.
		expect(counted).toBeGreaterThan(1000);
	});

	test("no stream makes either Method's reducer throw, whatever value a field holds: each Run is counted or failed with why, and its record reads back", () => {
		// The events schema closes the six universal events and leaves a benchmark's own open, so a field may be absent, null,
		// of any type, or a name an object lookup could take for its own. On main, three such streams stopped a Method: an
		// observed event without its values (both Methods), request_sent.signing null, and a request_failed in phase constructor.
		const ABSENT = Symbol("absent");
		const values: unknown[] = [ABSENT, null, true, 0, -1, 0.5, 2 ** 53, "", "x", "1", "constructor", "__proto__", "toString", [], {}, { algorithm: null }];
		const extra = ["request", "connection", "signing", "status", "fixture", "s3_checksum", "withheld_event", "address", "tls", "cipher", "group", "phase", "error", "method", "target", "values", "sample", "warmup", "repetitions"];
		const names = ["constructor", "__proto__", "observed", "sample_started", "sample_ended", "request_failed", "response_ended", "request_sent", "line_withheld", "certificate", "connection_failed", "connection_closed"];
		const plain: RunEvent[] = [
			{ event: "started", t: 1000, schema: "ledgermath.events/1", wall_utc: "2026-11-11T21:35:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20 },
			{ event: "observed", t: 2000, values: { bytes_per_repetition: 4096 } },
			{ event: "sample_started", t: 3000, sample: 0, warmup: false, repetitions: 10 },
			{ event: "sample_ended", t: 9000, sample: 0 },
			{ event: "verified", t: 10000, checksum: "0x0000000000000001" },
			{ event: "finished", t: 11000 },
		];
		const bases = [
			plain,
			events(requestStream({ connection: "new", requests: [{}, { fail: { phase: "send", error: "reset" } }] })),
			events(requestStream({ connection: "reused", requests: [{}, { fail: { phase: "first_byte", error: "timeout" } }], setupFailure: { phase: "tls", error: "reset" } })),
		];
		const validate = schemaValidators().event;
		const tally = { tried: 0, accepted: 0, counted: 0 };
		const judge = (list: RunEvent[], how: string): void => {
			tally.tried++;
			if (list.every((event) => validate(event))) tally.accepted++;
			const text = bytes(`${list.map((event) => JSON.stringify(event)).join("\n")}\n`);
			const seriesRecord = RUNS_RECORD.reduce(text);
			expect([how, RUNS_RECORD.fromJson(JSON.parse(JSON.stringify(RUNS_RECORD.toJson(seriesRecord)))) === null]).toEqual([how, false]);
			outcome({ exit: { code: 0 }, samples: Math.max(seriesRecord.counted ?? 1, 1) } as never, seriesRecord);
			const record = reduceRequests(text);
			expect([how, REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(record)))) === null]).toEqual([how, false]);
			for (const code of [0, 4]) if (requests.failures({ samples: Math.max(record.counted ?? 1, 1), exit: { code } } as never, record).length === 0) tally.counted++;
		};
		for (const [b, base] of bases.entries()) {
			for (let i = 0; i < base.length; i++) {
				for (const field of new Set([...Object.keys(base[i] as RunEvent), ...extra])) {
					for (const value of field === "event" ? names : values) {
						const list = base.map((event) => ({ ...event }));
						const event = list[i] as Record<string, unknown>;
						if (value === ABSENT) delete event[field];
						else event[field] = structuredClone(value);
						judge(list, `stream ${b}, event ${i}: ${field} = ${value === ABSENT ? "absent" : JSON.stringify(value)}`);
					}
				}
			}
		}
		// Enough of them are what the events schema accepts, and count, for the search to mean something.
		expect(tally.accepted).toBeGreaterThan(tally.tried / 3);
		expect(tally.counted).toBeGreaterThan(1000);
	});

	test("a stream with a million order problems, each line of it one the events schema accepts, is a failed Run whose point shows a bounded few of its reasons", async () => {
		// Each "finished" after the first is one problem. Passing them all to one call as arguments threw on main
		// (more arguments than a call takes), and joining them all would write megabytes into a month file and its
		// Series file, past their ceilings, so that one Run stopped every publish.
		const head = [
			{ event: "started", t: 0, schema: "ledgermath.events/1", wall_utc: "2026-11-11T21:35:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20 },
			{ event: "sample_started", t: 1, sample: 0, warmup: false, repetitions: 1 },
			{ event: "sample_ended", t: 2, sample: 0 },
			{ event: "verified", t: 3, checksum: "0x0000000000000001" },
		];
		const lines = 1_000_000;
		const stdout = `${head.map((event) => JSON.stringify(event)).join("\n")}\n${'{"event":"finished","t":4}\n'.repeat(lines)}`;
		expect(events(stdout).every((event) => schemaValidators().event(event))).toBe(true);
		const seriesRecord = RUNS_RECORD.reduce(bytes(stdout));
		expect(seriesRecord.problems.length).toBe(lines - 1);
		expect(RUNS_RECORD.fromJson(JSON.parse(JSON.stringify(RUNS_RECORD.toJson(seriesRecord))))).not.toBeNull();
		const record = reduceRequests(bytes(stdout));
		expect(REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(record))))).not.toBeNull();
		expect(requests.failures({ samples: 1, exit: { code: 0 } } as never, record).length).toBe(lines - 1);
		// Derived, the Run is failed, and its point shows the first reasons and how many more.
		const made = new HandMade();
		made.run({ startedAt: "2026-11-11T21:35:00Z", samples: 1, stdout });
		const [point] = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch)).derivations[0]?.points ?? [];
		expect(point?.counted).toBe(false);
		expect(point?.failure).toStartWith(`line ${head.length + 2}: "finished" appears more than once`);
		expect(point?.failure).toEndWith(`; and ${lines - 1 - SHOWN_REASONS} more reasons, not shown`);
		expect((point?.failure ?? "").split("; ").length).toBe(SHOWN_REASONS + 1);
		// The bound: at most SHOWN_REASONS reasons of REASON_CHARACTERS characters, whatever a reason quotes.
		const long = failureText(Array.from({ length: 50 }, (_, i) => `${i}: ${"é".repeat(5_000_000)}`));
		expect(long.length).toBeLessThan(SHOWN_REASONS * (REASON_CHARACTERS + 100) + 100);
		expect(long).toContain(`… (the first ${REASON_CHARACTERS} of its 5000003 characters)`);
		expect(failureText(["a", "b"])).toBe("a; b");
	});

	test("both Methods give the same bytes with no records, while making them, and from them alone, fetching no stream", async () => {
		const m = await made();
		const stdouts = new Set(m.files.map((file) => (file.record as { stdout: string }).stdout));
		const without = {
			requests: requests.serialize(requests.derive(m.files, await requests.gather(m.files, m.fetch))),
			series: runsMethod.serialize(runsMethod.derive(m.files, await runsMethod.gather(m.files, m.fetch))),
		};
		const store = memoryRecords();
		const making = {
			requests: requests.serialize(requests.derive(m.files, await requests.gather(m.files, m.fetch, { records: store }))),
			series: runsMethod.serialize(runsMethod.derive(m.files, await runsMethod.gather(m.files, m.fetch, { records: store }))),
		};
		expect(store.texts.size).toBe(2 * stdouts.size);
		const noStream = async (hash: string): Promise<Uint8Array | null> => {
			if (stdouts.has(hash)) throw new Error(`fetched stream ${hash}`);
			return m.fetch(hash);
		};
		const requestsGathered = await requests.gather(m.files, noStream, { records: store });
		const seriesGathered = await runsMethod.gather(m.files, noStream, { records: store });
		expect(requestsGathered.counts).toEqual({ fetched: 0, kept: stdouts.size });
		expect(seriesGathered.counts).toEqual({ fetched: 0, kept: stdouts.size });
		const kept = { requests: requests.serialize(requests.derive(m.files, requestsGathered)), series: runsMethod.serialize(runsMethod.derive(m.files, seriesGathered)) };
		expect(making).toEqual(without);
		expect(kept).toEqual(without);
	});

	test("a record is keyed by the stdout blob's hash, its Method and version, and the digest of the code that made it", async () => {
		const m = await made();
		const store = memoryRecords();
		await requests.gather(m.files, m.fetch, { records: store });
		await runsMethod.gather(m.files, m.fetch, { records: store });
		expect(REQUESTS_RECORD_KEY).toMatch(/^requests-v1-[0-9a-f]{16}$/);
		expect(RUNS_RECORD_KEY).toMatch(/^runs-v1-[0-9a-f]{16}$/);
		expect(REQUESTS_RECORD_KEY.slice(-16)).toBe(codeDigest([join(ROOT, "methods/requests/v1/record.ts")], SCHEMA_FILES).digest.slice(0, 16));
		for (const key of store.texts.keys()) expect(key.startsWith(`${REQUESTS_RECORD_KEY}/sha256:`) || key.startsWith(`${RUNS_RECORD_KEY}/sha256:`)).toBe(true);
	});

	test("the code digest covers every file the reduction runs, and changes with any one of them", () => {
		expect(codeDigest([join(ROOT, "methods/requests/v1/record.ts")], SCHEMA_FILES).files).toEqual([
			"methods/records.ts",
			"methods/requests/v1/numbers.ts",
			"methods/requests/v1/record.ts",
			"methods/requests/v1/requests.ts",
			"methods/run.ts",
			"methods/runs/v1/facts.ts",
			"methods/runs/v1/numbers.ts",
			"methods/runs/v1/stream.ts",
			"schemas/events.schema.json",
			"schemas/run.schema.json",
		]);
		expect(codeDigest([join(ROOT, "methods/runs/v1/record.ts")], SCHEMA_FILES).files).toEqual([
			"methods/records.ts",
			"methods/run.ts",
			"methods/runs/v1/facts.ts",
			"methods/runs/v1/numbers.ts",
			"methods/runs/v1/record.ts",
			"methods/runs/v1/stream.ts",
			"schemas/events.schema.json",
			"schemas/run.schema.json",
		]);
		// A copy of the tree, changed one file at a time.
		const copy = mkdtempSync(join(tmpdir(), "code-digest-"));
		try {
			cpSync(join(ROOT, "methods"), join(copy, "methods"), { recursive: true });
			cpSync(join(ROOT, "schemas"), join(copy, "schemas"), { recursive: true });
			const digest = (): string => codeDigest([join(copy, "methods/requests/v1/record.ts")], SCHEMA_FILES, copy).digest;
			const before = digest();
			expect(before).toBe(codeDigest([join(ROOT, "methods/requests/v1/record.ts")], SCHEMA_FILES).digest);
			const touch = (path: string): void => appendFileSync(join(copy, path), "\n");
			let last = before;
			for (const path of ["methods/run.ts", "methods/runs/v1/stream.ts", "methods/requests/v1/requests.ts", "methods/records.ts"]) {
				touch(path);
				const now = digest();
				expect(now).not.toBe(last);
				last = now;
			}
			// A schema by what it accepts: a new member of the event schema changes it.
			const events = join(copy, "schemas/events.schema.json");
			const schema = JSON.parse(readFileSync(events, "utf8")) as { properties: Record<string, unknown> };
			writeFileSync(events, `${JSON.stringify({ ...schema, properties: { ...schema.properties, added: { type: "string" } } }, null, 2)}\n`);
			expect(digest()).not.toBe(last);
			last = digest();
			// What the reduction does not run leaves it as it was: the Derivations' shape, the derive step, and a schema reflowed.
			// LedgerMath's Series (methods/series.ts) is read by the derive step, never by a reduction: changing it reads no stream again.
			for (const path of ["methods/requests/v1/output.ts", "methods/requests/v1/index.ts", "methods/runs/v1/index.ts", "methods/series.ts", "schemas/run.schema.json"]) {
				touch(path);
				expect(digest()).toBe(last);
			}
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	test("a schema's words leave the key as it was; what the schema accepts changes it", () => {
		const copy = mkdtempSync(join(tmpdir(), "code-digest-words-"));
		try {
			cpSync(join(ROOT, "methods"), join(copy, "methods"), { recursive: true });
			cpSync(join(ROOT, "schemas"), join(copy, "schemas"), { recursive: true });
			const digest = (): string => codeDigest([join(copy, "methods/runs/v1/record.ts")], SCHEMA_FILES, copy).digest;
			type Json = Record<string, unknown>;
			const edit = (path: string, change: (schema: Json) => Json): void => {
				const file = join(copy, path);
				writeFileSync(file, `${JSON.stringify(change(JSON.parse(readFileSync(file, "utf8")) as Json), null, 2)}\n`);
			};
			/** Every string-valued title and description, at any depth, reworded. */
			const reword = (value: unknown): unknown => {
				if (Array.isArray(value)) return value.map(reword);
				if (typeof value !== "object" || value === null) return value;
				return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, (key === "title" || key === "description") && typeof item === "string" ? `${item} Reworded.` : reword(item)]));
			};
			const before = digest();
			for (const path of SCHEMA_FILES) {
				// Every word reworded, and the file reflowed: one line, then four spaces.
				edit(path, (schema) => reword(schema) as Json);
				writeFileSync(join(copy, path), JSON.stringify(JSON.parse(readFileSync(join(copy, path), "utf8"))));
				expect(digest()).toBe(before);
				edit(path, (schema) => schema);
				writeFileSync(join(copy, path), JSON.stringify(JSON.parse(readFileSync(join(copy, path), "utf8")), null, 4));
				expect(digest()).toBe(before);
			}
			// The words removed altogether are no change either.
			edit("schemas/events.schema.json", (schema) => withoutAnnotations(schema) as Json);
			expect(digest()).toBe(before);

			// What a schema accepts: each change below gives another digest, and undoing it gives the first back.
			const run = JSON.parse(readFileSync(join(copy, "schemas/run.schema.json"), "utf8")) as Json & { properties: Record<string, Json>; required: string[] };
			const changes: Array<[string, (schema: typeof run) => Json]> = [
				["a type", (s) => ({ ...s, properties: { ...s.properties, id: { ...s.properties.id, type: "integer" } } })],
				["a required list", (s) => ({ ...s, required: s.required.slice(1) })],
				["a pattern", (s) => ({ ...s, properties: { ...s.properties, id: { ...s.properties.id, pattern: "^x$" } } })],
				["a member added", (s) => ({ ...s, properties: { ...s.properties, added: { type: "string" } } })],
				["the members in another order, which is the order a validator reports what is missing in", (s) => ({ ...s, properties: Object.fromEntries(Object.entries(s.properties).reverse()) })],
			];
			for (const [what, change] of changes) {
				edit("schemas/run.schema.json", () => change(run));
				expect({ what, same: digest() === before }).toEqual({ what, same: false });
				edit("schemas/run.schema.json", () => run);
				expect(digest()).toBe(before);
			}
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	test("a schema holding a number too large for a double is refused, plainly: it would be digested as null, the same as a schema that says null there", () => {
		const copy = mkdtempSync(join(tmpdir(), "code-digest-infinite-"));
		try {
			cpSync(join(ROOT, "methods"), join(copy, "methods"), { recursive: true });
			cpSync(join(ROOT, "schemas"), join(copy, "schemas"), { recursive: true });
			const digest = (): string => codeDigest([join(copy, "methods/runs/v1/record.ts")], SCHEMA_FILES, copy).digest;
			const file = join(copy, "schemas/run.schema.json");
			const original = readFileSync(file, "utf8");
			const withEnum = (literal: string): string => original.replace(/^\{/, `{\n  "$comment": "x",\n  "properties_test": { "enum": [${literal}] },`);
			// Written as text: 1e400 has no JSON.stringify form, and JSON.parse reads it as Infinity.
			writeFileSync(file, withEnum("null"));
			const sayingNull = digest();
			for (const literal of ["1e400", "-1e400"]) {
				writeFileSync(file, withEnum(literal));
				expect(() => digest()).toThrow(
					`schemas/run.schema.json: the number at /properties_test/enum/0 is too large for a double (it reads as ${literal.startsWith("-") ? "-" : ""}Infinity) and would be digested as null`,
				);
			}
			// The two would have shared a digest without the refusal: the stripped schema of each, as JSON.
			expect(JSON.stringify(withoutAnnotations(JSON.parse(withEnum("1e400"))))).toBe(JSON.stringify(withoutAnnotations(JSON.parse(withEnum("null")))));
			// A large number a double holds is a number like any other.
			writeFileSync(file, withEnum("1e300"));
			expect(digest()).not.toBe(sayingNull);
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	test("a schema's words are its string-valued titles and descriptions where a schema holds them, never a member so named, nor a value", () => {
		const schema = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			title: "A thing",
			description: "What it is.",
			type: "object",
			required: ["title", "description"],
			properties: {
				// Members named title and description: names, kept with their schemas, whose own words go.
				title: { description: "Its title.", type: "string" },
				description: { title: "Words", description: "AWS's words for it.", type: "string", minLength: 1 },
				kind: { description: "A kind.", const: { description: "a value, not words" }, enum: [{ title: "a value too" }], default: { title: "and this" }, examples: [{ description: "and this" }] },
				list: { description: "A list.", type: "array", items: { description: "One.", type: "string" }, prefixItems: [{ title: "First", type: "string" }] },
				choice: { description: "One of two.", anyOf: [{ description: "A string.", type: "string" }, { type: "null", title: "None" }] },
			},
			patternProperties: { "^x_": { description: "Other members.", type: "string" } },
			additionalProperties: { description: "Any other.", not: { description: "Never this.", type: "null" } },
			if: { description: "When.", properties: { kind: { const: "a" } } },
			then: { description: "Then.", required: ["list"] },
			$defs: { description: { description: "A definition named description.", type: "string" }, title: { title: "Named title", type: "number" } },
			// Not a string: not words, kept as it is.
			$comment: "kept: not title or description",
		};
		expect(withoutAnnotations(schema)).toEqual({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			required: ["title", "description"],
			properties: {
				title: { type: "string" },
				description: { type: "string", minLength: 1 },
				kind: { const: { description: "a value, not words" }, enum: [{ title: "a value too" }], default: { title: "and this" }, examples: [{ description: "and this" }] },
				list: { type: "array", items: { type: "string" }, prefixItems: [{ type: "string" }] },
				choice: { anyOf: [{ type: "string" }, { type: "null" }] },
			},
			patternProperties: { "^x_": { type: "string" } },
			additionalProperties: { not: { type: "null" } },
			if: { properties: { kind: { const: "a" } } },
			then: { required: ["list"] },
			$defs: { description: { type: "string" }, title: { type: "number" } },
			$comment: "kept: not title or description",
		});
		// Booleans and anything that is not an object are schemas or values with no words.
		expect(withoutAnnotations(true)).toBe(true);
		expect(withoutAnnotations({ properties: { a: false } })).toEqual({ properties: { a: false } });
		// The order of what remains is the schema's.
		expect(Object.keys(withoutAnnotations({ b: 1, description: "x", a: 2 }) as object)).toEqual(["b", "a"]);
	});

	test("a record made by other code is never read: its key is another, and the stream is read again", async () => {
		const m = new HandMade();
		requestRun(m, { startedAt: "2026-11-11T21:35:00Z", stream: { connection: "new", requests: rampRequests(20) } });
		const store = memoryRecords();
		const stdout = (m.files[0]?.record as { stdout: string }).stdout;
		// As older code would have kept it: one request failed where this code reads none.
		const fresh = REQUESTS_RECORD.toJson(reduceRequests((await m.fetch(stdout)) as Uint8Array)) as RequestsRecord;
		const older = { ...fresh, succeeded: 19, failed: 1, failures: [{ phase: "record", kind: "line_withheld", count: 1 }] };
		await store.put("requests-v1-0123456789abcdef", stdout, older);
		const gathered = await requests.gather(m.files, m.fetch, { records: store });
		expect(gathered.counts).toEqual({ fetched: 1, kept: 0 });
		expect(requests.derive(m.files, gathered).derivations[0]?.points[0]?.succeeded).toBe(20);
	});

	test("a damaged record, or one of another blob or reducer, is ignored and the stream read again", async () => {
		const m = await made();
		const store = memoryRecords();
		const expected = requests.serialize(requests.derive(m.files, await requests.gather(m.files, m.fetch, { records: store })));
		const keys = [...store.texts.keys()].filter((key) => key.startsWith("requests-"));
		const [a, b, c] = keys as [string, string, string];
		store.texts.set(a, JSON.stringify({ ...JSON.parse(store.texts.get(a) as string), record: { holds_requests: "yes" } }));
		store.texts.set(b, store.texts.get(c) as string); // another blob's record under this blob's key
		const gathered = await requests.gather(m.files, m.fetch, { records: store });
		expect(gathered.counts.fetched).toBe(2);
		expect(requests.serialize(requests.derive(m.files, gathered))).toBe(expected);
	});

	test("a kept record edited to another figure is never used, by its digest, and by its own checks when the digest is made again", async () => {
		const m = new HandMade();
		requestRun(m, { startedAt: "2026-11-11T21:35:00Z", stream: { connection: "new", requests: rampRequests(200, 20_000_000, 77_777) } });
		const expected = requests.serialize(requests.derive(m.files, await requests.gather(m.files, m.fetch)));
		const edits: Record<string, (record: RequestsRecord) => void> = {
			"a 99th percentile of 1 ns": (record) => {
				(record.phases.total as RunPhase).stats.p99 = 1;
			},
			"a histogram replaced": (record) => {
				const total = record.phases.total as RunPhase;
				total.tally = { count: record.succeeded, min: 1, max: 1, bins: [[1, record.succeeded]] };
			},
			"a percentile the support rule asks for deleted": (record) => {
				delete (record.phases.total as { stats: Partial<RunPhase["stats"]> }).stats.p99;
			},
			"a count that is not the histogram's": (record) => {
				(record.phases.first_byte as RunPhase).tally.count += 1;
			},
			"a percentile outside the bins it lies between": (record) => {
				const stats = (record.phases.total as RunPhase).stats;
				stats.p90 = (stats.p90 as number) + 2_000_000;
			},
		};
		for (const [what, edit] of Object.entries(edits)) {
			for (const resealed of [false, true]) {
				const store = memoryRecords();
				await requests.gather(m.files, m.fetch, { records: store });
				const key = [...store.texts.keys()].find((k) => k.startsWith("requests-")) as string;
				const envelope = JSON.parse(store.texts.get(key) as string) as { digest: string; record: RequestsRecord };
				edit(envelope.record);
				if (resealed) envelope.digest = recordDigest(envelope.record);
				store.texts.set(key, JSON.stringify(envelope));
				const gathered = await requests.gather(m.files, m.fetch, { records: store });
				if (gathered.counts.fetched !== 1) throw new Error(`${what}${resealed ? ", digest made again" : ""}: the edited record was used`);
				expect(requests.serialize(requests.derive(m.files, gathered))).toBe(expected);
			}
		}
		// An unedited record whose digest was made again is used as it is.
		const store = memoryRecords();
		await requests.gather(m.files, m.fetch, { records: store });
		expect((await requests.gather(m.files, m.fetch, { records: store })).counts).toEqual({ fetched: 0, kept: 1 });
	});

	test("a kept runs v1 record that does not hold together is never used", async () => {
		const m = new HandMade();
		m.run({ startedAt: "2026-11-11T21:30:00Z", samplesNs: [5, 6, 7, 8] });
		const expected = runsMethod.serialize(runsMethod.derive(m.files, await runsMethod.gather(m.files, m.fetch)));
		for (const edit of [(r: { samples: number[][] }) => r.samples.pop(), (r: { samples: number[][] }) => ((r.samples[0] as number[])[1] = -5)]) {
			const store = memoryRecords();
			await runsMethod.gather(m.files, m.fetch, { records: store });
			const key = [...store.texts.keys()][0] as string;
			const envelope = JSON.parse(store.texts.get(key) as string) as { digest: string; record: { samples: number[][] } };
			edit(envelope.record);
			envelope.digest = recordDigest(envelope.record);
			store.texts.set(key, JSON.stringify(envelope));
			const gathered = await runsMethod.gather(m.files, m.fetch, { records: store });
			expect(gathered.counts.fetched).toBe(1);
			expect(runsMethod.serialize(runsMethod.derive(m.files, gathered))).toBe(expected);
		}
	});

	test("a record holds no time of any single request: its size grows with the bins, not the requests", () => {
		const few = reduceRequests(bytes(requestStream({ connection: "new", requests: rampRequests(200, 20_000_000, 1_000) })));
		const many = reduceRequests(bytes(requestStream({ connection: "new", requests: Array.from({ length: 2000 }, (_, i) => ({ phases: { first_byte: 20_000_000 + (i % 200) * 1_000 } })) })));
		const size = (record: unknown): number => JSON.stringify(REQUESTS_RECORD.toJson(record as never)).length;
		expect(many.succeeded).toBe(2000);
		expect(size(many)).toBeLessThan(size(few) * 1.2);
	});
});

describe("bounding high-cardinality request facts (MAX_FACT_VALUES)", () => {
	const agedTarget = (runIndex: number, reqIndex: number): string =>
		`/http_get/v1/aged/4096/2026-12-02/us-east-2-new-r${runIndex}/${String(reqIndex + 1).padStart(4, "0")}`;

	test("single Run with > 64 distinct targets caps target in record and pool without changing latency percentiles", async () => {
		const n = 100;
		const fixedPhases = (i: number) => ({ first_byte: 20_000_000 + i * 100_000 });
		const uniqueReqs = Array.from({ length: n }, (_, i) => ({
			phases: fixedPhases(i),
			target: agedTarget(0, i),
			address: i % 2 === 0 ? "3.5.133.225" : "52.219.176.66",
		}));
		const singleTargetReqs = Array.from({ length: n }, (_, i) => ({
			phases: fixedPhases(i),
			address: i % 2 === 0 ? "3.5.133.225" : "52.219.176.66",
		}));

		const record = reduceRequests(bytes(requestStream({ connection: "new", requests: uniqueReqs })));
		expect(record.succeeded).toBe(n);
		expect(record.by_capped).toEqual(["target"]);
		expect("target" in record.by).toBe(false);
		expect(record.by.address_block?.map((v) => [v.value, v.requests])).toEqual([
			["3.5.0.0/16", 50],
			["52.219.0.0/16", 50],
		]);
		// Round-trips cleanly through toJson / fromJson.
		const roundTripped = REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(record))));
		expect(roundTripped).toEqual(record);

		const madeCapped = new HandMade();
		requestRun(madeCapped, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: uniqueReqs } });
		const capped = only(await derived(madeCapped));

		const madeWarm = new HandMade();
		requestRun(madeWarm, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: singleTargetReqs } });
		const warm = only(await derived(madeWarm));

		// Latency percentiles, counts, and histograms are 100% identical.
		expect(capped.pool.phases).toEqual(warm.pool.phases);
		expect(capped.points[0]?.phases).toEqual(warm.points[0]?.phases);

		// pool.by omits target, while low-cardinality address_block is preserved verbatim.
		expect(capped.pool.by.map((b) => b.fact)).toEqual(["address_block"]);
		expect(capped.pool.by).toEqual(warm.pool.by);

		// pool.facts reports the capped placeholder with capped: true and exact total succeeded requests, preserving sum(requests) === pool.requests.
		const targetFact = capped.pool.facts.find((f) => f.fact === "target");
		expect(targetFact).toEqual({ fact: "target", capped: true, values: [{ value: CAPPED_FACT_VALUE, requests: n }] });
		expect(CAPPED_FACT_VALUE).toBe("(more than 64 distinct values)");
		for (const f of capped.pool.facts) {
			expect(f.values.reduce((sum, v) => sum + v.requests, 0)).toBe(capped.pool.requests);
		}

		// Warm single-target Series keeps its exact target value and low-cardinality facts unchanged.
		expect(warm.pool.facts.find((f) => f.fact === "target")).toEqual({ fact: "target", values: [{ value: "/http_get/v1/4096", requests: n }] });
		expect(capped.pool.facts.filter((f) => f.fact !== "target")).toEqual(warm.pool.facts.filter((f) => f.fact !== "target"));
	});

	test("exact boundary: 64 distinct values is not capped, 65 distinct values is capped (single Run and across Runs)", async () => {
		expect(MAX_FACT_VALUES).toBe(64);
		// Single Run: 64 distinct values (with duplicates so total > 64) -> NOT capped.
		const reqs64 = Array.from({ length: 80 }, (_, i) => ({ target: agedTarget(0, i % MAX_FACT_VALUES) }));
		const rec64 = reduceRequests(bytes(requestStream({ connection: "new", requests: reqs64 })));
		expect(rec64.by_capped).toEqual([]);
		expect(rec64.by.target?.length).toBe(MAX_FACT_VALUES);
		expect(REQUESTS_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(rec64))))).toEqual(rec64);

		const made64 = new HandMade();
		requestRun(made64, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: reqs64 } });
		const s64 = only(await derived(made64));
		expect(s64.pool.by.find((b) => b.fact === "target")?.values.length).toBe(MAX_FACT_VALUES);
		expect(s64.pool.facts.find((f) => f.fact === "target")?.values.length).toBe(MAX_FACT_VALUES);

		// Single Run: 65 distinct values -> CAPPED.
		const reqs65 = Array.from({ length: MAX_FACT_VALUES + 1 }, (_, i) => ({ target: agedTarget(0, i) }));
		const rec65 = reduceRequests(bytes(requestStream({ connection: "new", requests: reqs65 })));
		expect(rec65.by_capped).toEqual(["target"]);
		expect("target" in rec65.by).toBe(false);

		const made65 = new HandMade();
		requestRun(made65, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: reqs65 } });
		const s65 = only(await derived(made65));
		expect(s65.pool.by.some((b) => b.fact === "target")).toBe(false);
		expect(s65.pool.facts.find((f) => f.fact === "target")).toEqual({
			fact: "target",
			capped: true,
			values: [{ value: CAPPED_FACT_VALUE, requests: MAX_FACT_VALUES + 1 }],
		});

		// Across two Runs: 32 + 32 = 64 distinct values -> NOT capped; 32 + 33 = 65 distinct values -> CAPPED.
		const madeSplit64 = new HandMade();
		requestRun(madeSplit64, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: Array.from({ length: 32 }, (_, i) => ({ target: agedTarget(0, i) })) } });
		requestRun(madeSplit64, { startedAt: "2026-12-02T02:00:00Z", stream: { connection: "new", requests: Array.from({ length: 32 }, (_, i) => ({ target: agedTarget(1, i) })) } });
		const split64 = only(await derived(madeSplit64));
		expect(split64.pool.by.find((b) => b.fact === "target")?.values.length).toBe(64);
		expect(split64.pool.facts.find((f) => f.fact === "target")?.values.length).toBe(64);

		const madeSplit65 = new HandMade();
		requestRun(madeSplit65, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: Array.from({ length: 32 }, (_, i) => ({ target: agedTarget(0, i) })) } });
		requestRun(madeSplit65, { startedAt: "2026-12-02T02:00:00Z", stream: { connection: "new", requests: Array.from({ length: 33 }, (_, i) => ({ target: agedTarget(1, i) })) } });
		const split65 = only(await derived(madeSplit65));
		expect(split65.pool.by.some((b) => b.fact === "target")).toBe(false);
		expect(split65.pool.facts.find((f) => f.fact === "target")).toEqual({
			fact: "target",
			capped: true,
			values: [{ value: CAPPED_FACT_VALUE, requests: 65 }],
		});
	});

	test("multi-Run Series where each Run has <= 64 distinct targets: Series pool caps target, Group <= 64 keeps values, Group > 64 caps target", async () => {
		const made = new HandMade();
		// Group A (Xeon 8259CL): 1 Run with 40 unique targets (<= 64).
		requestRun(made, {
			startedAt: "2026-12-02T01:00:00Z",
			processor: "Xeon 8259CL",
			stream: { connection: "new", requests: Array.from({ length: 40 }, (_, i) => ({ target: agedTarget(0, i) })) },
		});
		// Group B (Xeon 8375C): 2 Runs with 40 unique targets each (80 distinct total in Group B, > 64).
		requestRun(made, {
			startedAt: "2026-12-02T02:00:00Z",
			processor: "Xeon 8375C",
			stream: { connection: "new", requests: Array.from({ length: 40 }, (_, i) => ({ target: agedTarget(1, i) })) },
		});
		requestRun(made, {
			startedAt: "2026-12-02T03:00:00Z",
			processor: "Xeon 8375C",
			stream: { connection: "new", requests: Array.from({ length: 40 }, (_, i) => ({ target: agedTarget(2, i) })) },
		});

		const s = only(await derived(made));
		expect(s.groups.map((g) => g.id)).toEqual(["A", "B"]);
		const [groupA, groupB] = s.groups;

		// Series pool has 120 distinct targets (> 64): capped.
		expect(s.pool.by.some((b) => b.fact === "target")).toBe(false);
		expect(s.pool.facts.find((f) => f.fact === "target")).toEqual({
			fact: "target",
			capped: true,
			values: [{ value: CAPPED_FACT_VALUE, requests: 120 }],
		});

		// Group A has 40 distinct targets (<= 64): keeps exact breakdown and fact values.
		expect(groupA?.pool.by.find((b) => b.fact === "target")?.values.length).toBe(40);
		expect(groupA?.pool.facts.find((f) => f.fact === "target")?.values.length).toBe(40);

		// Group B has 80 distinct targets (> 64): capped.
		expect(groupB?.pool.by.some((b) => b.fact === "target")).toBe(false);
		expect(groupB?.pool.facts.find((f) => f.fact === "target")).toEqual({
			fact: "target",
			capped: true,
			values: [{ value: CAPPED_FACT_VALUE, requests: 80 }],
		});

		// Literal fact value equal to CAPPED_FACT_VALUE must NOT set capped: true.
		const madeLiteral = new HandMade();
		requestRun(madeLiteral, { startedAt: "2026-12-02T01:00:00Z", stream: { connection: "new", requests: [{ target: CAPPED_FACT_VALUE }] } });
		const literal = only(await derived(madeLiteral));
		const literalFact = literal.pool.facts.find((f) => f.fact === "target");
		expect(literalFact).toEqual({ fact: "target", values: [{ value: CAPPED_FACT_VALUE, requests: 1 }] });
		expect("capped" in (literalFact ?? {})).toBe(false);
	});

	test("fromJson rejects malformed by_capped records", () => {
		const valid = reduceRequests(bytes(requestStream({ connection: "new", requests: Array.from({ length: 70 }, (_, i) => ({ target: agedTarget(0, i) })) })));
		const base = JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(valid))) as Record<string, unknown>;
		expect(REQUESTS_RECORD.fromJson(base)).not.toBeNull();

		const badCases: Array<[string, (r: Record<string, unknown>) => void]> = [
			["missing by_capped", (r) => { delete r.by_capped; }],
			["unknown fact in by_capped", (r) => { r.by_capped = ["target", "bogus"]; }],
			["duplicate fact in by_capped", (r) => { r.by_capped = ["target", "target"]; }],
			["unsorted by_capped", (r) => {
				delete (r.by as Record<string, unknown>).method;
				r.by_capped = ["target", "method"];
			}],
			["fact present in both by and by_capped", (r) => {
				(r.by as Record<string, unknown>).target = [{ value: "/a", requests: 70, phases: null }];
			}],
			["fact missing from both by and by_capped", (r) => { r.by_capped = []; }],
			["by_capped non-empty when succeeded <= MAX_FACT_VALUES", (r) => {
				const small = JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(reduceRequests(bytes(requestStream({ connection: "new", requests: [{}, {}] })))))) as Record<string, unknown>;
				delete (small.by as Record<string, unknown>).target;
				small.by_capped = ["target"];
				Object.assign(r, small);
			}],
			["by[fact] has more than MAX_FACT_VALUES entries", (r) => {
				const oneReq = JSON.parse(JSON.stringify(REQUESTS_RECORD.toJson(reduceRequests(bytes(requestStream({ connection: "new", requests: [{}] })))))) as {
					phases: Record<string, { tally: unknown }>;
				};
				const singlePhases = Object.fromEntries(Object.entries(oneReq.phases).map(([p, v]) => [p, v.tally]));
				const base65 = JSON.parse(
					JSON.stringify(
						REQUESTS_RECORD.toJson(
							reduceRequests(bytes(requestStream({ connection: "new", requests: Array.from({ length: MAX_FACT_VALUES + 1 }, (_, i) => ({ target: agedTarget(0, i) })) }))),
						),
					),
				) as Record<string, unknown>;
				base65.by_capped = [];
				(base65.by as Record<string, unknown>).target = Array.from({ length: MAX_FACT_VALUES + 1 }, (_, i) => ({
					value: agedTarget(0, i),
					requests: 1,
					phases: singlePhases,
				}));
				Object.assign(r, base65);
			}],
		];
		for (const [label, mutate] of badCases) {
			const copy = structuredClone(base);
			mutate(copy);
			expect([label, REQUESTS_RECORD.fromJson(copy)]).toEqual([label, null]);
		}
	});

	test("realistic 12-Run aged read-once http_get Series file stays well below the 1,470,000-byte ceiling", async () => {
		const made = new HandMade();
		for (let r = 0; r < 12; r++) {
			const reqs = Array.from({ length: 100 }, (_, i) => ({
				phases: { first_byte: 18_000_000 + ((r * 13 + i * 7) % 50) * 200_000 },
				target: agedTarget(r, i),
				address: i % 3 === 0 ? "3.5.133.225" : i % 3 === 1 ? "52.219.176.66" : "16.12.64.242",
			}));
			requestRun(made, {
				startedAt: `2026-12-${String(r + 1).padStart(2, "0")}T00:35:00Z`,
				params: { ...requestRunParams(), key_prefix: "http_get/v1/aged/4096" },
				stream: { connection: "new", requests: reqs },
			});
		}
		const runsV1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		const reqsV1 = requests.derive(made.files, await requests.gather(made.files, made.fetch));
		const tree = buildApi({
			base: DEFAULT_BASE,
			docs: DEFAULT_DOCS,
			runsV1,
			requests: reqsV1,
			prices: [],
			boots: new Map(),
			bootFiles: [],
			schemas: readApiSchemas(),
		});
		const seriesId = reqsV1.derivations[0]?.series.id as string;
		const seriesBytes = tree.get(seriesPath(seriesId));
		expect(seriesBytes).toBeDefined();
		const seriesCeiling = CEILINGS.find((c) => c.kind === "a Series file")?.bytes as number;
		expect(seriesCeiling).toBe(1_470_000);
		// Previously 12 aged Runs with 1,200 unique targets blew past 2.2 MB; with the 64-value cap it stays far under 1.47 MB.
		expect(seriesBytes!.length).toBeLessThan(350_000);
		expect(seriesBytes!.length).toBeLessThan(seriesCeiling);
	});
});

/** The params of the 4 KiB new-connection set. */
function requestRunParams(): Record<string, string | number> {
	return { object_bytes: 4096, key: "http_get/v1/4096", connection: "new", budget_seconds: 240, gap_mean_ms: 200, timeout_ms: 10000, ca_file: "/etc/pki/tls/certs/ca-bundle.crt", resolv_conf: "/etc/resolv.conf", auth: "sigv4" };
}
