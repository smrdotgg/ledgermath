import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { streamProblems } from "../methods/runs/v1/stream";

// http_put's absolute exchange deadline. A socket's own timeouts bound each read and write,
// not an exchange: a receiver that takes a 16 MiB PUT's body a little at a time lets every
// write make progress, so no one of them times out, and the PUT could run on until the
// runner kills it, its failure never written. Against the stand-in's "slowread" receiver
// (16 KiB every 50 ms), the exchange must end at timeout_ms from its start, as a failed
// request ("timeout"), and the Run must finish its stream long before that.

setDefaultTimeout(120_000);

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "http_put");
const BIN = join(DIR, "build", "static", "http_put");
const ARCHIVE = process.env.AWS_LC_ARCHIVE ?? "";
const REQUIRED = process.env.LM_HTTP_GET_REQUIRED === "1";
const HAS_CMAKE = spawnSync("cmake", ["--version"]).status === 0;
const SHARED_AWS_LC_DIR = process.env.AWS_LC_DIR ?? join(ROOT, "benchmarks", "http_get", "build", "aws-lc");
const LIBRARY_BUILT = existsSync(join(SHARED_AWS_LC_DIR, "built"));
const AVAILABLE = HAS_CMAKE && ((ARCHIVE !== "" && existsSync(ARCHIVE)) || LIBRARY_BUILT);
if (!AVAILABLE) {
	const why = !HAS_CMAKE ? "cmake is not on PATH" : "AWS_LC_ARCHIVE does not name AWS-LC's source archive";
	if (REQUIRED) throw new Error(`http-put tests cannot run: ${why}`);
	console.warn(`skipping http-put tests: ${why}`);
}

const BUILD_TIMEOUT_MS = 30 * 60_000;
const TIMEOUT_MS = 2_000;
/** What the scheduled 16 MiB Series gives the runner before its kill (schedule.json's timeout_seconds). */
const RUNNER_KILL_MS = 180_000;

const scratch = mkdtempSync(join(tmpdir(), "http-put-test-"));
const resolvConf = join(scratch, "resolv.conf");
let standin: ChildProcess | null = null;
let ports = { dns_port: 0, https_port: 0, ca_file: "" };

afterAll(() => {
	standin?.kill("SIGTERM");
	rmSync(scratch, { recursive: true, force: true });
});

beforeAll(async () => {
	if (!AVAILABLE) return;
	const built = spawnSync("make", ["--no-print-directory", "-C", DIR, "BUILD=static"], {
		encoding: "utf8",
		env: { ...process.env, AWS_LC_ARCHIVE: ARCHIVE, AWS_LC_DIR: SHARED_AWS_LC_DIR },
	});
	if (built.status !== 0) throw new Error(`make -C benchmarks/http_put BUILD=static failed:\n${built.stdout}${built.stderr}`);
	standin = spawn("python3", ["-I", join(import.meta.dir, "s3-benchmarks", "standin.py"), join(scratch, "standin")], { stdio: ["pipe", "pipe", "pipe"] });
	const line = await new Promise<string>((resolve, reject) => {
		let text = "";
		let errors = "";
		standin?.stderr?.on("data", (chunk: Buffer) => {
			errors += chunk.toString();
		});
		standin?.stdout?.on("data", (chunk: Buffer) => {
			text += chunk.toString();
			if (text.includes("\n")) resolve(text.split("\n")[0] as string);
		});
		standin?.on("exit", (code) => reject(new Error(`standin exited ${code}:\n${errors}`)));
	});
	ports = JSON.parse(line);
	writeFileSync(resolvConf, `nameserver 127.0.0.1:${ports.dns_port}\n`);
}, BUILD_TIMEOUT_MS);

type Event = Record<string, unknown> & { event: string; t: number };

describe.if(AVAILABLE)("http_put: an exchange's absolute deadline", () => {
	test("a 16 MiB PUT to a receiver that reads a little at a time fails as timeout at timeout_ms, its failure written, long before the runner's kill", () => {
		const began = performance.now();
		const done = spawnSync(BIN, [], {
			encoding: "utf8",
			timeout: 60_000,
			env: {
				LM_SAMPLES: "1",
				LM_PARAM_OBJECT_BYTES: String(16 * 1024 * 1024),
				LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
				LM_PARAM_CONDITION: "none",
				LM_PARAM_CONNECTION: "reused",
				LM_PARAM_GAP_MEAN_MS: "1",
				LM_PARAM_BUDGET_SECONDS: "60",
				LM_PARAM_TIMEOUT_MS: String(TIMEOUT_MS),
				LM_PARAM_CA_FILE: ports.ca_file,
				LM_PARAM_RESOLV_CONF: resolvConf,
				LM_PARAM_AUTH: "none",
				LM_SERVICE_ENDPOINT: `https://slowread.s3.lm.test:${ports.https_port}`,
			},
		});
		const elapsed = performance.now() - began;
		expect(done.signal, done.stderr).toBeNull();
		const events = done.stdout
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as Event);

		const failed = events.filter((e) => e.event === "http_op_failed");
		expect(failed.length).toBeGreaterThan(0);
		for (const f of failed) expect(f).toEqual(expect.objectContaining({ error: "timeout", phase: "send" }));
		// The body's progress points up to the cut (benchmarks/harness/c/lm_progress.h): each MiB the
		// kernel took before the receiver stopped keeping up, ns from sample_started, never the whole body.
		for (const f of failed) {
			const progress = f.progress as { step_bytes: number; anchor: string; points: Array<[number, number]> };
			expect(progress).toMatchObject({ step_bytes: 1024 * 1024, anchor: "sample_started" });
			const start = events.find((e) => e.event === "sample_started" && e.sample === f.request) as Event;
			let previous = 0;
			progress.points.forEach(([ns, bytes], i) => {
				expect(bytes).toBe((i + 1) * 1024 * 1024);
				expect(ns).toBeGreaterThanOrEqual(previous);
				previous = ns;
			});
			expect(progress.points.length).toBeLessThan(16);
			expect(start.t + previous).toBeLessThanOrEqual(f.t);
		}
		expect(events.some((e) => e.event === "http_op_ended")).toBe(false);
		// Each failed exchange ended within timeout_ms (and a little) of its sample's start.
		const started = new Map(events.filter((e) => e.event === "sample_started").map((e) => [e.sample as number, e.t]));
		for (const f of failed) {
			const t0 = started.get(f.request as number) ?? started.get(f.sample as number);
			expect(t0).toBeDefined();
			expect((f.t - (t0 as number)) / 1e6).toBeLessThan(TIMEOUT_MS + 500);
		}
		// The Run wrote its whole stream, failures counted, and exited 4 (a request failed).
		expect(done.status).toBe(4);
		expect(events.map((e) => e.event)).toContain("finished");
		expect(streamProblems(events, null, false)).toEqual([]);
		// Two exchanges at most (the warm-up and the one sample), each cut at timeout_ms.
		expect(elapsed).toBeLessThan(2 * TIMEOUT_MS + 10_000);
		expect(elapsed).toBeLessThan(RUNNER_KILL_MS / 10);
	});
});
