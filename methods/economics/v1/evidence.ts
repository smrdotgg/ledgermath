/**
 * Method economics, version 1: the EBS volume each disk benchmark measured,
 * as its Runs recorded it.
 *
 *     const evidence = await gather(files, runs, fetchBlob);   // the only I/O: dump blobs by hash
 *     const file = derive({ runs, prices, evidence });         // pure
 *
 * Every Run's before-dump names, among its sections, three taken once per
 * boot (runner/run.py, boot_sections): `ec2_volumes`, what
 * `aws ec2 describe-volumes` answered of the volumes attached to the
 * instance (each one's VolumeId, VolumeType, Size, Iops, Throughput and
 * attachments); `ec2_instance`, what `aws ec2 describe-instances` answered
 * (its RootDeviceName and BlockDeviceMappings); and `provision`, the record
 * runner/provision.py kept of preparing the disks (`ebs_volumes`: each
 * attached volume by the name a disk benchmark's `disk` param gives it, with
 * its volume ID, device name and the spec it was launched with).
 *
 * The root volume (disk root_volume) is the volume ec2_instance maps at its
 * root device name, as ec2_volumes describes it. An attached volume (any
 * other disk but instance_store) is the provision record's entry of its name
 * (a ledgermath.provision/3 record, the entry in state ready), as ec2_volumes
 * describes it, which is what AWS bills: found by the entry's volume ID only,
 * or by its device name when it records no ID. The spec the provision record
 * declares is read instead only when ec2_volumes could not be read at all, or
 * when it describes the volume completely but for its throughput and the
 * declared spec agrees with it on type, size and IOPS. A spec is complete
 * when its size is above 0, its IOPS above 0 for gp3 and io2 (at least 0 for
 * a type this Method does not price), and, for gp3, its throughput above 0.
 * Nothing else: never the schedule, which may have changed since the Run.
 *
 * gather() reads only what it needs: the dumps of the Runs in the newest
 * group of each AWS Series on an EBS disk, each blob once, however many Runs
 * of a boot name it.
 */

import type { DerivationsFile as OpsFile } from "../../ops/v1/index";
import { compareText, type FetchBlob, parseDumpIndex, type Run, type RunFile, schemaErrors, schemaValidators } from "../../run";
import type { DerivationsFile as RunsFile } from "../../runs/v1/output";
import { eachAtMost } from "../../records";
import { basisOf } from "./basis";
import { PRICED_VOLUME_TYPES, profileOf, type VolumeSpec } from "./ratios";

/** Where a volume's spec was read: what EC2 described (ec2_volumes), or what the provision record says it was launched with. */
export type VolumeSource = "ec2_volumes" | "provision";

/** A volume's spec as one Run recorded it. */
export type ObservedVolume = VolumeSpec & { source: VolumeSource };

/** What one Run recorded of the volume its benchmark measured: the spec, or why none can be read. */
export type RunVolume = { volume: ObservedVolume; reason: null } | { volume: null; reason: string };

/** Where a machine's CPU topology was read: lscpu -J, or EC2's describe-instances CpuOptions fallback. */
export type CpuSource = "lscpu" | "ec2_instance";

/** A machine's CPU topology, as one Run recorded it. */
export interface CpuTopology {
	vcpus: number;
	physical_cores: number;
	threads_per_core: number;
}

/** A machine's CPU topology with where it was read. */
export type ObservedCpu = CpuTopology & { source: CpuSource };

/** What one Run recorded of its machine's CPU topology: the topology, or why none can be read. */
export type RunCpu = { cpu: ObservedCpu; reason: null } | { cpu: null; reason: string };

/** What gather() gives derive(): each Run's EBS volume (for EBS disk Series) and CPU topology (for AWS Series), by Run id. */
export interface VolumeEvidence {
	runs: Readonly<Record<string, RunVolume>>;
	/** Each Run's CPU topology, by Run id, for the Runs of the newest group of every AWS Series. Optional for callers passing volume evidence alone. */
	cpu?: Readonly<Record<string, RunCpu>>;
}

/** What gather() read: the evidence, and how many distinct blobs it fetched. */
export interface Gathered extends VolumeEvidence {
	cpu: Readonly<Record<string, RunCpu>>;
	blobs_read: number;
}

export interface GatherOptions {
	/** Blobs fetched at once, at most (default 16). */
	concurrency?: number;
	/** Method ops v1's Derivations, when present, so evidence covers any ops v1 throughput Runs chosen by basisOf(). */
	ops?: OpsFile | null;
}

/** The dump sections a Run's volume is read from, each parsed from its blob's JSON; undefined when the dump does not name it. */
export interface VolumeSections {
	ec2_volumes?: unknown;
	ec2_instance?: unknown;
	provision?: unknown;
}

/** The dump sections a Run's CPU topology is read from, each parsed from its blob's JSON; undefined when the dump does not name it. */
export interface CpuSections {
	lscpu?: unknown;
	ec2_instance?: unknown;
}

/** Whether a disk param names an EBS volume: the root volume or an attached one, not the instance store. */
export function isEbsDisk(disk: string | null): disk is string {
	return disk !== null && disk !== "instance_store";
}

/** The disk param of the root volume. */
export const ROOT_VOLUME = "root_volume";

const VOLUME_TYPE = /^[a-z0-9]+$/;

