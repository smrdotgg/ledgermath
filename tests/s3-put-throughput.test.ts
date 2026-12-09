import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureBytes } from "../infra/runs/fixtures";
import { reduceOps } from "../methods/ops/v1/record";
import { streamProblems } from "../methods/runs/v1/stream";
import { describeErrors, loadValidators } from "../scripts/check-runs";
import { checkOpHistogram } from "./op-histogram";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const BENCH = join(ROOT, "benchmarks", "s3_put_throughput");
const BIN = join(BENCH, "build", "static", "s3_put_throughput");
const ARCHIVE = process.env.AWS_LC_ARCHIVE ?? "";
const REQUIRED = process.env.LM_HTTP_GET_REQUIRED === "1";
const HAS_CMAKE = spawnSync("cmake", ["--version"]).status === 0;
const SHARED_AWS_LC_DIR = process.env.AWS_LC_DIR ?? join(ROOT, "benchmarks", "http_get", "build", "aws-lc");
const LIBRARY_BUILT = existsSync(join(SHARED_AWS_LC_DIR, "built"));
const AVAILABLE = LIBRARY_BUILT || (HAS_CMAKE && ARCHIVE !== "" && existsSync(ARCHIVE));
if (!AVAILABLE) {
	const why = !HAS_CMAKE ? "cmake is not on PATH and no prebuilt AWS_LC_DIR exists" : "AWS_LC_ARCHIVE does not name AWS-LC's source archive";
	if (REQUIRED) throw new Error(`s3-put-throughput tests cannot run: ${why}`);
	console.warn(`skipping s3-put-throughput tests: ${why}`);
}

const BUILD_TIMEOUT_MS = 30 * 60_000;
const RUN_TIMEOUT_MS = 60_000;

const KEY_ID = "ASIAQLEDGERMATHTEST9";
const SECRET = "lmTestSecret/s3putthroughput+abcdefghijklmnopqrstuvwxyz";
const TOKEN = "IQoJb3JpZ2luX2VjEPT//////////wEaCXVzLWVhc3QtMiJHMEUCIQS3PUTEXPRESSTOKEN+xyz/789==";

const scratch = mkdtempSync(join(tmpdir(), "s3-put-throughput-test-"));
const validators = loadValidators();
let standin: ChildProcess | null = null;
let ports = { dns_port: 0, https_port: 0, http_port: 0, ca_file: "", requests: "" };
const resolvConf = join(scratch, "resolv.conf");

afterAll(() => {
	standin?.kill("SIGTERM");
	rmSync(scratch, { recursive: true, force: true });
});

