import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// runner/provision.py's decisions: which disk it prepares, what it refuses to
// format, that the device it checked is the device it formats and mounts, and
// that nothing is left at the mount point or the root volume's directory when
// their preparation did not succeed. tests/provision-cases.py builds fake
// sysfs and /proc trees for each case and records, without running them, the
// commands it asks for.

interface Case {
	status: number;
	decisions: Array<{ what: string; action: string; reason: string; disk: string | null }>;
	commands: string[];
	actions: string[];
	moved_aside: string[];
	exists: { mount_point: boolean; root_volume_dir: boolean; instance_store_fixture: boolean; root_volume_fixture: boolean };
	instance_store: { state: string; device?: string; node?: string; mounted_device?: unknown; mounted_by_us?: boolean; mount_started?: boolean } | null;
	root_volume: { state: string } | null;
	state: string;
	held: string[];
	found: string[];
	catalog_instance_store_disks: number | null;
	schema: string;
	ebs_volumes: Array<{ name: string; state: string; device_name: string; volume_id?: string; mount_point: string; node?: string; device?: string; mounted_device?: unknown; made_mount_point?: boolean; mount_started?: boolean; mounted_by_us?: boolean }>;
	volume_dirs: Record<string, { mount_point: boolean; fixture: boolean }>;
	fixtures: Array<{ disk: string; path: string; bytes: number; made: boolean }>;
}