/** The provision record schema that records ebs_volumes. */
const PROVISION_SCHEMA = "ledgermath.provision/3";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isPositive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** A command's JSON answer in a dump section: the stdout of the one command whose line starts with `prefix`, when it exited 0 and printed JSON. */
function answer(section: unknown, name: string, prefix: string): Json | string {
	if (section === undefined) return `the dump names no section ${name}`;
	if (!isObject(section)) return `the section ${name} is not a JSON object`;
	const keys = Object.keys(section)
		.filter((key) => key.startsWith(prefix))
		.sort(compareText);
	if (keys.length === 0) {
		const notTaken = section["not taken"];
		return typeof notTaken === "string" ? `the section ${name} was not taken: ${notTaken}` : `the section ${name} has no ${prefix.slice(2)}`;
	}
	const command = section[keys[0] as string];
	if (!isObject(command) || command.exit !== 0 || typeof command.stdout !== "string") return `${prefix.slice(2)} in the section ${name} did not exit 0`;
	try {
		const parsed = JSON.parse(command.stdout) as unknown;
		return isObject(parsed) ? parsed : `${prefix.slice(2)} in the section ${name} printed no JSON object`;
	} catch {
		return `${prefix.slice(2)} in the section ${name} printed no JSON`;
	}
}

/** The volumes ec2_volumes describes, or why none can be read. */
function describedVolumes(section: unknown): Json[] | string {
	const found = answer(section, "ec2_volumes", "$ aws ec2 describe-volumes ");
	if (typeof found === "string") return found;
	return Array.isArray(found.Volumes) ? found.Volumes.filter(isObject) : "describe-volumes in the section ec2_volumes lists no Volumes";
}

/** A volume's type, size and IOPS, read before its throughput. */
type BaseSpec = Omit<VolumeSpec, "throughput_mib_s">;

/** A spec read from one source: complete, or why not; `base` when all but its throughput read. */
type ReadSpec = { spec: VolumeSpec; reason: null; base: null } | { spec: null; reason: string; base: BaseSpec | null };

/** The names one source gives a spec's fields. */
interface FieldNames {
	type: string;
	size: string;
	iops: string;
	throughput: string;
}

/**
 * A complete spec from its four fields, or why it is not one: a type of
 * lower-case letters and digits, a size above 0, IOPS above 0 for gp3 and io2
 * (optional for unpriced types such as st1, at least 0 where given), and a
 * throughput above 0 for gp3 (optional for another type, at least 0 where
 * given). `base` is returned ONLY for gp3 whose throughput is omitted or a
 * non-positive finite number (never for a malformed value or another type).
 */
function readSpec(type: unknown, size: unknown, iops: unknown, throughput: unknown, names: FieldNames): ReadSpec {
	if (typeof type !== "string" || !VOLUME_TYPE.test(type)) return { spec: null, reason: `no ${names.type} of lower-case letters and digits`, base: null };
	if (!isPositive(size)) return { spec: null, reason: `no ${names.size} above 0`, base: null };
	const provisioned = PRICED_VOLUME_TYPES.includes(type);
	if (provisioned) {
		if (!isPositive(iops)) return { spec: null, reason: `no ${names.iops} above 0, which every ${type} volume has`, base: null };
	} else if (iops !== undefined && iops !== null && !isAmount(iops)) {
		return { spec: null, reason: `an ${names.iops} that is not a number of at least 0`, base: null };
	}
	const base: BaseSpec = { type, size_gib: size, ...(typeof iops === "number" ? { iops } : {}) };
	if (type === "gp3") {
		if (!isPositive(throughput)) {
			const missing = throughput === undefined || throughput === null || (typeof throughput === "number" && Number.isFinite(throughput) && throughput <= 0);
			return { spec: null, reason: `no ${names.throughput} above 0, which every gp3 volume has`, base: missing ? base : null };
		}
	} else if (throughput !== undefined && throughput !== null && !isAmount(throughput)) {
		return { spec: null, reason: `a ${names.throughput} that is not a number of at least 0`, base: null };
	}
	return { spec: { ...base, ...(typeof throughput === "number" ? { throughput_mib_s: throughput } : {}) }, reason: null, base: null };
}

const DESCRIBED: FieldNames = { type: "VolumeType", size: "Size", iops: "Iops", throughput: "Throughput" };
const DECLARED: FieldNames = { type: "type", size: "size_gib", iops: "iops", throughput: "throughput_mib_s" };

/** A described volume's spec, or why it cannot be read (with what did read, when only its throughput did not). */
function describedSpec(volume: Json, what: string): { volume: ObservedVolume; reason: null; base: null } | { volume: null; reason: string; base: BaseSpec | null } {
	const read = readSpec(volume.VolumeType, volume.Size, volume.Iops, volume.Throughput, DESCRIBED);
	if (read.spec === null) return { volume: null, reason: `ec2_volumes gives ${what} ${read.reason}`, base: read.base };
	return { volume: { ...read.spec, source: "ec2_volumes" }, reason: null, base: null };
}

/** The described volume of an ID, when one is given: never another volume at the same device. Only with no ID, the one attached at a device name. */
function findVolume(volumes: readonly Json[], volumeId: unknown, device: unknown): Json | undefined {
	if (typeof volumeId === "string" && volumeId.length > 0) return volumes.find((volume) => volume.VolumeId === volumeId);
	if (typeof device !== "string") return undefined;
	return volumes.find((volume) => Array.isArray(volume.Attachments) && volume.Attachments.some((attachment) => isObject(attachment) && attachment.Device === device));
}

/** The root volume: the volume ec2_instance maps at its root device name, as ec2_volumes describes it. */
function rootVolume(sections: VolumeSections): RunVolume {
	const instance = answer(sections.ec2_instance, "ec2_instance", "$ aws ec2 describe-instances ");
	if (typeof instance === "string") return { volume: null, reason: instance };
	const reservations = Array.isArray(instance.Reservations) ? instance.Reservations : [];
	const first = isObject(reservations[0]) && Array.isArray(reservations[0].Instances) ? reservations[0].Instances[0] : undefined;
	if (!isObject(first)) return { volume: null, reason: "describe-instances in the section ec2_instance returned no instance" };
	const root = first.RootDeviceName;
	if (typeof root !== "string") return { volume: null, reason: "describe-instances in the section ec2_instance gives no RootDeviceName" };
	const mappings = Array.isArray(first.BlockDeviceMappings) ? first.BlockDeviceMappings.filter(isObject) : [];
	const mapping = mappings.find((candidate) => candidate.DeviceName === root);
	const volumeId = isObject(mapping?.Ebs) ? mapping.Ebs.VolumeId : undefined;
	const volumes = describedVolumes(sections.ec2_volumes);
	if (typeof volumes === "string") return { volume: null, reason: volumes };
	const volume = findVolume(volumes, volumeId, root);
	if (volume === undefined) {
		const reason =
			typeof volumeId === "string" && volumeId.length > 0
				? `ec2_volumes describes no volume ${volumeId}, the one ec2_instance maps at the root device ${root}`
				: `ec2_volumes describes no volume attached at the root device ${root}`;
		return { volume: null, reason };
	}
	const described = describedSpec(volume, `the root volume (${root})`);
	return described.volume === null ? { volume: null, reason: described.reason } : { volume: described.volume, reason: null };
}

