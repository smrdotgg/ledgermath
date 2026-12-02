import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// runner/provision.py, run for real with fixture tools that misbehave
// (tests/provision-stops.py): whatever happens, its record says truthfully what
// every step did, the step in progress included, and no process it started is
// left running. The harness runs at load time, outside any test's timeout, and
// waits only for conditions, with generous bounds; the assertions below hold
// however slow the machine is (which signals a kill needed is not asserted
// beyond what the tool's own behaviour forces).

interface Step {
	step: string;
	state: string;
	exit?: number | null;
	stdout?: string;
	stopped_by?: string;
	timed_out_by?: string;
	killed?: { signals: string[]; survivors: unknown[] };
	leftovers?: { signals: string[]; survivors: unknown[] };
}

interface ProvisionRecord {
	schema: string;
	state: string;
	stopped_by?: string;
	exit?: number;
	steps: Step[];
	root_volume?: { state: string };
	supervisor?: {
		child_exit: number | null;
		child_signal: string | null;
		stopped_by: string | null;
		session_left: Array<{ comm: string }>;
		session_survivors: unknown[];
		undone: Array<{ what: string; command: string[]; exit: number | null }>;
	};
	box_sh?: { provisioning_exit: number; done: string[] };
}

interface Case {
	status: number;
	sent: string | null;
	record: ProvisionRecord | null;
	session_file: string | null;
	known_processes: string[];
	survivors: { [role: string]: number };
	root_volume_dir_exists: boolean;
	fixture_exists: boolean;
	record_temporary_left: boolean;
	leftovers: {
		before: { record_state: string; worker_alive: boolean; tool_alive: boolean; fixture_exists: boolean };
		status: number;
		stdout: string;
		worker_alive_after: boolean;
		mount_point_exists: boolean;
	} | null;
	held: { pid: number; held_seconds: number; passed_on: string[] } | null;
}

