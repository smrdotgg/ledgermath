import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PEER_PORT_FIRST, PEER_SERVICES, parseSchedule, peerPorts, SERVICES } from "../infra/runs/schedule";
import { EC2_API, NET_PEER_CROSS_AZ, NET_PEER_SAME_AZ, REMOTE_EC2_SERVICES, REMOTE_S3_SERVICES, S3_EXPRESS, S3_FIXTURES, S3_SCRATCH } from "../infra/runs/fixtures";
import { readStream } from "../methods/run";
import { checkBucketDirectory, describeErrors, loadValidators, type RunRecord } from "../scripts/check-runs";
import { findSecrets, secretForms } from "../scripts/lib/secret-search";

// runner/run.py and a schedule entry that measures a Service: the keys it gets
// once per boot reach that entry's executions and nothing else, and when they
// cannot be had the entry is not run and the boot goes on. tests/service-runs.py
// sets up each case.

const HARNESS = join(import.meta.dir, "service-runs.py");
const RUN_PY = readFileSync(join(import.meta.dir, "..", "runner", "run.py"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "service-runs-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const validators = loadValidators();

// The stand-in keys tests/service-runs.py's aws stand-in hands out.
const SECRETS = {
	aws_access_key_id: "ASIAQSTANDINTESTKEY7",
	aws_secret_access_key: "stand+in/Secret/Access/Key/0123456789abcdefghijk",
	aws_session_token: "IQoJb3JpZ2luX2VjEStandIn//////////wEaCXVzLWVhc3QtMiJHMEUCIQStandInSessionToken+test==",
};
const ENDPOINT = "https://ledgermath-test-fixtures.s3.us-east-2.amazonaws.com";

interface Execution {
	benchmark: string;
	build: string;
	params: { n: number };
	reason?: string;
}

interface Outcome {
	directory: string;
	status: number;
	environHoldsAKey: boolean;
	argvHoldsAKey: boolean;
	result: {
		runner_dumpable: number;
		core_limit_unchanged: boolean;
		core_limit: [number, number];
		proc_self_readable: Record<string, boolean>;
	};
	/** What each execution's binary found of itself, by n: dumpable (from a child), its /proc owner and uid, its core limit line. */
	process: Record<string, { dumpable: string; owner: string; core: string }>;
	runs: RunRecord[];
	boot: { runs: Execution[]; not_run: Execution[]; build_failures: unknown[]; services?: Record<string, Record<string, string>> };
	log: string;
	awsCalls: string[];
	/** What each execution's binary found in its environment, by n: LM_SERVICE_<NAME> to value. */
	received: Record<string, Record<string, string>>;
}

function jsonUnder<T>(directory: string): T[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
		.map((entry) => JSON.parse(readFileSync(join(entry.parentPath, entry.name), "utf8")) as T);
}

const cases = new Map<string, Outcome>();
function outcome(name: string): Outcome {
	const cached = cases.get(name);
	if (cached) return cached;
	const directory = join(scratch, name);
	const done = spawnSync("python3", [HARNESS, name, directory], { encoding: "utf8", timeout: SLOW - 10_000 });
	if (done.status !== 0) throw new Error(`service-runs.py ${name} failed:\n${done.stdout}${done.stderr}`);
	const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
	const [boot] = jsonUnder<Outcome["boot"]>(join(directory, "out", "boots"));
	if (!boot) throw new Error(`${name}: no boot summary`);
	const received: Outcome["received"] = {};
	const sink = join(directory, "sink");
	for (const n of existsSync(sink) ? readdirSync(sink) : []) {
		received[n] = Object.fromEntries(readdirSync(join(sink, n)).map((variable) => [variable, readFileSync(join(sink, n, variable), "utf8").trimEnd()]));
	}
	const calls = join(directory, "aws-calls.log");
	const processDir = join(directory, "process");
	const process: Outcome["process"] = {};
	for (const name of existsSync(processDir) ? readdirSync(processDir) : []) {
		const [n, what] = name.split(".") as [string, "dumpable" | "owner" | "core"];
		process[n] = { ...(process[n] ?? { dumpable: "", owner: "", core: "" }), [what]: readFileSync(join(processDir, name), "utf8").trim() };
	}
	const found: Outcome = {
		directory,
		status: result.status,
		environHoldsAKey: result.environ_holds_a_key,
		argvHoldsAKey: result.argv_holds_a_key,
		result,
		process,
		runs: jsonUnder<RunRecord>(join(directory, "out", "runs")).sort((a, b) => a.started_at.localeCompare(b.started_at)),
		boot,
		log: readFileSync(join(directory, "log"), "utf8"),
		awsCalls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
		received,
	};
	cases.set(name, found);
	return found;
}

/** Everything a boot wrote: its output directory, its log, and every aws command line. */
function leaks(o: Outcome) {
	return findSecrets([join(o.directory, "out"), join(o.directory, "log"), join(o.directory, "aws-calls.log")], SECRETS);
}

const n = (run: RunRecord): number => (run.params as { n: number }).n;
const SLOW = 120_000;

describe("an entry that measures a Service, when the keys are had", () => {
	test(
		"its executions get the endpoint, the Region and the three keys, as LM_SERVICE_*, and the others get none",
		() => {
			const o = outcome("keys");
			expect(o.status).toBe(0);
			expect(o.runs.map(n)).toEqual([1, 2, 3]);
			const keys = {
				LM_SERVICE_AWS_ACCESS_KEY_ID: SECRETS.aws_access_key_id,
				LM_SERVICE_AWS_SECRET_ACCESS_KEY: SECRETS.aws_secret_access_key,
				LM_SERVICE_AWS_SESSION_TOKEN: SECRETS.aws_session_token,
				LM_SERVICE_ENDPOINT: ENDPOINT,
				LM_SERVICE_REGION: "us-east-2",
			};
			expect(o.received).toEqual({ "1": {}, "2": keys, "3": keys });
		},
		SLOW,
	);

	test(
		"its Runs say which Service inputs were delivered: the endpoint and Region by value, the keys by name, and the others say nothing",
		() => {
			const o = outcome("keys");
			for (const run of o.runs) expect(validators.run(run) ? "valid" : describeErrors(validators.run)).toBe("valid");
			const [plain, ...measured] = o.runs;
			expect(plain?.service).toBeUndefined();
			for (const run of measured) {
				expect(run.service).toEqual({
					name: "s3_fixtures",
					inputs: { endpoint: ENDPOINT, region: "us-east-2" },
					secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"],
				});
				// The binary's own account of what it got: the variables' names.
				const events = readStream(readFileSync(join(o.directory, "out", "blobs", "sha256", run.stdout.replace("sha256:", "")))).events;
				expect(events[1]?.values).toEqual({
					service_variables:
						"LM_SERVICE_AWS_ACCESS_KEY_ID LM_SERVICE_AWS_SECRET_ACCESS_KEY LM_SERVICE_AWS_SESSION_TOKEN LM_SERVICE_ENDPOINT LM_SERVICE_REGION ",
				});
			}
			// A Run without a Service is written as before: service comes nowhere in its file.
			expect(Object.keys(plain ?? {})).not.toContain("service");
			expect(checkBucketDirectory(join(o.directory, "out"), { blobs: true }).problems).toEqual([]);
		},
		SLOW,
	);

	test(
		"the role is assumed once per boot, for an hour, through the aws CLI, and the boot summary says until when",
		() => {
			const o = outcome("keys");
			expect(o.awsCalls.length).toBe(1);
			expect(o.awsCalls[0]).toMatch(
				/^sts assume-role --role-arn arn:aws:iam::123456789012:role\/ledgermath-test-fixtures --role-session-name ledgermath-[0-9a-f-]+ --duration-seconds 3600 --region us-east-2 --output json$/,
			);
			expect(o.boot.services?.s3_fixtures?.expires_at).toBe("2026-11-11T01:00:00+00:00");
			expect(Object.keys(o.boot.services?.s3_fixtures ?? {}).sort()).toEqual(["asked_at", "expires_at", "role_session_name"]);
		},
		SLOW,
	);

	test(
		"no key is in anything the boot wrote: a Run, a blob, a dump, the boot summary, the log, an aws command line, run.py's own environment",
		() => {
			const o = outcome("keys");
			expect(leaks(o)).toEqual([]);
			expect(o.environHoldsAKey).toBe(false);
			expect(o.argvHoldsAKey).toBe(false);
			// The search is not vacuous: the keys did reach the binary, and the search finds them where they are.
			expect(Object.values(o.received["2"] ?? {})).toContain(SECRETS.aws_session_token);
			expect(findSecrets([join(o.directory, "sink")], SECRETS).length).toBeGreaterThan(0);
		},
		SLOW,
	);
});

describe("the runner, which holds the keys in memory", () => {
	test(
		"marks itself not dumpable, leaves every resource limit as it was, and can still read what the dump reads of itself",
		() => {
			const { result } = outcome("keys");
			expect(result.runner_dumpable).toBe(0);
			expect(result.core_limit_unchanged).toBe(true);
			expect(result.proc_self_readable).toEqual({ "/proc/self/limits": true, "/proc/self/cgroup": true, "/proc/self/mountinfo": true });
		},
		SLOW,
	);

	test(
		"starts benchmarks that are as dumpable as before, with its own core-file limit: the flag is not inherited across exec",
		() => {
			const { result, process } = outcome("keys");
			const limit = (value: number): string => (value === -1 ? "unlimited" : String(value));
			expect(Object.keys(process).sort()).toEqual(["1", "2", "3"]);
			for (const one of Object.values(process)) {
				expect(one.dumpable).toBe("1");
				const [owner, uid] = one.owner.split(" ");
				expect(owner).toBe(uid as string);
				expect(one.core.split(/\s{2,}/).slice(1, 3)).toEqual(result.core_limit.map(limit));
			}
		},
		SLOW,
	);

	test(
		"asks for no keys when it could not mark itself not dumpable, and says so",
		() => {
			const o = outcome("undumpable");
			expect(o.runs.map(n)).toEqual([1]);
			expect(o.awsCalls).toEqual([]);
			for (const execution of o.boot.not_run) {
				expect(execution.reason).toContain("no keys are asked for: this runner could not mark itself not dumpable");
			}
			expect(o.log).toContain("warning: prctl(PR_SET_DUMPABLE, 0) failed: a stand-in failure; no Service's keys will be asked for");
		},
		SLOW,
	);
});

describe("an entry that measures a Service, when the keys cannot be had", () => {
	for (const [name, why] of [
		["refused", "aws sts assume-role exited 254: An error occurred (AccessDenied) when calling the AssumeRole operation"],
		["garbled", "printed no Credentials with AccessKeyId, SecretAccessKey, SessionToken and Expiration"],
		["unshaped", "printed Credentials that are not shaped as keys (not recorded)"],
		["no-values", "the stage gave this box no s3_fixtures values"],
	] as const) {
		test(
			`(${name}) is not run, the boot summary says why, and everything else runs`,
			() => {
				const o = outcome(name);
				expect(o.runs.map(n)).toEqual([1]);
				expect(o.received).toEqual({ "1": {} });
				expect(o.boot.not_run.map((execution) => execution.params.n)).toEqual([2, 3]);
				for (const execution of o.boot.not_run) {
					expect(execution.reason).toStartWith("s3_fixtures: ");
					expect(execution.reason).toContain(why);
				}
				expect(o.log).toContain("NOT RUN fake static");
				// A boot with an entry not run fails, as one with a build failure does.
				expect(o.status).toBe(1);
				expect(leaks(o)).toEqual([]);
				// Asked once, not once per execution; not at all without the stage's values.
				expect(o.awsCalls.length).toBe(name === "no-values" ? 0 : 1);
				if (name !== "no-values") expect(o.boot.services?.s3_fixtures?.failed).toBe(o.boot.not_run[0]?.reason?.slice("s3_fixtures: ".length));
			},
			SLOW,
		);
	}

	test(
		"(garbled) what assume-role printed, keys and all, is recorded nowhere",
		() => {
			const o = outcome("garbled");
			expect(o.boot.not_run[0]?.reason).toMatch(/\(\d+ bytes, not recorded\)$/);
			expect(leaks(o)).toEqual([]);
		},
		SLOW,
	);
});

// The stand-in keys of an S3 Express session, which tests/service-runs.py's create-session answers with.
const SESSION = {
	aws_access_key_id: "ASIAQSTANDINSESSION9",
	aws_secret_access_key: "stand+in/Session/Secret/Key/9876543210zyxwvu",
	aws_session_token: "SessionTokenStandIn+For/S3/Express/SessionMode/ReadWrite/0123456789==",
};
const keyVariables = (keys: Record<string, string>) => Object.fromEntries(Object.entries(keys).map(([name, value]) => [`LM_SERVICE_${name.toUpperCase()}`, value]));

describe("the other Services", () => {
	test(
		"each gives its entry's executions its own inputs: the scratch role's keys, an S3 Express session's (opened with that role's keys), the EC2 role's, a peer's address and port",
		() => {
			const o = outcome("services");
			const port = readFileSync(join(o.directory, "peer-port"), "utf8").trim();
			expect(o.runs.map(n)).toEqual([1, 2, 3, 4, 5]);
			expect(o.received["1"]).toEqual({});
			expect(o.received["2"]).toEqual({ LM_SERVICE_ENDPOINT: ENDPOINT, LM_SERVICE_REGION: "us-east-2", ...keyVariables(SECRETS) });
			expect(o.received["3"]).toEqual({
				LM_SERVICE_ENDPOINT: "https://lm-test-123456789012--use2-az2--x-s3.s3express-use2-az2.us-east-2.amazonaws.com",
				LM_SERVICE_REGION: "us-east-2",
				LM_SERVICE_ZONE_ID: "use2-az2",
				...keyVariables(SESSION),
			});
			expect(o.received["4"]).toEqual({ LM_SERVICE_ENDPOINT: "https://ec2.us-east-2.amazonaws.com", LM_SERVICE_REGION: "us-east-2", ...keyVariables(SECRETS) });
			expect(o.received["5"]).toEqual({ LM_SERVICE_PEER_HOST: "127.0.0.1", LM_SERVICE_PEER_PORT: port, LM_SERVICE_PEER_ZONE: "us-east-2c", LM_SERVICE_PEER_INSTANCE_TYPE: "m5.large" });
			// Each Run says what it was given: the values not secret, the names of the rest.
			const service = (value: number) => o.runs.find((run) => n(run) === value)?.service;
			expect(service(2)).toEqual({ name: "s3_scratch", inputs: { endpoint: ENDPOINT, region: "us-east-2" }, secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"] });
			expect(service(3)?.inputs).toEqual({ endpoint: "https://lm-test-123456789012--use2-az2--x-s3.s3express-use2-az2.us-east-2.amazonaws.com", region: "us-east-2", zone_id: "use2-az2" });
			expect(service(5)).toEqual({ name: "net_peer_same_az", inputs: { peer_host: "127.0.0.1", peer_port: port, peer_zone: "us-east-2c", peer_instance_type: "m5.large" }, secret_inputs: [] });
			// No cross-AZ peer was given: that entry is not run, and says why.
			expect(o.boot.not_run).toEqual([
				{ benchmark: "fake", build: "static", params: { n: 7 }, reason: "net_peer_cross_az: the launch gave this box no cross_az peer (LEDGERMATH_PEER_CROSS_AZ): it was not launched, or could not be" },
			]);
			expect(o.status).toBe(1);
			// One AssumeRole per role, one session per execution, made with the role's keys in the CLI's environment alone.
			const assumed = o.awsCalls.filter((call) => call.startsWith("sts assume-role")).map((call) => call.split(" ")[3]);
			expect(assumed).toEqual(["arn:aws:iam::123456789012:role/ledgermath-test-scratch", "arn:aws:iam::123456789012:role/ledgermath-test-express", "arn:aws:iam::123456789012:role/ledgermath-test-ec2"]);
			expect(o.awsCalls.filter((call) => call.startsWith("s3api create-session"))).toEqual([
				"s3api create-session --bucket lm-test-123456789012--use2-az2--x-s3 --session-mode ReadWrite --region us-east-2 --output json",
			]);
			expect(o.awsCalls).toContain("create-session had the role keys");
			expect(o.boot.services?.s3_express?.sessions_asked).toBe(1 as never);
			expect(o.boot.services?.net_peer_same_az).toEqual({ host: "127.0.0.1", zone: "us-east-2c", ports: { [port]: { benchmark: "fake", answered: true, seconds_waited: expect.any(Number) } } } as never);
			// Neither the roles' keys nor the session's are anywhere but those environments.
			expect(findSecrets([join(o.directory, "out"), join(o.directory, "log"), join(o.directory, "aws-calls.log")], { ...SECRETS, ...Object.fromEntries(Object.entries(SESSION).map(([k, v]) => [`session_${k}`, v])) })).toEqual([]);
			expect(o.environHoldsAKey).toBe(false);
			expect(o.argvHoldsAKey).toBe(false);
			for (const run of o.runs) expect(validators.run(run) ? "valid" : describeErrors(validators.run)).toBe("valid");
		},
		SLOW,
	);

	test(
		"(peer-silent) a peer that never answers: its entry is not run, after a wait outside any Run, and the rest runs",
		() => {
			const o = outcome("peer-silent");
			const port = readFileSync(join(o.directory, "peer-port"), "utf8").trim();
			expect(o.runs.map(n)).toEqual([1, 2, 3, 4]);
			const reasons = Object.fromEntries(o.boot.not_run.map((execution) => [execution.params.n, execution.reason]));
			expect(reasons["5"]).toStartWith(`net_peer_same_az: nothing answered at 127.0.0.1:${port} within 2 seconds`);
			expect(reasons["7"]).toStartWith("net_peer_cross_az: the launch gave this box no cross_az peer");
			expect(o.boot.services?.net_peer_same_az).toMatchObject({ ports: { [port]: { answered: false } } } as never);
		},
		SLOW,
	);

	test("a peer box serves its type's peer benchmarks on their ports until idle, then ends them; it builds what it can", () => {
		const directory = join(scratch, "peer-serve");
		const done = spawnSync("python3", [join(import.meta.dir, "peer-serve.py"), directory], { encoding: "utf8", timeout: 120_000 });
		expect(done.status).toBe(0);
		const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8")) as Record<string, { status: number; seconds: number; answered: Record<string, boolean>; gone: boolean; log: string[] }>;
		expect(result.served).toMatchObject({ status: 0, answered: { echoer: true, silent: true }, gone: true });
		expect(result.served?.log).toContain("ledgermath-run: serve-peers: the first connection is open");
		expect(result.served?.seconds).toBeLessThan(15);
		expect(result.none).toMatchObject({ status: 0, gone: true, log: ["ledgermath-run: serve-peers: no entry of a peer Service is for m5.large; nothing to serve"] });
		expect(result.unbuilt).toMatchObject({ status: 1, answered: { echoer: true, silent: false }, gone: true });
	}, SLOW);

	test("box.sh starts a peer's work before anything of the schedule, and records nothing for it", () => {
		const box = readFileSync(join(import.meta.dir, "..", "runner", "box.sh"), "utf8");
		const peer = box.indexOf('if [ "${LEDGERMATH_BOX_ROLE:-box}" = peer ]; then');
		expect(peer).toBeGreaterThan(box.indexOf('COMMITTED="$(tail -n +2 "$SRC/runner/box.sh" | sha256sum)"'));
		expect(peer).toBeLessThan(box.indexOf('python3 "$SRC/runner/provision.py"'));
		expect(box).toContain('python3 -u "$SRC/runner/run.py" --serve-peers \\\n    --root "$SRC" --instance-type "$(imds instance-type)" --idle-seconds 600');
	});
});

describe("the secret search", () => {
	test("looks for each value as it is and encoded", () => {
		const forms = secretForms("ab/c+d=xyz0123");
		expect(forms).toContain("ab/c+d=xyz0123");
		expect(forms).toContain(Buffer.from("ab/c+d=xyz0123").toString("hex"));
		expect(forms).toContain("ab%2fc%2bd%3dxyz0123");
		expect(forms.some((form) => Buffer.from("xx ab/c+d=xyz0123 yy").toString("base64").toLowerCase().includes(form))).toBe(true);
		expect(forms.some((form) => Buffer.from("x ab/c+d=xyz0123 yy").toString("base64").toLowerCase().includes(form))).toBe(true);
		expect(forms.some((form) => Buffer.from("ab/c+d=xyz0123").toString("base64url").toLowerCase().includes(form))).toBe(true);
	});
});

describe("the Services", () => {
	test("the schedule accepts are the ones run.py knows and the stage makes", () => {
		expect(SERVICES).toEqual([S3_FIXTURES, ...REMOTE_S3_SERVICES, S3_SCRATCH, S3_EXPRESS, NET_PEER_SAME_AZ, NET_PEER_CROSS_AZ, EC2_API, ...REMOTE_EC2_SERVICES]);
		for (const [constant, value] of [
			["S3_FIXTURES", S3_FIXTURES],
			["S3_SCRATCH", S3_SCRATCH],
			["S3_EXPRESS", S3_EXPRESS],
			["NET_PEER_SAME_AZ", NET_PEER_SAME_AZ],
			["NET_PEER_CROSS_AZ", NET_PEER_CROSS_AZ],
			["EC2_API", EC2_API],
		]) {
			expect(RUN_PY).toContain(`${constant} = "${value}"`);
		}
		expect(RUN_PY).toContain("REMOTE_EC2_SERVICES = {");
		expect(RUN_PY).toContain(`PEER_SERVICES = {NET_PEER_SAME_AZ: "${PEER_SERVICES.net_peer_same_az}", NET_PEER_CROSS_AZ: "${PEER_SERVICES.net_peer_cross_az}"}`);
		expect(RUN_PY).toContain(`PEER_PORT_FIRST = ${PEER_PORT_FIRST}`);
	});

	test("run.py gives a peer's benchmarks the same ports as the stage's schedule check, for every target", () => {
		const done = spawnSync(
			"python3",
			[
				"-I",
				"-c",
				"import importlib.util, json, sys; s = importlib.util.spec_from_file_location('r', sys.argv[1]); r = importlib.util.module_from_spec(s); s.loader.exec_module(r); schedule = json.load(open(sys.argv[2])); print(json.dumps({t['instance_type']: r.peer_benchmarks(schedule, t['instance_type']) for t in schedule['targets']}))",
				join(import.meta.dir, "..", "runner", "run.py"),
				join(import.meta.dir, "..", "schedule.json"),
			],
			{ encoding: "utf8" },
		);
		expect(done.status).toBe(0);
		const python = JSON.parse(done.stdout) as Record<string, string[]>;
		const schedule = parseSchedule(JSON.parse(readFileSync(join(import.meta.dir, "..", "schedule.json"), "utf8")));
		for (const target of schedule.targets) expect(python[target.instance_type]).toEqual(peerPorts(schedule, target.instance_type).map((port) => port.benchmark));
		expect(python["c8g.2xlarge"]).toEqual(["net_rtt", "net_throughput"]);
	});

	test("s3_fixtures delivers exactly the Service inputs benchmarks/http_get/README.md says the binary reads", () => {
		const readme = readFileSync(join(import.meta.dir, "..", "benchmarks", "http_get", "README.md"), "utf8");
		const listed = [...readme.matchAll(/^\| `(LM_SERVICE_[A-Z_]+)` \|/gm)].map((match) => match[1]).sort();
		expect(listed).toEqual(Object.keys(outcome("keys").received["2"] ?? {}).sort());
	}, SLOW);
});
