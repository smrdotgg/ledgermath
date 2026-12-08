import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { binLower, binOf, binWidth } from "../methods/requests/v1/numbers";
import { derive, gather } from "../methods/runs/v1";
import { streamProblems } from "../methods/runs/v1/stream";
import { describeErrors, loadValidators } from "../scripts/check-runs";
import { HandMade } from "./hand-made-runs";
import { checkOpHistogram } from "./op-histogram";

// The four network benchmarks end to end, offline: net_rtt and net_throughput
// against their own --serve peers on 127.0.0.1 (and alone, under --quick);
// net_region_mesh and ec2_launch_probe against tests/net-and-ec2/standin.py,
// a local stand-in for an AWS endpoint and the resolver, with a throwaway CA.
// Every stream must pass scripts/check-events.py, methods/runs/v1/stream.ts
// and the event schema, and none may hold a request (a response_ended or
// request_failed carrying an integer `request`), which methods/requests v1
// would take for http_get's. The two TLS benchmarks link AWS-LC, built from
// its source archive (AWS_LC_ARCHIVE) into http_get's build directory, or
// reused from there or from net_region_mesh's; without CMake or the archive
// their tests are skipped with a message, unless LM_HTTP_GET_REQUIRED=1 (CI).

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const bench = (name: string) => join(ROOT, "benchmarks", name);
const binary = (name: string) => join(bench(name), "build", "static", name);
/** The harness's C files a benchmark's Makefile builds it with, lm.c included. */
const harnessSources = (name: string): string[] => [
	...new Set([...readFileSync(join(bench(name), "Makefile"), "utf8").matchAll(/\$\(HARNESS\)\/(lm[a-z0-9_]*\.c)/g)].map((match) => match[1] as string)),
];
const NAMES = ["net_rtt", "net_throughput", "net_region_mesh", "ec2_launch_probe"];

const ARCHIVE = process.env.AWS_LC_ARCHIVE ?? "";
const REQUIRED = process.env.LM_HTTP_GET_REQUIRED === "1";
const HAS_CMAKE = spawnSync("cmake", ["--version"]).status === 0;
const SHARED_AWS_LC = join(bench("http_get"), "build", "aws-lc");
// One build of AWS-LC for every TLS benchmark: AWS_LC_DIR when it is given, as tests/s3-benchmarks.test.ts reads it.
const AWS_LC_DIR =
	process.env.AWS_LC_DIR ?? [SHARED_AWS_LC, join(bench("net_region_mesh"), "build", "aws-lc")].find((dir) => existsSync(join(dir, "built"))) ?? SHARED_AWS_LC;
const TLS_AVAILABLE = existsSync(join(AWS_LC_DIR, "built")) || (HAS_CMAKE && ARCHIVE !== "" && existsSync(ARCHIVE));
if (!TLS_AVAILABLE) {
	const why = !HAS_CMAKE ? "cmake is not on PATH" : "AWS_LC_ARCHIVE does not name AWS-LC's source archive";
	if (REQUIRED) throw new Error(`net_region_mesh's and ec2_launch_probe's tests cannot run: ${why}`);
	console.warn(`skipping net_region_mesh's and ec2_launch_probe's tests: ${why} (see benchmarks/harness/c/vendor/aws-lc.lock)`);
}
const BUILD_TIMEOUT_MS = 30 * 60_000;

// Test credentials: none is real, and none may reach a stream or stderr.
const KEY_ID = "ASIAQLEDGERMATHTEST1";
const SECRET = "lmTestSecret/abcdefghijklmnopqrstuvwxyz+0123";
const TOKEN = "IQoJb3JpZ2luX2VjEPT//////////wEaCXVzLWVhc3QtMiJHMEUCIQLEDGERMATHTESTTOKEN+abc/def==";

const scratch = mkdtempSync(join(tmpdir(), "net-and-ec2-test-"));
const validators = loadValidators();
const children: ChildProcess[] = [];
let standin: ChildProcess | null = null;
let ports = { dns_port: 0, https_port: 0, ca_file: "", requests: "" };
const resolvConf = join(scratch, "resolv.conf");

afterAll(() => {
	for (const child of children) child.kill("SIGKILL");
	standin?.kill("SIGTERM");
	rmSync(scratch, { recursive: true, force: true });
});

function make(name: string, ...args: string[]) {
	const built = spawnSync("make", ["--no-print-directory", "-C", bench(name), ...args], {
		encoding: "utf8",
		env: { ...process.env, AWS_LC_ARCHIVE: ARCHIVE, AWS_LC_DIR },
	});
	if (built.status !== 0) throw new Error(`make -C benchmarks/${name} ${args.join(" ")} failed:\n${built.stdout}${built.stderr}`);
}

/** The first line a child prints on stdout. */
function firstLine(child: ChildProcess): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		let text = "";
		let errors = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			errors += chunk.toString();
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			text += chunk.toString();
			if (text.includes("\n")) resolve(text.split("\n")[0] as string);
		});
		child.on("exit", (code) => reject(new Error(`exited ${code} before its first line:\n${errors}`)));
	});
}

beforeAll(async () => {
	make("net_rtt", "BUILD=static");
	if (!TLS_AVAILABLE) return;
	make("net_throughput", "BUILD=static");
	make("net_region_mesh", "BUILD=static");
	make("ec2_launch_probe", "BUILD=static");
	standin = spawn("python3", ["-I", join(import.meta.dir, "net-and-ec2", "standin.py"), join(scratch, "standin")], { stdio: ["pipe", "pipe", "pipe"] });
	ports = JSON.parse(await firstLine(standin));
	writeFileSync(resolvConf, `nameserver 127.0.0.1:${ports.dns_port}\n`);
}, BUILD_TIMEOUT_MS);

// ---- running a binary ----

type Event = Record<string, unknown> & { event: string; t: number };
type Run = { status: number | null; stdout: string; stderr: string; events: Event[] };

function run(name: string, env: Record<string, string>, args: string[] = []): Run {
	const done = spawnSync(binary(name), args, { encoding: "utf8", env, timeout: 60_000 });
	const events = done.stdout
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Event);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events };
}