const scratch = mkdtempSync(join(tmpdir(), "provision-stops-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const done = spawnSync("python3", [join(import.meta.dir, "provision-stops.py"), join(scratch, "out")], { encoding: "utf8", timeout: 900_000 });
if (done.status !== 0) throw new Error(`provision-stops.py failed:\n${done.stdout}${done.stderr}`);
const cases = JSON.parse(done.stdout) as { [name: string]: Case };

const get = (name: string): Case => {
	const found = cases[name];
	if (!found) throw new Error(`no case ${name}`);
	return found;
};
const fixtureStep = (c: Case): Step | undefined => c.record?.steps.find((step) => step.step === "fixture root_volume");

function leavesNothingRunning(c: Case, roles: string[]): void {
	expect(c.known_processes).toEqual([...roles].sort());
	expect(c.survivors).toEqual({});
}

// What killing a tool that outlives SIGTERM records, however slow the machine:
// one SIGTERM, then one or more SIGKILL, and nothing else. provision.py sends
// SIGKILL once the grace is out, then again at every poll while any process of
// the group is not yet a zombie, which one already killed can still be, busy
// exiting (slow-to-die makes that certain).
function termThenKill(signals: string[] | undefined): void {
	expect(signals?.join(" ")).toMatch(/^SIGTERM( SIGKILL)+$/);
}

function leavesNoHalfDoneRootVolume(c: Case): void {
	expect(c.fixture_exists).toBe(false);
	expect(c.root_volume_dir_exists).toBe(false);
	expect(c.record_temporary_left).toBe(false);
}

describe("a step that runs past its time", () => {
	test("is ended with its whole process group; the record keeps what it printed", () => {
		const c = get("hangs");
		expect(c.status).toBe(1);
		expect(c.record?.state).toBe("failed");
		const step = fixtureStep(c);
		expect(step?.state).toBe("timed out");
		expect(step?.stdout).toMatch(/^writing .*ledgermath-fixture-v1\n$/);
		expect(step?.killed?.signals[0]).toBe("SIGTERM");
		expect(step?.killed?.survivors).toEqual([]);
		expect(c.record?.root_volume?.state).toBe("failed");
		leavesNothingRunning(c, ["tool"]);
		leavesNoHalfDoneRootVolume(c);
	});

	test("that ignores SIGTERM is killed after the grace", () => {
		const c = get("ignores-term");
		const killed = fixtureStep(c)?.killed;
		expect(killed).toEqual({ signals: expect.any(Array), survivors: [] });
		termThenKill(killed?.signals);
		leavesNothingRunning(c, ["tool"]);
		leavesNoHalfDoneRootVolume(c);
	});

	test("takes its grandchildren with it, even one that ignores SIGTERM", () => {
		const c = get("grandchild");
		expect(fixtureStep(c)?.state).toBe("timed out");
		termThenKill(fixtureStep(c)?.killed?.signals);
		leavesNothingRunning(c, ["grandchild", "tool"]);
	});

	test("whose process is slow to die after SIGKILL is sent SIGKILL again until it is gone, and the record has each one", () => {
		const c = get("slow-to-die");
		expect(fixtureStep(c)?.state).toBe("timed out");
		const killed = fixtureStep(c)?.killed;
		expect(killed).toEqual({ signals: expect.any(Array), survivors: [] });
		termThenKill(killed?.signals);
		expect(killed?.signals.filter((signal) => signal === "SIGKILL").length).toBeGreaterThan(1);
		expect(c.held?.passed_on).toEqual(["SIGTERM"]);
		leavesNothingRunning(c, ["grandchild", "tool"]);
		leavesNoHalfDoneRootVolume(c);
	});
});

describe("a step that exits", () => {
	test("leaving a process behind: it is killed, and the record says so", () => {
		const c = get("leftover");
		expect(c.status).toBe(0);
		expect(fixtureStep(c)).toMatchObject({ state: "ended", exit: 0, leftovers: { survivors: [] } });
		termThenKill(fixtureStep(c)?.leftovers?.signals);
		leavesNothingRunning(c, ["grandchild", "tool"]);
	});
});

describe("provisioning told to stop, or out of time", () => {
	test("on SIGTERM mid-step: stops the step's group, records what stopped it and the output so far, undoes the half-done, exits 143", () => {
		const c = get("sigterm");
		expect(c.sent).toBe("SIGTERM to provision.py");
		expect(c.status).toBe(143);
		expect(c.record).toMatchObject({ state: "stopped", stopped_by: "told to stop by SIGTERM", exit: 143 });
		expect(fixtureStep(c)).toMatchObject({ state: "stopped", stopped_by: "SIGTERM", stdout: "started\n" });
		termThenKill(fixtureStep(c)?.killed?.signals);
		expect(c.record?.root_volume?.state).toBe("stopped");
		leavesNothingRunning(c, ["tool"]);
		leavesNoHalfDoneRootVolume(c);
	});

	test("at its own deadline: the same, said as the deadline, exit 124", () => {
		const c = get("deadline");
		expect(c.status).toBe(124);
		expect(c.record).toMatchObject({ state: "stopped", stopped_by: "its own deadline of 10.0 seconds" });
		expect(fixtureStep(c)).toMatchObject({ state: "timed out", timed_out_by: "provisioning's deadline", stdout: "started\n" });
		leavesNothingRunning(c, ["tool"]);
		leavesNoHalfDoneRootVolume(c);
	});
});

describe("the supervisor, provisioning's outer limit", () => {
	test("writes the worker's session id where box.sh can find it", () => {
		for (const name of ["supervised-limit", "supervised-killed", "outer-limit-suspended", "outer-limit-killed"]) {
			expect(get(name).session_file).toMatch(/^[0-9]+$/);
		}
		expect(get("hangs").session_file).toBeNull(); // not supervised
	});

	test("at its limit, stops provisioning, which records it; nothing is left in its session", () => {
		const c = get("supervised-limit");
		expect(c.status).toBe(124);
		expect(c.record?.state).toBe("stopped");
		expect(c.record?.supervisor).toMatchObject({ stopped_by: "the outer limit of 10.0 seconds", child_exit: 143, session_left: [], session_survivors: [] });
		expect(fixtureStep(c)?.state).toBe("stopped");
		leavesNothingRunning(c, ["tool"]);
		leavesNoHalfDoneRootVolume(c);
	});

	test("when provisioning is killed outright: kills what it left, records the step it was in from its output, and undoes the half-done", () => {
		const c = get("supervised-killed");
		expect(c.sent).toMatch(/^SIGKILL to provision.py's worker/);
		expect(c.status).toBe(137);
		expect(c.record?.state).toBe("ended without recording its end");
		expect(fixtureStep(c)).toMatchObject({ state: "unfinished", stdout: "started\n" });
		expect(c.record?.supervisor?.child_signal).toBe("SIGKILL");
		expect(c.record?.supervisor?.session_left.map((process) => process.comm).sort()).toEqual(["fixture-tool", "sleep"]);
		expect(c.record?.supervisor?.session_survivors).toEqual([]);
		expect(c.record?.supervisor?.undone.map((action) => [action.what, action.exit])).toEqual([
			["remove the partial Fixture root_volume", 0],
			["remove the root volume's directory", 0],
		]);
		leavesNothingRunning(c, ["grandchild", "tool"]);
		leavesNoHalfDoneRootVolume(c);
	});
});

describe("box.sh's own limit, past the supervisor", () => {
	test("a suspended supervisor is resumed by timeout's TERM (GNU timeout sends SIGCONT with it) and stops provisioning itself", () => {
		const c = get("outer-limit-suspended");
		expect(c.status).toBe(124);
		expect(c.record?.state).toBe("stopped");
		expect(c.record?.supervisor?.stopped_by).toBe("told to stop by SIGTERM");
		expect(c.leftovers?.before).toMatchObject({ worker_alive: false, tool_alive: false, fixture_exists: false });
		// provision-leftovers.py then finds only the empty mount point the test left, removes it, and says so.
		expect(c.record?.box_sh?.done).toEqual([expect.stringMatching(/^removed .*\/mnt: nothing is mounted there$/)]);
		expect(c.leftovers?.mount_point_exists).toBe(false);
		leavesNothingRunning(c, ["grandchild", "tool"]);
		leavesNoHalfDoneRootVolume(c);
	});

	test("a supervisor killed before it could act: box.sh, by provision-leftovers.py, ends the worker's session, removes the half-done, and writes so into the record", () => {
		const c = get("outer-limit-killed");
		expect(c.sent).toMatch(/^SIGSTOP to the supervisor, pid [0-9]+, then SIGKILL$/);
		// What the reviewer found: the worker, its tool and a partial Fixture left, and the record still running.
		expect(c.leftovers?.before).toEqual({ record_state: "running", worker_alive: true, tool_alive: true, fixture_exists: true });
		expect(c.leftovers?.status).toBe(0);
		const said = c.record?.box_sh?.done ?? [];
		expect(said.filter((line) => /^killed pid [0-9]+, left in provisioning's session [0-9]+$/.test(line)).length).toBeGreaterThanOrEqual(3);
		expect(said).toContainEqual(expect.stringMatching(/^removed .*\/disk\/ledgermath-fixture-v1, which the record does not say was made whole$/));
		expect(said).toContainEqual(expect.stringMatching(/^removed .*\/mnt: nothing is mounted there$/));
		expect(said).toContainEqual(expect.stringMatching(/^removed .*\/disk: it holds no Fixture$/));
		expect(c.record?.state).toBe("ended without recording its end");
		expect(fixtureStep(c)).toMatchObject({ state: "unfinished", stdout: "started\n" });
		expect(c.leftovers?.worker_alive_after).toBe(false);
		expect(c.leftovers?.mount_point_exists).toBe(false);
		leavesNothingRunning(c, ["grandchild", "tool"]);
		leavesNoHalfDoneRootVolume(c);
	});
});

test("box.sh runs provisioning under the supervisor with a session file, then provision-leftovers.py with the same paths", () => {
	const box = readFileSync(join(import.meta.dir, "..", "runner", "box.sh"), "utf8");
	expect(box).toContain('timeout --kill-after=10 360 python3 "$SRC/runner/provision.py" --supervise-seconds 330 \\\n  --session-file "$PROVISION_SESSION" --record "$PROVISION_RECORD"');
	expect(box).toContain('python3 "$SRC/runner/provision-leftovers.py" "$PROVISION_RECORD" "$PROVISION_SESSION" /mnt/lm/instance-store \\\n  "$WORK/disk" "$PROVISION_STATUS"');
	expect(box).toContain('PROVISION_SESSION="$WORK/provision.session"');
});

describe("provision-leftovers.py and a mount provisioning did not make", () => {
	// A real mount stands for the disk's mount point (/proc is mounted everywhere this runs), and
	// a stand-in umount on PATH records what would be unmounted, unmounting nothing.
	const LEFTOVERS = join(import.meta.dir, "..", "runner", "provision-leftovers.py");
	const MOUNTED = "/proc";
	const bin = join(scratch, "fake-bin");
	mkdirSync(bin, { recursive: true });
	const umountLog = join(scratch, "umount.log");
	writeFileSync(join(bin, "umount"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${umountLog}'\n`);
	chmodSync(join(bin, "umount"), 0o755);
	const dev = statSync(MOUNTED).dev;
	const procDevice = `${(dev >>> 8) & 0xfff}:${(dev & 0xff) | ((dev >>> 12) & 0xfff00)}`;
	let count = 0;

	/** provision-leftovers.py on a record whose one EBS volume (and, when given, instance store) is mounted at MOUNTED. */
	function leftovers(volume: Record<string, unknown>, instanceStore: Record<string, unknown> = { state: "none", mount_point: join(scratch, "no-store"), mounted_by_us: false }) {
		const dir = join(scratch, `leftovers-${count++}`);
		mkdirSync(dir);
		const record = { schema: "ledgermath.provision/3", state: "failed", steps: [], decisions: [], fixtures: [], instance_store: instanceStore, ebs_volumes: [{ name: "gp3_16k", mount_point: MOUNTED, ...volume }] };
		writeFileSync(join(dir, "provision.json"), JSON.stringify(record));
		writeFileSync(umountLog, "");
		const ran = spawnSync("python3", [LEFTOVERS, join(dir, "provision.json"), join(dir, "no-session"), String(instanceStore.mount_point), join(dir, "disk"), "1"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		});
		return { status: ran.status, stderr: ran.stderr, unmounted: readFileSync(umountLog, "utf8"), record: JSON.parse(readFileSync(join(dir, "provision.json"), "utf8")) as ProvisionRecord };
	}

	test("a /3 record's refused volume, at a mount that was there before provisioning: left mounted, and said so", () => {
		// What provision.py records when something is mounted at the mount point already.
		const c = leftovers({ state: "refused", mounted_by_us: false });
		expect(c.status).toBe(0);
		expect(c.unmounted).toBe("");
		expect(c.record.box_sh?.done).toEqual([`left ${MOUNTED} mounted: the record (refused) does not say provisioning mounted it`]);
	});

	test("refused is never unmounted, whatever else the entry says; neither is a mount whose owner the record does not establish", () => {
		expect(leftovers({ state: "refused", mounted_by_us: true, made_mount_point: true }).unmounted).toBe("");
		expect(leftovers({ state: "refused" }).unmounted).toBe(""); // a record from before mounted_by_us
		expect(leftovers({ state: "failed", mounted_by_us: false }).unmounted).toBe("");
		expect(leftovers({ state: "failed", mounted_by_us: false, mount_started: true, device: "259:3" }).unmounted).toBe(""); // another device is mounted there
		expect(leftovers({ state: "failed" }).unmounted).toBe(""); // no mounted_by_us, no made_mount_point
		expect(leftovers({ state: "ready", mounted_by_us: true }).unmounted).toBe("");
		// The instance store, refused for a mount found there, is left mounted too.
		expect(leftovers({ state: "none", mounted_by_us: false }, { state: "refused", mount_point: MOUNTED, mounted_by_us: false }).unmounted).toBe("");
	});

	test("a mount provisioning made and did not ready is unmounted: mounted_by_us, its own device mid-mount, or a record from before mounted_by_us whose mount point it made", () => {
		expect(leftovers({ state: "failed", mounted_by_us: true }).unmounted).toBe(`-l ${MOUNTED}\n`);
		expect(leftovers({ state: "stopped", mounted_by_us: false, mount_started: true, device: procDevice }).unmounted).toBe(`-l ${MOUNTED}\n`);
		expect(leftovers({ state: "failed", made_mount_point: true }).unmounted).toBe(`-l ${MOUNTED}\n`);
	});

	test("an unreadable record: a foreign mount and a ledgermath-fixture-v1 in a directory of unknown making are both left; only the root volume's directory is cleaned", () => {
		const dir = join(scratch, `leftovers-${count++}`);
		const volumeRoot = join(dir, "lm");
		const foreign = join(volumeRoot, "gp3_16k"); // stands for someone else's mount under VOLUME_ROOT
		const rootDir = join(dir, "disk");
		mkdirSync(foreign, { recursive: true });
		mkdirSync(rootDir);
		writeFileSync(join(foreign, "ledgermath-fixture-v1"), "someone else's");
		writeFileSync(join(rootDir, "ledgermath-fixture-v1"), "half made");
		writeFileSync(join(dir, "provision.json"), "{ not json");
		writeFileSync(umountLog, "");
		// The instance store's mount point is a real mount (MOUNTED) that the record cannot say is provisioning's.
		const ran = spawnSync("python3", [LEFTOVERS, join(dir, "provision.json"), join(dir, "no-session"), MOUNTED, rootDir, "1", volumeRoot], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		});
		expect(ran.status).toBe(0);
		expect(readFileSync(umountLog, "utf8")).toBe("");
		expect(readFileSync(join(foreign, "ledgermath-fixture-v1"), "utf8")).toBe("someone else's");
		expect(existsSync(join(rootDir, "ledgermath-fixture-v1"))).toBe(false);
		const record = JSON.parse(readFileSync(join(dir, "provision.json"), "utf8")) as ProvisionRecord;
		expect(record.box_sh?.done).toContain(`left ${MOUNTED} mounted: the record (no entry) does not say provisioning mounted it`);
		expect(record.box_sh?.done).toContain(`removed ${join(rootDir, "ledgermath-fixture-v1")}, which the record does not say was made whole`);
		expect(record.box_sh?.done.some((line) => line.includes(foreign))).toBe(false);
	});

	test("a readable record's unmade Fixture in a mount point it does not say provisioning mounted or readied is left, and said so", () => {
		const dir = join(scratch, `leftovers-${count++}`);
		const point = join(dir, "gp3_16k");
		mkdirSync(point, { recursive: true });
		const path = join(point, "ledgermath-fixture-v1");
		writeFileSync(path, "not ours");
		const record = {
			schema: "ledgermath.provision/3", state: "failed", steps: [], decisions: [],
			fixtures: [{ disk: "gp3_16k", path, bytes: 1, made: false, existed_before: false }],
			instance_store: { state: "none", mount_point: join(dir, "no-store"), mounted_by_us: false },
			ebs_volumes: [{ name: "gp3_16k", mount_point: point, state: "failed", mounted_by_us: false }],
		};
		writeFileSync(join(dir, "provision.json"), JSON.stringify(record));
		const ran = spawnSync("python3", [LEFTOVERS, join(dir, "provision.json"), join(dir, "no-session"), join(dir, "no-store"), join(dir, "disk"), "1"], { encoding: "utf8" });
		expect(ran.status).toBe(0);
		expect(readFileSync(path, "utf8")).toBe("not ours");
		const written = JSON.parse(readFileSync(join(dir, "provision.json"), "utf8")) as ProvisionRecord;
		expect(written.box_sh?.done).toEqual([`left ${path}: the record does not say provisioning owns ${point}`]);
	});
});

test("every record is the current schema and was always replaced whole", () => {
	for (const c of Object.values(cases)) {
		expect(c.record?.schema).toBe("ledgermath.provision/3");
		expect(c.record_temporary_left).toBe(false);
	}
});
