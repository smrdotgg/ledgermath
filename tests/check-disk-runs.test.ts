import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { binLower, binOf, binWidth, SUB_BINS } from "../methods/requests/v1/numbers";
import { checkDiskRuns, DIRECT_IO, EBS_MODEL, INSTANCE_STORE_MODEL } from "../scripts/check-disk-runs";

// scripts/check-disk-runs.ts on hand-made Runs: two whose evidence adds up (an
// instance-store read and a root-volume write, with their dumps), then each
// broken one way, as the verifier broke them. Every number the checker
// compares must be present and finite, the event's change must be its after
// minus its before, file_device must be lsblk's number for the device, and the
// disk found must be the disk declared.

/** Each test writes a small bucket to disk and reads it back: quick, but never held to bun's five seconds. */
const IO_TIMEOUT_MS = 60_000;
const scratch = mkdtempSync(join(tmpdir(), "check-disk-runs-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Json = Record<string, unknown>;
const STORE_DIR = "/mnt/lm/instance-store";
const ROOT_DIR = "/var/tmp/ledgermath/disk";
const LSBLK = "$ lsblk -J -b -o NAME,TYPE,SIZE,MODEL,SERIAL,ROTA,FSTYPE,MOUNTPOINT,MAJ:MIN,PKNAME,LOG-SEC,PHY-SEC,MIN-IO,OPT-IO,DISC-GRAN,DISC-MAX,RA,RQ-SIZE,SCHED,MOUNTPOINTS";
const ran = (value: unknown) => ({ exit: 0, stdout: `${typeof value === "string" ? value : JSON.stringify(value)}\n`, stderr: "" });

/** 17 stat fields: reads, read sectors and writes set, in_flight 0. */
const stat = (reads: number, sectors: number, writes: number, writeSectors: number): number[] => [reads, 0, sectors, 5, writes, 0, writeSectors, 5, 0, 10, 10, 0, 0, 0, 0, 0, 0];
const statText = (fields: number[]): string => `${fields.map((n) => String(n).padStart(8)).join(" ")}\n`;
function change(before: number[], after: number[]): Json {
	const names = ["reads", "read_merges", "read_sectors", "read_ticks_ms", "writes", "write_merges", "write_sectors", "write_ticks_ms", "in_flight", "io_ticks_ms", "time_in_queue_ms", "discards", "discard_merges", "discard_sectors", "discard_ticks_ms", "flushes", "flush_ticks_ms"];
	return Object.fromEntries(names.map((name, i) => [name, (after[i] as number) - (before[i] as number)]).filter(([name]) => name !== "in_flight"));
}
const nvme = (reads: number, writes: number): Json => ({
	total_read_ops: reads,
	total_write_ops: writes,
	ebs_volume_performance_exceeded_iops: 0,
	ebs_volume_performance_exceeded_tp: 0,
	ec2_instance_ebs_performance_exceeded_iops: 0,
	ec2_instance_ebs_performance_exceeded_tp: 0,
	read_io_latency_histogram: { num_bins: 0, bins: [] },
});

type MadeRun = { run: Json; observed: Json; counters: Json; work: Json };
interface World {
	store: MadeRun;
	root: MadeRun;
	/** More Runs, in the same dumps. */
	extra?: MadeRun[];
	sections: { before: Record<string, Json>; after: Record<string, Json> };
}

function world(): World {
	// The instance store: 3 reads of 8 KiB (one warmup, two counted).
	const storeBefore = stat(1000, 8000, 10, 80);
	const storeAfter = stat(1003, 8048, 10, 80);
	// The root volume: 3 durable writes of 8 KiB.
	const rootBefore = stat(500, 4000, 2000, 16000);
	const rootAfter = stat(500, 4000, 2003, 16048);
	const devices = (): Json => ({
		"/sys/class/nvme/nvme0/model": `${EBS_MODEL}              `,
		"/sys/class/nvme/nvme0/serial": "vol0aaaaaaaaaaaaaaaa",
		"/sys/class/nvme/nvme1/model": `${INSTANCE_STORE_MODEL}        `,
		"/sys/class/nvme/nvme1/serial": "AWS1111111111111111",
		[LSBLK]: ran({
			blockdevices: [
				{ name: "nvme0n1", "maj:min": "259:0", model: EBS_MODEL, serial: "vol0aaaaaaaaaaaaaaaa", mountpoint: null, mountpoints: [null],
					children: [{ name: "nvme0n1p1", "maj:min": "259:2", model: null, serial: null, mountpoint: "/", mountpoints: ["/"] }] },
				{ name: "nvme1n1", "maj:min": "259:1", model: INSTANCE_STORE_MODEL, serial: "AWS1111111111111111", mountpoint: STORE_DIR, mountpoints: [STORE_DIR] },
			],
		}),
		"$ findmnt -J": ran({ filesystems: [{ target: "/", source: "/dev/nvme0n1p1", fstype: "xfs", children: [{ target: STORE_DIR, source: "/run/ledgermath/instance-store-259-1", fstype: "xfs" }] }] }),
	});
	const provision = JSON.stringify({
		schema: "ledgermath.provision/2",
		decisions: [{ what: "instance_store", action: "prepare", disk: { name: "nvme1n1", serial: "AWS1111111111111111", dev: "259:1" } }],
		instance_store: { state: "ready", device: "259:1", serial: "AWS1111111111111111", mount_point: STORE_DIR, mounted_device: { stat: "259:1", mountinfo: "259:1" } },
		steps: [],
	});
	const once = {
		provision: { "/var/tmp/ledgermath/provision.json": provision },
		ec2_instance_type: { "$ aws ec2 describe-instance-types --instance-types i4i.2xlarge": ran({ InstanceTypes: [{ InstanceStorageInfo: { Disks: [{ Count: 1, SizeInGB: 1875, Type: "ssd" }] } }] }) },
		ec2_volumes: { "$ aws ec2 describe-volumes --filters x": ran({ Volumes: [{ VolumeId: "vol-0aaaaaaaaaaaaaaaa", VolumeType: "gp3", Size: 8, Iops: 3000, Throughput: 125 }] }) },
	};
	const before = {
		devices: devices(),
		block_stat: { "/sys/block/nvme0n1/stat": statText(rootBefore), "/sys/block/nvme1n1/stat": statText(storeBefore) },
		nvme_stats: { "$ nvme amzn stats /dev/nvme0n1 -o json": ran(nvme(500, 2000)), "$ nvme amzn stats /dev/nvme1n1 -o json": ran(nvme(1000, 10)) },
		...once,
	};
	const after = {
		devices: devices(),
		block_stat: { "/sys/block/nvme0n1/stat": statText(rootAfter), "/sys/block/nvme1n1/stat": statText(storeAfter) },
		nvme_stats: { "$ nvme amzn stats /dev/nvme0n1 -o json": ran(nvme(500, 2003)), "$ nvme amzn stats /dev/nvme1n1 -o json": ran(nvme(1003, 10)) },
		...once,
	};
	const make = (benchmark: string, params: Json, observed: Json, counters: Json, work: Json): { run: Json; observed: Json; counters: Json; work: Json } => {
		const events = [
			{ event: "started", t: 1, schema: "ledgermath.events/1", wall_utc: "2026-11-11T00:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false },
			{ event: "observed", t: 2, values: observed },
			{ event: "sample_started", t: 10, sample: 0, warmup: true, repetitions: 1 },
			{ event: "sample_ended", t: 110, sample: 0 },
			{ event: "sample_started", t: 120, sample: 1, warmup: false, repetitions: 2 },
			{ event: "sample_ended", t: 320, sample: 1 },
			{ event: "verified", t: 330, checksum: "0x0000000000000001" },
			counters,
			work,
			{ event: "finished", t: 350 },
		];
		const run = { id: `01a1c900-0000-7000-8000-00000000000${benchmark === "disk_write" ? 2 : 1}`, started_at: "2026-11-11T00:00:00.000000000Z", benchmark, params, exit: { code: 0 }, events };
		return { run, observed, counters, work };
	};
	const store = make(
		"disk_read_random",
		{ disk: "instance_store", dir: STORE_DIR, request_bytes: 8192, span_bytes: 34359738368 },
		{ file_path: `${STORE_DIR}/ledgermath-fixture-v1`, file_device: "259:1", device_found: true, block_device: "nvme1n1", disk_device: "nvme1n1", disk_controller: "nvme1",
			disk_model: INSTANCE_STORE_MODEL, disk_serial: "AWS1111111111111111", fs_type: "xfs", mount_point: STORE_DIR, o_direct: true, request_bytes: 8192,
			queue_depth: 1, span_bytes: 34359738368, bytes_per_repetition: 8192 },
		{ event: "device_counters", t: 340, interval: "lm_measure", device_found: true, disk_device: "nvme1n1", stat: "/sys/class/block/nvme1n1/stat",
			change: change(storeBefore, storeAfter), in_flight_before: 0, in_flight_after: 0, before: storeBefore, after: storeAfter, file_resident_pages: 0 },
		{ event: "work", t: 345, reads: 3, bytes_read: 3 * 8192, distinct_blocks: 3, permutation_passes: 0 },
	);
	const rootPartitionBefore = stat(400, 3000, 1900, 15000);
	const rootPartitionAfter = stat(400, 3000, 1903, 15048);
	const root = make(
		"disk_write",
		{ disk: "root_volume", dir: ROOT_DIR, request_bytes: 8192, sync: "fdatasync", file_bytes: 1073741824 },
		{ file_path: `${ROOT_DIR}/ledgermath-disk_write.scratch`, file_device: "259:2", device_found: true, block_device: "nvme0n1p1", disk_device: "nvme0n1", disk_controller: "nvme0",
			disk_model: EBS_MODEL, disk_serial: "vol0aaaaaaaaaaaaaaaa", fs_type: "xfs", mount_point: "/", o_direct: false, request_bytes: 8192,
			sync_call: "fdatasync", bytes_per_repetition: 8192 },
		{ event: "device_counters", t: 340, interval: "lm_measure", device_found: true, disk_device: "nvme0n1", stat: "/sys/class/block/nvme0n1/stat",
			change: change(rootBefore, rootAfter), in_flight_before: 0, in_flight_after: 0, before: rootBefore, after: rootAfter,
			partition: { block_device: "nvme0n1p1", change: change(rootPartitionBefore, rootPartitionAfter), in_flight_before: 0, in_flight_after: 0, before: rootPartitionBefore, after: rootPartitionAfter },
			file_resident_pages: 2 },
		{ event: "work", t: 345, writes: 4, writes_checked_before_measuring: 1, fdatasyncs: 4, bytes_written: 4 * 8192, file_passes: 0 },
	);
	return { store, root, sections: { before, after } };
}

let buckets = 0;
/** Writes the world as a bucket directory and checks it. */
function check(w: World, options = {}) {
	const dir = join(scratch, `bucket-${buckets++}`);
	const put = (value: unknown): string => {
		const bytes = `${JSON.stringify(value)}\n`;
		const hash = createHash("sha256").update(bytes).digest("hex");
		mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
		writeFileSync(join(dir, "blobs", "sha256", hash), bytes);
		return `sha256:${hash}`;
	};
	const index = (sections: Record<string, Json>): string =>
		put({ schema: "ledgermath.dump/1", taken_at: "2026-11-11T00:00:00.000000000Z", sections: Object.fromEntries(Object.entries(sections).map(([name, section]) => [name, put(section)])) });
	const environment = { before: index(w.sections.before), after: index(w.sections.after) };
	mkdirSync(join(dir, "runs", "2026", "11", "11"), { recursive: true });
	for (const { run } of [w.store, w.root, ...(w.extra ?? [])]) {
		// The events go where a Run's events are: its stdout blob, one per line.
		const { events, ...record } = run as Json & { events: Json[] };
		const text = events.map((event) => `${JSON.stringify(event)}\n`).join("");
		const hash = createHash("sha256").update(text).digest("hex");
		writeFileSync(join(dir, "blobs", "sha256", hash), text);
		const stdout = { stdout: `sha256:${hash}`, stdout_bytes: Buffer.byteLength(text), stdout_lines: events.length };
		writeFileSync(join(dir, "runs", "2026", "11", "11", `${run.id as string}.json`), JSON.stringify({ ...record, environment, ...stdout }));
	}
	return checkDiskRuns(dir, options);
}

function problemsAfter(change: (w: World) => void, options = {}): string[] {
	const w = world();
	change(w);
	return check(w, options).problems.map((problem) => problem.replace(/^.*?\(01a1c900-[^)]*\): /, ""));
}

describe("evidence that adds up", () => {
	test("passes: an instance-store read and a root-volume write, each tied to its dump", () => {
		const { lines, problems } = check(world());
		expect(problems).toEqual([]);
		expect(lines.length).toBe(2);
		expect(lines.find((line) => line.benchmark === "disk_read_random")?.summary).toContain("the provision record prepared this device number and mounted it here");
		expect(lines.find((line) => line.benchmark === "disk_write")?.summary).toContain("vol-0aaaaaaaaaaaaaaaa: gp3 8 GiB 3000 IOPS 125 MiB/s");
	}, IO_TIMEOUT_MS);
});

describe("evidence that does not add up is a problem (the verifier's cases)", () => {
	test("a file_device that disagrees with lsblk", () => {
		expect(problemsAfter((w) => (w.store.observed.file_device = "259:7"))).toContain('observed file_device is "259:7", but the before-dump\'s lsblk gives nvme1n1 the number "259:1"');
	}, IO_TIMEOUT_MS);

	test("a change.read_sectors that disagrees with the raw counters in the same event", () => {
		expect(problemsAfter((w) => ((w.store.counters.change as Json).read_sectors = 4800))).toContain("device_counters: change.read_sectors is 4800, but after minus before is 48");
	}, IO_TIMEOUT_MS);

	test("empty counter arrays", () => {
		const problems = problemsAfter((w) => {
			w.store.counters.before = [];
			w.store.counters.after = [];
		});
		expect(problems).toContain("device_counters: before has 0 numbers and after 0; each must have the same number, 11 to 17");
	}, IO_TIMEOUT_MS);

	test("NVMe JSON with no counter fields, where a comparison with NaN would pass", () => {
		const problems = problemsAfter((w) => {
			w.sections.after.nvme_stats = { ...w.sections.after.nvme_stats, "$ nvme amzn stats /dev/nvme1n1 -o json": ran({ read_io_latency_histogram: {} }) };
		});
		expect(problems).toContain("the after-dump's nvme amzn stats total_read_ops is undefined, not a safe whole number");
		expect(problems).toContain("the after-dump's nvme amzn stats total_write_ops is undefined, not a safe whole number");
		expect(problems.length).toBe(6);
	}, IO_TIMEOUT_MS);
});

describe("every number compared must be present and finite", () => {
	test("a counter that is not a whole number", () => {
		expect(problemsAfter((w) => ((w.store.counters.after as unknown[])[2] = null))).toContain("device_counters: before and after must hold whole numbers, 0 or more");
	}, IO_TIMEOUT_MS);

	test("a change field missing", () => {
		expect(problemsAfter((w) => delete (w.store.counters.change as Json).reads)).toContain("device_counters: change.reads is undefined, but after minus before is 3");
	}, IO_TIMEOUT_MS);

	test("in_flight that is not the stat file's field 8", () => {
		expect(problemsAfter((w) => (w.store.counters.in_flight_after = 5))).toContain(
			"device_counters: in_flight_before and in_flight_after are 0 and 5, but the stat file's field 8 was 0 and 0",
		);
	}, IO_TIMEOUT_MS);

	test("a partition's change that disagrees with its counters", () => {
		expect(problemsAfter((w) => (((w.root.counters.partition as Json).change as Json).writes = 99))).toContain(
			"device_counters.partition: change.writes is 99, but after minus before is 3",
		);
	}, IO_TIMEOUT_MS);

	test("an NVMe counter given as a string", () => {
		const problems = problemsAfter((w) => {
			w.sections.before.nvme_stats = { ...w.sections.before.nvme_stats, "$ nvme amzn stats /dev/nvme0n1 -o json": ran({ ...nvme(500, 2000), total_write_ops: "2000" }) };
		});
		expect(problems).toEqual(['the before-dump\'s nvme amzn stats total_write_ops is "2000", not a safe whole number']);
	}, IO_TIMEOUT_MS);

	test("no request_bytes in observed", () => {
		expect(problemsAfter((w) => delete w.store.observed.request_bytes)).toContain("observed request_bytes is undefined, not a safe whole number");
	}, IO_TIMEOUT_MS);

	test("a dump's stat file that is not whole numbers", () => {
		const problems = problemsAfter((w) => {
			w.sections.after.block_stat = { ...w.sections.after.block_stat, "/sys/block/nvme1n1/stat": "1003 x 8048\n" };
		});
		expect(problems).toContain("the dumps hold no /sys/block/nvme1n1/stat of safe whole numbers before and after");
	}, IO_TIMEOUT_MS);
});

describe("the second review's cases", () => {
	test("a file on the root partition whose whole-disk counters, model and serial belong to an unrelated disk", () => {
		const problems = problemsAfter((w) => {
			// The file is still on nvme0n1p1 (259:2), as lsblk says; the "disk" is the instance store.
			Object.assign(w.root.observed, { disk_device: "nvme1n1", disk_controller: "nvme1", disk_model: INSTANCE_STORE_MODEL, disk_serial: "AWS1111111111111111" });
			const store = w.store.counters as Json;
			Object.assign(w.root.counters, { disk_device: "nvme1n1", stat: "/sys/class/block/nvme1n1/stat", change: store.change, before: store.before, after: store.after });
			delete w.root.counters.partition;
			(w.root.run.params as Json).disk = "instance_store";
			(w.root.run.params as Json).dir = STORE_DIR;
			w.root.observed.file_path = `${STORE_DIR}/ledgermath-disk_write.scratch`;
			w.root.observed.mount_point = STORE_DIR;
		});
		expect(problems).toContain(
			"observed block_device nvme0n1p1 is neither nvme1n1 nor below it in the before-dump's lsblk, so the disk's counters, model and serial are not the file's",
		);
	}, IO_TIMEOUT_MS);

	test("declared request_bytes 8192, observed request_bytes 0, and no device reads", () => {
		const problems = problemsAfter((w) => {
			Object.assign(w.store.observed, { request_bytes: 0, bytes_per_repetition: 0 });
			const before = (w.store.counters.before as number[]).slice();
			Object.assign(w.store.counters, { after: before, change: change(before, before) });
			w.sections.after.block_stat = { ...w.sections.after.block_stat, "/sys/block/nvme1n1/stat": statText(before) };
			w.sections.after.nvme_stats = { ...w.sections.after.nvme_stats, "$ nvme amzn stats /dev/nvme1n1 -o json": ran(nvme(1000, 10)) };
			Object.assign(w.store.work, { bytes_read: 0 });
		});
		expect(problems).toContain("observed request_bytes is 0");
		expect(problems).toContain("it declares request_bytes 8192, but observed request_bytes is 0");
	}, IO_TIMEOUT_MS);

	test("work that does not agree with the samples or the request size", () => {
		expect(problemsAfter((w) => (w.store.work.reads = 300))).toContain("work reads is 300, but the samples' repetitions is 3");
		expect(problemsAfter((w) => (w.root.work.fdatasyncs = 0))).toContain('work fdatasyncs is 0, but what sync "fdatasync" calls for is 4');
		expect(problemsAfter((w) => delete w.store.work.bytes_read)).toContain("work bytes_read is undefined, not a safe whole number");
	}, IO_TIMEOUT_MS);

	test("another declared value that was not what the binary did", () => {
		expect(problemsAfter((w) => (w.root.observed.sync_call = "none"))).toContain('it declares sync "fdatasync", but observed sync_call is "none"');
	}, IO_TIMEOUT_MS);

	test("an NVMe Run with both its disk_controller and its NVMe statistics removed", () => {
		const problems = problemsAfter((w) => {
			delete w.store.observed.disk_controller;
			for (const which of [w.sections.before, w.sections.after]) {
				const stats = { ...(which.nvme_stats as Json) };
				delete stats["$ nvme amzn stats /dev/nvme1n1 -o json"];
				which.nvme_stats = stats;
			}
		});
		expect(problems).toContain(
			'the disk is "Amazon EC2 NVMe Instance Storage", an NVMe device, but observed disk_controller undefined is not the controller of nvme1n1',
		);
		expect(problems).toContain("no nvme amzn stats of /dev/nvme1n1 in both dumps");
	}, IO_TIMEOUT_MS);

	test("a controller that is not the disk's", () => {
		expect(problemsAfter((w) => (w.store.observed.disk_controller = "nvme0")).some((problem) => problem.includes("is not the controller of nvme1n1"))).toBe(true);
	}, IO_TIMEOUT_MS);

	test("a counter written with 400 digits, which Number() would make Infinity", () => {
		const huge = "9".repeat(400);
		const inStat = problemsAfter((w) => {
			w.sections.after.block_stat = { ...w.sections.after.block_stat, "/sys/block/nvme1n1/stat": `${huge} 0 8048 5 10 0 80 5 0 10 10 0 0 0 0 0 0\n` };
		});
		expect(inStat).toContain("the dumps hold no /sys/block/nvme1n1/stat of safe whole numbers before and after");
		const inNvme = problemsAfter((w) => {
			const text = JSON.stringify(nvme(1003, 10)).replace('"total_read_ops":1003', `"total_read_ops":${huge}`);
			w.sections.after.nvme_stats = { ...w.sections.after.nvme_stats, "$ nvme amzn stats /dev/nvme1n1 -o json": { exit: 0, stdout: `${text}\n`, stderr: "" } };
		});
		expect(inNvme).toContain("the after-dump's nvme amzn stats total_read_ops is Infinity, not a safe whole number");
		const unsafe = problemsAfter((w) => {
			w.sections.after.nvme_stats = { ...w.sections.after.nvme_stats, "$ nvme amzn stats /dev/nvme1n1 -o json": ran({ ...nvme(1003, 10), total_write_ops: 2 ** 60 }) };
		});
		expect(unsafe).toContain(`the after-dump's nvme amzn stats total_write_ops is ${2 ** 60}, not a safe whole number`);
	}, IO_TIMEOUT_MS);

	test("an NVMe exceeded counter that falls between the dumps", () => {
		const problems = problemsAfter((w) => {
			w.sections.before.nvme_stats = { ...w.sections.before.nvme_stats, "$ nvme amzn stats /dev/nvme1n1 -o json": ran({ ...nvme(1000, 10), ebs_volume_performance_exceeded_tp: 500 }) };
		});
		expect(problems).toEqual(["nvme amzn stats ebs_volume_performance_exceeded_tp fell from 500 to 0 over the Run; a counter never goes down"]);
	}, IO_TIMEOUT_MS);
});

describe("the disk found must be the disk declared", () => {
	test('"instance_store" that found the root volume\'s EBS device', () => {
		const problems = problemsAfter((w) => {
			(w.root.run.params as Json).disk = "instance_store";
		});
		expect(problems).toEqual([
			`it declares disk "instance_store", but found "${EBS_MODEL}" mounted at /; an instance-store set must find an "${INSTANCE_STORE_MODEL}" device mounted at its dir, ${ROOT_DIR}`,
		]);
	}, IO_TIMEOUT_MS);

	test('"root_volume" that found the instance store', () => {
		const problems = problemsAfter((w) => {
			(w.store.run.params as Json).disk = "root_volume";
		});
		expect(problems).toEqual([
			`it declares disk "root_volume", but found "${INSTANCE_STORE_MODEL}" with the file's mount at ${STORE_DIR}, and lsblk does not list / as a mount point of nvme1n1; a root-volume set must find an "${EBS_MODEL}" device holding the root file system`,
		]);
	}, IO_TIMEOUT_MS);

	test('"instance_store" on an instance-store device mounted somewhere other than its dir', () => {
		const problems = problemsAfter((w) => {
			(w.store.run.params as Json).dir = "/mnt/elsewhere";
			w.store.observed.file_path = "/mnt/elsewhere/ledgermath-fixture-v1";
		});
		expect(problems.some((problem) => problem.startsWith('it declares disk "instance_store", but found "Amazon EC2 NVMe Instance Storage" mounted at /mnt/lm/instance-store'))).toBe(true);
	}, IO_TIMEOUT_MS);

	test('"root_volume" on an EBS device that does not hold the root file system', () => {
		const problems = problemsAfter((w) => {
			w.root.observed.mount_point = "/data";
		});
		expect(problems.some((problem) => problem.startsWith('it declares disk "root_volume", but found "Amazon Elastic Block Store" with the file\'s mount at /data'))).toBe(true);
	}, IO_TIMEOUT_MS);

	test("a name that means nothing", () => {
		expect(problemsAfter((w) => ((w.root.run.params as Json).disk = "Root Volume"))).toContain(
			'it declares disk "Root Volume", which is neither "instance_store", "root_volume" nor a target\'s EBS volume',
		);
	}, IO_TIMEOUT_MS);

	test("a volume's name on the root volume: not a volume mounted at /mnt/lm/<name>", () => {
		expect(problemsAfter((w) => ((w.root.run.params as Json).disk = "ebs"))).toContain(
			`it declares disk "ebs", a target's EBS volume, but found "${EBS_MODEL}" mounted at / under dir ${ROOT_DIR}; a volume's set must find an "${EBS_MODEL}" device mounted at its dir, /mnt/lm/ebs`,
		);
	}, IO_TIMEOUT_MS);

	test("no block device at all is no disk: a problem, unless the caller accepts it (the container test's tmpfs)", () => {
		const tmpfs = (w: World): void => {
			Object.assign(w.root.observed, { device_found: false, fs_type: "tmpfs", mount_point: ROOT_DIR });
			for (const key of ["block_device", "disk_device", "disk_controller", "disk_model", "disk_serial"]) delete w.root.observed[key];
			w.root.counters = Object.assign(w.root.counters, { device_found: false });
			for (const key of ["disk_device", "stat", "change", "before", "after", "partition", "in_flight_before", "in_flight_after"]) delete w.root.counters[key];
			w.sections.before.devices = { ...w.sections.before.devices, "$ findmnt -J": ran({ filesystems: [{ target: "/", fstype: "xfs", children: [{ target: ROOT_DIR, fstype: "tmpfs" }] }] }) };
		};
		expect(problemsAfter(tmpfs)).toEqual([`it declares disk "root_volume", but found no block device behind ${ROOT_DIR}: it measured no disk`]);
		expect(problemsAfter(tmpfs, { acceptNoDevice: true })).toEqual([]);
	}, IO_TIMEOUT_MS);
});

describe("an instance-store Run must be the device the provision record readied", () => {
	test("a record whose instance store is not ready", () => {
		const problems = problemsAfter((w) => {
			const text = JSON.parse(String(Object.values(w.sections.before.provision as Json)[0]));
			text.instance_store.state = "failed";
			w.sections.before.provision = { "/var/tmp/ledgermath/provision.json": JSON.stringify(text) };
		});
		expect(problems).toEqual(['the provision record\'s instance store is "failed", not ready']);
	}, IO_TIMEOUT_MS);
});

// ---- a target's EBS volume, and the disk benchmarks of wave 2 ----

const VOLUME_DIR = "/mnt/lm/gp3_16k";

/** A Run of `benchmark`: a warmup sample of `warmup` repetitions, then counted samples of the repetitions given. */
function madeRun(id: number, benchmark: string, params: Json, observed: Json, counters: Json, work: Json, warmup: number, counted: number[]): MadeRun {
	const events: Json[] = [
		{ event: "started", t: 1, schema: "ledgermath.events/1", wall_utc: "2026-11-11T00:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false },
		{ event: "observed", t: 2, values: observed },
		{ event: "sample_started", t: 10, sample: 0, warmup: true, repetitions: warmup },
		{ event: "sample_ended", t: 110, sample: 0 },
	];
	counted.forEach((repetitions, index) => {
		events.push({ event: "sample_started", t: 200 + index * 100, sample: index + 1, warmup: false, repetitions }, { event: "sample_ended", t: 250 + index * 100, sample: index + 1 });
	});
	events.push({ event: "verified", t: 5000, checksum: "0x0000000000000001" }, counters, work, { event: "finished", t: 6000 });
	return { run: { id: `01a1c900-0000-7000-8000-0000000000${String(id).padStart(2, "0")}`, started_at: `2026-11-11T00:00:${String(id).padStart(2, "0")}.000000000Z`, benchmark, params, exit: { code: 0 }, events }, observed, counters, work };
}

/** Adds the EBS volume gp3_16k (vol-0bbbbbbbbbbbbbbbb, nvme2n1, 259:5) at /mnt/lm/gp3_16k to the dumps, and a /3 provision record that readied it. */
function withVolume(w: World, before: number[], after: number[]): void {
	for (const [which, counters] of [["before", before], ["after", after]] as const) {
		const sections = w.sections[which];
		const devices = sections.devices as Json;
		devices["/sys/class/nvme/nvme2/model"] = `${EBS_MODEL}              `;
		devices["/sys/class/nvme/nvme2/serial"] = "vol0bbbbbbbbbbbbbbbb";
		const lsblk = JSON.parse(String((devices[LSBLK] as { stdout: string }).stdout));
		lsblk.blockdevices.push({ name: "nvme2n1", "maj:min": "259:5", model: EBS_MODEL, serial: "vol0bbbbbbbbbbbbbbbb", mountpoint: VOLUME_DIR, mountpoints: [VOLUME_DIR] });
		devices[LSBLK] = ran(lsblk);
		(sections.block_stat as Json)["/sys/block/nvme2n1/stat"] = statText(counters);
		(sections.nvme_stats as Json)["$ nvme amzn stats /dev/nvme2n1 -o json"] = ran(nvme(counters[0] as number, counters[4] as number));
		const record = JSON.parse(String(Object.values(sections.provision as Json)[0]));
		record.schema = "ledgermath.provision/3";
		record.ebs_volumes = [
			{ name: "gp3_16k", state: "ready", device_name: "/dev/sdf", volume_id: "vol-0bbbbbbbbbbbbbbbb", device: "259:5", serial: "vol0bbbbbbbbbbbbbbbb", disk: "nvme2n1",
				mount_point: VOLUME_DIR, mounted_device: { stat: "259:5", mountinfo: "259:5" }, type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000 },
		];
		sections.provision = { "/var/tmp/ledgermath/provision.json": JSON.stringify(record) };
		sections.ec2_volumes = {
			"$ aws ec2 describe-volumes --filters x": ran({
				Volumes: [
					{ VolumeId: "vol-0aaaaaaaaaaaaaaaa", VolumeType: "gp3", Size: 8, Iops: 3000, Throughput: 125 },
					{ VolumeId: "vol-0bbbbbbbbbbbbbbbb", VolumeType: "gp3", Size: 32, Iops: 16000, Throughput: 1000 },
				],
			}),
		};
	}
}

/** The world, with a disk_read_latency Run on gp3_16k: 4 warmup reads and two counted reads of 8 KiB. */
function volumeWorld(): World & { latency: MadeRun } {
	const w = world();
	const before = stat(50, 400, 0, 0);
	const after = stat(56, 496, 0, 0);
	withVolume(w, before, after);
	const latency = madeRun(
		10,
		"disk_read_latency",
		{ disk: "gp3_16k", dir: VOLUME_DIR, request_bytes: 8192, span_bytes: 1073741824 },
		{ file_path: `${VOLUME_DIR}/ledgermath-fixture-v1`, file_device: "259:5", device_found: true, block_device: "nvme2n1", disk_device: "nvme2n1", disk_controller: "nvme2",
			disk_model: EBS_MODEL, disk_serial: "vol0bbbbbbbbbbbbbbbb", fs_type: "xfs", mount_point: VOLUME_DIR, o_direct: true, request_bytes: 8192,
			queue_depth: 1, span_bytes: 1073741824, bytes_per_repetition: 8192 },
		{ event: "device_counters", t: 5100, interval: "lm_hist_measure", device_found: true, disk_device: "nvme2n1", stat: "/sys/class/block/nvme2n1/stat",
			change: change(before, after), in_flight_before: 0, in_flight_after: 0, before, after, file_resident_pages: 0 },
		{ event: "work", t: 5200, reads: 6, reads_timed: 2, bytes_read: 6 * 8192, distinct_blocks: 6, permutation_passes: 0 },
		4,
		[1, 1],
	);
	w.extra = [latency];
	return Object.assign(w, { latency });
}

function volumeProblems(change: (w: World & { latency: MadeRun }) => void): string[] {
	const w = volumeWorld();
	change(w);
	return check(w).problems.map((problem) => problem.replace(/^.*?\(01a1c900-[^)]*\): /, ""));
}

describe("a Run on a target's EBS volume", () => {
	test("passes when the provision record readied that volume as the device found, mounted at /mnt/lm/<name>, and EC2 gives it the type, size, IOPS and throughput declared", () => {
		const { lines, problems } = check(volumeWorld());
		expect(problems).toEqual([]);
		const line = lines.find((candidate) => candidate.benchmark === "disk_read_latency")?.summary;
		expect(line).toContain("vol-0bbbbbbbbbbbbbbbb: gp3 32 GiB 16000 IOPS 1000 MiB/s");
		expect(line).toContain("the provision record prepared gp3_16k (vol-0bbbbbbbbbbbbbbbb) and mounted it here");
	}, IO_TIMEOUT_MS);

	test("a volume EC2 says is other than the one declared", () => {
		const problems = volumeProblems((w) => {
			for (const which of ["before", "after"] as const) {
				w.sections[which].ec2_volumes = {
					"$ aws ec2 describe-volumes --filters x": ran({
						Volumes: [
							{ VolumeId: "vol-0aaaaaaaaaaaaaaaa", VolumeType: "gp3", Size: 8, Iops: 3000, Throughput: 125 },
							{ VolumeId: "vol-0bbbbbbbbbbbbbbbb", VolumeType: "io2", Size: 32, Iops: 3000 },
						],
					}),
				};
			}
		});
		expect(problems).toEqual([
			'describe-volumes gives vol-0bbbbbbbbbbbbbbbb VolumeType "io2", but the schedule declared gp3_16k with "gp3"',
			"describe-volumes gives vol-0bbbbbbbbbbbbbbbb Iops 3000, but the schedule declared gp3_16k with 16000",
			"describe-volumes gives vol-0bbbbbbbbbbbbbbbb Throughput undefined, but the schedule declared gp3_16k with 1000",
		]);
	}, IO_TIMEOUT_MS);

	test("no describe-volumes to show what the volume is", () => {
		expect(volumeProblems((w) => delete w.sections.before.ec2_volumes)).toEqual([
			"it measured the EBS volume vol-0bbbbbbbbbbbbbbbb, but the dump holds no describe-volumes to show its type, size, IOPS and throughput",
		]);
	}, IO_TIMEOUT_MS);

	test("a record of an earlier schema, which prepares no EBS volume", () => {
		const problems = volumeProblems((w) => {
			const record = JSON.parse(String(Object.values(w.sections.before.provision as Json)[0]));
			record.schema = "ledgermath.provision/2";
			w.sections.before.provision = { "/var/tmp/ledgermath/provision.json": JSON.stringify(record) };
		});
		expect(problems).toContain("the provision record is ledgermath.provision/2, which prepares no EBS volume, so nothing shows gp3_16k was readied");
	}, IO_TIMEOUT_MS);

	test("a record that readied another volume, or did not ready this one", () => {
		const edit = (change: (entry: Json) => void) => (w: World) => {
			const record = JSON.parse(String(Object.values(w.sections.before.provision as Json)[0]));
			change(record.ebs_volumes[0]);
			w.sections.before.provision = { "/var/tmp/ledgermath/provision.json": JSON.stringify(record) };
		};
		expect(volumeProblems(edit((entry) => (entry.state = "refused")))).toEqual(['the provision record\'s EBS volume gp3_16k is "refused", not ready']);
		expect(volumeProblems(edit((entry) => (entry.volume_id = "vol-0cccccccccccccccc")))[0]).toStartWith("the provision record readied gp3_16k as vol-0cccccccccccccccc");
		expect(volumeProblems(edit((entry) => (entry.name = "io2_16k")))).toEqual(["the provision record lists no EBS volume gp3_16k"]);
		expect(volumeProblems(edit((entry) => (entry.mounted_device = { stat: "259:9", mountinfo: "259:5" })))[0]).toStartWith('the provision record found {"stat":"259:9","mountinfo":"259:5"} mounted');
	}, IO_TIMEOUT_MS);

	test("a volume's set that found its device mounted somewhere other than /mnt/lm/<name>", () => {
		const problems = volumeProblems((w) => {
			w.latency.observed.mount_point = "/mnt/lm/elsewhere";
		});
		expect(problems).toContain(
			`it declares disk "gp3_16k", a target's EBS volume, but found "${EBS_MODEL}" mounted at /mnt/lm/elsewhere under dir ${VOLUME_DIR}; a volume's set must find an "${EBS_MODEL}" device mounted at its dir, /mnt/lm/gp3_16k`,
		);
	}, IO_TIMEOUT_MS);
});

describe("the disk benchmarks of wave 2", () => {
	test("disk_read_latency: one read a counted sample, with O_DIRECT, as its work says", () => {
		expect(volumeProblems((w) => (w.latency.work.reads_timed = 3))).toEqual(["work reads_timed is 3, but its counted samples, one read each is 2"]);
		expect(volumeProblems((w) => (w.latency.observed.o_direct = false))).toEqual(["observed o_direct is false, expected true"]);
	}, IO_TIMEOUT_MS);

	test("disk_write_latency and disk_write_io_uring: their writes, their sync, and the device's writes", () => {
		const w = volumeWorld();
		const rootBefore = stat(500, 4000, 3000, 24000);
		const rootAfter = stat(500, 4000, 3006, 24096);
		const latency = madeRun(
			11,
			"disk_write_latency",
			{ disk: "root_volume", dir: ROOT_DIR, request_bytes: 8192, sync: "fdatasync", file_bytes: 268435456 },
			{ ...w.root.observed, file_path: `${ROOT_DIR}/ledgermath-disk_write_latency.scratch`, o_direct: false, sync_call: "fdatasync" },
			{ ...w.root.counters, change: change(rootBefore, rootAfter), before: rootBefore, after: rootAfter, partition: undefined },
			{ event: "work", t: 5200, writes: 7, writes_checked_before_measuring: 1, fdatasyncs: 7, bytes_written: 7 * 8192, file_passes: 0, writes_timed: 2 },
			4,
			[1, 1],
		);
		const storeBefore = stat(1000, 8000, 100, 800);
		const storeAfter = stat(1000, 8000, 116, 928);
		const ring = madeRun(
			12,
			"disk_write_io_uring",
			{ disk: "instance_store", dir: STORE_DIR, access: "random", request_bytes: 4096, queue_depth: 4, sync: "dsync", file_bytes: 1073741824 },
			{ ...w.store.observed, file_path: `${STORE_DIR}/ledgermath-disk_write_io_uring.scratch`, o_direct: true, access: "random", sync_flag: "RWF_DSYNC", request_bytes: 4096, queue_depth: 4, bytes_per_repetition: 4096, span_bytes: undefined },
			{ ...w.store.counters, change: change(storeBefore, storeAfter), before: storeBefore, after: storeAfter },
			{ event: "work", t: 5200, submitted: 24, completed: 24, submitted_before_measuring: 4, completed_during_measuring: 20, in_flight_after_measuring: 4, bytes_written: 24 * 4096 },
			4,
			[8, 8],
		);
		// The dumps' counters bracket the Runs': each Run gets the dumps it lies between.
		for (const which of ["before", "after"] as const) {
			(w.sections[which].block_stat as Json)["/sys/block/nvme0n1/stat"] = statText(which === "before" ? rootBefore : rootAfter);
			(w.sections[which].block_stat as Json)["/sys/block/nvme1n1/stat"] = statText(which === "before" ? storeBefore : storeAfter);
			(w.sections[which].nvme_stats as Json)["$ nvme amzn stats /dev/nvme0n1 -o json"] = ran(nvme(500, which === "before" ? 3000 : 3006));
			(w.sections[which].nvme_stats as Json)["$ nvme amzn stats /dev/nvme1n1 -o json"] = ran(nvme(1000, which === "before" ? 100 : 116));
		}
		w.extra = [latency, ring];
		const own = (problems: string[]) => problems.filter((problem) => problem.includes("disk_write_latency") || problem.includes("disk_write_io_uring")).map((problem) => problem.replace(/^.*?\(01a1c900-[^)]*\): /, ""));
		expect(own(check(w).problems)).toEqual([]);
		ring.observed.sync_flag = "none";
		latency.work.writes_timed = 5;
		ring.counters.change = { ...(ring.counters.change as Json), writes: 1 };
		expect(own(check(w).problems)).toEqual(
			expect.arrayContaining([
				'it declares sync "dsync", but observed sync_flag is "none"',
				"work writes_timed is 5, but its counted samples, one write each is 2",
				"1 device writes for 20 RWF_DSYNC writes completed, more than queue_depth 4 apart",
			]),
		);
	}, IO_TIMEOUT_MS);

	test("multi-worker disk_write_io_uring mixed_70_30 validates read/write splits, histograms, and threads*queue_depth slack", () => {
		const opHist = (metric: string, count: number, ns = 1024): Json => {
			const bin = binOf(ns);
			const lower = binLower(bin);
			return {
				event: "op_histogram",
				t: 5300,
				metric,
				unit: "ns",
				interval: "counted_samples",
				sub_bins: SUB_BINS,
				count,
				min_ns: count === 0 ? 0 : ns,
				max_ns: count === 0 ? 0 : ns,
				sum_ns: count * ns,
				overflow: 0,
				bins: count === 0 ? [] : [[lower, lower + binWidth(bin), count]],
			};
		};
		const makeMixedWorld = (histograms: Json[]) => {
			const w = volumeWorld();
			// 100 measured ops (20 warmup + 80 counted; 70 reads, 30 writes) with 4 threads * qd=4 = 16 in flight: 4096-byte ops => 8 sectors each.
			const storeBefore = stat(1000, 8000, 100, 800);
			const storeAfter = stat(1070, 8000 + 70 * 8, 130, 800 + 30 * 8);
			const mixed = madeRun(
				13,
				"disk_write_io_uring",
				{ disk: "instance_store", dir: STORE_DIR, workload: "mixed_70_30", access: "random", request_bytes: 4096, queue_depth: 4, threads: 4, sync: "dsync", file_bytes: 8589934592, precondition_mib: 2048 },
				{
					...w.store.observed,
					file_path: `${STORE_DIR}/ledgermath-disk_write_io_uring.scratch`,
					o_direct: true,
					workload: "mixed_70_30",
					access: "random",
					sync_flag: "RWF_DSYNC",
					request_bytes: 4096,
					queue_depth: 4,
					threads: 4,
					precondition_mib: 2048,
					bytes_per_repetition: 4096,
					span_bytes: undefined,
				},
				{ ...w.store.counters, change: change(storeBefore, storeAfter), before: storeBefore, after: storeAfter },
				{
					event: "work",
					t: 5200,
					submitted: 116,
					completed: 116,
					submitted_before_measuring: 16,
					completed_during_measuring: 100,
					in_flight_after_measuring: 16,
					reads_completed: 81,
					writes_completed: 35,
					reads_completed_during_measuring: 70,
					writes_completed_during_measuring: 30,
					bytes_read: 81 * 4096,
					bytes_written: 35 * 4096,
				},
				20,
				[40, 40],
			);
			const ev = mixed.run.events as Json[];
			ev.splice(ev.length - 1, 0, ...histograms);
			for (const which of ["before", "after"] as const) {
				(w.sections[which].block_stat as Json)["/sys/block/nvme1n1/stat"] = statText(which === "before" ? storeBefore : storeAfter);
				(w.sections[which].nvme_stats as Json)["$ nvme amzn stats /dev/nvme1n1 -o json"] = ran(nvme(which === "before" ? 1000 : 1070, which === "before" ? 100 : 130));
			}
			w.extra = [mixed];
			return { w, mixed };
		};
		const own = (problems: string[]) => problems.filter((problem) => problem.includes("disk_write_io_uring")).map((problem) => problem.replace(/^.*?\(01a1c900-[^)]*\): /, ""));

		// Valid mixed_70_30 Run with read_latency (56) + write_latency (24) == 80 counted repetitions.
		const valid = makeMixedWorld([opHist("read_latency", 56), opHist("write_latency", 24)]);
		expect(own(check(valid.w).problems)).toEqual([]);

		// Broken total work reads_completed + writes_completed != completed.
		valid.mixed.work.reads_completed = 50;
		expect(own(check(valid.w).problems)).toEqual(
			expect.arrayContaining(["work reads_completed (50) + writes_completed (35) is not completed (116)"]),
		);

		// Broken measured work split reads_completed_during_measuring + writes_completed_during_measuring != repetitions.
		const badMeasured = makeMixedWorld([opHist("read_latency", 56), opHist("write_latency", 24)]);
		badMeasured.mixed.work.reads_completed_during_measuring = 60;
		expect(own(check(badMeasured.w).problems)).toEqual(
			expect.arrayContaining(["work reads_completed_during_measuring (60) + writes_completed_during_measuring (30) is not completed_during_measuring (100)"]),
		);

		// Missing read_latency histogram.
		const noRead = makeMixedWorld([opHist("write_latency", 80)]);
		expect(own(check(noRead.w).problems)).toEqual(['mixed_70_30 requires a "read_latency" op_histogram event']);

		// Missing write_latency histogram.
		const noWrite = makeMixedWorld([opHist("read_latency", 80)]);
		expect(own(check(noWrite.w).problems)).toEqual(['mixed_70_30 requires a "write_latency" op_histogram event']);

		// Histogram totals do not reconcile against counted samples' repetitions (50 + 24 = 74 != 80).
		const badSum = makeMixedWorld([opHist("read_latency", 50), opHist("write_latency", 24)]);
		expect(own(check(badSum.w).problems)).toEqual(["op_histogram read_latency (50) + write_latency (24) is not the counted samples' repetitions (80)"]);
	}, IO_TIMEOUT_MS);

	test("O_DIRECT is what each disk benchmark's descriptor must have", () => {
		expect([...DIRECT_IO].sort()).toEqual(["disk_read_io_uring", "disk_read_latency", "disk_read_random", "disk_write_io_uring"]);
	});
});