/** run(), without blocking the event loop: for tests whose peer lives in this process. */
function runAsync(name: string, env: Record<string, string>): Promise<Run> {
	return new Promise((resolve) => {
		const child = spawn(binary(name), [], { env, stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("close", (status) => {
			const events = stdout
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as Event);
			resolve({ status, stdout, stderr, events });
		});
	});
}

function expectExit(r: Run, code: number): void {
	if (r.status !== code) throw new Error(`exit ${r.status}, not ${code}\n${r.stderr}\n${r.stdout.slice(-3000)}`);
}

/** The checks every complete stream must pass. */
function checkStream(r: Run, expectSamples: number | null, quick = false): void {
	expect(r.stdout.endsWith("\n")).toBe(true);
	const args = [join(ROOT, "scripts", "check-events.py")];
	if (expectSamples !== null) args.push("--samples", String(expectSamples));
	if (quick) args.push("--quick");
	const checked = spawnSync("python3", args, { input: r.stdout, encoding: "utf8" });
	expect(`${checked.stdout}${checked.stderr}`).toStartWith("ok:");
	expect(streamProblems(r.events, expectSamples, quick)).toEqual([]);
	for (const event of r.events) {
		if (!validators.event(event)) throw new Error(`${event.event} breaks the schema: ${describeErrors(validators.event)}`);
		// methods/requests v1 takes any Series holding one of these for http_get's.
		const holdsRequest = (event.event === "response_ended" || event.event === "request_failed") && Number.isInteger(event.request);
		expect(holdsRequest).toBe(false);
	}
	const verified = r.events.find((event) => event.event === "verified");
	expect(verified?.checksum).not.toBe("0x0000000000000000");
}

const named = (r: Run, name: string) => r.events.filter((event) => event.event === name);
const observed = (r: Run) => Object.assign({}, ...named(r, "observed").map((event) => event.values as object)) as Record<string, unknown>;

type Histogram = Event & { metric: string; unit: string; count: number; min_ns: number; max_ns: number; sum_ns: number; bins: Array<[number, number, number]> };

/** An op_histogram is in methods/requests/v1's bins, and agrees with the durations it summarizes. */
function checkHistogram(h: Histogram, durations: number[]): void {
	// The harness's one op_histogram (lm_hist.c), as the disk and S3 benchmarks emit it.
	checkOpHistogram(h as unknown as Record<string, unknown>);
	expect(h.unit).toBe("ns");
	expect(h.count).toBe(durations.length);
	expect(h.bins.reduce((sum, [, , n]) => sum + n, 0)).toBe(h.count);
	if (durations.length > 0) {
		expect(h.min_ns).toBe(Math.min(...durations));
		expect(h.max_ns).toBe(Math.max(...durations));
		expect(h.sum_ns).toBe(durations.reduce((a, b) => a + b, 0));
	}
	let previous = -1;
	for (const [lower, upper] of h.bins) {
		const bin = binOf(lower);
		expect(binLower(bin)).toBe(lower);
		expect(upper).toBe(lower + binWidth(bin));
		expect(bin).toBeGreaterThan(previous);
		previous = bin;
	}
	const counts = new Map<number, number>();
	for (const d of durations) counts.set(binLower(binOf(d)), (counts.get(binLower(binOf(d))) ?? 0) + 1);
	expect(h.bins.map(([lower, , n]) => [lower, n])).toEqual([...counts].sort((a, b) => a[0] - b[0]));
}

/** Counted samples' durations, from the stream's own sample lines. */
function countedDurations(r: Run): number[] {
	const out: number[] = [];
	let start: Event | null = null;
	for (const event of r.events) {
		if (event.event === "sample_started") start = event;
		if (event.event === "sample_ended" && start !== null) {
			if (start.warmup === false) out.push(event.t - start.t);
			start = null;
		}
	}
	return out;
}

/** A --serve peer on 127.0.0.1 and the port it listens on. */
async function servePeer(name: string): Promise<{ child: ChildProcess; port: string }> {
	const child = spawn(binary(name), ["--serve", "0", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
	children.push(child);
	const line = await firstLine(child);
	const match = /^listening 127\.0\.0\.1 (\d+)$/.exec(line);
	if (match === null) throw new Error(`unexpected first line: ${line}`);
	return { child, port: match[1] as string };
}

function stop(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve) => {
		child.on("exit", (code) => resolve(code));
		child.kill("SIGTERM");
	});
}

// ---- net_rtt ----

describe("net_rtt", () => {
	const rttEnv = (port: string, extra: Record<string, string> = {}) => ({
		LM_SAMPLES: "20",
		LM_PARAM_SCOPE: "loopback",
		LM_PARAM_PROTOCOL: "tcp_echo",
		LM_PARAM_SIZE_BYTES: "1024",
		LM_PARAM_TIMEOUT_MS: "5000",
		LM_PARAM_GAP_MS: "1",
		LM_SERVICE_PEER_HOST: "127.0.0.1",
		LM_SERVICE_PEER_PORT: port,
		...extra,
	});

	test("alone under --quick: it serves itself, and the stream is valid", () => {
		const r = run("net_rtt", {}, ["--quick"]);
		expectExit(r, 0);
		checkStream(r, 3, true);
		const [h] = named(r, "op_histogram") as Histogram[];
		expect(h?.metric).toBe("rtt");
		checkHistogram(h as Histogram, countedDurations(r));
		expect(named(r, "tcp_info")).toHaveLength(1);
		expect(observed(r)).toMatchObject({ protocol: "tcp_echo", size_bytes: 64, peer_address: "127.0.0.1", nodelay: true, bytes_per_repetition: 136 });
	});

	test("against a --serve peer: one round trip per sample, every echo checked, and the peer stops on SIGTERM", async () => {
		const peer = await servePeer("net_rtt");
		const r = run("net_rtt", rttEnv(peer.port));
		expectExit(r, 0);
		checkStream(r, 20);
		const samples = named(r, "sample_started");
		expect(samples.every((event) => event.repetitions === 1)).toBe(true);
		expect(samples.filter((event) => event.warmup === true).length).toBe(observed(r).warmup_samples as number);
		const [h] = named(r, "op_histogram") as Histogram[];
		checkHistogram(h as Histogram, countedDurations(r));
		expect(observed(r)).toMatchObject({ protocol: "tcp_echo", size_bytes: 1024, peer_port: Number(peer.port), bytes_per_repetition: 2 * 1028 });
		const info = named(r, "tcp_info")[0]?.tcp_info as Record<string, number>;
		expect(info.rtt_us).toBeGreaterThan(0);
		expect(info.pmtu).toBeGreaterThan(0);
		// A second client, on the same peer: it serves clients one after another.
		const again = run("net_rtt", rttEnv(peer.port, { LM_SAMPLES: "5", LM_PARAM_SIZE_BYTES: "65536" }));
		expectExit(again, 0);
		checkStream(again, 5);
		expect(await stop(peer.child)).toBe(0);
	});

	test("tcp_connect: a new connection per sample, timed at connect()", async () => {
		const peer = await servePeer("net_rtt");
		const r = run("net_rtt", rttEnv(peer.port, { LM_PARAM_PROTOCOL: "tcp_connect", LM_SAMPLES: "10" }));
		expectExit(r, 0);
		checkStream(r, 10);
		expect(observed(r)).toMatchObject({ protocol: "tcp_connect", bytes_per_repetition: 0 });
		checkHistogram(named(r, "op_histogram")[0] as Histogram, countedDurations(r));
		await stop(peer.child);
	});

	test.skipIf(!TLS_AVAILABLE)("a peer that is not a net_rtt server is refused before any sample", async () => {
		const peer = await servePeer("net_throughput");
		const r = run("net_rtt", rttEnv(peer.port, { LM_PARAM_TIMEOUT_MS: "500" }));
		expectExit(r, 1);
		expect(named(r, "sample_started")).toHaveLength(0);
		await stop(peer.child);
	});

	test("bad inputs are usage errors after `started` alone", () => {
		for (const env of [
			rttEnv("1", { LM_SERVICE_PEER_HOST: "" }),
			rttEnv("1", { LM_PARAM_PROTOCOL: "udp" }),
			rttEnv("1", { LM_PARAM_SIZE_BYTES: "65537" }),
			rttEnv("0"),
			rttEnv("1", { LM_PARAM_SCOPE: "Same AZ" }),
		]) {
			const r = run("net_rtt", env);
			expectExit(r, 2);
			expect(r.events.map((event) => event.event)).toEqual(["started"]);
		}
	});
});

// ---- net_throughput ----

/** A plain TCP listener that counts the connections it is offered. */
function countingListener(onData?: (socket: Socket, data: Buffer) => void): Promise<{ server: Server; port: number; connections: () => number }> {
	return new Promise((resolve) => {
		let connections = 0;
		const server = createServer((socket) => {
			connections++;
			socket.on("data", (data) => onData?.(socket, data));
			socket.on("error", () => {});
		});
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve({ server, port: typeof address === "object" && address !== null ? address.port : 0, connections: () => connections });
		});
	});
}