/** The provision record a section holds, parsed, or why it cannot be read. */
function provisionRecord(section: unknown): Json | string {
	if (section === undefined) return "the dump names no section provision";
	if (!isObject(section)) return "the section provision is not a JSON object";
	const texts = Object.keys(section)
		.sort(compareText)
		.map((key) => section[key]);
	const text = texts[0];
	if (texts.length !== 1 || typeof text !== "string") return "the section provision does not contain a single provision record";
	let record: unknown;
	try {
		record = JSON.parse(text);
	} catch {
		return "the provision record is not JSON";
	}
	if (!isObject(record) || typeof record.schema !== "string" || !record.schema.startsWith("ledgermath.provision/")) return "the provision record is not a ledgermath.provision record";
	return record;
}

/** The spec the provision record says an attached volume was launched with, or why it gives no complete one. */
function declaredSpec(entry: Json, disk: string): ObservedVolume | string {
	const read = readSpec(entry.type, entry.size_gib, entry.iops, entry.throughput_mib_s, DECLARED);
	return read.spec === null ? `the provision record gives volume ${disk} ${read.reason}` : { ...read.spec, source: "provision" };
}

/**
 * An attached volume: the provision record's entry of its name, prepared
 * (state ready), as ec2_volumes describes it. The declared spec instead only
 * when ec2_volumes cannot be read, or when it describes the volume but for
 * its throughput and the declared spec agrees on type, size and IOPS.
 */
function attachedVolume(disk: string, sections: VolumeSections): RunVolume {
	const record = provisionRecord(sections.provision);
	if (typeof record === "string") return { volume: null, reason: record };
	if (record.schema !== PROVISION_SCHEMA) return { volume: null, reason: `the provision record is of schema ${String(record.schema)}, not ${PROVISION_SCHEMA}, the one that records EBS volumes` };
	const entries = Array.isArray(record.ebs_volumes) ? record.ebs_volumes.filter(isObject).filter((entry) => entry.name === disk) : [];
	if (entries.length !== 1) return { volume: null, reason: `the provision record lists ${entries.length === 0 ? "no" : entries.length} EBS volumes named ${disk}` };
	const entry = entries[0] as Json;
	if (entry.state !== "ready") return { volume: null, reason: `the provision record gives volume ${disk} the state ${JSON.stringify(entry.state ?? null)}, not ready: it was not prepared as the disk measured` };
	const declared = declaredSpec(entry, disk);
	const volumes = describedVolumes(sections.ec2_volumes);
	if (typeof volumes === "string") return typeof declared === "string" ? { volume: null, reason: `${declared}, and ${volumes}` } : { volume: declared, reason: null };
	const volumeId = typeof entry.volume_id === "string" && entry.volume_id.length > 0 ? entry.volume_id : null;
	const volume = findVolume(volumes, volumeId, entry.device_name);
	if (volume === undefined) {
		let reason: string;
		if (volumeId !== null) reason = `ec2_volumes describes no volume ${volumeId}, the one the provision record gives ${disk}`;
		else if (typeof entry.device_name === "string") reason = `ec2_volumes describes no volume attached at ${entry.device_name}, where the provision record gives ${disk} and no volume ID`;
		else reason = `the provision record gives volume ${disk} no volume ID or device name to find it by in ec2_volumes`;
		return { volume: null, reason };
	}
	const described = describedSpec(volume, `volume ${disk}`);
	if (described.volume !== null) return { volume: described.volume, reason: null };
	if (described.base === null) return { volume: null, reason: described.reason };
	if (typeof declared === "string") return { volume: null, reason: `${described.reason}, and ${declared}` };
	const { base } = described;
	if (declared.type !== base.type || declared.size_gib !== base.size_gib || declared.iops !== base.iops) {
		return { volume: null, reason: `${described.reason}, and the provision record contradicts it: ec2_volumes gives ${specText(base)}, the provision record ${specText(declared)}` };
	}
	return { volume: declared, reason: null };
}

/** What one Run recorded of an EBS disk's volume, from its dump's sections. Pure. */
export function volumeOfRun(disk: string, sections: VolumeSections): RunVolume {
	return disk === ROOT_VOLUME ? rootVolume(sections) : attachedVolume(disk, sections);
}

const POSITIVE_INT_TEXT = /^[1-9][0-9]*$/;
const LSCPU_TOPOLOGY_FIELDS: ReadonlySet<string> = new Set([
	"CPU(s)",
	"Thread(s) per core",
	"Core(s) per socket",
	"Socket(s)",
	"Core(s) per cluster",
	"Cluster(s)",
]);