const scratch = mkdtempSync(join(tmpdir(), "provision-cases-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const done = spawnSync("python3", [join(import.meta.dir, "provision-cases.py"), join(scratch, "out")], { encoding: "utf8", timeout: 600_000 });
if (done.status !== 0) throw new Error(`provision-cases.py failed:\n${done.stdout}${done.stderr}`);
const cases = JSON.parse(done.stdout) as Record<string, Case>;

const get = (name: string): Case => {
	const found = cases[name];
	if (!found) throw new Error(`no case ${name}`);
	return found;
};
const instanceStore = (name: string) => get(name).decisions.filter((decision) => decision.what === "instance_store").at(-1);
const formats = (name: string): string[] => get(name).commands.filter((command) => command.startsWith("mkfs"));
const mounts = (name: string): string[] => get(name).commands.filter((command) => command.startsWith("mount "));
const fixtures = (name: string): string[] => get(name).commands.filter((command) => command.startsWith("/opt/fixture"));
const NODE = "$CASE/dev/ledgermath/instance-store-259-1";
const MOUNT = "$CASE/mnt/lm/instance-store";
const ROOT_FIXTURE = "/opt/fixture $CASE/var/tmp/ledgermath/disk/ledgermath-fixture-v1 1073741824";
const STORE_FIXTURE = `/opt/fixture ${MOUNT}/ledgermath-fixture-v1 34359738368`;

describe("on an i4i.2xlarge", () => {
	test("finds the disk by its model, then works on a device node of its own for its number: records, checks again, formats, mounts, fills", () => {
		const c = get("i4i");
		expect(c.status).toBe(0);
		expect(c.schema).toBe("ledgermath.provision/3");
		expect(c.state).toBe("done");
		expect(c.found).toEqual(["nvme1n1"]);
		expect(c.catalog_instance_store_disks).toBe(1);
		expect(instanceStore("i4i")).toMatchObject({ action: "prepare", disk: "nvme1n1" });
		expect(c.instance_store).toMatchObject({ state: "ready", device: "259:1", disk: "nvme1n1", serial: "AWS0123456789ABCDEF0", mounted_device: { stat: "259:1", mountinfo: "259:1" } });
		expect(c.instance_store?.node?.endsWith("/dev/ledgermath/instance-store-259-1")).toBe(true);
		expect(c.commands).toEqual([
			"aws ec2 describe-instance-types --region us-east-2 --instance-types i4i.2xlarge --output json",
			`lsblk -J -b -O ${NODE}`,
			`blkid -p ${NODE}`,
			`nvme id-ctrl ${NODE} -o json`,
			`nvme id-ns ${NODE} -H`,
			`nvme amzn stats ${NODE} -o json`,
			`blkid -p ${NODE}`,
			`mkfs.xfs ${NODE}`,
			`mount -t xfs ${NODE} ${MOUNT}`,
			`xfs_info ${MOUNT}`,
			`findmnt -J ${MOUNT}`,
			`lsblk -J -b -O ${NODE}`,
			STORE_FIXTURE,
			ROOT_FIXTURE,
			"findmnt -J -T $CASE/var/tmp/ledgermath/disk",
			"df -B1 --output=source,fstype,size,used,avail,target / $CASE/var/tmp/ledgermath/disk",
		]);
		expect(c.actions).toEqual([
			`mknod ${NODE} b 259 1`,
			`open ${NODE} O_RDONLY`,
			`pread ${NODE} 1048576`,
			`fstat BLKGETSIZE64 ${NODE}`,
			`mkdir -p ${MOUNT}`,
			"mkdir -p $CASE/var/tmp/ledgermath/disk",
		]);
		// Nothing runs on the kernel's name for the disk, so nothing can be redirected by renaming one.
		expect(c.commands.some((command) => /\/dev\/nvme/.test(command))).toBe(false);
		expect(c.commands.filter((command) => command.includes(NODE)).length).toBe(9);
		expect(c.exists).toEqual({ mount_point: true, root_volume_dir: true, instance_store_fixture: true, root_volume_fixture: true });
	});

	test("never assumes the numbering: with the instance store as nvme0, it is that disk's number that is prepared", () => {
		expect(instanceStore("i4i-numbered-the-other-way")).toMatchObject({ action: "prepare", disk: "nvme0n1" });
		expect(formats("i4i-numbered-the-other-way")).toEqual([`mkfs.xfs ${NODE}`]);
	});

	test("never forces mkfs.xfs, and mounts as XFS explicitly, on the instance store and on every EBS volume alike", () => {
		const volumeNode = /^\$CASE\/dev\/ledgermath\/ebs-([a-z0-9-]+)-259-[0-9]+$/;
		for (const name of Object.keys(cases)) {
			for (const command of formats(name)) expect(command === `mkfs.xfs ${NODE}` || volumeNode.test(command.slice("mkfs.xfs ".length))).toBe(true);
			for (const command of mounts(name)) {
				const [, , , node, mountPoint] = command.split(" ");
				if (node === NODE) expect(command).toBe(`mount -t xfs ${NODE} ${MOUNT}`);
				else expect(`${volumeNode.exec(node ?? "")?.[1]?.replace("-", "_")}`).toBe(mountPoint?.split("/").at(-1) as string);
			}
		}
	});
});

describe("a type with no instance store", () => {
	test("has no instance-store step, and still gets the root volume's Fixture", () => {
		const c = get("m5-large");
		expect(c.status).toBe(0);
		expect(c.found).toEqual([]);
		expect(c.catalog_instance_store_disks).toBe(0);
		expect(instanceStore("m5-large")?.action).toBe("none");
		expect(c.instance_store?.state).toBe("none");
		expect(formats("m5-large")).toEqual([]);
		expect(fixtures("m5-large")).toEqual([ROOT_FIXTURE]);
		expect(c.exists.mount_point).toBe(false);
	});
});

describe("refuses to format, records why, makes no mount point, and still makes the root volume's Fixture", () => {
	const refusals: Array<[string, RegExp]> = [
		["catalog-unreadable", /the catalog could not be read, so the count of instance-store disks cannot be compared/],
		["no-imds", /the catalog could not be read/],
		["catalog-lists-none", /found 1 instance-store disk \(nvme1n1\), but the catalog lists 0/],
		["catalog-lists-one-none-found", /the catalog lists 1 instance-store disk, but no NVMe controller has the model/],
		["two-found", /found 2 instance-store disks \(nvme1n1, nvme2n1\), but the catalog lists 1/],
		["model-differs", /no NVMe controller has the model 'Amazon EC2 NVMe Instance Storage'/],
		["partitioned", /nvme1n1 has partitions \(nvme1n1p1\): it is not empty/],
		["held", /nvme1n1 is held by dm-0: it is in use/],
		["mounted", /nvme1n1 \(259:1\) is mounted already/],
		["node-cannot-be-made", /a device node for 259:1 could not be made at .* \(.*Operation not permitted/],
		["node-is-another-device", /instance-store-259-1 is device 259:9, not 259:1/],
		["node-dir-nodev", /\/dev\/ledgermath is on .*\/dev \(tmpfs\), mounted nodev \(rw,nosuid,nodev\): a device node there cannot be opened/],
		["node-dir-on-no-known-mount", /no mount in \/proc\/self\/mountinfo holds .*\/dev\/ledgermath, so whether it allows device nodes cannot be told/],
		["device-cannot-be-opened", /instance-store-259-1 cannot be opened \(.*Permission denied/],
		// Missing or unreadable information is a refusal, never a pass.
		["empty-serial", /^sysfs gives nvme1n1 no serial$/],
		["holders-unreadable", /^nvme1n1: the holders of nvme1n1 cannot be listed/],
		["partitions-unreadable", /^nvme1n1: the partitions of nvme1n1 cannot be listed \(Permission denied\)/],
		["mountinfo-unreadable", /^\/proc\/self\/mountinfo cannot be read, so what is mounted cannot be told$/],
		["signature", /blkid -p found a signature on it: it is not empty/],
		["blkid-fails", /blkid -p exited 4: whether it is empty cannot be told/],
		["blkid-cannot-open", /blkid -p exited 2 but said 'error: \/run\/x: Permission denied': it may not have read the device/],
		// Checked again, by the device number, just before formatting.
		["signature-at-recheck", /^just before formatting, blkid -p found a signature/],
		["unreadable", /^just before formatting, the first MiB of .*instance-store-259-1 could not be read/],
		// With the device held open, the held descriptor says what it is.
		["node-changes-before-format", /^just before formatting, the held descriptor is device 259:7, not 259:1/],
		["held-is-another-device", /^just before formatting, the held descriptor is device 259:9, not 259:1/],
		["held-size-differs", /^just before formatting, the held device holds 1024 bytes, but sysfs gave 1875000000000/],
		["number-names-another-disk", /^just before formatting, device number 259:1 now has name 'nvme0n1', not 'nvme1n1'/],
		["partitioned-before-format", /^just before formatting, nvme1n1 now has partitions \(nvme1n1p1\)/],
		["mounted-before-format", /^just before formatting, nvme1n1 \(259:1\) is now mounted/],
	];
	for (const [name, reason] of refusals) {
		test(name, () => {
			const c = get(name);
			const decision = instanceStore(name);
			expect(decision?.action).toBe("refuse");
			expect(decision?.reason).toMatch(reason);
			expect(c.instance_store?.state).toBe("refused");
			expect(formats(name)).toEqual([]);
			expect(mounts(name)).toEqual([]);
			expect(c.exists.mount_point).toBe(false);
			expect(fixtures(name)).toEqual([ROOT_FIXTURE]);
			expect(c.exists.root_volume_fixture).toBe(true);
			expect(c.status).toBe(1);
		});
	}

	test("a disk refused after it was found was recorded first, and only read", () => {
		expect(get("signature").commands.filter((command) => command.includes("instance-store-259-1"))).toEqual([
			`lsblk -J -b -O ${NODE}`,
			`blkid -p ${NODE}`,
			`nvme id-ctrl ${NODE} -o json`,
			`nvme id-ns ${NODE} -H`,
			`nvme amzn stats ${NODE} -o json`,
		]);
	});
});

describe("the device is held open from before the last checks until the mount is confirmed", () => {
	test("opened after the records and before the recheck, closed only after the mount is confirmed and recorded", () => {
		const held = get("i4i").held;
		const at = (what: string): number => held.findIndex((event) => event.startsWith(what));
		expect(at("open")).toBeGreaterThan(held.indexOf(`blkid -p ${NODE}`));
		expect(at("open")).toBeLessThan(held.lastIndexOf(`blkid -p ${NODE}`));
		expect(at("mkfs.xfs")).toBeGreaterThan(at("open"));
		expect(at("mount ")).toBeGreaterThan(at("mkfs.xfs"));
		expect(at("close")).toBeGreaterThan(held.lastIndexOf(`lsblk -J -b -O ${NODE}`));
		expect(held.filter((event) => event === "open").length).toBe(1);
		expect(held.filter((event) => event === "close").length).toBe(1);
	});

	test("closed too when it refuses, or when the mount is wrong", () => {
		for (const name of ["held-size-differs", "mounted-serial-differs", "signature-at-recheck"]) {
			expect(get(name).held.filter((event) => event === "open" || event === "close")).toEqual(["open", "close"]);
		}
	});

	test("after the mount, a model or serial that is no longer the checked one: unmounted, the mount point removed", () => {
		const c = get("mounted-serial-differs");
		expect(c.status).toBe(1);
		expect(c.instance_store?.state).toBe("failed");
		const refused = c.decisions.find((decision) => decision.what === "instance_store mount");
		expect(refused?.reason).toMatch(/^device 259:1, mounted, has model 'Amazon EC2 NVMe Instance Storage' and serial 'AWS9999999999999999', not the checked/);
		expect(c.commands).toContain(`umount ${MOUNT}`);
		expect(c.exists.mount_point).toBe(false);
	});
});

describe("a format or mount that does not succeed leaves no mount point, so no instance-store set can run on the root volume", () => {
	test("mkfs.xfs fails: no mount point is made", () => {
		const c = get("mkfs-fails");
		expect(c.status).toBe(1);
		expect(c.instance_store?.state).toBe("failed");
		expect(mounts("mkfs-fails")).toEqual([]);
		expect(c.actions).not.toContain(`mkdir -p ${MOUNT}`);
		expect(c.exists.mount_point).toBe(false);
		expect(fixtures("mkfs-fails")).toEqual([ROOT_FIXTURE]);
	});

	test("mount fails: the mount point it made is removed, and no Fixture is written there", () => {
		const c = get("mount-fails");
		expect(c.status).toBe(1);
		expect(c.instance_store?.state).toBe("failed");
		expect(c.actions).toContain(`mkdir -p ${MOUNT}`);
		expect(c.actions).toContain(`rmdir ${MOUNT}`);
		expect(c.commands.some((command) => command.startsWith("umount"))).toBe(false);
		expect(c.exists.mount_point).toBe(false);
		expect(fixtures("mount-fails")).toEqual([ROOT_FIXTURE]);
		// It started to mount, and the mount did not happen: the record says both.
		expect(c.instance_store).toMatchObject({ mount_started: true, mounted_by_us: false });
	});

	test("the record says provisioning mounted a disk only when its own mount succeeded, and never for a refused one", () => {
		expect(get("i4i").instance_store).toMatchObject({ state: "ready", mount_started: true, mounted_by_us: true });
		// Mounted, found to be the wrong device, unmounted: no longer mounted by it.
		expect(get("mounted-device-differs").instance_store).toMatchObject({ state: "failed", mount_started: true, mounted_by_us: false });
		for (const name of ["mounted", "signature", "mounted-before-format", "mountinfo-unreadable"]) {
			const store = get(name).instance_store;
			expect({ name, state: store?.state, mounted_by_us: store?.mounted_by_us, mount_started: store?.mount_started }).toEqual({ name, state: "refused", mounted_by_us: false, mount_started: undefined });
		}
		expect(get("m5-large").instance_store).toMatchObject({ state: "none", mounted_by_us: false });
	});

	for (const name of ["mounted-device-differs", "mountinfo-differs"]) {
		test(`${name}: the mounted file system is not the checked device: unmounted, the mount point removed, recorded`, () => {
			const c = get(name);
			expect(c.status).toBe(1);
			expect(c.instance_store?.state).toBe("failed");
			const refused = c.decisions.find((decision) => decision.what === "instance_store mount");
			expect(refused?.action).toBe("refuse");
			expect(refused?.reason).toMatch(/is mounted from device .* not the checked 259:1/);
			expect(c.commands).toContain(`umount ${MOUNT}`);
			expect(c.actions).toContain(`rmdir ${MOUNT}`);
			expect(c.exists.mount_point).toBe(false);
			expect(fixtures(name)).toEqual([ROOT_FIXTURE]);
			expect(c.commands.some((command) => command.startsWith("xfs_info"))).toBe(false);
		});
	}

	test("if umount fails, it unmounts lazily, and still removes the mount point", () => {
		const c = get("mounted-device-differs-umount-fails");
		expect(c.commands.filter((command) => command.startsWith("umount"))).toEqual([`umount ${MOUNT}`, `umount -l ${MOUNT}`]);
		expect(c.exists.mount_point).toBe(false);
	});

	test("an empty directory found at the mount point at boot is removed first", () => {
		const c = get("mount-point-left-at-boot");
		expect(c.actions[0]).toBe(`rmdir ${MOUNT}`);
		expect(c.instance_store?.state).toBe("ready");
	});

	test("one with files in it is moved aside, never deleted, before anything else", () => {
		const c = get("mount-point-left-at-boot-with-files");
		expect(c.actions.slice(0, 2)).toEqual([`rmdir ${MOUNT} FAILED`, expect.stringMatching(new RegExp(`^mv \\$CASE/mnt/lm/instance-store \\$CASE/mnt/lm/instance-store\\.found-at-boot-\\d+$`))]);
		expect(c.moved_aside.length).toBe(1);
		expect(c.instance_store?.state).toBe("ready");
	});
});

describe("a Fixture not made whole is removed", () => {
	test("on the instance store: the partial file goes, the verified mount stays", () => {
		const c = get("instance-fixture-fails");
		expect(c.status).toBe(1);
		expect(c.instance_store?.state).toBe("ready");
		expect(c.actions).toContain(`rm ${MOUNT}/ledgermath-fixture-v1`);
		expect(c.exists).toMatchObject({ mount_point: true, instance_store_fixture: false, root_volume_fixture: true });
	});

	test("on the root volume: the partial file and the directory go, so no root-volume set finds a directory", () => {
		const c = get("root-fixture-fails");
		expect(c.status).toBe(1);
		expect(c.root_volume?.state).toBe("failed");
		expect(c.actions).toEqual([
			"mkdir -p $CASE/var/tmp/ledgermath/disk",
			"rm $CASE/var/tmp/ledgermath/disk/ledgermath-fixture-v1",
			"rmdir $CASE/var/tmp/ledgermath/disk",
		]);
		expect(c.exists).toMatchObject({ root_volume_dir: false, root_volume_fixture: false });
	});
});

const ebsDecision = (name: string, volume: string) => get(name).decisions.filter((decision) => decision.what === `ebs ${volume}`).at(-1);
const VOLUME_NAMES = ["gp3_16k", "io2_16k", "io2_32k"];

describe("a target's EBS volumes", () => {
	test("each is the one EBS disk whose serial is the volume EC2 attached at its device; formatted, mounted at /mnt/lm/<name> and given a 1 GiB Fixture", () => {
		const c = get("ebs-volumes");
		expect(c.status).toBe(0);
		expect(c.state).toBe("done");
		expect(c.commands).toContain("aws ec2 describe-instances --region us-east-2 --instance-ids i-0abc --output json");
		const mounted = { made_mount_point: true, mount_started: true, mounted_by_us: true };
		expect(c.ebs_volumes).toEqual([
			{ name: "gp3_16k", state: "ready", device_name: "/dev/sdf", volume_id: "vol-0aaaaaaaaaaaaaaa1", mount_point: "$CASE/mnt/lm/gp3_16k", node: "$CASE/dev/ledgermath/ebs-gp3-16k-259-5", device: "259:5", mounted_device: { stat: "259:5", mountinfo: "259:5" }, ...mounted },
			{ name: "io2_16k", state: "ready", device_name: "/dev/sdg", volume_id: "vol-0bbbbbbbbbbbbbbb2", mount_point: "$CASE/mnt/lm/io2_16k", node: "$CASE/dev/ledgermath/ebs-io2-16k-259-6", device: "259:6", mounted_device: { stat: "259:6", mountinfo: "259:6" }, ...mounted },
			{ name: "io2_32k", state: "ready", device_name: "/dev/sdh", volume_id: "vol-0ccccccccccccccc3", mount_point: "$CASE/mnt/lm/io2_32k", node: "$CASE/dev/ledgermath/ebs-io2-32k-259-7", device: "259:7", mounted_device: { stat: "259:7", mountinfo: "259:7" }, ...mounted },
		]);
		for (const name of VOLUME_NAMES) {
			expect(ebsDecision("ebs-volumes", name)?.action).toBe("prepare");
			expect(c.volume_dirs[name]).toEqual({ mount_point: true, fixture: true });
		}
		expect(c.fixtures.filter((fixture) => VOLUME_NAMES.includes(fixture.disk))).toEqual(
			VOLUME_NAMES.map((name) => ({ disk: name, path: `$CASE/mnt/lm/${name}/ledgermath-fixture-v1`, bytes: 1073741824, made: true })),
		);
		// The same pipeline as the instance store's: never forced, by its own node, held from before the recheck to after the mount.
		expect(formats("ebs-volumes")).toEqual(["mkfs.xfs $CASE/dev/ledgermath/ebs-gp3-16k-259-5", "mkfs.xfs $CASE/dev/ledgermath/ebs-io2-16k-259-6", "mkfs.xfs $CASE/dev/ledgermath/ebs-io2-32k-259-7"]);
		expect(mounts("ebs-volumes")).toEqual(VOLUME_NAMES.map((name, index) => `mount -t xfs $CASE/dev/ledgermath/ebs-${name.replace("_", "-")}-259-${index + 5} $CASE/mnt/lm/${name}`));
		expect(c.commands.some((command) => /\/dev\/nvme/.test(command))).toBe(false);
		const gp3 = c.held.slice(c.held.indexOf("lsblk -J -b -O $CASE/dev/ledgermath/ebs-gp3-16k-259-5"), c.held.indexOf("close") + 1);
		expect(gp3).toEqual([
			"lsblk -J -b -O $CASE/dev/ledgermath/ebs-gp3-16k-259-5",
			"blkid -p $CASE/dev/ledgermath/ebs-gp3-16k-259-5",
			"open",
			"blkid -p $CASE/dev/ledgermath/ebs-gp3-16k-259-5",
			"mkfs.xfs $CASE/dev/ledgermath/ebs-gp3-16k-259-5",
			"mount -t xfs $CASE/dev/ledgermath/ebs-gp3-16k-259-5 $CASE/mnt/lm/gp3_16k",
			"xfs_info $CASE/mnt/lm/gp3_16k",
			"findmnt -J $CASE/mnt/lm/gp3_16k",
			"lsblk -J -b -O $CASE/dev/ledgermath/ebs-gp3-16k-259-5",
			"close",
		]);
	});

	test("a type without volumes asks EC2 nothing about them, and records none", () => {
		for (const name of ["i4i", "m5-large"]) {
			expect(get(name).ebs_volumes).toEqual([]);
			expect(get(name).commands.some((command) => command.includes("describe-instances"))).toBe(false);
		}
	});

	const refusals: Array<[string, string, string]> = [
		["ebs-not-attached", "io2_32k", "EC2 lists no volume attached as /dev/sdh, where the schedule puts io2_32k"],
		["ebs-controller-missing", "io2_32k", "no NVMe controller of model 'Amazon Elastic Block Store' has the serial vol0ccccccccccccccc3 of vol-0ccccccccccccccc3 (/dev/sdh)"],
		["ebs-size-differs", "io2_16k", "nvme2n1 (vol-0bbbbbbbbbbbbbbb2) holds 68719476736 bytes; the schedule says io2_16k is 32 GiB"],
		["ebs-signature", "gp3_16k", "nvme1n1: blkid -p found a signature on it: it is not empty"],
		// EC2 names the root volume where a target's volume should be: that disk is never formatted.
		["ebs-device-is-the-root-volume", "gp3_16k", "nvme0n1 (vol-0123456789abcdef0) holds 8589934592 bytes; the schedule says gp3_16k is 32 GiB"],
	];
	for (const [name, volume, reason] of refusals) {
		test(`${name}: ${volume} is refused, never formatted, and nothing is left at its mount point; the others are prepared`, () => {
			const c = get(name);
			expect(c.status).toBe(1);
			expect(ebsDecision(name, volume)).toMatchObject({ action: "refuse", reason });
			expect(c.ebs_volumes.find((entry) => entry.name === volume)?.state).toBe("refused");
			// A refused volume was never mounted by provisioning, and its record never says so.
			expect(c.ebs_volumes.find((entry) => entry.name === volume)).toMatchObject({ mounted_by_us: false });
			expect(c.ebs_volumes.find((entry) => entry.name === volume)?.mount_started).toBeUndefined();
			expect(c.volume_dirs[volume]).toEqual({ mount_point: false, fixture: false });
			expect(formats(name).some((command) => command.includes(`ebs-${volume.replace("_", "-")}-`))).toBe(false);
			expect(formats(name).some((command) => command.includes("259-0") || command.includes("nvme0"))).toBe(false);
			for (const other of VOLUME_NAMES.filter((candidate) => candidate !== volume)) expect(c.volume_dirs[other]).toEqual({ mount_point: true, fixture: true });
		});
	}

	test("without EC2's word on what is attached, every volume is refused and nothing is formatted", () => {
		for (const name of ["ebs-describe-fails", "ebs-no-instance-id"]) {
			const c = get(name);
			expect(c.status).toBe(1);
			expect(c.ebs_volumes.map((entry) => entry.state)).toEqual(["refused", "refused", "refused"]);
			expect(formats(name)).toEqual([]);
			for (const volume of VOLUME_NAMES) expect(ebsDecision(name, volume)?.reason).toStartWith("EC2 could not say which volume is attached as");
		}
		expect(get("ebs-no-instance-id").commands.some((command) => command.includes("describe-instances"))).toBe(false);
	});

	test("a schedule that cannot say what volumes the type has is a refusal, recorded", () => {
		const c = get("ebs-schedule-unreadable");
		expect(c.status).toBe(1);
		expect(c.decisions.find((decision) => decision.what === "ebs volumes")?.action).toBe("refuse");
		expect(formats("ebs-schedule-unreadable")).toEqual([]);
	});

	test("mount fails: each mount point it made is removed, and no Fixture is written there", () => {
		const c = get("ebs-mount-fails");
		expect(c.ebs_volumes.map((entry) => entry.state)).toEqual(["failed", "failed", "failed"]);
		for (const volume of VOLUME_NAMES) expect(c.volume_dirs[volume]).toEqual({ mount_point: false, fixture: false });
		expect(fixtures("ebs-mount-fails").some((command) => command.includes("/mnt/lm/"))).toBe(false);
	});

	test("a Fixture not made whole is removed; the verified mount stays", () => {
		const c = get("ebs-fixture-fails");
		expect(c.status).toBe(1);
		expect(c.ebs_volumes.map((entry) => entry.state)).toEqual(["ready", "ready", "ready"]);
		expect(c.actions).toContain("rm $CASE/mnt/lm/io2_32k/ledgermath-fixture-v1");
		expect(c.volume_dirs.io2_32k).toEqual({ mount_point: true, fixture: false });
	});

	test("box.sh gives provisioning the instance id, and the leftovers check the volumes' root", () => {
		const box = readFileSync(join(import.meta.dir, "..", "runner", "box.sh"), "utf8");
		expect(box).toContain('--instance-id "$(imds instance-id)"');
		expect(box).toMatch(/provision-leftovers\.py" "\$PROVISION_RECORD" "\$PROVISION_SESSION" \/mnt\/lm\/instance-store\s*\\?\s*"\$WORK\/disk" "\$PROVISION_STATUS" \/mnt\/lm/);
	});
});