describe.skipIf(!TLS_AVAILABLE)("net_throughput", () => {
	const tpEnv = (port: string | number, extra: Record<string, string> = {}) => ({
		LM_SAMPLES: "3",
		LM_PARAM_SCOPE: "loopback",
		LM_PARAM_STREAMS: "1",
		LM_PARAM_BYTES_PER_SAMPLE: String(8 * 1024 * 1024),
		LM_PARAM_MAX_TOTAL_BYTES: String(64 * 1024 * 1024),
		LM_PARAM_CHUNK_BYTES: "131072",
		LM_PARAM_TIMEOUT_MS: "10000",
		LM_SERVICE_PEER_HOST: "127.0.0.1",
		LM_SERVICE_PEER_PORT: String(port),
		...extra,
	});
	const timedEnv = (port: string | number, extra: Record<string, string> = {}) => ({
		LM_SAMPLES: "2",
		LM_PARAM_SCOPE: "loopback",
		LM_PARAM_STREAMS: "4",
		LM_PARAM_DURATION_MS: "500",
		LM_PARAM_WARMUP_MS: "50",
		LM_PARAM_DIRECTION: "send",
		LM_PARAM_TLS: "off",
		LM_PARAM_MAX_TOTAL_BYTES: String(1024 * 1024 * 1024 * 1024),
		LM_PARAM_CHUNK_BYTES: "131072",
		LM_PARAM_TIMEOUT_MS: "10000",
		LM_SERVICE_PEER_HOST: "127.0.0.1",
		LM_SERVICE_PEER_PORT: String(port),
		...extra,
	});

	test("alone under --quick: it sinks to itself, and the stream is valid", () => {
		const r = run("net_throughput", { LM_PARAM_BYTES_PER_SAMPLE: String(1 << 30) }, ["--quick"]);
		expectExit(r, 0);
		checkStream(r, 3, true);
		expect(observed(r).bytes_per_repetition).toBe(4194304); // capped under --quick
	});

	for (const streams of [1, 4]) {
		test(`streams=${streams} against a --serve sink: every stream's bytes are hashed by the sink and match`, async () => {
			const peer = await servePeer("net_throughput");
			const bytes = 8 * 1024 * 1024 + 3; // a split that is not even
			const r = run("net_throughput", tpEnv(peer.port, { LM_PARAM_STREAMS: String(streams), LM_PARAM_BYTES_PER_SAMPLE: String(bytes) }));
			expectExit(r, 0);
			checkStream(r, 3);
			expect(observed(r)).toMatchObject({ bytes_per_repetition: bytes, streams, planned_total_bytes: 4 * bytes, peer_address: "127.0.0.1", local_address: "127.0.0.1" });
			expect(named(r, "sample_started").every((event) => event.repetitions === 1)).toBe(true);
			const infos = named(r, "tcp_info");
			expect(infos).toHaveLength(4);
			for (const info of infos) {
				const perStream = info.streams as Array<Record<string, number>>;
				expect(perStream).toHaveLength(streams);
				for (const s of perStream) for (const key of ["retransmits", "snd_cwnd", "pmtu", "rtt_us"]) expect(typeof s[key]).toBe("number");
			}
			expect(named(r, "work")[0]).toMatchObject({ total_bytes_sent: 4 * bytes, streams_completed: 4 * streams });
			// Each stream's progress points (benchmarks/harness/c/lm_progress.h), after its sample: one per
			// whole MiB of its share, at the MiB exactly (it sends 128 KiB at a time), ns from sample_started.
			const progress = named(r, "transfer_progress");
			expect(progress).toHaveLength(4 * streams);
			const starts = named(r, "sample_started");
			const ends = named(r, "sample_ended");
			progress.forEach((event, k) => {
				const sample = Math.floor(k / streams);
				const share = Math.floor(bytes / streams) + ((k % streams) < bytes % streams ? 1 : 0);
				expect(event).toMatchObject({ sample, stream: k % streams, bytes: share, step_bytes: 1024 * 1024, anchor: "sample_started" });
				const points = event.points as Array<[number, number]>;
				expect(points.map(([, b]) => b)).toEqual(Array.from({ length: Math.floor(share / (1024 * 1024)) }, (_, i) => (i + 1) * 1024 * 1024));
				let previous = 0;
				for (const [ns] of points) {
					expect(ns).toBeGreaterThanOrEqual(previous);
					previous = ns;
				}
				expect((starts[sample] as { t: number }).t + previous).toBeLessThanOrEqual((ends[sample] as { t: number }).t);
				// Written after its sample, so it is in no sample.
				expect(event.t).toBeGreaterThan((ends[sample] as { t: number }).t);
			});
			expect(await stop(peer.child)).toBe(0);
		});
	}

	test("a chunk_bytes that is not a multiple of 8 (4097): the chunk is filled to its last byte and no further, and the sink's hashes match", async () => {
		const peer = await servePeer("net_throughput");
		const bytes = 1024 * 1024 + 5;
		const r = run("net_throughput", tpEnv(peer.port, { LM_PARAM_CHUNK_BYTES: "4097", LM_PARAM_STREAMS: "2", LM_PARAM_BYTES_PER_SAMPLE: String(bytes) }));
		expectExit(r, 0);
		checkStream(r, 3);
		expect(observed(r)).toMatchObject({ chunk_bytes: 4097, bytes_per_repetition: bytes, streams: 2 });
		expect(named(r, "work")[0]).toMatchObject({ total_bytes_sent: 4 * bytes, streams_completed: 8 });
		expect(named(r, "transfer_progress")).toEqual([]); // a share under 1 MiB records no progress
		// The same under AddressSanitizer: a write past the 4097-byte chunk is an error there, not luck.
		const asan = join(scratch, "net_throughput-asan");
		const harness = join(ROOT, "benchmarks", "harness", "c");
		const awsLcLock = readFileSync(join(harness, "vendor", "aws-lc.lock"), "utf8");
		const awsLcVersion = /^AWS_LC_VERSION := (\S+)$/m.exec(awsLcLock)?.[1] ?? "5.14.0";
		const awsLcSha = /^AWS_LC_SHA256 := (\S+)$/m.exec(awsLcLock)?.[1] ?? "0";
		const built = spawnSync(
			"cc",
			[
				"-O1",
				"-g",
				"-fsanitize=address,undefined",
				"-fno-sanitize-recover=all",
				"-std=c11",
				"-D_GNU_SOURCE",
				"-I",
				harness,
				"-I",
				join(AWS_LC_DIR, "src", "include"),
				`-DLM_AWS_LC_VERSION="${awsLcVersion}"`,
				`-DLM_AWS_LC_SHA256="${awsLcSha}"`,
				"-o",
				asan,
				join(bench("net_throughput"), "net_throughput.c"),
				...harnessSources("net_throughput").map((file) => join(harness, file)),
				join(AWS_LC_DIR, "build", "ssl", "libssl.a"),
				join(AWS_LC_DIR, "build", "crypto", "libcrypto.a"),
				"-lm",
				"-pthread",
			],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) {
			if (REQUIRED) throw new Error(`net_throughput did not build with -fsanitize=address,undefined:\n${built.stderr}`);
			console.warn(`net_throughput under ASan not checked: this compiler cannot build it:\n${built.stderr}`);
		} else {
			const checked = spawnSync(asan, [], { encoding: "utf8", env: { ...tpEnv(peer.port, { LM_PARAM_CHUNK_BYTES: "4097", LM_SAMPLES: "1", LM_PARAM_BYTES_PER_SAMPLE: "65536" }), ASAN_OPTIONS: "detect_leaks=0" }, timeout: 60_000 });
			expect(checked.stderr).not.toContain("ERROR: AddressSanitizer");
			expect(checked.stderr).not.toContain("runtime error");
			expect(checked.status).toBe(0);
		}
		await stop(peer.child);
	});

	test("max_total_bytes is a hard cap: a plan over it sends nothing, not even a connection", async () => {
		const listener = await countingListener();
		const bytes = 8 * 1024 * 1024;
		const over = run("net_throughput", tpEnv(listener.port, { LM_PARAM_MAX_TOTAL_BYTES: String(4 * bytes - 1) }));
		expectExit(over, 2);
		expect(over.events.map((event) => event.event)).toEqual(["started"]);
		expect(over.stderr).toContain("max_total_bytes");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(listener.connections()).toBe(0);
		listener.server.close();
	});

	test("a plan of exactly max_total_bytes runs, and sends exactly that", async () => {
		const peer = await servePeer("net_throughput");
		const bytes = 8 * 1024 * 1024;
		const r = run("net_throughput", tpEnv(peer.port, { LM_PARAM_MAX_TOTAL_BYTES: String(4 * bytes) }));
		expectExit(r, 0);
		checkStream(r, 3);
		expect(named(r, "work")[0]?.total_bytes_sent).toBe(4 * bytes);
		await stop(peer.child);
	});

	test("a sink whose reply does not match what was sent ends the Run with exit 1", async () => {
		const pending = new Map<Socket, { header: Buffer; left: bigint | null }>();
		const listener = await countingListener((socket, data) => {
			const st = pending.get(socket) ?? { header: Buffer.alloc(0), left: null };
			pending.set(socket, st);
			let rest = data;
			if (st.left === null) {
				st.header = Buffer.concat([st.header, rest]);
				if (st.header.length < 16) return;
				st.left = st.header.readBigUInt64LE(8);
				rest = st.header.subarray(16);
			}
			st.left -= BigInt(rest.length);
			if (st.left <= 0n) {
				const reply = Buffer.alloc(16);
				reply.writeBigUInt64LE(st.header.readBigUInt64LE(8), 0);
				reply.writeBigUInt64LE(0x1234n, 8); // the right count, a wrong hash
				socket.write(reply);
			}
		});
		const r = await runAsync("net_throughput", tpEnv(listener.port, { LM_PARAM_BYTES_PER_SAMPLE: "65536" }));
		expectExit(r, 1);
		expect(r.stderr).toContain("hashing to");
		expect(named(r, "sample_started")).toHaveLength(0); // the warmup sample's lines are never written
		listener.server.close();
	});

	test("sustained duration_ms mode: streams continuously across 1-second buckets with CPU telemetry and exact runs_v1 derivation", async () => {
		const peer = await servePeer("net_throughput");
		const r = run("net_throughput", timedEnv(peer.port, { LM_SAMPLES: "2", LM_PARAM_STREAMS: "4", LM_PARAM_DURATION_MS: "2100", LM_PARAM_WARMUP_MS: "100" }));
		expectExit(r, 0);
		checkStream(r, 2);
		expect(observed(r)).toMatchObject({
			bytes_per_repetition: 1,
			streams: 4,
			direction: "send",
			tls: false,
			duration_ms: 2100,
			warmup_ms: 100,
			warmup_samples: 0,
			peer_address: "127.0.0.1",
			local_address: "127.0.0.1",
		});
		const samples = named(r, "throughput_sample");
		const starts = named(r, "sample_started");
		expect(samples).toHaveLength(2);
		expect(starts).toHaveLength(2);
		for (let i = 0; i < 2; i++) {
			const s = samples[i]!;
			expect(s.warmup).toBe(false);
			expect(s.direction).toBe("send");
			expect(s.tls).toBe(false);
			expect(s.bytes as number).toBeGreaterThan(0);
			expect(s.send_bytes).toBe(s.bytes);
			expect(s.recv_bytes).toBe(0);
			expect(s.send_bps).toBe(s.throughput_bps);
			expect(s.recv_bps).toBe(0);
			expect(s.duration_ns as number).toBeGreaterThanOrEqual(2_000_000_000);
			expect(starts[i]!.repetitions).toBe(s.bytes);
			expect(s.cpu_user_ns as number).toBeGreaterThanOrEqual(0);
			expect(s.cpu_sys_ns as number).toBeGreaterThan(0);
			const buckets = s.per_second_bps as number[];
			expect(buckets.length).toBe(3); // 1s + 1s + 0.1s
			expect(buckets.length).toBeLessThanOrEqual(400);
			for (const bps of buckets) expect(bps).toBeGreaterThan(0);
		}
		expect(named(r, "work")[0]).toMatchObject({ streams_completed: 8, total_bytes_received: 0 });
		expect((named(r, "work")[0]!.total_bytes_sent as number)).toBeGreaterThanOrEqual((samples[0]!.bytes as number) + (samples[1]!.bytes as number));

		// Feed the real sustained stream into Method runs v1 and verify exact bytes_per_second derivation.
		const made = new HandMade();
		made.run({
			benchmark: "net_throughput",
			params: { scope: "loopback", streams: 4, duration_ms: 2100, direction: "send", tls: "off" },
			samples: 2,
			startedAt: "2026-12-08T04:00:00Z",
			stdout: r.stdout,
		});
		const derived = derive(made.files, await gather(made.files, made.fetch));
		const point = derived.derivations[0]?.points[0];
		expect(point?.counted).toBe(true);
		expect(point?.failure).toBeNull();
		expect(point?.bytes_per_repetition).toBe(1);
		const perSampleNsPerByte = samples.map((s) => (s.duration_ns as number) / (s.bytes as number));
		const expectedMedianNsPerByte = (perSampleNsPerByte[0]! + perSampleNsPerByte[1]!) / 2;
		expect(point?.bytes_per_second).toBeCloseTo(1e9 / expectedMedianNsPerByte, -1);
		expect(await stop(peer.child)).toBe(0);
	});

	test("direction=bidi: full-duplex send and receive simultaneously in both sustained and fixed-byte modes", async () => {
		const peer = await servePeer("net_throughput");
		const timed = run("net_throughput", timedEnv(peer.port, { LM_PARAM_DIRECTION: "bidi", LM_PARAM_STREAMS: "4", LM_PARAM_DURATION_MS: "500", LM_PARAM_WARMUP_MS: "50" }));
		expectExit(timed, 0);
		checkStream(timed, 2);
		expect(observed(timed)).toMatchObject({ direction: "bidi", tls: false, bytes_per_repetition: 1 });
		for (const s of named(timed, "throughput_sample")) {
			expect(s.direction).toBe("bidi");
			expect(s.send_bytes as number).toBeGreaterThan(0);
			expect(s.recv_bytes as number).toBeGreaterThan(0);
			expect(s.bytes).toBe((s.send_bytes as number) + (s.recv_bytes as number));
			expect(s.send_bps as number).toBeGreaterThan(0);
			expect(s.recv_bps as number).toBeGreaterThan(0);
			expect(Math.abs((s.throughput_bps as number) - ((s.send_bps as number) + (s.recv_bps as number)))).toBeLessThanOrEqual(2);
			expect((s.per_second_bps as number[]).length).toBeGreaterThanOrEqual(1);
		}
		const timedWork = named(timed, "work")[0]!;
		expect(timedWork.total_bytes_sent as number).toBeGreaterThan(0);
		expect(timedWork.total_bytes_received as number).toBeGreaterThan(0);

		// Fixed-byte bidi mode: sends bytes_per_sample in each direction (2x aggregate).
		const fixedBytes = 2 * 1024 * 1024;
		const fixed = run(
			"net_throughput",
			tpEnv(peer.port, { LM_SAMPLES: "2", LM_PARAM_STREAMS: "2", LM_PARAM_DIRECTION: "bidi", LM_PARAM_BYTES_PER_SAMPLE: String(fixedBytes), LM_PARAM_MAX_TOTAL_BYTES: String(6 * 2 * fixedBytes) }),
		);
		expectExit(fixed, 0);
		checkStream(fixed, 2);
		expect(observed(fixed)).toMatchObject({ direction: "bidi", bytes_per_repetition: 2 * fixedBytes });
		expect(named(fixed, "work")[0]).toMatchObject({ total_bytes_sent: 3 * fixedBytes, total_bytes_received: 3 * fixedBytes, streams_completed: 6 });
		expect(await stop(peer.child)).toBe(0);
	});

	test("tls=on: TLS 1.3 via AWS-LC works in send and bidi modes and multiplexes with plaintext on one peer port", async () => {
		const peer = await servePeer("net_throughput");
		const tlsSend = run("net_throughput", timedEnv(peer.port, { LM_PARAM_TLS: "on", LM_PARAM_DIRECTION: "send", LM_PARAM_STREAMS: "4", LM_PARAM_DURATION_MS: "400" }));
		expectExit(tlsSend, 0);
		checkStream(tlsSend, 2);
		const obsSend = observed(tlsSend);
		expect(obsSend).toMatchObject({ tls: true, direction: "send", tls_version: "TLSv1.3" });
		expect(String(obsSend.tls_library)).toContain("AWS-LC");
		expect(String(obsSend.tls_cipher)).toMatch(/^TLS_/);
		expect(String(obsSend.peer_cert_sha256)).toMatch(/^[0-9a-f]{64}$/);
		for (const s of named(tlsSend, "throughput_sample")) {
			expect(s.tls).toBe(true);
			expect(s.bytes as number).toBeGreaterThan(0);
			expect((s.cpu_user_ns as number) + (s.cpu_sys_ns as number)).toBeGreaterThan(0);
		}

		// TLS 1.3 full-duplex bidi against the very same peer: sees the exact same ephemeral peer cert.
		const tlsBidi = run("net_throughput", timedEnv(peer.port, { LM_PARAM_TLS: "on", LM_PARAM_DIRECTION: "bidi", LM_PARAM_STREAMS: "4", LM_PARAM_DURATION_MS: "400" }));
		expectExit(tlsBidi, 0);
		checkStream(tlsBidi, 2);
		expect(observed(tlsBidi)).toMatchObject({ tls: true, direction: "bidi", tls_version: "TLSv1.3", peer_cert_sha256: obsSend.peer_cert_sha256 });
		for (const s of named(tlsBidi, "throughput_sample")) {
			expect(s.send_bytes as number).toBeGreaterThan(0);
			expect(s.recv_bytes as number).toBeGreaterThan(0);
		}

		// Plaintext client right after TLS on the same peer port.
		const plain = run("net_throughput", timedEnv(peer.port, { LM_PARAM_TLS: "off", LM_PARAM_STREAMS: "2", LM_PARAM_DURATION_MS: "200", LM_SAMPLES: "1" }));
		expectExit(plain, 0);
		checkStream(plain, 1);
		expect(observed(plain).tls).toBe(false);
		expect(await stop(peer.child)).toBe(0);
	});

	test("supports up to 64 concurrent streams cleanly", async () => {
		const peer = await servePeer("net_throughput");
		const r = run("net_throughput", timedEnv(peer.port, { LM_SAMPLES: "1", LM_PARAM_STREAMS: "64", LM_PARAM_DURATION_MS: "300", LM_PARAM_WARMUP_MS: "50" }));
		expectExit(r, 0);
		checkStream(r, 1);
		expect(observed(r).streams).toBe(64);
		expect((named(r, "tcp_info")[0]?.streams as unknown[]).length).toBe(64);
		expect(named(r, "work")[0]?.streams_completed).toBe(64);
		expect(await stop(peer.child)).toBe(0);
	});

	test("enforces exact max_total_bytes in timed bidi TLS mode and across multi-sample send mode without over-accounting", async () => {
		const peer = await servePeer("net_throughput");

		// Case 1: 4-stream TLS 1.3 bidi with a 1 MiB cap: aggregate send + recv must never exceed 1,048,576 bytes.
		for (const samples of [1, 2]) {
			const cap = 1024 * 1024;
			const bidi = run(
				"net_throughput",
				timedEnv(peer.port, {
					LM_SAMPLES: String(samples),
					LM_PARAM_STREAMS: "4",
					LM_PARAM_DIRECTION: "bidi",
					LM_PARAM_TLS: "on",
					LM_PARAM_DURATION_MS: "500",
					LM_PARAM_WARMUP_MS: "50",
					LM_PARAM_MAX_TOTAL_BYTES: String(cap),
					LM_PARAM_CHUNK_BYTES: "131072",
				}),
			);
			expectExit(bidi, 0);
			checkStream(bidi, samples);
			const work = named(bidi, "work")[0]!;
			const sent = work.total_bytes_sent as number;
			const recv = work.total_bytes_received as number;
			expect(sent).toBeGreaterThan(0);
			expect(recv).toBeGreaterThan(0);
			expect(sent + recv).toBeLessThanOrEqual(cap);
			const tpSamples = named(bidi, "throughput_sample");
			expect(tpSamples).toHaveLength(samples);
			for (const s of tpSamples) {
				expect(s.send_bytes as number).toBeGreaterThan(0);
				expect(s.recv_bytes as number).toBeGreaterThan(0);
				expect(s.bytes as number).toBeLessThanOrEqual(cap);
			}
		}

		// Case 2: 2-sample send with 8,192 B cap and 4,096 B chunks: rejected reservations must not exhaust budget before sample 2.
		const sendExact = run(
			"net_throughput",
			timedEnv(peer.port, {
				LM_SAMPLES: "2",
				LM_PARAM_STREAMS: "2",
				LM_PARAM_DIRECTION: "send",
				LM_PARAM_TLS: "off",
				LM_PARAM_DURATION_MS: "500",
				LM_PARAM_WARMUP_MS: "50",
				LM_PARAM_MAX_TOTAL_BYTES: "8192",
				LM_PARAM_CHUNK_BYTES: "4096",
			}),
		);
		expectExit(sendExact, 0);
		checkStream(sendExact, 2);
		const exactSamples = named(sendExact, "throughput_sample");
		expect(exactSamples).toHaveLength(2);
		expect(exactSamples[0]?.send_bytes).toBe(4096);
		expect(exactSamples[1]?.send_bytes).toBe(4096);
		expect(named(sendExact, "work")[0]).toMatchObject({ total_bytes_sent: 8192, total_bytes_received: 0, streams_completed: 4 });

		// Case 3: non-chunk-multiple cap (10,000 B across 2 samples with 4,096 B chunks) exercises partial final frames cleanly.
		const sendPartial = run(
			"net_throughput",
			timedEnv(peer.port, {
				LM_SAMPLES: "2",
				LM_PARAM_STREAMS: "2",
				LM_PARAM_DIRECTION: "send",
				LM_PARAM_TLS: "off",
				LM_PARAM_DURATION_MS: "500",
				LM_PARAM_WARMUP_MS: "0",
				LM_PARAM_MAX_TOTAL_BYTES: "10000",
				LM_PARAM_CHUNK_BYTES: "4096",
			}),
		);
		expectExit(sendPartial, 0);
		checkStream(sendPartial, 2);
		expect(named(sendPartial, "work")[0]?.total_bytes_sent).toBe(10000);
		const partialSamples = named(sendPartial, "throughput_sample");
		expect(partialSamples).toHaveLength(2);
		expect(partialSamples[0]?.send_bytes).toBe(5000);
		expect(partialSamples[1]?.send_bytes).toBe(5000);

		expect(await stop(peer.child)).toBe(0);
	});

	test("bad new parameters are usage errors after `started` alone", () => {
		for (const env of [
			timedEnv("1", { LM_PARAM_DIRECTION: "duplex" }),
			timedEnv("1", { LM_PARAM_TLS: "yes" }),
			timedEnv("1", { LM_PARAM_DURATION_MS: "50" }),
			timedEnv("1", { LM_PARAM_DURATION_MS: "500000" }),
			timedEnv("1", { LM_PARAM_WARMUP_MS: "20000" }),
			timedEnv("1", { LM_PARAM_STREAMS: "65" }),
		]) {
			const r = run("net_throughput", env);
			expectExit(r, 2);
			expect(r.events.map((event) => event.event)).toEqual(["started"]);
		}
	});
});