function parsePositiveIntText(text: string): number | null {
	const trimmed = text.trim();
	if (!POSITIVE_INT_TEXT.test(trimmed)) return null;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Strip backticks and trailing periods from raw `lscpu` field values before interpolating into plain-text UI reasons. */
function plainReasonValue(raw: string): string {
	return raw.replace(/`/g, "").replace(/\.+$/, "");
}

/** Collects lscpu -J topology fields recursively across flat and nested (`children`) entries. Returns a conflict reason if any topology field disagrees with itself. */
function collectLscpuFields(items: readonly unknown[], out: Map<string, string>): string | null {
	for (const item of items) {
		if (!isObject(item)) continue;
		if (typeof item.field === "string" && typeof item.data === "string") {
			const name = item.field.trim().replace(/:$/, "").trim();
			if (LSCPU_TOPOLOGY_FIELDS.has(name)) {
				const value = item.data.trim();
				const existing = out.get(name);
				if (existing !== undefined && existing !== value) {
					return `lscpu -J in the section lscpu gives conflicting values for ${name}: ${plainReasonValue(existing)} and ${plainReasonValue(value)}`;
				}
				out.set(name, value);
			}
		}
		if (Array.isArray(item.children)) {
			const conflict = collectLscpuFields(item.children, out);
			if (conflict !== null) return conflict;
		}
	}
	return null;
}

interface PartialLscpu {
	vcpus: number | null;
	threadsPerCore: number | null;
	coresPerSocket: number | null;
	sockets: number | null;
	coresPerCluster: number | null;
	clusters: number | null;
}

const EMPTY_PARTIAL_LSCPU: PartialLscpu = {
	vcpus: null,
	threadsPerCore: null,
	coresPerSocket: null,
	sockets: null,
	coresPerCluster: null,
	clusters: null,
};

type LscpuRead =
	| { cpu: ObservedCpu; reason: null; fallback: false; partial: null }
	| { cpu: null; reason: string; fallback: false; partial: null }
	| { cpu: null; reason: string; fallback: true; partial: PartialLscpu };

/** Checks every recorded lscpu field against an established physical core count. Returns a contradiction reason or null. */
function checkPartialAgainstPhysicalCores(physicalCores: number, p: PartialLscpu): string | null {
	if (p.coresPerSocket !== null && p.sockets !== null && p.coresPerSocket * p.sockets !== physicalCores) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores != Core(s) per socket ${p.coresPerSocket} × Socket(s) ${p.sockets} (${p.coresPerSocket * p.sockets})`;
	}
	if (p.coresPerCluster !== null && p.clusters !== null && p.coresPerCluster * p.clusters !== physicalCores) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores != Core(s) per cluster ${p.coresPerCluster} × Cluster(s) ${p.clusters} (${p.coresPerCluster * p.clusters})`;
	}
	if (p.coresPerSocket !== null && physicalCores % p.coresPerSocket !== 0) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores is not divisible by Core(s) per socket ${p.coresPerSocket}`;
	}
	if (p.sockets !== null && physicalCores % p.sockets !== 0) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores is not divisible by Socket(s) ${p.sockets}`;
	}
	if (p.coresPerCluster !== null && physicalCores % p.coresPerCluster !== 0) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores is not divisible by Core(s) per cluster ${p.coresPerCluster}`;
	}
	if (p.clusters !== null && physicalCores % p.clusters !== 0) {
		return `lscpu -J disagrees with itself: ${physicalCores} physical cores is not divisible by Cluster(s) ${p.clusters}`;
	}
	return null;
}

/** Verifies an EC2 CpuOptions fallback topology agrees with every topology field lscpu recorded. */
function ec2AgreesWithPartialLscpu(cpu: ObservedCpu, p: PartialLscpu): string | null {
	if (p.vcpus !== null && p.vcpus !== cpu.vcpus) {
		return `ec2_instance reports ${cpu.vcpus} vCPUs, disagreeing with lscpu CPU(s) ${p.vcpus}`;
	}
	if (p.threadsPerCore !== null && p.threadsPerCore !== cpu.threads_per_core) {
		return `ec2_instance reports ${cpu.threads_per_core} threads per core, disagreeing with lscpu Thread(s) per core ${p.threadsPerCore}`;
	}
	const coreMismatch = checkPartialAgainstPhysicalCores(cpu.physical_cores, p);
	if (coreMismatch !== null) {
		return `ec2_instance (${cpu.physical_cores} physical cores, ${cpu.vcpus} vCPUs) disagrees with partial lscpu: ${coreMismatch}`;
	}
	return null;
}