function makeBench(...args: string[]) {
	return spawnSync("make", ["--no-print-directory", "-C", BENCH, ...args], {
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
	const built = makeBench("BUILD=static");
	if (built.status !== 0) {
		throw new Error(`make -C benchmarks/s3_put_throughput BUILD=static failed:\n${built.stdout}${built.stderr}`);
	}
	standin = spawn("python3", ["-I", join(import.meta.dir, "s3-put-throughput", "standin.py"), join(scratch, "standin")], {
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
type Logged = {
	scheme: string;
	local_ip: string;
	method: string;
	target: string;
	path: string;
	query: string;
	headers: Array<[string, string]>;
	scenario: string;
	number: number;
	body_len: number;
	body_text?: string;
	body_sha256?: string;
	body_crc32c?: string;
};

const standinLog = (): Logged[] =>
	readFileSync(ports.requests, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Logged);

async function standinState(): Promise<{ objects: string[]; uploads: string[] }> {
	const res = await fetch(`http://127.0.0.1:${ports.http_port}/__state__`);
	return (await res.json()) as { objects: string[]; uploads: string[] };
}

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

function baseEnv(scenario: string, auth: "sigv4" | "s3express" | "none", scheme: "https" | "http" = "https"): Record<string, string> {
	const port = scheme === "http" ? ports.http_port : ports.https_port;
	const env: Record<string, string> = {
		LM_PARAM_CA_FILE: ports.ca_file,
		LM_PARAM_RESOLV_CONF: resolvConf,
		LM_PARAM_AUTH: auth,
		LM_PARAM_SCHEME: scheme,
		LM_PARAM_KEY_PREFIX: "scratch/s3_put_throughput/v1",
		LM_PARAM_KEY_MODE: "single_prefix",
		LM_PARAM_PAYLOAD_HASH: "unsigned",
		LM_SERVICE_ENDPOINT: `${scheme}://${scenario}.s3.lm.test:${port}`,
	};
	if (auth !== "none") {
		env.LM_SERVICE_REGION = "us-east-2";
		env.LM_SERVICE_AWS_ACCESS_KEY_ID = KEY_ID;
		env.LM_SERVICE_AWS_SECRET_ACCESS_KEY = SECRET;
		env.LM_SERVICE_AWS_SESSION_TOKEN = TOKEN;
	}
	return env;
}

function runBin(env: Record<string, string>, args: string[] = []): Run {
	const done = spawnSync(BIN, args, { encoding: "utf8", env, timeout: RUN_TIMEOUT_MS });
	const label = `s3_put_throughput ${args.join(" ")} ${env.LM_SERVICE_ENDPOINT ?? ""}`;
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
		const name = event.event;
		if (!validators.event(event)) {
			throw new Error(`${r.label}: ${name} breaks schema: ${describeErrors(validators.event)}`);
		}
	}
	expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
}

/** Independent SigV4 verification for any S3 verb/path/query (including ?uploads and ?partNumber=N&uploadId=ID). */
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
	const canonQuery = req.query === "uploads" ? "uploads=" : req.query;
	const canonReq = `${req.method}\n${req.path}\n${canonQuery}\n${canonHeaders}\n${signedHeaders}\n${payloadHash}`;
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

/** Independent Castagnoli CRC32C (RFC 3720) in TypeScript for verification. */
function crc32cBase64(data: Uint8Array): string {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let i = 0; i < 8; i++) crc = (crc & 1) !== 0 ? (0x82f63b78 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
	}
	crc = (~crc) >>> 0;
	const out = Buffer.alloc(4);
	out.writeUInt32BE(crc, 0);
	return out.toString("base64");
}

const of = (r: Run, name: string): Event[] => r.events.filter((e) => e.event === name);
const opening = (r: Run): Record<string, unknown> => (of(r, "observed")[0] as Event).values as Record<string, unknown>;
const closing = (r: Run): Record<string, unknown> => (of(r, "observed")[of(r, "observed").length - 1] as Event).values as Record<string, unknown>;

describe.if(AVAILABLE)("s3_put_throughput Makefile", () => {
	test("make -s compiler and make -s resolved succeed", () => {
		const c = makeBench("-s", "compiler");
		expect(c.status).toBe(0);
		expect(c.stdout.trim().length).toBeGreaterThan(0);
		const res = makeBench("-s", "resolved");
		expect(res.status).toBe(0);
		expect(res.stdout.trim().length).toBeGreaterThan(0);
	});
});

describe.if(AVAILABLE)("s3_put_throughput: put mode", () => {
	test("parallel PUT over HTTPS + sigv4 + UNSIGNED-PAYLOAD spreads across DNS VIPs and cleans up every key", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("ok", "sigv4", "https"),
			LM_SAMPLES: "2",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/s3_put_throughput/v1",
			LM_PARAM_KEY_MODE: "single_prefix",
			LM_PARAM_CONCURRENCY: "4",
			LM_PARAM_DURATION_MS: "120",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);

		const obs0 = opening(r);
		expect(obs0.bytes_per_repetition).toBe(4096);
		expect(obs0.mode).toBe("put");
		expect(obs0.concurrency).toBe(4);
		expect(obs0.key_mode).toBe("single_prefix");
		expect(obs0.scheme).toBe("https");
		expect(obs0.payload_hash).toBe("unsigned");
		expect(obs0.stream_buffer_bytes).toBe(65536);

		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(3); // 1 warmup + 2 counted
		for (const s of samples) {
			expect(s.mode).toBe("put");
			expect(s.requests_failed).toBe(0);
			expect(s.requests_ok as number).toBeGreaterThanOrEqual(4);
			expect(s.bytes).toBe((s.requests_ok as number) * 4096);
			expect(s.throughput_bps as number).toBeGreaterThan(0);
			expect(Array.isArray(s.per_second_bps)).toBe(true);
			expect((s.per_second_bps as number[]).length).toBeGreaterThanOrEqual(1);
			expect(typeof s.cpu_user_ns).toBe("number");
			expect(typeof s.cpu_sys_ns).toBe("number");
		}

		const hists = of(r, "op_histogram");
		expect(hists.length).toBe(1);
		const h = checkOpHistogram(hists[0] as Record<string, unknown>);
		expect(h.metric).toBe("put_latency");
		expect(h.interval).toBe("counted_samples");
		const countedOk = samples.slice(1).reduce((sum, s) => sum + (s.requests_ok as number), 0);
		expect(h.count).toBe(countedOk);

		const obs1 = closing(r);
		expect(obs1.requests_failed).toBe(0);
		expect(obs1.distinct_ips_connected).toBe(2);
		expect(obs1.cleanup_deleted).toBe(obs1.requests_ok);
		expect(obs1.cleanup_failed).toBe(0);

		const reqs = standinLog().slice(before);
		const puts = reqs.filter((x) => x.method === "PUT");
		const deletes = reqs.filter((x) => x.method === "DELETE");
		expect(puts.length).toBe(obs1.requests_ok as number);
		expect(deletes.length).toBe(puts.length);
		expect(new Set(puts.map((x) => x.path)).size).toBe(puts.length); // every PUT used a unique key
		expect(new Set(puts.map((x) => x.local_ip))).toEqual(new Set(["127.0.0.1", "127.0.0.2"]));
		for (const req of puts.slice(0, 8)) {
			expect(header(req, "x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
			verifySigV4(req, "s3");
		}
		for (const req of deletes.slice(0, 8)) verifySigV4(req, "s3");

		// Stand-in holds zero leftover objects after cleanup!
		expect(await standinState()).toEqual({ objects: [], uploads: [] });

		// Method ops_v1 cleanly reduces the stdout stream.
		const opsRec = reduceOps(new TextEncoder().encode(r.stdout));
		expect(opsRec.problems).toEqual([]);
		expect(opsRec.holds_ops).toBe(true);
		expect(opsRec.bytes_per_second_from).toBe("throughput_samples");
		expect(opsRec.bytes_per_second as number).toBeGreaterThan(0);
	});

	test("spread_prefix + s3express + crc32c spreads keys across hex prefixes and verifies CRC32C", async () => {
		const before = standinLog().length;
		const expectedCrc = crc32cBase64(fixtureBytes(4096));
		const r = runBin({
			...baseEnv("ok", "s3express", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_KEY_PREFIX: "scratch/s3_put_throughput/v1",
			LM_PARAM_KEY_MODE: "spread_prefix",
			LM_PARAM_CONCURRENCY: "4",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "crc32c",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		expect(opening(r).payload_crc32c).toBe(expectedCrc);

		const reqs = standinLog().slice(before);
		const puts = reqs.filter((x) => x.method === "PUT");
		expect(puts.length).toBeGreaterThanOrEqual(8);
		const shards = new Set<string>();
		const nonce = opening(r).run_nonce as string;
		for (const req of puts) {
			const m = new RegExp(`^/scratch/s3_put_throughput/v1/([0-9a-f]{2})/${nonce}/s\\d+/w\\d+/\\d+$`).exec(req.path);
			expect(m).not.toBeNull();
			shards.add(m?.[1] as string);
			expect(header(req, "x-amz-s3session-token")).toBe(TOKEN);
			expect(header(req, "x-amz-security-token")).toBeUndefined();
			expect(header(req, "x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
			expect(header(req, "x-amz-checksum-crc32c")).toBe(expectedCrc);
			expect(req.body_crc32c).toBe(expectedCrc);
		}
		verifySigV4(puts[0] as Logged, "s3express");
		expect(shards.size).toBeGreaterThanOrEqual(4);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("streaming > 64 KiB payload (262144 B) with payload_hash=sha256 matches Fixture SHA-256 byte-for-byte", async () => {
		const before = standinLog().length;
		const expectedSha = createHash("sha256").update(fixtureBytes(262144)).digest("hex");
		const r = runBin({
			...baseEnv("ok", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "262144",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "80",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "sha256",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		expect(opening(r).payload_sha256).toBe(expectedSha);

		const puts = standinLog().slice(before).filter((x) => x.method === "PUT");
		expect(puts.length).toBeGreaterThanOrEqual(4);
		for (const req of puts) {
			expect(req.body_len).toBe(262144);
			expect(req.body_sha256).toBe(expectedSha);
			expect(header(req, "x-amz-content-sha256")).toBe(expectedSha);
		}
		verifySigV4(puts[0] as Logged, "s3");
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("scheme=http runs plaintext HTTP with SigV4 + sha256 payload hash and omits TLS offer fields", async () => {
		const before = standinLog().length;
		const expectedSha = createHash("sha256").update(fixtureBytes(4096)).digest("hex");
		const r = runBin({
			...baseEnv("ok", "sigv4", "http"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "80",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "sha256",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		expect(opening(r).scheme).toBe("http");
		expect(opening(r).payload_hash).toBe("sha256");
		expect("tls_library" in opening(r)).toBe(false);
		const reqs = standinLog().slice(before);
		expect(reqs.length).toBeGreaterThan(0);
		for (const req of reqs) expect(req.scheme).toBe("http");
		const puts = reqs.filter((x) => x.method === "PUT");
		expect(puts.length).toBeGreaterThan(0);
		expect(header(puts[0] as Logged, "x-amz-content-sha256")).toBe(expectedSha);
		verifySigV4(puts[0] as Logged, "s3");
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("scheme=http rejects unsigned/crc32c payload_hash with signed auth (exit 2), while auth=none still allows both", async () => {
		for (const auth of ["sigv4", "s3express"] as const) {
			for (const payloadHash of ["unsigned", "crc32c"] as const) {
				const done = spawnSync(BIN, [], {
					encoding: "utf8",
					env: {
						...baseEnv("ok", auth, "http"),
						LM_SAMPLES: "1",
						LM_PARAM_MODE: "put",
						LM_PARAM_OBJECT_BYTES: "4096",
						LM_PARAM_CONCURRENCY: "2",
						LM_PARAM_DURATION_MS: "80",
						LM_PARAM_TIMEOUT_MS: "5000",
						LM_PARAM_PAYLOAD_HASH: payloadHash,
					},
					timeout: RUN_TIMEOUT_MS,
				});
				expect(done.status, `scheme=http auth=${auth} payload_hash=${payloadHash}`).toBe(2);
				expect(done.stderr).toContain("payload_hash must be sha256");
			}
		}
		for (const payloadHash of ["unsigned", "crc32c"] as const) {
			const r = runBin({
				...baseEnv("ok", "none", "http"),
				LM_SAMPLES: "1",
				LM_PARAM_MODE: "put",
				LM_PARAM_OBJECT_BYTES: "4096",
				LM_PARAM_CONCURRENCY: "2",
				LM_PARAM_DURATION_MS: "60",
				LM_PARAM_TIMEOUT_MS: "5000",
				LM_PARAM_PAYLOAD_HASH: payloadHash,
			});
			expect(r.status, `scheme=http auth=none payload_hash=${payloadHash}: ${r.stderr}`).toBe(0);
			checkStream(r, 1);
		}
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});
	test("failed >= 4 MiB PUT never inflates per_second_bps (consistent confirmed-response accounting)", async () => {
		const r = runBin({
			...baseEnv("putfail", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: String(5 * 1024 * 1024),
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		for (const s of of(r, "throughput_sample")) {
			expect(s.requests_ok).toBe(0);
			expect(s.requests_failed as number).toBeGreaterThan(0);
			expect(s.bytes).toBe(0);
			for (const bps of s.per_second_bps as number[]) {
				expect(bps).toBe(0);
			}
		}
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("timed PUT with HTTP 200 completions and in-flight streams cut at drain deadline reports requests_cut_at_deadline > 0, requests_failed == 0, and exits 0; all-cut sample still exits 4", async () => {
		const cutOk = runBin({
			...baseEnv("cutafterok", "none", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "300",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(cutOk.status).toBe(0);
		checkStream(cutOk, 1);
		const okSamples = of(cutOk, "throughput_sample");
		expect(okSamples.length).toBe(2);
		for (const s of okSamples) {
			expect(s).toMatchObject({ requests_ok: 1, requests_failed: 0, requests_cut: 1, bytes: 4096 });
		}
		expect(closing(cutOk)).toMatchObject({ requests_ok: 2, requests_failed: 0, requests_cut_at_deadline: 2, failures: {} });

		const allCut = runBin({
			...baseEnv("alwaysstall", "none", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_DURATION_MS: "100",
			LM_PARAM_TIMEOUT_MS: "250",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(allCut.status).toBe(4);
		checkStream(allCut, 1);
		for (const s of of(allCut, "throughput_sample")) {
			expect(s).toMatchObject({ requests_ok: 0, requests_failed: 0, requests_cut: 1, bytes: 0 });
		}
		expect(closing(allCut)).toMatchObject({ requests_ok: 0, requests_failed: 0, requests_cut_at_deadline: 2, failures: {} });
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("sustained 503 SlowDown triggers exponential jittered backoff without tight-looping or overrunning the deadline", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("always503", "none", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_CONCURRENCY: "4",
			LM_PARAM_DURATION_MS: "300",
			LM_PARAM_TIMEOUT_MS: "2000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(2); // 1 warmup + 1 counted
		for (const s of samples) {
			expect(s.requests_ok).toBe(0);
			expect(s.requests_failed as number).toBeGreaterThanOrEqual(4);
			expect(s.duration_ns as number).toBeLessThan(650_000_000);
		}
		const obs1 = closing(r);
		const count503 = (obs1.statuses as Record<string, number>)["503"] ?? 0;
		expect(count503).toBe(obs1.requests_failed as number);
		expect(count503).toBeGreaterThanOrEqual(8);
		expect(count503).toBeLessThan(250);
		const puts = standinLog().slice(before).filter((x) => x.method === "PUT");
		expect(puts.length).toBe(count503);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});
});

describe.if(AVAILABLE)("s3_put_throughput: mpu mode", () => {
	test("rejects multi-part MPU with part_bytes < 5 MiB (real S3 minimum part size)", () => {
		const done = spawnSync(BIN, [], {
			encoding: "utf8",
			env: {
				...baseEnv("ok", "sigv4", "https"),
				LM_SAMPLES: "1",
				LM_PARAM_MODE: "mpu",
				LM_PARAM_OBJECT_BYTES: "300000",
				LM_PARAM_PART_BYTES: "65536",
				LM_PARAM_CONCURRENCY: "2",
				LM_PARAM_TIMEOUT_MS: "5000",
			},
			timeout: RUN_TIMEOUT_MS,
		});
		expect(done.status).toBe(2);
		expect(done.stderr).toContain("5242880");
	});

	test("end-to-end legal uneven multi-part upload (5 MiB + 128 KiB) signs, completes, measures phases, and deletes object", async () => {
		const before = standinLog().length;
		const partBytes = 5 * 1024 * 1024;
		const tailBytes = 128 * 1024;
		const objectBytes = partBytes + tailBytes;
		const r = runBin({
			...baseEnv("ok", "sigv4", "https"),
			LM_SAMPLES: "2",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: String(objectBytes),
			LM_PARAM_PART_BYTES: String(partBytes),
			LM_PARAM_KEY_PREFIX: "scratch/s3_put_throughput/v1",
			LM_PARAM_KEY_MODE: "spread_prefix",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_TIMEOUT_MS: "10000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(0);
		checkStream(r, 2);

		const obs0 = opening(r);
		expect(obs0.mode).toBe("mpu");
		expect(obs0.bytes_per_repetition).toBe(objectBytes);
		expect(obs0.part_bytes).toBe(partBytes);
		expect(obs0.num_parts).toBe(2);
		expect(obs0.complete_timeout_ms).toBe(120000);

		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(3); // 1 warmup + 2 counted
		for (const s of samples) {
			expect(s.mode).toBe("mpu");
			expect(s.complete_ok).toBe(true);
			expect(s.parts_ok).toBe(2);
			expect(s.parts_failed).toBe(0);
			expect(s.bytes).toBe(objectBytes);
			expect(s.throughput_bps as number).toBeGreaterThan(0);
			expect(s.create_ns as number).toBeGreaterThan(0);
			expect(s.upload_parts_ns as number).toBeGreaterThan(0);
			expect(s.complete_ns as number).toBeGreaterThan(0);
			expect(typeof s.tail_drag_ns).toBe("number");
			expect(Array.isArray(s.per_second_bps)).toBe(true);
			expect(typeof s.cpu_user_ns).toBe("number");
			expect(typeof s.cpu_sys_ns).toBe("number");
		}

		const hists = of(r, "op_histogram");
		expect(hists.length).toBe(1);
		const h = checkOpHistogram(hists[0] as Record<string, unknown>);
		expect(h.metric).toBe("part_latency");
		expect(h.count).toBe(2 * 2); // 2 counted samples * 2 parts

		const obs1 = closing(r);
		expect(obs1.requests_ok).toBe(3);
		expect(obs1.requests_failed).toBe(0);
		expect(obs1.cleanup_deleted).toBe(3);
		expect(obs1.cleanup_aborted).toBe(0);
		expect(obs1.cleanup_failed).toBe(0);
		expect(obs1.complete_xml_errors).toBe(0);

		const reqs = standinLog().slice(before);
		const creates = reqs.filter((x) => x.method === "POST" && x.query === "uploads");
		const parts = reqs.filter((x) => x.method === "PUT" && x.query.includes("partNumber="));
		const completes = reqs.filter((x) => x.method === "POST" && x.query.startsWith("uploadId="));
		const deletes = reqs.filter((x) => x.method === "DELETE" && x.query === "");
		expect(creates.length).toBe(3);
		expect(parts.length).toBe(6);
		expect(completes.length).toBe(3);
		expect(deletes.length).toBe(3);
		expect(parts.map((p) => p.body_len).sort((a, b) => a - b)).toEqual([
			tailBytes,
			tailBytes,
			tailBytes,
			partBytes,
			partBytes,
			partBytes,
		]);

		// Verify SigV4 on every MPU lifecycle verb (including percent-encoded special chars in UploadId!).
		for (const req of [...creates, ...parts, ...completes, ...deletes]) {
			verifySigV4(req, "s3");
		}
		expect(parts[0]?.query).toContain("%2B"); // '+' in UploadId percent-encoded
		expect(parts[0]?.query).toContain("%2F"); // '/' in UploadId percent-encoded
		expect(parts[0]?.query).toContain("%3D"); // '=' in UploadId percent-encoded
		expect(completes[0]?.body_text).toContain("<ETag>&quot;"); // opaque ETag quotes XML-escaped

		// Zero orphan objects or incomplete uploads!
		expect(await standinState()).toEqual({ objects: [], uploads: [] });

		// Method ops_v1 reduces MPU runs cleanly.
		const opsRec = reduceOps(new TextEncoder().encode(r.stdout));
		expect(opsRec.problems).toEqual([]);
		expect(opsRec.bytes_per_second_from).toBe("throughput_samples");
		expect(opsRec.bytes_per_second as number).toBeGreaterThan(0);
	});

	test("MPU with s3express + crc32c + chunked CompleteMultipartUpload response succeeds and cleans up", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("chunkedcomplete", "s3express", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "262144", // legal 1-part MPU
			LM_PARAM_PART_BYTES: "262144",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "crc32c",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		const reqs = standinLog().slice(before);
		const create = reqs.find((x) => x.method === "POST" && x.query === "uploads") as Logged;
		expect(header(create, "x-amz-checksum-algorithm")).toBe("CRC32C");
		expect(header(create, "x-amz-s3session-token")).toBe(TOKEN);
		verifySigV4(create, "s3express");
		for (const req of reqs) verifySigV4(req, "s3express");
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("XML entity decoding in UploadId and XML escaping of opaque ETag in CompleteMultipartUpload", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("xmlentities", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072", // legal 1-part MPU
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		const reqs = standinLog().slice(before);
		const parts = reqs.filter((x) => x.method === "PUT" && x.query.includes("partNumber="));
		const completes = reqs.filter((x) => x.method === "POST" && x.query.startsWith("uploadId="));
		expect(parts.length).toBe(2);
		expect(completes.length).toBe(2);
		// Decoded UploadId contained '+', '/', '&', '<', '>', '"', '\'' and must be percent-encoded cleanly:
		expect(parts[0]?.query).toContain("%2B");
		expect(parts[0]?.query).toContain("%2F");
		expect(parts[0]?.query).toContain("%26a%3Cb%3E%22%27");
		// ETag `"etag&<part1>'"` must be XML-escaped in CompleteMultipartUpload XML body:
		expect(completes[0]?.body_text).toContain("<ETag>&quot;etag&amp;&lt;part1&gt;&apos;&quot;</ETag>");
		for (const req of reqs) verifySigV4(req, "s3");
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("CreateMultipartUpload returning HTTP 200 with XML <Error> is rejected cleanly", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("create200error", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		const reqs = standinLog().slice(before);
		expect(reqs.filter((x) => x.method === "PUT").length).toBe(0);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("S3 HTTP 200 CompleteMultipartUpload with XML <Error> fails sample, exits 4, and calls AbortMultipartUpload", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("complete200error", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);

		const samples = of(r, "throughput_sample");
		expect(samples.length).toBe(2);
		for (const s of samples) {
			expect(s.complete_ok).toBe(false);
			expect(s.bytes).toBe(0);
			expect(s.requests_failed).toBe(1);
		}
		const obs1 = closing(r);
		expect(obs1.complete_xml_errors).toBe(2);
		expect(obs1.cleanup_aborted).toBe(2);
		expect(obs1.cleanup_deleted).toBe(0);

		const aborts = standinLog().slice(before).filter((x) => x.method === "DELETE" && x.query.startsWith("uploadId="));
		expect(aborts.length).toBe(2);
		for (const ab of aborts) verifySigV4(ab, "s3");
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("ambiguous CompleteMultipartUpload failure (committed then socket reset) attempts BOTH AbortMultipartUpload and DeleteObject", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("completecommitreset", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);

		const reqs = standinLog().slice(before);
		const aborts = reqs.filter((x) => x.method === "DELETE" && x.query.startsWith("uploadId="));
		const deletes = reqs.filter((x) => x.method === "DELETE" && x.query === "");
		expect(aborts.length).toBe(2);
		expect(deletes.length).toBe(2);
		expect(closing(r).cleanup_failed).toBe(0);
		// Committed orphan object was deleted!
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("ambiguous CompleteMultipartUpload failure (uncommitted then socket reset) attempts BOTH AbortMultipartUpload and DeleteObject", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("completeabortreset", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);

		const reqs = standinLog().slice(before);
		const aborts = reqs.filter((x) => x.method === "DELETE" && x.query.startsWith("uploadId="));
		const deletes = reqs.filter((x) => x.method === "DELETE" && x.query === "");
		expect(aborts.length).toBe(2);
		expect(deletes.length).toBe(2);
		expect(closing(r).cleanup_failed).toBe(0);
		// Open multipart upload was aborted!
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("CompleteMultipartUpload honors dedicated complete_timeout_ms longer than timeout_ms with whitespace keepalives", async () => {
		const r = runBin({
			...baseEnv("slowcomplete", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "131072",
			LM_PARAM_PART_BYTES: "131072",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "250", // shorter than 600ms slowcomplete!
			LM_PARAM_COMPLETE_TIMEOUT_MS: "3000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		expect(opening(r).complete_timeout_ms).toBe(3000);
		for (const s of of(r, "throughput_sample")) {
			expect(s.complete_ok).toBe(true);
			expect(s.complete_ns as number).toBeGreaterThan(400_000_000);
		}
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("absolute LM_RUN_DEADLINE_MS reserves cleanup window so workers stop and AbortMultipartUpload runs before expiry", async () => {
		const r = runBin({
			...baseEnv("slowpartsdeadline", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_RUN_DEADLINE_MS: "900",
			LM_PARAM_CLEANUP_RESERVE_MS: "400",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: String(5 * 1024 * 1024 + 128 * 1024),
			LM_PARAM_PART_BYTES: String(5 * 1024 * 1024),
			LM_PARAM_CONCURRENCY: "1", // 2 sequential parts * 450ms = 900ms > 500ms work deadline!
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		expect(opening(r).run_deadline_ms).toBe(900);
		expect(opening(r).cleanup_reserve_ms).toBe(400);
		expect(closing(r).cleanup_aborted as number).toBeGreaterThanOrEqual(1);
		expect(closing(r).cleanup_failed).toBe(0);
		// Reserved cleanup window aborted open uploads cleanly before deadline!
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("part failure in MPU exits 4 and calls AbortMultipartUpload leaving zero incomplete MPUs", async () => {
		const before = standinLog().length;
		const r = runBin({
			...baseEnv("partfail", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: String(5 * 1024 * 1024 + 128 * 1024),
			LM_PARAM_PART_BYTES: String(5 * 1024 * 1024),
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_TIMEOUT_MS: "10000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		const obs1 = closing(r);
		expect(obs1.cleanup_aborted).toBe(2);
		expect(obs1.cleanup_failed).toBe(0);

		const reqs = standinLog().slice(before);
		const aborts = reqs.filter((x) => x.method === "DELETE" && x.query.startsWith("uploadId="));
		const completes = reqs.filter((x) => x.method === "POST" && x.query.startsWith("uploadId="));
		expect(aborts.length).toBe(2);
		expect(completes.length).toBe(0);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("tail_drag_ns captures straggler part delay in legal 2-part MPU", async () => {
		const r = runBin({
			...baseEnv("slowpart", "none", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: String(5 * 1024 * 1024 + 128 * 1024), // 2 parts; part #2 sleeps 250 ms
			LM_PARAM_PART_BYTES: String(5 * 1024 * 1024),
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_TIMEOUT_MS: "10000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(0);
		checkStream(r, 1);
		for (const s of of(r, "throughput_sample")) {
			expect(s.tail_drag_ns as number).toBeGreaterThan(50_000_000); // > 50 ms straggler lag
			expect(s.tail_drag_ns as number).toBeLessThanOrEqual(s.upload_parts_ns as number);
		}
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});
	test("rejects malformed HTTP 200 completion XML when closing tag is hidden inside an XML comment", async () => {
		const r = runBin({
			...baseEnv("completecommentclose", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "262144",
			LM_PARAM_PART_BYTES: "262144",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
		expect(closing(r).complete_xml_errors).toBe(2);
		expect(closing(r).total_bytes).toBe(0);
		expect(closing(r).requests_ok).toBe(0);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});

	test("stalled DeleteObject during ambiguous cleanup yields before LM_RUN_DEADLINE_MS so results still emit", () => {
		const t0 = Date.now();
		const r = runBin({
			...baseEnv("stalleddelete", "sigv4", "https"),
			LM_SAMPLES: "1",
			LM_RUN_DEADLINE_MS: "2000",
			LM_PARAM_CLEANUP_RESERVE_MS: "800",
			LM_PARAM_MODE: "mpu",
			LM_PARAM_OBJECT_BYTES: "262144",
			LM_PARAM_PART_BYTES: "262144",
			LM_PARAM_CONCURRENCY: "1",
			LM_PARAM_TIMEOUT_MS: "5000",
			LM_PARAM_PAYLOAD_HASH: "unsigned",
		});
		const elapsedMs = Date.now() - t0;
		expect(r.status).toBe(4);
		expect(elapsedMs).toBeLessThan(2000);
		checkStream(r, 1);
		expect((closing(r).cleanup_failed as number)).toBeGreaterThanOrEqual(1);
	});
});

describe.if(AVAILABLE)("s3_put_throughput: secrets, limits & --quick", () => {
	test("leaks no secrets even when server echoes credentials in 403 error body", () => {
		const r = runBin({
			...baseEnv("echo", "s3express", "https"),
			LM_SAMPLES: "1",
			LM_PARAM_MODE: "put",
			LM_PARAM_OBJECT_BYTES: "4096",
			LM_PARAM_CONCURRENCY: "2",
			LM_PARAM_DURATION_MS: "60",
			LM_PARAM_TIMEOUT_MS: "5000",
		});
		expect(r.status).toBe(4);
		checkStream(r, 1);
	});

	test("fails early with clear RLIMIT_NOFILE message when OS hard cap is below concurrency + 64", () => {
		const done = spawnSync("bash", ["-c", `ulimit -S -n 64 && ulimit -H -n 64 && exec "${BIN}"`], {
			encoding: "utf8",
			env: {
				...baseEnv("ok", "none", "http"),
				LM_SAMPLES: "1",
				LM_PARAM_MODE: "put",
				LM_PARAM_OBJECT_BYTES: "4096",
				LM_PARAM_CONCURRENCY: "16", // requires 16 + 64 = 80 > 64 FDs
				LM_PARAM_DURATION_MS: "50",
				LM_PARAM_TIMEOUT_MS: "5000",
			},
			timeout: RUN_TIMEOUT_MS,
		});
		expect(done.status).toBe(1);
		expect(done.stderr).toContain("RLIMIT_NOFILE");
		expect(done.stderr).toContain("80");
	});

	test("--quick mode passes check-events.py --quick for both put and legal 1-part mpu", async () => {
		const qPut = runBin({ ...baseEnv("ok", "sigv4", "https"), LM_PARAM_MODE: "put" }, ["--quick"]);
		expect(qPut.status).toBe(0);
		checkStream(qPut, null, true);

		const qMpu = runBin({ ...baseEnv("ok", "sigv4", "https"), LM_PARAM_MODE: "mpu" }, ["--quick"]);
		expect(qMpu.status).toBe(0);
		checkStream(qMpu, null, true);
		expect(opening(qMpu).num_parts).toBe(1);
		expect(opening(qMpu).object_bytes).toBe(262144);
		expect(opening(qMpu).part_bytes).toBe(262144);
		expect(await standinState()).toEqual({ objects: [], uploads: [] });
	});
});