// ---- net_region_mesh ----

describe.skipIf(!TLS_AVAILABLE)("net_region_mesh", () => {
	const meshEnv = (extra: Record<string, string> = {}) => ({
		LM_SAMPLES: "5",
		LM_PARAM_TARGET_REGION: "eu-west-1",
		LM_PARAM_GAP_MEAN_MS: "2",
		LM_PARAM_BUDGET_SECONDS: "60",
		LM_PARAM_TIMEOUT_MS: "5000",
		LM_PARAM_CA_FILE: ports.ca_file,
		LM_PARAM_RESOLV_CONF: resolvConf,
		LM_SERVICE_ENDPOINT: `https://region.lm.test:${ports.https_port}`,
		...extra,
	});

	test("each sample: DNS, the TCP handshake and the TLS handshake, two histograms, no payload", () => {
		const before = readFileSync(ports.requests, "utf8");
		const r = run("net_region_mesh", meshEnv());
		expectExit(r, 0);
		checkStream(r, 5);
		expect(readFileSync(ports.requests, "utf8")).toBe(before); // not one HTTP request reached the server
		const probes = named(r, "region_probe");
		expect(probes).toHaveLength(6);
		const opened = named(r, "connection_opened");
		const resolved = named(r, "name_resolved");
		const secured = named(r, "connection_secured");
		for (const [i, probe] of probes.entries()) {
			expect(probe).toMatchObject({ status: "ok", address: "127.0.0.1", target_region: "eu-west-1" });
			expect(probe.tcp_rtt_ns).toBe((opened[i]?.t as number) - (resolved[i]?.t as number));
			expect(probe.tls_rtt_ns).toBe((secured[i]?.t as number) - (opened[i]?.t as number));
			expect((probe.peer_chain_sha256 as string[]).length).toBeGreaterThan(0);
			expect((probe.tcp_info as Record<string, number>).pmtu).toBeGreaterThan(0);
		}
		const hist = named(r, "op_histogram") as Histogram[];
		expect(hist.map((h) => h.metric)).toEqual(["tcp_rtt", "tls_rtt"]);
		const counted = probes.slice(1);
		checkHistogram(hist[0] as Histogram, counted.map((p) => p.tcp_rtt_ns as number));
		checkHistogram(hist[1] as Histogram, counted.map((p) => p.tls_rtt_ns as number));
		expect(observed(r)).toMatchObject({ target_region: "eu-west-1", host: "region.lm.test", port: ports.https_port, endpoint_source: "service", probes_succeeded: 5, probes_failed: 0, ended_early: null });
		expect(observed(r).ca_file_sha256).toBe(createHash("sha256").update(readFileSync(ports.ca_file)).digest("hex"));
		expect(String(observed(r).tls_library)).toContain("AWS-LC");
	});

	test("LM_PARAM_ENDPOINT wins over LM_SERVICE_ENDPOINT", () => {
		const r = run("net_region_mesh", meshEnv({ LM_PARAM_ENDPOINT: `https://other.lm.test:${ports.https_port}`, LM_SAMPLES: "2" }));
		expectExit(r, 0);
		checkStream(r, 2);
		expect(observed(r)).toMatchObject({ host: "other.lm.test", endpoint_source: "parameter" });
	});

	test("a name that does not resolve: every probe fails, recorded, and the stream is still whole (exit 4)", () => {
		const r = run("net_region_mesh", meshEnv({ LM_SERVICE_ENDPOINT: `https://nxdomain.lm.test:${ports.https_port}`, LM_SAMPLES: "3" }));
		expectExit(r, 4);
		checkStream(r, 3);
		expect(named(r, "region_probe").every((p) => p.status === "failed" && p.phase === "dns")).toBe(true);
		const empty = named(r, "op_histogram") as Histogram[];
		expect(empty.map((h) => h.count)).toEqual([0, 0]);
		for (const h of empty) checkOpHistogram(h as unknown as Record<string, unknown>);
		expect(observed(r)).toMatchObject({ probes_succeeded: 0, probes_failed: 3 });
	});

	test("a CA that did not sign the server's certificate: verify failures", () => {
		const other = join(scratch, "other-ca.pem");
		spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(scratch, "other-ca.key"), "-out", other, "-days", "1", "-subj", "/CN=another CA"]);
		const r = run("net_region_mesh", meshEnv({ LM_PARAM_CA_FILE: other, LM_SAMPLES: "1" }));
		expectExit(r, 4);
		checkStream(r, 1);
		expect(named(r, "region_probe").every((p) => p.phase === "tls" && p.failure === "verify")).toBe(true);
	});
});