/** Reads CPU topology from the before-dump's `lscpu` section (`$ lscpu -J`). Validates all present fields and cross-field constraints before allowing fallback (`fallback: true` only when `lscpu` is unavailable or incomplete without contradicting itself). */
function lscpuTopology(section: unknown): LscpuRead {
	const found = answer(section, "lscpu", "$ lscpu -J");
	if (typeof found === "string") return { cpu: null, reason: found, fallback: true, partial: EMPTY_PARTIAL_LSCPU };
	if (!Array.isArray(found.lscpu)) return { cpu: null, reason: "lscpu -J in the section lscpu returned no lscpu array", fallback: true, partial: EMPTY_PARTIAL_LSCPU };
	const fields = new Map<string, string>();
	const conflict = collectLscpuFields(found.lscpu, fields);
	if (conflict !== null) return { cpu: null, reason: conflict, fallback: false, partial: null };

	const parseField = (name: string): { value: number | null; error: string | null } => {
		const raw = fields.get(name);
		if (raw === undefined || raw === "-") return { value: null, error: null };
		const parsed = parsePositiveIntText(raw);
		if (parsed === null) return { value: null, error: `lscpu -J in the section lscpu gives invalid ${name} ${JSON.stringify(raw.replace(/`/g, ""))}` };
		return { value: parsed, error: null };
	};

	const fVcpus = parseField("CPU(s)");
	if (fVcpus.error !== null) return { cpu: null, reason: fVcpus.error, fallback: false, partial: null };
	const fThreads = parseField("Thread(s) per core");
	if (fThreads.error !== null) return { cpu: null, reason: fThreads.error, fallback: false, partial: null };
	const fCoresPerSocket = parseField("Core(s) per socket");
	if (fCoresPerSocket.error !== null) return { cpu: null, reason: fCoresPerSocket.error, fallback: false, partial: null };
	const fSockets = parseField("Socket(s)");
	if (fSockets.error !== null) return { cpu: null, reason: fSockets.error, fallback: false, partial: null };
	const fCoresPerCluster = parseField("Core(s) per cluster");
	if (fCoresPerCluster.error !== null) return { cpu: null, reason: fCoresPerCluster.error, fallback: false, partial: null };
	const fClusters = parseField("Cluster(s)");
	if (fClusters.error !== null) return { cpu: null, reason: fClusters.error, fallback: false, partial: null };

	const vcpus = fVcpus.value;
	const threadsPerCore = fThreads.value;
	const coresPerSocket = fCoresPerSocket.value;
	const sockets = fSockets.value;
	const coresPerCluster = fCoresPerCluster.value;
	const clusters = fClusters.value;
	const partial: PartialLscpu = { vcpus, threadsPerCore, coresPerSocket, sockets, coresPerCluster, clusters };

	const socketCores = coresPerSocket !== null && sockets !== null ? coresPerSocket * sockets : null;
	if (socketCores !== null && !Number.isSafeInteger(socketCores)) {
		return { cpu: null, reason: `lscpu -J in the section lscpu overflows Core(s) per socket ${coresPerSocket} × Socket(s) ${sockets}`, fallback: false, partial: null };
	}
	const clusterCores = coresPerCluster !== null && clusters !== null ? coresPerCluster * clusters : null;
	if (clusterCores !== null && !Number.isSafeInteger(clusterCores)) {
		return { cpu: null, reason: `lscpu -J in the section lscpu overflows Core(s) per cluster ${coresPerCluster} × Cluster(s) ${clusters}`, fallback: false, partial: null };
	}
	if (socketCores !== null && clusterCores !== null && socketCores !== clusterCores) {
		return {
			cpu: null,
			reason: `lscpu -J in the section lscpu disagrees between socket topology (${coresPerSocket} × ${sockets} = ${socketCores}) and cluster topology (${coresPerCluster} × ${clusters} = ${clusterCores})`,
			fallback: false,
			partial: null,
		};
	}

	const establishedCores = socketCores ?? clusterCores;
	if (establishedCores !== null) {
		const mismatch = checkPartialAgainstPhysicalCores(establishedCores, partial);
		if (mismatch !== null) return { cpu: null, reason: mismatch, fallback: false, partial: null };
	}

	if (vcpus !== null) {
		if (socketCores !== null && (vcpus < socketCores || vcpus % socketCores !== 0)) {
			return {
				cpu: null,
				reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is inconsistent with Core(s) per socket ${coresPerSocket} × Socket(s) ${sockets} (${socketCores} physical cores)`,
				fallback: false,
				partial: null,
			};
		}
		if (clusterCores !== null && (vcpus < clusterCores || vcpus % clusterCores !== 0)) {
			return {
				cpu: null,
				reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is inconsistent with Core(s) per cluster ${coresPerCluster} × Cluster(s) ${clusters} (${clusterCores} physical cores)`,
				fallback: false,
				partial: null,
			};
		}
		if (coresPerSocket !== null && vcpus % coresPerSocket !== 0) {
			return { cpu: null, reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is not divisible by Core(s) per socket ${coresPerSocket}`, fallback: false, partial: null };
		}
		if (sockets !== null && vcpus % sockets !== 0) {
			return { cpu: null, reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is not divisible by Socket(s) ${sockets}`, fallback: false, partial: null };
		}
		if (coresPerCluster !== null && vcpus % coresPerCluster !== 0) {
			return { cpu: null, reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is not divisible by Core(s) per cluster ${coresPerCluster}`, fallback: false, partial: null };
		}
		if (clusters !== null && vcpus % clusters !== 0) {
			return { cpu: null, reason: `lscpu -J in the section lscpu disagrees with itself: CPU(s) ${vcpus} is not divisible by Cluster(s) ${clusters}`, fallback: false, partial: null };
		}
	}

	if (vcpus === null) return { cpu: null, reason: "lscpu -J in the section lscpu gives no CPU(s)", fallback: true, partial };
	if (threadsPerCore === null) return { cpu: null, reason: "lscpu -J in the section lscpu gives no Thread(s) per core", fallback: true, partial };

	if (vcpus % threadsPerCore !== 0) {
		return { cpu: null, reason: `lscpu -J in the section lscpu gives CPU(s) ${vcpus} not divisible by Thread(s) per core ${threadsPerCore}`, fallback: false, partial: null };
	}
	const physicalCores = vcpus / threadsPerCore;
	if (!Number.isSafeInteger(physicalCores) || physicalCores < 1) {
		return { cpu: null, reason: `lscpu -J in the section lscpu gives inconsistent topology (${vcpus} vCPUs, ${threadsPerCore} threads per core)`, fallback: false, partial: null };
	}
	const mismatch = checkPartialAgainstPhysicalCores(physicalCores, partial);
	if (mismatch !== null) return { cpu: null, reason: mismatch, fallback: false, partial: null };

	return { cpu: { vcpus, physical_cores: physicalCores, threads_per_core: threadsPerCore, source: "lscpu" }, reason: null, fallback: false, partial: null };
}

