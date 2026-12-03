import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";

import { readRequests as readHttpOps } from "../methods/requests/v2/requests";
import { streamProblems } from "../methods/runs/v1/stream";
import { describeErrors, loadValidators } from "../scripts/check-runs";
import { checkOpHistogram } from "./op-histogram";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const BENCH = (name: string) => join(ROOT, "benchmarks", name);
const BIN = (name: string) => join(BENCH(name), "build", "static", name);
const ARCHIVE = process.env.AWS_LC_ARCHIVE ?? "";
const REQUIRED = process.env.LM_HTTP_GET_REQUIRED === "1";
const HAS_CMAKE = spawnSync("cmake", ["--version"]).status === 0;
const SHARED_AWS_LC_DIR = process.env.AWS_LC_DIR ?? join(BENCH("http_get"), "build", "aws-lc");
const LIBRARY_BUILT = existsSync(join(SHARED_AWS_LC_DIR, "built"));
const AVAILABLE = HAS_CMAKE && ((ARCHIVE !== "" && existsSync(ARCHIVE)) || LIBRARY_BUILT);
if (!AVAILABLE) {
	const why = !HAS_CMAKE ? "cmake is not on PATH" : "AWS_LC_ARCHIVE does not name AWS-LC's source archive";
	if (REQUIRED) throw new Error(`s3-benchmarks tests cannot run: ${why}`);
	console.warn(`skipping s3-benchmarks tests: ${why}`);
}

const BUILD_TIMEOUT_MS = 30 * 60_000;
const RUN_TIMEOUT_MS = 60_000;

const KEY_ID = "ASIAQLEDGERMATHTEST2";
const SECRET = "lmTestSecret/s3benchmarks+abcdefghijklmnopqrstuvwxyz";
const TOKEN = "IQoJb3JpZ2luX2VjEPT//////////wEaCXVzLWVhc3QtMiJHMEUCIQS3EXPRESSTESTTOKEN+xyz/789==";

const scratch = mkdtempSync(join(tmpdir(), "s3-bench-test-"));
const validators = loadValidators();
let standin: ChildProcess | null = null;
let ports = { dns_port: 0, https_port: 0, ca_file: "", requests: "" };
const resolvConf = join(scratch, "resolv.conf");
const outputs: Array<{ label: string; text: string }> = [];

afterAll(() => {
	standin?.kill("SIGTERM");
	rmSync(scratch, { recursive: true, force: true });
});

function makeIn(name: string, ...args: string[]) {
	return spawnSync("make", ["--no-print-directory", "-C", BENCH(name), ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			AWS_LC_ARCHIVE: ARCHIVE,
			AWS_LC_DIR: SHARED_AWS_LC_DIR,
		},
	});
}

beforeAll(async () => {
	if (!AVAILABLE) return;
	for (const name of ["http_get", "http_head", "http_put", "s3_throughput"]) {
		const built = makeIn(name, "BUILD=static");
		if (built.status !== 0) {
			throw new Error(`make -C benchmarks/${name} BUILD=static failed:\n${built.stdout}${built.stderr}`);
		}
	}
	standin = spawn("python3", ["-I", join(import.meta.dir, "s3-benchmarks", "standin.py"), join(scratch, "standin")], {
		stdio: ["pipe", "pipe", "pipe"],
	});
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
type Run = { status: number | null; stdout: string; stderr: string; events: Event[]; label: string };
type Logged = { method: string; target: string; headers: Array<[string, string]>; scenario: string; number: number; body_len: number; body_sha256?: string; body_md5?: string };

/** A PUT of four bytes to the stand-in ("ok" scenario), with If-Match; its status. */
function standinPut(target: string, ifMatch: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connectTls({ host: "127.0.0.1", port: ports.https_port, servername: "ok.s3.lm.test", ca: readFileSync(ports.ca_file) }, () => {
			socket.write(`PUT ${target} HTTP/1.1\r\nHost: ok.s3.lm.test:${ports.https_port}\r\nContent-Length: 4\r\nIf-Match: ${ifMatch}\r\n\r\nabcd`);
		});
		let text = "";
		socket.on("data", (chunk: Buffer) => {
			text += chunk.toString("latin1");
			const status = /^HTTP\/1\.1 (\d{3}) /.exec(text);
			if (status !== null) {
				socket.destroy();
				resolve(Number(status[1]));
			}
		});
		socket.on("error", reject);
	});
}

const standinLog = (): Logged[] =>
	readFileSync(ports.requests, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Logged);

const header = (request: Logged, name: string): string | undefined =>
	request.headers.find(([key]) => key.toLowerCase() === name)?.[1];

function signaturesReceived(): string[] {
	return standinLog()
		.map((req) => header(req, "authorization"))
		.filter((val): val is string => val !== undefined)
		.map((val) => val.replace(/^.*Signature=/, ""));
}