// ---- ec2_launch_probe ----

type Logged = { request_line: string; headers: Array<[string, string]>; body: string };
const logged = (): Logged[] =>
	readFileSync(ports.requests, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Logged);
const form = (r: Logged) => new URLSearchParams(r.body);

/** SigV4 recomputed here from the request as the stand-in received it: the binary signed what it sent. */
function signatureHolds(r: Logged): boolean {
	const header = (name: string) => r.headers.find(([n]) => n.toLowerCase() === name)?.[1] ?? "";
	const auth = header("authorization");
	const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
	if (match === null) return false;
	const [, keyId, date, region, service, signedHeaders, signature] = match as unknown as string[];
	const names = (signedHeaders as string).split(";");
	const canonical = [
		"POST",
		"/",
		"",
		...names.map((name) => `${name}:${header(name).trim().replace(/\s+/g, " ")}`),
		"",
		signedHeaders,
		createHash("sha256").update(r.body).digest("hex"),
	].join("\n");
	const amzDate = header("x-amz-date");
	const scope = `${date}/${region}/${service}/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
	let key: Buffer = createHmac("sha256", `AWS4${SECRET}`).update(date as string).digest();
	for (const part of [region, service, "aws4_request"]) key = createHmac("sha256", key).update(part as string).digest();
	return keyId === KEY_ID && service === "ec2" && region === "us-east-2" && createHmac("sha256", key).update(toSign).digest("hex") === signature;
}

/** Nothing secret in what the binary printed: credentials, and every signature it sent. */
function secretsIn(text: string): string[] {
	const signatures = logged()
		.map((r) => /Signature=([0-9a-f]{64})/.exec(r.headers.find(([n]) => n.toLowerCase() === "authorization")?.[1] ?? "")?.[1])
		.filter((s): s is string => s !== undefined);
	return [KEY_ID, SECRET, TOKEN, "123456789012", ...signatures].filter((secret) => text.toLowerCase().includes(secret.toLowerCase()));
}

describe.skipIf(!TLS_AVAILABLE)("ec2_launch_probe", () => {
	const ec2Env = (scenario: string, extra: Record<string, string> = {}) => ({
		LM_SAMPLES: "3",
		LM_PARAM_MODE: "spot_price",
		LM_PARAM_TARGET_INSTANCE_TYPE: "c8g.2xlarge",
		LM_PARAM_TARGET_ZONE: "us-east-2c",
		LM_PARAM_INTERVAL_MS: "10",
		LM_PARAM_LAUNCH_TIMEOUT_SECONDS: "20",
		LM_PARAM_TIMEOUT_MS: "5000",
		LM_PARAM_BUDGET_SECONDS: "60",
		LM_PARAM_CA_FILE: ports.ca_file,
		LM_PARAM_RESOLV_CONF: resolvConf,
		LM_PARAM_AUTH: "sigv4",
		LM_SERVICE_ENDPOINT: `https://${scenario}.lm.test:${ports.https_port}`,
		LM_SERVICE_REGION: "us-east-2",
		LM_SERVICE_AWS_ACCESS_KEY_ID: KEY_ID,
		LM_SERVICE_AWS_SECRET_ACCESS_KEY: SECRET,
		LM_SERVICE_AWS_SESSION_TOKEN: TOKEN,
		...extra,
	});
	const launchEnv = (scenario: string, extra: Record<string, string> = {}) =>
		ec2Env(scenario, { LM_SAMPLES: "2", LM_PARAM_MODE: "launch_ready", LM_PARAM_IMAGE_ID: "ami-0123456789abcdef0", ...extra });
	const since = (n: number) => logged().slice(n);

	test("spot_price: DescribeSpotPriceHistory and DescribeInstanceTypeOfferings, signed, read-only", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", ec2Env("ec2"));
		expectExit(r, 0);
		checkStream(r, 3);
		expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
		const probes = named(r, "ec2_probe");
		expect(probes).toHaveLength(4);
		for (const p of probes) {
			expect(p).toMatchObject({ mode: "spot_price", spot_price_usd: "0.131500", offering_available: true, capacity_error: false, status: "ok", launch_to_running_ns: null });
		}
		const sent = since(start);
		expect(sent.map((x) => form(x).get("Action"))).toEqual(Array(4).fill(["DescribeSpotPriceHistory", "DescribeInstanceTypeOfferings"]).flat());
		expect(sent.every(signatureHolds)).toBe(true);
		expect(sent.every((x) => x.headers.some(([n, v]) => n === "X-Amz-Security-Token" && v === TOKEN))).toBe(true);
		const [h] = named(r, "op_histogram") as Histogram[];
		expect(h?.metric).toBe("ec2_probe_latency");
		checkHistogram(h as Histogram, probes.slice(1).map((p) => p.api_latency_ns as number));
		expect(observed(r)).toMatchObject({ calls_made: 8, calls_failed: 0, instances_launched: 0 });
	});

	test("launch_ready: RunInstances, polls to running, and always TerminateInstances", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("ec2"));
		expectExit(r, 0);
		checkStream(r, 2);
		expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
		const probes = named(r, "ec2_probe");
		expect(probes).toHaveLength(2);
		for (const p of probes) {
			expect(p).toMatchObject({ mode: "launch_ready", status: "ok", capacity_error: false, last_state: "running" });
			expect(p.launch_to_running_ns as number).toBeGreaterThan(p.api_latency_ns as number);
		}
		const sent = since(start);
		const launched = probes.map((p) => p.instance_id);
		const terminated = sent.filter((x) => form(x).get("Action") === "TerminateInstances").map((x) => form(x).get("InstanceId.1"));
		expect(terminated).toEqual(launched);
		expect(named(r, "ec2_terminate").every((t) => t.confirmed === true)).toBe(true);
		const run0 = form(sent[0] as Logged);
		expect(run0.get("Action")).toBe("RunInstances");
		expect(run0.get("Placement.AvailabilityZone")).toBe("us-east-2c");
		expect(run0.get("InstanceType")).toBe("c8g.2xlarge");
		// Each probe instance ends itself ten minutes after boot if this process cannot end it.
		expect(run0.get("InstanceInitiatedShutdownBehavior")).toBe("terminate");
		expect(Buffer.from(run0.get("UserData") ?? "", "base64").toString("utf8")).toBe("#!/bin/sh\nshutdown -h +10 || poweroff -f\n");
		expect(named(r, "ec2_reconcile")).toEqual([]); // every RunInstances answered with its instance: nothing to look for
		expect(sent.every(signatureHolds)).toBe(true);
		expect(observed(r)).toMatchObject({ instances_launched: 2, instances_terminated: 2, capacity_errors: 0 });
	});

	test("InsufficientInstanceCapacity is recorded as ec2_probe_failed, and the Run exits 4", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("capacity"));
		expectExit(r, 4);
		checkStream(r, 2);
		const failed = named(r, "ec2_probe_failed");
		expect(failed.length).toBe(2);
		for (const f of failed) expect(f).toMatchObject({ action: "RunInstances", status: 500, error_code: "InsufficientInstanceCapacity" });
		expect(named(r, "ec2_probe").every((p) => p.capacity_error === true && p.status === "capacity_error")).toBe(true);
		expect(observed(r)).toMatchObject({ instances_launched: 0, capacity_errors: 2 });
		expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
		// A refusal launched nothing: no lookup by client token follows it.
		expect(since(start).map((x) => form(x).get("Action"))).toEqual(["RunInstances", "RunInstances"]);
		expect(named(r, "ec2_reconcile")).toEqual([]);
	});

	test("a <Message> holding a fake <Code> and <RequestID> (in CDATA and out) ahead of the real <Code>: the real one is read, and nothing in the <Message> is printed", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("cdata", { LM_SAMPLES: "1" }));
		expectExit(r, 4);
		checkStream(r, 1);
		const failed = named(r, "ec2_probe_failed");
		expect(failed.length).toBe(1);
		expect(failed[0]).toMatchObject({ action: "RunInstances", status: 500, error_code: "InsufficientInstanceCapacity", request_id: "99999999-8888-7777-6666-5555aaaabbbb" });
		expect(failed[0]?.error_elements).toEqual(["Response", "Errors", "Error", "Message", "Code", "RequestID"]);
		expect(named(r, "ec2_probe")).toMatchObject([{ capacity_error: true, status: "capacity_error" }]);
		expect(r.stdout + r.stderr).not.toMatch(/FakeCode|FAKE-REQUEST-ID|CDATA/);
		// Read as a refusal, it launched nothing: no lookup by client token follows.
		expect(since(start).map((x) => form(x).get("Action"))).toEqual(["RunInstances"]);
	});

	test("a reconciliation's first pause is at most 8 s, however long interval_ms is", () => {
		// droplag: the first lookup by client token finds nothing, so one pause comes before the second.
		const started = Date.now();
		const r = run("ec2_launch_probe", launchEnv("droplag", { LM_SAMPLES: "1", LM_PARAM_INTERVAL_MS: "20000" }));
		const took = Date.now() - started;
		expectExit(r, 4);
		checkStream(r, 1);
		expect(named(r, "ec2_reconcile")).toMatchObject([{ lookups: 2, instances_found: 1, confirmed: true }]);
		expect(took).toBeGreaterThanOrEqual(8_000);
		expect(took).toBeLessThan(15_000);
	});

	/** The client-token lookups a Run sent, and the tokens of its RunInstances. */
	const lookups = (sent: Logged[]) => sent.filter((x) => form(x).get("Action") === "DescribeInstances" && form(x).get("Filter.1.Name") === "client-token");

	test("a RunInstances with no response: the instance is found by its client token and terminated", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("droprun", { LM_SAMPLES: "1" }));
		expectExit(r, 4);
		checkStream(r, 1);
		const sent = since(start);
		const token = form(sent[0] as Logged).get("ClientToken");
		const sweep = sent.find((x) => form(x).get("Action") === "DescribeInstances");
		expect(sweep && form(sweep).get("Filter.1.Value.1")).toBe(token);
		expect(sent.filter((x) => form(x).get("Action") === "TerminateInstances")).toHaveLength(1);
		expect(named(r, "ec2_terminate")[0]?.confirmed).toBe(true);
		expect(named(r, "ec2_reconcile")).toMatchObject([{ client_token: token, lookups: 1, answered: true, instances_found: 1, confirmed: true }]);
	});

	test("a RunInstances with no response, whose instance the first lookup does not list yet: it is looked up again, found and terminated", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("droplag", { LM_SAMPLES: "2" }));
		expectExit(r, 4);
		checkStream(r, 2);
		const sent = since(start);
		const runs = sent.filter((x) => form(x).get("Action") === "RunInstances");
		expect(runs).toHaveLength(2);
		for (const launched of runs) {
			const token = form(launched).get("ClientToken");
			// The first lookup finds nothing (EC2's reads lag its writes); the second finds the instance.
			expect(lookups(sent).filter((x) => form(x).get("Filter.1.Value.1") === token)).toHaveLength(2);
		}
		const terminated = sent.filter((x) => form(x).get("Action") === "TerminateInstances").map((x) => form(x).get("InstanceId.1"));
		expect(terminated).toHaveLength(2);
		expect(new Set(terminated).size).toBe(2);
		expect(named(r, "ec2_terminate").every((t) => t.confirmed === true)).toBe(true);
		expect(named(r, "ec2_reconcile").map((e) => [e.lookups, e.instances_found, e.confirmed])).toEqual([
			[2, 1, true],
			[2, 1, true],
		]);
		expect(observed(r)).toMatchObject({ instances_launched: 2, instances_terminated: 2, ended_early: null });
	});

	test("a RunInstances answered 2xx with no instance ID, or 500 InternalError: its instance is found by its client token and terminated", () => {
		for (const scenario of ["noid", "internal"]) {
			const start = logged().length;
			const r = run("ec2_launch_probe", launchEnv(scenario, { LM_SAMPLES: "1" }));
			expectExit(r, 4);
			checkStream(r, 1);
			const sent = since(start);
			expect(lookups(sent)).toHaveLength(1);
			expect(sent.filter((x) => form(x).get("Action") === "TerminateInstances")).toHaveLength(1);
			expect(named(r, "ec2_reconcile")).toMatchObject([{ instances_found: 1, confirmed: true }]);
		}
	});

	test("a RunInstances whose outcome stays unknown: five lookups, then the Run stops, launches nothing more, and exits 1", () => {
		const start = logged().length;
		const r = run("ec2_launch_probe", launchEnv("ghost", { LM_SAMPLES: "3" }));
		expectExit(r, 1);
		checkStream(r, 1);
		const sent = since(start);
		expect(sent.filter((x) => form(x).get("Action") === "RunInstances")).toHaveLength(1);
		expect(lookups(sent)).toHaveLength(5);
		expect(named(r, "ec2_reconcile")).toMatchObject([{ lookups: 5, answered: true, instances_found: 0, confirmed: false }]);
		expect(observed(r)).toMatchObject({ samples_not_made: 2, ended_early: "instance_not_confirmed_terminating" });
		expect(r.stderr).toContain("was not confirmed terminating; no other was launched");
	});

	test("an error that echoes the credentials and signature: none of it reaches the stream, and no error message is printed at all", () => {
		const r = run("ec2_launch_probe", ec2Env("leak", { LM_SAMPLES: "1" }));
		expectExit(r, 4);
		checkStream(r, 1);
		expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
		const failed = named(r, "ec2_probe_failed");
		expect(failed.length).toBe(4);
		for (const f of failed) {
			expect(f.error_code).toBe("AuthFailure");
			expect("request_id" in f).toBe(true); // under the guard: this one ends in twelve digits, so the account-ID rule withholds it
			expect(f.error_elements).toEqual(["Response", "Errors", "Error", "Code", "Message", "RequestID"]);
			expect("error_message" in f).toBe(false);
		}
	});

	// A session token as long as a real one is, of digests, so no part of it is in any other text.
	const LONG_TOKEN = Array.from({ length: 12 }, (_, i) => createHash("sha512").update(`ledgermath long session token ${i}`).digest("base64")).join("").slice(0, 1024);

	/** Every 32-byte piece of `secret` found in `text`: none may be. */
	const piecesIn = (text: string, secret: string) => {
		const found: number[] = [];
		for (let i = 0; i + 32 <= secret.length; i++) if (text.includes(secret.slice(i, i + 32))) found.push(i);
		return found;
	};

	test("a <Message> that echoes a 1024-byte session token: not one piece of it, nor its 511-byte prefix, reaches stdout or stderr", () => {
		expect(LONG_TOKEN.length).toBe(1024);
		const r = run("ec2_launch_probe", ec2Env("longleak", { LM_SAMPLES: "1", LM_SERVICE_AWS_SESSION_TOKEN: LONG_TOKEN }));
		expectExit(r, 4);
		checkStream(r, 1);
		const out = r.stdout + r.stderr;
		expect(out).not.toContain(LONG_TOKEN.slice(0, 511));
		expect(piecesIn(out, LONG_TOKEN)).toEqual([]);
		expect(piecesIn(out.toLowerCase(), LONG_TOKEN.toLowerCase())).toEqual([]);
		const failed = named(r, "ec2_probe_failed");
		expect(failed.length).toBe(4);
		for (const f of failed) {
			expect(f.error_code).toBe("AuthFailure");
			expect("error_message" in f).toBe(false);
		}
		// The stand-in did receive it, so it had it to echo.
		expect(logged().at(-1)?.headers.find(([n]) => n === "X-Amz-Security-Token")?.[1]).toBe(LONG_TOKEN);
	});

	test("a <Code> that is a 1024-byte session token: withheld whole, never cut to fit", () => {
		const r = run("ec2_launch_probe", ec2Env("longcode", { LM_SAMPLES: "1", LM_SERVICE_AWS_SESSION_TOKEN: LONG_TOKEN }));
		expectExit(r, 4);
		checkStream(r, 1);
		expect(piecesIn(r.stdout + r.stderr, LONG_TOKEN)).toEqual([]);
		for (const f of named(r, "ec2_probe_failed")) expect(f.error_code).toEqual({ withheld_bytes: 1024 });
	});

	test("turns core files off and makes itself non-dumpable before it reads a credential", async () => {
		const source = readFileSync(join(bench("ec2_launch_probe"), "ec2_launch_probe.c"), "utf8");
		const main = source.slice(source.indexOf("int main("));
		expect(main.indexOf("protect_memory();")).toBeGreaterThan(0);
		expect(main.indexOf("protect_memory();")).toBeLessThan(main.indexOf("read_service();"));
		expect(source).toContain("setrlimit(RLIMIT_CORE, &none)");
		expect(source).toContain("prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)");
		// A peer that takes the connection and never answers holds the probe in its TLS handshake.
		const silent = await countingListener();
		const child = spawn(binary("ec2_launch_probe"), [], { env: ec2Env("silent", { LM_SAMPLES: "1", LM_PARAM_TIMEOUT_MS: "3000", LM_SERVICE_ENDPOINT: `https://silent.lm.test:${silent.port}` }), stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
		for (let i = 0; i < 100 && silent.connections() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(silent.connections()).toBeGreaterThan(0);
		const limits = readFileSync(`/proc/${child.pid}/limits`, "utf8");
		expect(limits).toMatch(/^Max core file size\s+0\s+0\s+bytes\s*$/m);
		if (process.getuid?.() !== 0) {
			// Non-dumpable: its environment, the credentials included, is root's alone to read.
			let code = "";
			try {
				readFileSync(`/proc/${child.pid}/environ`);
			} catch (error) {
				code = (error as NodeJS.ErrnoException).code ?? "";
			}
			expect(code).toBe("EACCES");
		}
		child.kill("SIGKILL");
		await exited;
		silent.server.close();
	});

	test("bad inputs are usage errors after `started` alone", () => {
		for (const env of [launchEnv("ec2", { LM_PARAM_IMAGE_ID: "" }), ec2Env("ec2", { LM_PARAM_MODE: "launch" }), ec2Env("ec2", { LM_SERVICE_AWS_ACCESS_KEY_ID: "short" })]) {
			const r = run("ec2_launch_probe", env);
			expectExit(r, 2);
			expect(r.events.map((event) => event.event)).toEqual(["started"]);
		}
	});
});

// ---- the four pages ----

const PAGE_HEADINGS = ["What a figure means", "What a figure does not show", "Parameters", "Observed values", "Findings", "How it works", "Building and testing"];

/** The README's lines outside fenced code blocks. */
function prose(text: string): string[] {
	let fenced = false;
	return text.split("\n").filter((line) => {
		if (line.trimStart().startsWith("```")) {
			fenced = !fenced;
			return false;
		}
		return !fenced;
	});
}

describe("each README, as its page (tests/benchmark-pages.test.ts's rules, for benchmarks schedule.json does not run yet)", () => {
	for (const name of NAMES) {
		const text = readFileSync(join(bench(name), "README.md"), "utf8");
		test(`${name}: title, one opening paragraph, the seven headings in order, the Series link, no machine path, no HTML`, () => {
			const lines = text.split("\n");
			expect(lines[0]).toBe(`# ${name}`);
			let i = 1;
			while (lines[i]?.trim() === "") i++;
			const start = i;
			while (lines[i] !== undefined && lines[i]?.trim() !== "") {
				expect(lines[i]).not.toMatch(/^ {0,3}([-+*]\s|\d+[.)]\s|>|#|```|<)/);
				i++;
			}
			expect(i).toBeGreaterThan(start);
			while (lines[i]?.trim() === "") i++;
			expect(lines[i]).toBe(`## ${PAGE_HEADINGS[0]}`);
			const p = prose(text);
			expect(p.filter((line) => line.startsWith("## ")).map((line) => line.slice(3))).toEqual(PAGE_HEADINGS);
			expect(p.filter((line) => line.startsWith("# "))).toEqual([`# ${name}`]);
			const from = p.indexOf("## Parameters");
			const to = p.findIndex((line, k) => k > from && line.startsWith("## "));
			expect(p.slice(from, to).join("\n")).toContain(`](https://api.ledgermath.com/v1/benchmarks/${name}.json)`);
			expect(text).not.toContain("/mnt/local/");
			const outside = p.map((line) => line.replace(/`[^`]*`/g, "")).join("\n");
			const tags = [...outside.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)[^>]*>/g)].map((m) => (m[1] as string).toLowerCase());
			expect(tags.filter((tag) => tag !== "details" && tag !== "summary")).toEqual([]);
			expect(text.length).toBeLessThan(6000);
		});
	}
});