/** Fallback CPU topology from EC2's describe-instances (`ec2_instance` section, `CpuOptions.CoreCount` and `CpuOptions.ThreadsPerCore`). */
function ec2InstanceTopology(section: unknown): RunCpu {
	const instance = answer(section, "ec2_instance", "$ aws ec2 describe-instances ");
	if (typeof instance === "string") return { cpu: null, reason: instance };
	const reservations = Array.isArray(instance.Reservations) ? instance.Reservations : [];
	const first = isObject(reservations[0]) && Array.isArray(reservations[0].Instances) ? reservations[0].Instances[0] : undefined;
	if (!isObject(first)) return { cpu: null, reason: "describe-instances in the section ec2_instance returned no instance" };
	const cpuOptions = first.CpuOptions;
	if (!isObject(cpuOptions)) return { cpu: null, reason: "describe-instances in the section ec2_instance gives no CpuOptions" };
	const coreCount = cpuOptions.CoreCount;
	const threadsPerCore = cpuOptions.ThreadsPerCore;
	if (!isPositiveSafeInt(coreCount)) return { cpu: null, reason: "describe-instances in the section ec2_instance gives no positive integer CpuOptions.CoreCount" };
	if (!isPositiveSafeInt(threadsPerCore)) return { cpu: null, reason: "describe-instances in the section ec2_instance gives no positive integer CpuOptions.ThreadsPerCore" };
	const vcpus = coreCount * threadsPerCore;
	if (!isPositiveSafeInt(vcpus)) return { cpu: null, reason: "describe-instances in the section ec2_instance gives non-safe-integer vCPU count" };
	return { cpu: { vcpus, physical_cores: coreCount, threads_per_core: threadsPerCore, source: "ec2_instance" }, reason: null };
}

/** What one Run recorded of its machine's CPU topology, from its dump's sections (`lscpu` primary, `ec2_instance` fallback). Pure. */
export function cpuOfRun(sections: CpuSections): RunCpu {
	const fromLscpu = lscpuTopology(sections.lscpu);
	if (fromLscpu.cpu !== null) return { cpu: fromLscpu.cpu, reason: null };
	if (!fromLscpu.fallback) return { cpu: null, reason: fromLscpu.reason };
	const fromEc2 = ec2InstanceTopology(sections.ec2_instance);
	if (fromEc2.cpu !== null) {
		const disagreement = ec2AgreesWithPartialLscpu(fromEc2.cpu, fromLscpu.partial);
		if (disagreement !== null) return { cpu: null, reason: disagreement };
		return fromEc2;
	}
	return { cpu: null, reason: `${fromLscpu.reason}. ${fromEc2.reason}` };
}

/** The sections a disk's volume is read from. */
function sectionsFor(disk: string): ReadonlyArray<keyof VolumeSections> {
	return disk === ROOT_VOLUME ? ["ec2_instance", "ec2_volumes"] : ["provision", "ec2_volumes"];
}

/**
 * Reads, for every AWS Series of runs v1's Derivations, what each Run of its
 * newest group (plus every historical group of single-threaded CPU Series)
 * recorded of its CPU topology (lscpu, with ec2_instance fallback) and, for
 * Series on an EBS disk, what each counted Run of every group recorded of that
 * EBS volume. Only those Runs' dumps are read, each blob once, at most
 * `concurrency` at a time. A Run whose file is not given, does not validate,
 * or is not the file runs v1 cited, has no evidence, with why. Throws if a
 * dump names a blob that cannot be fetched.
 */