function secretsIn(text: string): string[] {
	const lower = text.toLowerCase();
	return [KEY_ID, SECRET, TOKEN, ...signaturesReceived()].filter((secret) => secret.length > 0 && lower.includes(secret.toLowerCase()));
}

function baseServiceEnv(scenario: string, auth: "sigv4" | "s3express" | "none"): Record<string, string> {
	const env: Record<string, string> = {
		LM_PARAM_CA_FILE: ports.ca_file,
		LM_PARAM_RESOLV_CONF: resolvConf,
		LM_PARAM_AUTH: auth,
		LM_SERVICE_ENDPOINT: `https://${scenario}.s3.lm.test:${ports.https_port}`,
	};
	if (auth !== "none") {
		env.LM_SERVICE_REGION = "us-east-2";
		env.LM_SERVICE_AWS_ACCESS_KEY_ID = KEY_ID;
		env.LM_SERVICE_AWS_SECRET_ACCESS_KEY = SECRET;
		env.LM_SERVICE_AWS_SESSION_TOKEN = TOKEN;
	}
	return env;
}

function runBin(name: string, env: Record<string, string>, args: string[] = []): Run {
	const done = spawnSync(BIN(name), args, { encoding: "utf8", env, timeout: RUN_TIMEOUT_MS });
	const label = `${name} ${args.join(" ")} ${env.LM_SERVICE_ENDPOINT ?? ""}`;
	outputs.push({ label: `${label} stdout`, text: done.stdout }, { label: `${label} stderr`, text: done.stderr });
	const events = done.stdout
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Event);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events, label };
}

function checkStream(r: Run, expectSamples: number | null, expectQuick = false): void {
	expect(r.stdout.endsWith("\n")).toBe(true);
	const args = [join(ROOT, "scripts", "check-events.py")];
	if (expectSamples !== null) args.push("--samples", String(expectSamples));
	if (expectQuick) args.push("--quick");
	const checked = spawnSync("python3", args, { input: r.stdout, encoding: "utf8" });
	expect(`${checked.stdout}${checked.stderr}`).toStartWith("ok:");
	expect(streamProblems(r.events, expectSamples, expectQuick)).toEqual([]);
	for (const event of r.events) {
		if (!validators.event(event)) {
			throw new Error(`${r.label}: ${event.event} breaks schema: ${describeErrors(validators.event)}`);
		}
	}
	expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
}

/** Independent SigV4 verification using node:crypto for any method/service. */
function verifySigV4(req: Logged, service: "s3" | "s3express"): void {
	const auth = header(req, "authorization");
	expect(auth).toBeDefined();
	const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth as string);
	expect(match).not.toBeNull();
	const [, keyId, date, region, svc, signedHeaders, sig] = match as RegExpExecArray;
	expect(keyId).toBe(KEY_ID);
	expect(region).toBe("us-east-2");
	expect(svc).toBe(service);
	const amzDate = header(req, "x-amz-date") as string;
	const payloadHash = header(req, "x-amz-content-sha256") as string;
	const headerNames = (signedHeaders as string).split(";");
	const canonHeaders = headerNames.map((n) => `${n}:${(header(req, n) ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
	const canonReq = `${req.method}\n${req.target}\n\n${canonHeaders}\n${signedHeaders}\n${payloadHash}`;
	const canonHash = createHash("sha256").update(canonReq).digest("hex");
	const scope = `${date}/${region}/${svc}/aws4_request`;
	const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${canonHash}`;
	const hmac = (k: string | Buffer, d: string) => createHmac("sha256", k).update(d).digest();
	const kDate = hmac(`AWS4${SECRET}`, date as string);
	const kRegion = hmac(kDate, region as string);
	const kService = hmac(kRegion, svc as string);
	const kSigning = hmac(kService, "aws4_request");
	const expected = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
	expect(sig).toBe(expected);
}

const of = (r: Run, name: string): Event[] => r.events.filter((e) => e.event === name);
const opening = (r: Run): Record<string, unknown> => (of(r, "observed")[0] as Event).values as Record<string, unknown>;
const closing = (r: Run): Record<string, unknown> => (of(r, "observed")[of(r, "observed").length - 1] as Event).values as Record<string, unknown>;

const MiB = 1024 * 1024;
type Progress = { step_bytes: number; anchor: string; points: Array<[number, number]> };

/** The points of a progress object (benchmarks/harness/c/lm_progress.h): byte counts as given, ns in time order. */
function progressPoints(progress: Progress | undefined, step: number, anchor: string): Array<[number, number]> {
	expect(progress).toBeDefined();
	expect((progress as Progress).step_bytes).toBe(step);
	expect((progress as Progress).anchor).toBe(anchor);
	let previous = 0;
	for (const [ns] of (progress as Progress).points) {
		expect(ns).toBeGreaterThanOrEqual(previous);
		previous = ns;
	}
	return (progress as Progress).points;
}