export async function gather(files: readonly RunFile[], runs: RunsFile, fetchBlob: FetchBlob, options: GatherOptions = {}): Promise<Gathered> {
	const concurrency = options.concurrency ?? 16;
	const byPath = new Map(files.map((file) => [file.path, file]));
	const validate = schemaValidators().run;
	const evidence: Record<string, RunVolume> = {};
	const cpuEvidence: Record<string, RunCpu> = {};
	const wantedVolumes: Array<{ id: string; disk: string; run: Run }> = [];
	const wantedCpu = new Map<string, Run>();
	const opsBySeries = new Map((options.ops?.derivations ?? []).map((derivation) => [derivation.series.id, derivation]));

	for (const series of runs.derivations) {
		const { target, benchmark, params, service } = series.series;
		if (target.provider !== "aws") continue;
		const profile = profileOf(benchmark, params, service);
		const ebs = isEbsDisk(profile.disk) ? profile.disk : null;
		const newestRuns = new Set(basisOf(series, profile, opsBySeries.get(series.series.id)).runs.map((cited) => cited.id));
		const citedById = new Map(series.runs.map((cited) => [cited.id, cited]));
		// Gather CPU topology for the newest group of every AWS Series, plus every historical group of single-threaded CPU Series
		// (so sliding windows and by_group use each group's own topology without fetching historical lscpu dumps for disk/network/S3/all-core Series).
		const allCpuRunIds = new Set<string>(newestRuns);
		if (profile.single_threaded_cpu) {
			for (const group of series.groups) {
				for (const id of group.percentiles.time_per_repetition_ns?.runs ?? []) allCpuRunIds.add(id);
			}
		}
		// Gather EBS volume provisioning for every group of every EBS Series so sliding windows and by_group can verify
		// whether contributing groups share the same volume spec across split-fact boundaries.
		const allVolumeRunIds = new Set<string>();
		if (ebs !== null) {
			for (const id of newestRuns) allVolumeRunIds.add(id);
			for (const group of series.groups) {
				for (const id of group.percentiles.time_per_repetition_ns?.runs ?? []) allVolumeRunIds.add(id);
			}
		}
		const allRunIds = new Set<string>([...allCpuRunIds, ...allVolumeRunIds]);
		for (const id of allRunIds) {
			const cited = citedById.get(id);
			if (cited === undefined) continue;
			const needVolume = ebs !== null && allVolumeRunIds.has(id);
			const needCpu = allCpuRunIds.has(id);
			const file = byPath.get(cited.path);
			const fail = (reason: string): void => {
				if (needVolume) evidence[cited.id] = { volume: null, reason };
				if (needCpu) cpuEvidence[cited.id] = { cpu: null, reason };
			};
			if (file === undefined) fail(`the Run file ${cited.path} was not given`);
			else if (file.sha256 !== cited.sha256) fail(`the Run file ${cited.path} given is not the one runs v1 cited`);
			else if (!validate(file.record)) fail(`the Run file ${cited.path} does not validate: ${schemaErrors(validate)}`);
			else {
				if (needVolume) wantedVolumes.push({ id: cited.id, disk: ebs, run: file.record });
				if (needCpu) wantedCpu.set(cited.id, file.record);
			}
		}
	}

	const blobs = new Map<string, Uint8Array>();
	const fetchAll = async (hashes: Iterable<string>): Promise<void> => {
		const missing = [...new Set(hashes)].filter((hash) => !blobs.has(hash)).sort(compareText);
		await eachAtMost(missing, concurrency, async (hash) => {
			const bytes = await fetchBlob(hash);
			if (bytes === null) throw new Error(`blob ${hash} cannot be fetched`);
			blobs.set(hash, bytes);
		});
	};

	const allWantedRuns = new Map<string, Run>();
	for (const { id, run } of wantedVolumes) allWantedRuns.set(id, run);
	for (const [id, run] of wantedCpu) allWantedRuns.set(id, run);

	await fetchAll([...allWantedRuns.values()].map((run) => run.environment.before));
	const indexes = new Map([...allWantedRuns].map(([id, run]) => [id, parseDumpIndex(run.environment.before, blobs.get(run.environment.before) as Uint8Array).sections]));

	await fetchAll([
		...wantedVolumes.flatMap(({ id, disk }) => {
			const sections = indexes.get(id) as Record<string, string>;
			return sectionsFor(disk).flatMap((name) => (Object.hasOwn(sections, name) ? [sections[name] as string] : []));
		}),
		...[...wantedCpu.keys()].flatMap((id) => {
			const sections = indexes.get(id) as Record<string, string>;
			return Object.hasOwn(sections, "lscpu") ? [sections.lscpu as string] : [];
		}),
	]);

	const parsed = new Map<string, unknown>();
	const sectionOf = (hash: string): unknown => {
		if (!parsed.has(hash)) {
			let value: unknown;
			try {
				value = JSON.parse(new TextDecoder().decode(blobs.get(hash) as Uint8Array));
			} catch {
				value = `the blob ${hash} is not JSON`;
			}
			parsed.set(hash, value);
		}
		return parsed.get(hash);
	};

	for (const { id, disk } of wantedVolumes) {
		const index = indexes.get(id) as Record<string, string>;
		const sections: VolumeSections = {};
		for (const name of sectionsFor(disk)) if (Object.hasOwn(index, name)) sections[name] = sectionOf(index[name] as string);
		evidence[id] = volumeOfRun(disk, sections);
	}

	// First pass: parse lscpu for each wanted Run; only fetch ec2_instance fallback blobs when lscpu is unavailable or incomplete without contradicting itself.
	const needsEc2Fallback: Array<{ id: string; lscpuReason: string; partial: PartialLscpu }> = [];
	for (const id of wantedCpu.keys()) {
		const index = indexes.get(id) as Record<string, string>;
		const lscpuSection = Object.hasOwn(index, "lscpu") ? sectionOf(index.lscpu as string) : undefined;
		const fromLscpu = lscpuTopology(lscpuSection);
		if (fromLscpu.cpu !== null) cpuEvidence[id] = { cpu: fromLscpu.cpu, reason: null };
		else if (!fromLscpu.fallback) cpuEvidence[id] = { cpu: null, reason: fromLscpu.reason };
		else needsEc2Fallback.push({ id, lscpuReason: fromLscpu.reason, partial: fromLscpu.partial });
	}

	if (needsEc2Fallback.length > 0) {
		await fetchAll(
			needsEc2Fallback.flatMap(({ id }) => {
				const index = indexes.get(id) as Record<string, string>;
				return Object.hasOwn(index, "ec2_instance") ? [index.ec2_instance as string] : [];
			}),
		);
		for (const { id, lscpuReason, partial } of needsEc2Fallback) {
			const index = indexes.get(id) as Record<string, string>;
			const ec2Section = Object.hasOwn(index, "ec2_instance") ? sectionOf(index.ec2_instance as string) : undefined;
			const fromEc2 = ec2InstanceTopology(ec2Section);
			if (fromEc2.cpu !== null) {
				const disagreement = ec2AgreesWithPartialLscpu(fromEc2.cpu, partial);
				cpuEvidence[id] = disagreement !== null ? { cpu: null, reason: disagreement } : fromEc2;
			} else {
				cpuEvidence[id] = { cpu: null, reason: `${lscpuReason.replace(/\.+$/, "")}. ${fromEc2.reason.replace(/\.+$/, "")}` };
			}
		}
	}

	const sorted: Record<string, RunVolume> = {};
	for (const id of Object.keys(evidence).sort(compareText)) sorted[id] = evidence[id] as RunVolume;
	const sortedCpu: Record<string, RunCpu> = {};
	for (const id of Object.keys(cpuEvidence).sort(compareText)) sortedCpu[id] = cpuEvidence[id] as RunCpu;
	return { runs: sorted, cpu: sortedCpu, blobs_read: blobs.size };
}

/** A spec as a reason names it: gp3, 32 GiB, 16000 IOPS, 1000 MiB/s. */
export function specText(spec: BaseSpec & { throughput_mib_s?: number }): string {
	return `${spec.type}, ${spec.size_gib} GiB${spec.iops === undefined ? "" : `, ${spec.iops} IOPS`}${spec.throughput_mib_s === undefined ? "" : `, ${spec.throughput_mib_s} MiB/s`}`;
}

/** At most `most` items, joined, and how many more there are. */
function listed(items: readonly string[], most: number, separator: string): string {
	const more = separator === ". " ? `${separator}Plus ${items.length - most} more` : `${separator}and ${items.length - most} more`;
	return items.slice(0, most).join(separator) + (items.length > most ? more : "");
}

/**
 * The volume a Series' newest group measured, from what each of its counted
 * Runs recorded: every counted Run must have recorded a complete spec, and
 * all the same one; read from ec2_volumes only when every Run's was, else
 * from the provision record. None when any counted Run recorded none (naming
 * how many, which and why), or when two recorded different specs. Pure.
 */
export function volumeOfGroup(disk: string, runIds: readonly string[], evidence: VolumeEvidence | undefined, groupLabel = "the newest group"): { volume: ObservedVolume; reason: null } | { volume: null; reason: string } {
	if (runIds.length === 0) return { volume: null, reason: `${groupLabel} has no counted Run to read volume ${disk}'s provisioning from` };
	const recorded = runIds.map((id): [string, RunVolume] => [id, evidence !== undefined && Object.hasOwn(evidence.runs, id) ? (evidence.runs[id] as RunVolume) : { volume: null, reason: "no evidence was gathered for it" }]);
	const missing = recorded.flatMap(([id, one]) => (one.volume === null ? [{ id, reason: one.reason }] : []));
	if (missing.length > 0) {
		const ids = listed(missing.map(({ id }) => id).sort(compareText), 5, ", ");
		const reasons = listed([...new Set(missing.map(({ reason }) => reason.replace(/\.+$/, "")))].sort(compareText), 3, ". ");
		return {
			volume: null,
			reason: `${missing.length} of the ${runIds.length} counted Runs of ${groupLabel} recorded no complete provisioning of volume ${disk}. Affected Run${missing.length === 1 ? "" : "s"}: ${ids}. Reason: ${reasons}. Every counted Run must record it, and no other source is read`,
		};
	}
	const specs = new Map<string, { spec: VolumeSpec; runs: number }>();
	let ec2 = true;
	for (const [, { volume }] of recorded) {
		if (volume === null) continue;
		const spec: VolumeSpec = {
			type: volume.type,
			size_gib: volume.size_gib,
			...(volume.iops === undefined ? {} : { iops: volume.iops }),
			...(volume.throughput_mib_s === undefined ? {} : { throughput_mib_s: volume.throughput_mib_s }),
		};
		const key = JSON.stringify([spec.type, spec.size_gib, spec.iops ?? null, spec.throughput_mib_s ?? null]);
		const found = specs.get(key) ?? { spec, runs: 0 };
		found.runs += 1;
		specs.set(key, found);
		ec2 &&= volume.source === "ec2_volumes";
	}
	if (specs.size > 1) {
		const seen = [...specs.values()]
			.map(({ spec, runs }) => `${specText(spec)} (${runs} Run${runs === 1 ? "" : "s"})`)
			.sort(compareText)
			.join(". ");
		return { volume: null, reason: `the counted Runs of ${groupLabel} recorded volume ${disk} provisioned differently. Observed: ${seen}` };
	}
	const [{ spec }] = [...specs.values()] as [{ spec: VolumeSpec; runs: number }];
	return { volume: { ...spec, source: ec2 ? "ec2_volumes" : "provision" }, reason: null };
}

/** A CPU topology as a reason names it: 48 physical cores, 96 vCPUs, 2 threads/core. */
export function cpuText(cpu: CpuTopology): string {
	return `${cpu.physical_cores} physical core${cpu.physical_cores === 1 ? "" : "s"}, ${cpu.vcpus} vCPU${cpu.vcpus === 1 ? "" : "s"}, ${cpu.threads_per_core} thread${cpu.threads_per_core === 1 ? "" : "s"}/core`;
}

/**
 * The CPU topology a Series' newest group ran on, from what each of its counted
 * Runs recorded: every counted Run must have recorded a valid topology, and all
 * the same `{ vcpus, physical_cores, threads_per_core }`; source is `lscpu`
 * when every Run's was `lscpu`, `ec2_instance` otherwise. Pure.
 */
export function cpuOfGroup(runIds: readonly string[], evidence: VolumeEvidence | undefined, groupLabel = "the newest group"): { cpu: ObservedCpu; reason: null } | { cpu: null; reason: string } {
	if (runIds.length === 0) return { cpu: null, reason: `${groupLabel} has no counted Run to read CPU topology from` };
	const cpuMap = evidence?.cpu;
	const recorded = runIds.map((id): [string, RunCpu] => [
		id,
		cpuMap !== undefined && Object.hasOwn(cpuMap, id) ? (cpuMap[id] as RunCpu) : { cpu: null, reason: "no CPU topology evidence was gathered for it" },
	]);
	const missing = recorded.flatMap(([id, one]) => (one.cpu === null ? [{ id, reason: one.reason }] : []));
	if (missing.length > 0) {
		const ids = listed(missing.map(({ id }) => id).sort(compareText), 5, ", ");
		const reasons = listed([...new Set(missing.map(({ reason }) => reason.replace(/\.+$/, "")))].sort(compareText), 3, ". ");
		return {
			cpu: null,
			reason: `${missing.length} of the ${runIds.length} counted Runs of ${groupLabel} recorded no complete CPU topology. Affected Run${missing.length === 1 ? "" : "s"}: ${ids}. Reason: ${reasons}. Every counted Run must record it, and no other source is read`,
		};
	}
	const seen = new Map<string, { topology: CpuTopology; runs: number }>();
	let allLscpu = true;
	for (const [, { cpu }] of recorded) {
		if (cpu === null) continue;
		const topology: CpuTopology = { vcpus: cpu.vcpus, physical_cores: cpu.physical_cores, threads_per_core: cpu.threads_per_core };
		const key = JSON.stringify([topology.vcpus, topology.physical_cores, topology.threads_per_core]);
		const found = seen.get(key) ?? { topology, runs: 0 };
		found.runs += 1;
		seen.set(key, found);
		allLscpu &&= cpu.source === "lscpu";
	}
	if (seen.size > 1) {
		const summary = [...seen.values()]
			.map(({ topology, runs }) => `${cpuText(topology)} (${runs} Run${runs === 1 ? "" : "s"})`)
			.sort(compareText)
			.join(". ");
		return { cpu: null, reason: `the counted Runs of ${groupLabel} recorded CPU topology differently. Observed: ${summary}` };
	}
	const [{ topology }] = [...seen.values()] as [{ topology: CpuTopology; runs: number }];
	return { cpu: { ...topology, source: allLscpu ? "lscpu" : "ec2_instance" }, reason: null };
}