describe.if(AVAILABLE)("Makefile targets for new S3 benchmarks", () => {
	for (const name of ["http_head", "http_put", "s3_throughput"]) {
		test(`${name}: make -s compiler and make -s resolved succeed`, () => {
			const c = makeIn(name, "-s", "compiler");
			expect(c.status).toBe(0);
			expect(c.stdout.trim().length).toBeGreaterThan(0);
			const res = makeIn(name, "-s", "resolved");
			expect(res.status).toBe(0);
			expect(res.stdout.trim().length).toBeGreaterThan(0);
		});
	}
});

describe.if(AVAILABLE)("http_get: key_pool_size & s3express", () => {
	test("key_pool_size unset omits observed.key_pool_size and fetches key verbatim", () => {
		const before = standinLog().length;
		const r = runBin("http_get", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		expect("key_pool_size" in opening(r)).toBe(false);
		const reqs = standinLog().slice(before);
		expect(reqs.map((x) => x.target)).toEqual(["/http_get/v1/4096", "/http_get/v1/4096", "/http_get/v1/4096"]);
	});

	test("key_pool_size > 0 cycles <key>/%04llu and emits observed.key_pool_size", () => {
		const before = standinLog().length;
		const r = runBin("http_get", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "4",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_KEY_POOL_SIZE: "3",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 4);
		expect(opening(r).key_pool_size).toBe(3);
		const reqs = standinLog().slice(before);
		expect(reqs.map((x) => x.target)).toEqual([
			"/http_get/v1/4096/0000",
			"/http_get/v1/4096/0001",
			"/http_get/v1/4096/0002",
			"/http_get/v1/4096/0000",
			"/http_get/v1/4096/0001",
		]);
		const sentTargets = of(r, "request_sent").map((e) => e.target);
		expect(sentTargets).toEqual(reqs.map((x) => x.target));
	});

	test("aged_days > 0 fetches distinct <key>/<YYYY-MM-DD>/<source_region>-<connection>-r<round>/%04llu keys without wrapping", () => {
		const before = standinLog().length;
		const r = runBin("http_get", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "3",
			LM_SOURCE_REGION: "eu-west-1",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/aged/4096",
			LM_PARAM_KEY_POOL_SIZE: "4",
			LM_PARAM_AGED_DAYS: "2",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 3);
		const obs = opening(r);
		expect(obs.aged_days).toBe(2);
		expect(String(obs.aged_date)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(String(obs.aged_slot)).toMatch(/^eu-west-1-reused-r[0-3]$/);
		const prefix = `/http_get/v1/aged/4096/${obs.aged_date}/${obs.aged_slot}`;
		const reqs = standinLog().slice(before);
		expect(reqs.map((x) => x.target)).toEqual([`${prefix}/0000`, `${prefix}/0001`, `${prefix}/0002`, `${prefix}/0003`]);
	});

	test("aged_days rejects missing key_pool_size or key_pool_size < samples + 1", () => {
		const noPool = runBin("http_get", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "3",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/aged/4096",
			LM_PARAM_AGED_DAYS: "2",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(noPool.status).toBe(2);
		const tooSmall = runBin("http_get", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "3",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/aged/4096",
			LM_PARAM_KEY_POOL_SIZE: "3",
			LM_PARAM_AGED_DAYS: "2",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(tooSmall.status).toBe(2);
	});

	test("auth=s3express signs with service s3express, sends x-amz-s3session-token, and withholds it", () => {
		const before = standinLog().length;
		const r = runBin("http_get", {
			...baseServiceEnv("ok", "s3express"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_KEY_POOL_SIZE: "2",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		const reqs = standinLog().slice(before);
		expect(reqs.length).toBe(3);
		for (const req of reqs) {
			expect(header(req, "x-amz-s3session-token")).toBe(TOKEN);
			expect(header(req, "x-amz-security-token")).toBeUndefined();
			verifySigV4(req, "s3express");
		}
		for (const sent of of(r, "request_sent")) {
			const hdrs = sent.headers as Array<[string, string]>;
			expect(hdrs).toContainEqual(["x-amz-s3session-token", "<withheld>"]);
			expect(hdrs).toContainEqual(["Authorization", "<withheld>"]);
			const signing = sent.signing as Record<string, string>;
			expect(signing.credential_scope).toContain("/us-east-2/s3express/aws4_request");
			expect(signing.signed_headers).toContain("x-amz-s3session-token");
		}
	});

	test("auth=s3express leaks no secret even when server echoes token in 403 body", () => {
		const r = runBin("http_get", {
			...baseServiceEnv("echo", "s3express"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
	});
});

describe.if(AVAILABLE)("http_head", () => {
	test("new connection + sigv4 emits http_op_ended (never response_ended/request_failed)", () => {
		const before = standinLog().length;
		const r = runBin("http_head", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		expect(of(r, "response_ended")).toEqual([]);
		expect(of(r, "request_failed")).toEqual([]);
		const ops = of(r, "http_op_ended");
		expect(ops.length).toBe(3);
		for (const op of ops) {
			expect(op.method).toBe("HEAD");
			expect(op.status).toBe(200);
			expect(op.content_length).toBe(4096);
			expect(typeof op.etag).toBe("string");
			expect(op.tcp_info).toBeDefined();
		}
		const reqs = standinLog().slice(before);
		for (const req of reqs) {
			expect(req.method).toBe("HEAD");
			verifySigV4(req, "s3");
		}
	});

	test("reused connection + key_pool_size + s3express reuses 1 connection", () => {
		const before = standinLog().length;
		const r = runBin("http_head", {
			...baseServiceEnv("ok", "s3express"),
			LM_SAMPLES: "3",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_KEY_POOL_SIZE: "2",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 3);
		expect(opening(r).key_pool_size).toBe(2);
		expect(closing(r).connections_opened).toBe(1);
		expect(closing(r).responses_2xx).toBe(4);
		const reqs = standinLog().slice(before);
		expect(reqs.map((x) => x.target)).toEqual([
			"/http_get/v1/4096/0000",
			"/http_get/v1/4096/0001",
			"/http_get/v1/4096/0000",
			"/http_get/v1/4096/0001",
		]);
		for (const req of reqs) verifySigV4(req, "s3express");
	});

	test("reused connection keeps alive even when HEAD response omits Content-Length", () => {
		const r = runBin("http_head", {
			...baseServiceEnv("headnocl", "none"),
			LM_SAMPLES: "3",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 3);
		expect(closing(r).connections_opened).toBe(1);
		expect(closing(r).responses_2xx).toBe(4);
	});

	test("surplus bytes after HEAD headers fail as protocol error via http_op_failed", () => {
		const r = runBin("http_head", {
			...baseServiceEnv("headsurplus", "sigv4"),
			LM_SAMPLES: "1",
			LM_PARAM_KEY: "http_get/v1/4096",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		expect(of(r, "request_failed")).toEqual([]);
		const fails = of(r, "http_op_failed");
		expect(fails.length).toBe(2);
		expect(fails[0]?.error).toBe("protocol");
	});

	test("--quick mode passes check-events.py --quick", () => {
		const r = runBin("http_head", baseServiceEnv("ok", "sigv4"), ["--quick"]);
		expect(r.status).toBe(0);
		checkStream(r, null, true);
	});
});

describe.if(AVAILABLE)("http_put", () => {
	test("plain PUT (condition=none) uploads Fixture bytes with precomputed SHA-256 and no Expect header", () => {
		const before = standinLog().length;
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "none",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		expect(of(r, "response_ended")).toEqual([]);
		expect(of(r, "request_failed")).toEqual([]);
		const ops = of(r, "http_op_ended");
		expect(ops.length).toBe(3);
		for (const op of ops) {
			expect(op.method).toBe("PUT");
			expect(op.condition).toBe("none");
			expect(op.status).toBe(200);
			expect(op.bytes_sent).toBe(4096);
			expect(typeof op.etag).toBe("string");
		}
		const reqs = standinLog().slice(before);
		expect(reqs.length).toBe(3);
		const nonce = opening(r).run_nonce as string;
		expect(reqs.map((x) => x.target)).toEqual([
			`/scratch/http_put/v1/${nonce}/0`,
			`/scratch/http_put/v1/${nonce}/1`,
			`/scratch/http_put/v1/${nonce}/2`,
		]);
		for (const req of reqs) {
			expect(req.body_len).toBe(4096);
			expect(req.body_sha256).toBe(opening(r).fixture_sha256);
			expect(header(req, "expect")).toBeUndefined();
			verifySigV4(req, "s3");
		}
	});

	test("a 16 MiB PUT on a reused connection, as the schedule runs it, sends the whole Fixture, with its SHA-256, and the stand-in gets every byte", () => {
		const before = standinLog().length;
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "16777216",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "none",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "90",
			LM_PARAM_TIMEOUT_MS: "30000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		const ops = of(r, "http_op_ended");
		expect(ops.length).toBe(3);
		for (const op of ops) {
			expect(op.status).toBe(200);
			expect(op.bytes_sent).toBe(16777216);
			// The body is written 1 MiB at a time: a point after each piece, at each MiB exactly, ns from sample_started.
			const points = progressPoints(op.progress as Progress, MiB, "sample_started");
			expect(points.map(([, bytes]) => bytes)).toEqual(Array.from({ length: 16 }, (_, i) => (i + 1) * MiB));
			const start = of(r, "sample_started").find((e) => e.sample === op.request) as Event;
			expect(start.t + (points.at(-1) as [number, number])[0]).toBeLessThanOrEqual((of(r, "request_sent").find((e) => e.request === op.request) as Event).t);
		}
		const read = readHttpOps(r.events);
		expect(read.problems).toEqual([]);
		expect(read.succeeded.length).toBe(2);
		const reqs = standinLog().slice(before);
		expect(reqs.length).toBe(3);
		const nonce = opening(r).run_nonce as string;
		expect(reqs.map((x) => x.target)).toEqual([0, 1, 2].map((n) => `/scratch/http_put/v1/${nonce}/${n}`));
		for (const req of reqs) {
			expect(req.body_len).toBe(16777216);
			expect(req.body_sha256).toBe(opening(r).fixture_sha256);
			expect(header(req, "content-length")).toBe("16777216");
			verifySigV4(req, "s3");
		}
	});

	test("condition=if_none_match sends If-None-Match: * with s3express and handles 412", () => {
		const before = standinLog().length;
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "s3express"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "if_none_match",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		const reqs = standinLog().slice(before);
		for (const req of reqs) {
			expect(header(req, "if-none-match")).toBe("*");
			expect(header(req, "x-amz-s3session-token")).toBe(TOKEN);
			verifySigV4(req, "s3express");
		}

		const fail = runBin("http_put", {
			...baseServiceEnv("precondfail", "sigv4"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "if_none_match",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(fail.status).toBe(4);
		checkStream(fail, 1);
		const op = of(fail, "http_op_ended")[0] as Event;
		expect(op.status).toBe(412);
		expect((op.error_fields as Record<string, unknown>).Code).toBe("PreconditionFailed");
	});

	test("condition=if_match seeds object outside samples and advances ETag across every CAS PUT", async () => {
		const before = standinLog().length;
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "3",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "if_match",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 3);
		const seeds = of(r, "seed_put");
		expect(seeds.length).toBe(1);
		expect(seeds[0]?.ok).toBe(true);
		const seedEtag = seeds[0]?.etag as string;
		expect(typeof seedEtag).toBe("string");

		const reqs = standinLog().slice(before);
		// 1 seed + 1 warmup + 3 counted = 5 PUTs to the same /cas key
		expect(reqs.length).toBe(5);
		const nonce = opening(r).run_nonce as string;
		for (const req of reqs) {
			expect(req.target).toBe(`/scratch/http_put/v1/${nonce}/cas`);
			verifySigV4(req, "s3");
		}
		expect(header(reqs[0] as Logged, "if-match")).toBeUndefined();
		const ops = of(r, "http_op_ended");
		expect(ops.length).toBe(4);
		// The stand-in's ETags are S3's for a single-part PUT under SSE-S3: the MD5 of the bytes.
		// The seed is the Fixture; every PUT after it carries other bytes, of the same length.
		expect(seedEtag).toBe(`"${reqs[0]?.body_md5}"`);
		expect(reqs[0]?.body_sha256).toBe(opening(r).fixture_sha256 as string);
		expect(opening(r)).toMatchObject({ payload_variation: "tail_xor_put_number", payload_varied_bytes: 8 });
		for (const req of reqs) expect(req.body_len).toBe(4096);
		expect(new Set(reqs.map((req) => req.body_md5)).size).toBe(5);
		// Each timed request must send the previous response's ETag, and get a new, content-derived one.
		let expectedEtag = seedEtag;
		for (let i = 0; i < ops.length; i++) {
			const req = reqs[i + 1] as Logged;
			expect(header(req, "if-match")).toBe(expectedEtag);
			const nextEtag = ops[i]?.etag as string;
			expect(nextEtag).toBe(`"${req.body_md5}"`);
			expect(nextEtag).not.toBe(expectedEtag);
			// Its digests were the bytes it sent (else the stand-in answers 400 BadDigest).
			expect(header(req, "x-amz-content-sha256")).toBe(req.body_sha256);
			expectedEtag = nextEtag;
		}
		// The swap is real: the object's ETag moved on, so the seed's ETag is stale now, and refused.
		const target = `/scratch/http_put/v1/${nonce}/cas`;
		expect(await standinPut(target, seedEtag)).toBe(412);
		expect(await standinPut(target, `"${reqs[1]?.body_md5}"`)).toBe(412);
		expect(await standinPut(target, expectedEtag)).toBe(200);

		// CAS conflict (412) exits 4 and records PreconditionFailed without leaking secrets.
		const conflict = runBin("http_put", {
			...baseServiceEnv("casconflict", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "if_match",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(conflict.status).toBe(4);
		checkStream(conflict, 2);
		expect(of(conflict, "http_op_ended").some((e) => e.status === 412)).toBe(true);
	});

	test("a 2 MiB PUT over new connections: progress from connection_secured, two points", () => {
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: String(2 * MiB),
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "none",
			LM_PARAM_CONNECTION: "new",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "10000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		const ops = of(r, "http_op_ended");
		expect(ops.length).toBe(2);
		for (const op of ops) {
			const points = progressPoints(op.progress as Progress, MiB, "connection_secured");
			expect(points.map(([, bytes]) => bytes)).toEqual([MiB, 2 * MiB]);
			// connection_secured names its connection; request_sent names the request and that connection.
			const sent = of(r, "request_sent").find((e) => e.request === op.request) as Event;
			const secured = of(r, "connection_secured").find((e) => e.connection === sent.connection) as Event;
			expect(secured.t + (points.at(-1) as [number, number])[0]).toBeLessThanOrEqual(sent.t);
		}
		expect(readHttpOps(r.events).problems).toEqual([]);
	});

	test("large payload (131072 B, split header+body path) and --quick succeed", () => {
		const r = runBin("http_put", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_KEY_PREFIX: "scratch/http_put/v1",
			LM_PARAM_CONDITION: "none",
			LM_PARAM_CONNECTION: "reused",
			LM_PARAM_GAP_MEAN_MS: "1",
			LM_PARAM_BUDGET_SECONDS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		expect(closing(r).bytes_sent_total).toBe(2 * 131072);
		// Under 1 MiB: no progress.
		expect(r.events.filter((e) => "progress" in e)).toEqual([]);

		const q = runBin("http_put", baseServiceEnv("ok", "sigv4"), ["--quick"]);
		expect(q.status).toBe(0);
		checkStream(q, null, true);
	});
});

describe.if(AVAILABLE)("s3_throughput", () => {
	test("concurrency=1 streams GETs, verifies Fixture SHA-256, emits throughput_sample & op_histogram", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("ok", "sigv4"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "65536",
			LM_PARAM_KEY: "http_get/v1/65536",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "150",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		expect(of(r, "response_ended")).toEqual([]);
		expect(of(r, "request_failed")).toEqual([]);
		expect(opening(r).bytes_per_repetition).toBe(65536);
		expect(opening(r).concurrency).toBe(1);
		expect(opening(r).stream_buffer_bytes).toBe(65536);
		expect(of(r, "transfer_progress")).toEqual([]); // under 1 MiB: no request is traced
		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(3); // 1 warmup + 2 counted
		for (const s of samples) {
			expect(s.requests_failed).toBe(0);
			expect((s.requests_ok as number)).toBeGreaterThanOrEqual(1);
			expect(s.bytes).toBe((s.requests_ok as number) * 65536);
			expect((s.throughput_bps as number)).toBeGreaterThan(0);
		}
		const hists = of(r, "op_histogram");
		expect(hists.length).toBe(1);
		// The harness's one op_histogram (lm_hist.c), in methods/requests v1's bins.
		const h = checkOpHistogram(hists[0] as Record<string, unknown>);
		expect(h.metric).toBe("get_latency");
		expect(h.interval).toBe("counted_samples");
		// Every verified request of a counted sample, and nothing else.
		const counted = samples.slice(1).reduce((sum, s) => sum + (s.requests_ok as number), 0);
		expect(h.count).toBe(counted);
		expect(h.count).toBeGreaterThanOrEqual(2);
	});

	/** Each sample's transfer_progress events, which lie between its sample_started and its throughput_sample. */
	function tracesBySample(r: Run): Event[][] {
		const bySample: Event[][] = [];
		let open: Event[] | null = null;
		let seenThroughput = false;
		for (const e of r.events) {
			if (e.event === "sample_started") {
				open = [];
				seenThroughput = false;
			} else if (e.event === "throughput_sample") seenThroughput = true;
			else if (e.event === "sample_ended" && open !== null) {
				bySample.push(open);
				open = null;
			} else if (e.event === "transfer_progress") {
				expect(open).not.toBeNull();
				expect(seenThroughput).toBe(false);
				open?.push(e);
			}
		}
		return bySample;
	}

	/** One traced request: its points inside it (after its header block, before its end), each count past its step by less than one read. */
	function expectTrace(e: Event, objectBytes: number): Array<[number, number]> {
		const points = progressPoints(e as unknown as Progress, MiB, "request_start");
		expect(e.head_ns as number).toBeLessThanOrEqual(e.end_ns as number);
		points.forEach(([ns, bytes], i) => {
			expect(ns).toBeGreaterThanOrEqual(e.head_ns as number);
			expect(ns).toBeLessThanOrEqual(e.end_ns as number);
			expect(bytes).toBeGreaterThanOrEqual((i + 1) * MiB);
			expect(bytes).toBeLessThan((i + 1) * MiB + 65536);
			expect(bytes).toBeLessThanOrEqual(e.bytes as number);
		});
		expect(Math.floor((e.bytes as number) / MiB)).toBe(points.length);
		expect(e.bytes as number).toBeLessThanOrEqual(objectBytes);
		return points;
	}

	test("2 MiB objects, concurrency=1: up to 16 traced requests per sample, each with a point per MiB, in the order they started", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("ok", "none"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: String(2 * MiB),
			LM_PARAM_KEY: `http_get/v1/${2 * MiB}`,
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "200",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		const samples = of(r, "throughput_sample");
		const traces = tracesBySample(r);
		expect(traces.length).toBe(3);
		traces.forEach((sample, s) => {
			expect(sample.length).toBe(Math.min(16, (samples[s] as Event).requests_ok as number));
			let previous = 0;
			for (const e of sample) {
				expect(e).toMatchObject({ sample: s, worker: 0, status: 200, outcome: "verified", bytes: 2 * MiB });
				expect(e.t).toBeGreaterThanOrEqual(previous);
				previous = e.t;
				expect(expectTrace(e, 2 * MiB).map(([, bytes]) => bytes).at(-1)).toBe(2 * MiB);
			}
		});
	});

	test("1 MiB objects, concurrency=20: the first 16 workers trace their first request of each sample, the others none", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("ok", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: String(MiB),
			LM_PARAM_KEY: `http_get/v1/${MiB}`,
			LM_PARAM_CONCURRENCY: "20",
			LM_PARAM_DURATION_MS: "200",
			LM_PARAM_TIMEOUT_MS: "10000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		for (const sample of tracesBySample(r)) {
			expect(sample.length).toBe(16);
			expect(sample.map((e) => e.worker as number).sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i));
			for (const e of sample) expect(expectTrace(e, MiB)).toHaveLength(1);
		}
	});

	test("20 bodyless 503s (Content-Length: 0) first take no trace slot: the verified GETs after them are traced", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("busy503", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: String(2 * MiB),
			LM_PARAM_KEY: `http_get/v1/${2 * MiB}`,
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "300",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		checkStream(r, 1);
		const samples = of(r, "throughput_sample");
		const traces = tracesBySample(r);
		expect(traces.length).toBe(2);
		// The stand-in's first 20 GETs (all in the warmup sample) are the 503s.
		const warmup = samples[0] as Event;
		expect(warmup.requests_failed).toBe(20);
		expect(warmup.requests_ok as number).toBeGreaterThan(0);
		traces.forEach((sample, s) => {
			expect(sample.length).toBe(Math.min(16, (samples[s] as Event).requests_ok as number));
			for (const e of sample) {
				expect(e).toMatchObject({ sample: s, worker: 0, status: 200, outcome: "verified", bytes: 2 * MiB });
				expect(expectTrace(e, 2 * MiB).map(([, bytes]) => bytes).at(-1)).toBe(2 * MiB);
			}
		});
	});

	test("a traced request cut off at the hard deadline is written with the points it reached (none) and outcome cut", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("trickle", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: String(MiB),
			LM_PARAM_KEY: `http_get/v1/${MiB}`,
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "1000",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		for (const sample of tracesBySample(r)) {
			expect(sample.length).toBe(1);
			const [e] = sample as [Event];
			expect(e).toMatchObject({ worker: 0, status: 200, outcome: "cut", points: [] });
			expect(e.bytes as number).toBeLessThan(MiB);
			expectTrace(e, MiB);
		}
	});

	test("concurrency=4 with s3express & kept connections", () => {
		const before = standinLog().length;
		const r = runBin("s3_throughput", {
			...baseServiceEnv("ok", "s3express"),
			LM_SAMPLES: "2",
			LM_PARAM_OBJECT_BYTES: "65536",
			LM_PARAM_KEY: "http_get/v1/65536",
			LM_PARAM_CONCURRENCY: "4",
			LM_PARAM_DURATION_MS: "150",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);
		expect(opening(r).concurrency).toBe(4);
		expect(closing(r).body_mismatch).toBe(false);
		expect((closing(r).requests_ok as number)).toBeGreaterThanOrEqual(12);
		const reqs = standinLog().slice(before);
		expect(reqs.length).toBeGreaterThanOrEqual(12);
		// Spot-check first and last request signatures for s3express.
		verifySigV4(reqs[0] as Logged, "s3express");
		verifySigV4(reqs[reqs.length - 1] as Logged, "s3express");
		expect(header(reqs[0] as Logged, "x-amz-s3session-token")).toBe(TOKEN);
	});

	test("handles Connection: close (reopening) and chunked responses", () => {
		const closed = runBin("s3_throughput", {
			...baseServiceEnv("close", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "16384",
			LM_PARAM_KEY: "http_get/v1/16384",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(closed.status).toBe(0);
		checkStream(closed, 1);
		expect((closing(closed).connections_opened as number)).toBeGreaterThan(2);

		const chunked = runBin("s3_throughput", {
			...baseServiceEnv("chunked", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "32768",
			LM_PARAM_KEY: "http_get/v1/32768",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(chunked.status).toBe(0);
		checkStream(chunked, 1);
		expect(closing(chunked).body_mismatch).toBe(false);
	});

	test("wrongbody exits 1 with body_mismatch=true", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("wrongbody", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "16384",
			LM_PARAM_KEY: "http_get/v1/16384",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "80",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(1);
		checkStream(r, 1);
		expect(closing(r).body_mismatch).toBe(true);
	});

	test("a response that trickles in is cut off at the sample's hard deadline (duration_ms + timeout_ms), not read to its end", () => {
		// 64 KiB at 1 KiB every 200 ms would take 12.8 s; no read waits the 1000 ms timeout_ms.
		const started = Date.now();
		const r = runBin("s3_throughput", {
			...baseServiceEnv("trickle", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "65536",
			LM_PARAM_KEY: "http_get/v1/65536",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "1000",
		});
		const took = Date.now() - started;
		expect(r.status).toBe(4);
		checkStream(r, 1);
		expect(opening(r)).toMatchObject({ duration_ms: 100, drain_limit_ms: 1000 });
		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(2);
		for (const s of samples) {
			expect(s).toMatchObject({ requests_ok: 0, requests_failed: 1, requests_cut: 1, bytes: 0 });
			// Cut at about 1100 ms after the sample's start: never sooner, and well before the response's end.
			expect(s.duration_ns as number).toBeGreaterThanOrEqual(1_090_000_000);
			expect(s.duration_ns as number).toBeLessThan(2_500_000_000);
		}
		expect(closing(r)).toMatchObject({ requests_ok: 0, requests_failed: 2, requests_cut_at_deadline: 2, failures: { timeout: 2 } });
		expect(took).toBeLessThan(10_000);
	});

	test("a late reconnect cannot stretch a sample past its hard deadline (duration_ms + timeout_ms), even while another worker's first request is in flight", () => {
		// Two workers. One's first GET trickles (in flight to the deadline); the other's is answered at
		// once with Connection: close, and every later DNS query and handshake takes 900 ms. Before the
		// fix, that worker reconnected after duration_ms (only one request had completed of the two),
		// and its DNS (900 ms) then handshake (900 ms, each read within timeout_ms) ran to about 1.8 s.
		const r = runBin("s3_throughput", {
			...baseServiceEnv("slowreconnect", "none"),
			LM_SAMPLES: "1",
			LM_PARAM_OBJECT_BYTES: "65536",
			LM_PARAM_KEY: "http_get/v1/65536",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "1000",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(2);
		for (const s of samples) {
			expect(s.duration_ns as number).toBeGreaterThanOrEqual(1_090_000_000);
			expect(s.duration_ns as number).toBeLessThan(1_400_000_000);
		}
		// The warmup: one verified GET, then the trickle and the late reconnect, both cut at the deadline.
		expect(samples[0]).toMatchObject({ requests_ok: 1, requests_failed: 2, requests_cut: 2 });
		// The counted sample: both workers reconnect, and both are cut at the deadline mid-setup.
		expect(samples[1]).toMatchObject({ requests_ok: 0, requests_failed: 2, requests_cut: 2 });
	});

	test("--quick caps duration_ms to 200 and defaults to 2 counted samples", () => {
		const r = runBin("s3_throughput", {
			...baseServiceEnv("ok", "sigv4"),
			LM_PARAM_DURATION_MS: "5000",
		}, ["--quick"]);
		expect(r.status).toBe(0);
		checkStream(r, 2, true);
		expect(opening(r).duration_ms).toBe(200);
	});
});

describe("README contract for all 4 S3 benchmarks", () => {
	const PAGE_HEADINGS = [
		"What a figure means",
		"What a figure does not show",
		"Parameters",
		"Observed values",
		"Findings",
		"How it works",
		"Building and testing",
	];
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
	for (const name of ["http_get", "http_head", "http_put", "s3_throughput"]) {
		test(`${name}/README.md satisfies benchmark-pages contract`, () => {
			const text = readFileSync(join(BENCH(name), "README.md"), "utf8");
			const lines = text.split("\n");
			expect(lines[0]).toBe(`# ${name}`);
			const p = prose(text);
			expect(p.filter((l) => l.startsWith("# "))).toEqual([`# ${name}`]);
			expect(p.filter((l) => l.startsWith("## ")).map((l) => l.slice(3))).toEqual(PAGE_HEADINGS);
			const paramStart = p.indexOf("## Parameters");
			const paramEnd = p.findIndex((l, i) => i > paramStart && l.startsWith("## "));
			expect(p.slice(paramStart, paramEnd).join("\n")).toContain(`](https://api.ledgermath.com/v1/benchmarks/${name}.json)`);
			expect(text).not.toContain("/mnt/local/");
			const outsideCode = p.map((l) => l.replace(/`[^`]*`/g, "")).join("\n");
			const tags = [...outsideCode.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)[^>]*>/g)].map((m) => (m[1] as string).toLowerCase());
			expect(tags.filter((t) => t !== "details" && t !== "summary")).toEqual([]);
		});
	}
});

describe.if(AVAILABLE)("secret scan across all outputs", () => {
	test("no credential or signature leaked into any stdout or stderr", () => {
		for (const item of outputs) {
			const found = secretsIn(item.text);
			if (found.length > 0) {
				throw new Error(`secret leaked in ${item.label}: ${found.join(", ")}`);
			}
		}
	});
});
