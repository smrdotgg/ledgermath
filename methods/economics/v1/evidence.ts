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

/** What gather() gives derive(): each Run's volume, by Run id, for the Runs of the newest group of every Series on an EBS disk. */
export interface VolumeEvidence {
	runs: Readonly<Record<string, RunVolume>>;
}

/** What gather() read: the evidence, and how many distinct blobs it fetched. */
export interface Gathered extends VolumeEvidence {
	blobs_read: number;
}

export interface GatherOptions {
	/** Blobs fetched at once, at most (default 16). */
	concurrency?: number;
}

/** The dump sections a Run's volume is read from, each parsed from its blob's JSON; undefined when the dump does not name it. */
export interface VolumeSections {
	ec2_volumes?: unknown;
	ec2_instance?: unknown;
	provision?: unknown;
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
		return typeof notTaken === "string" ? `the section ${name} was not taken: ${notTaken}` : `the section ${name} holds no ${prefix.slice(2)}`;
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
	if (!isObject(first)) return { volume: null, reason: "describe-instances in the section ec2_instance holds no instance" };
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
	if (texts.length !== 1 || typeof text !== "string") return "the section provision holds no one provision record";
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

/** The sections a disk's volume is read from. */
function sectionsFor(disk: string): ReadonlyArray<keyof VolumeSections> {
	return disk === ROOT_VOLUME ? ["ec2_instance", "ec2_volumes"] : ["provision", "ec2_volumes"];
}

/**
 * Reads, for every AWS Series of runs v1's Derivations whose disk is an EBS
 * volume, what each Run of its newest group recorded of that volume. Only
 * those Runs' dumps are read, each blob once, at most `concurrency` at a
 * time. A Run whose file is not given, does not validate, or is not the file
 * runs v1 cited, has no evidence, with why. Throws if a dump names a blob
 * that cannot be fetched.
 */
export async function gather(files: readonly RunFile[], runs: RunsFile, fetchBlob: FetchBlob, options: GatherOptions = {}): Promise<Gathered> {
	const concurrency = options.concurrency ?? 16;
	const byPath = new Map(files.map((file) => [file.path, file]));
	const validate = schemaValidators().run;
	const evidence: Record<string, RunVolume> = {};
	const wanted: Array<{ id: string; disk: string; run: Run }> = [];
	for (const series of runs.derivations) {
		const { target, benchmark, params, service } = series.series;
		if (target.provider !== "aws") continue;
		const profile = profileOf(benchmark, params, service);
		if (!isEbsDisk(profile.disk)) continue;
		for (const cited of basisOf(series, profile).runs) {
			const file = byPath.get(cited.path);
			if (file === undefined) evidence[cited.id] = { volume: null, reason: `the Run file ${cited.path} was not given` };
			else if (file.sha256 !== cited.sha256) evidence[cited.id] = { volume: null, reason: `the Run file ${cited.path} given is not the one runs v1 cited` };
			else if (!validate(file.record)) evidence[cited.id] = { volume: null, reason: `the Run file ${cited.path} does not validate: ${schemaErrors(validate)}` };
			else wanted.push({ id: cited.id, disk: profile.disk, run: file.record });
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
	await fetchAll(wanted.map(({ run }) => run.environment.before));
	const indexes = new Map(wanted.map(({ id, run }) => [id, parseDumpIndex(run.environment.before, blobs.get(run.environment.before) as Uint8Array).sections]));
	await fetchAll(
		wanted.flatMap(({ id, disk }) => {
			const sections = indexes.get(id) as Record<string, string>;
			return sectionsFor(disk).flatMap((name) => (Object.hasOwn(sections, name) ? [sections[name] as string] : []));
		}),
	);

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
	for (const { id, disk } of wanted) {
		const index = indexes.get(id) as Record<string, string>;
		const sections: VolumeSections = {};
		for (const name of sectionsFor(disk)) if (Object.hasOwn(index, name)) sections[name] = sectionOf(index[name] as string);
		evidence[id] = volumeOfRun(disk, sections);
	}
	const sorted: Record<string, RunVolume> = {};
	for (const id of Object.keys(evidence).sort(compareText)) sorted[id] = evidence[id] as RunVolume;
	return { runs: sorted, blobs_read: blobs.size };
}

/** A spec as a reason names it: gp3, 32 GiB, 16000 IOPS, 1000 MiB/s. */
export function specText(spec: BaseSpec & { throughput_mib_s?: number }): string {
	return `${spec.type}, ${spec.size_gib} GiB${spec.iops === undefined ? "" : `, ${spec.iops} IOPS`}${spec.throughput_mib_s === undefined ? "" : `, ${spec.throughput_mib_s} MiB/s`}`;
}

/** At most `most` items, joined, and how many more there are. */
function listed(items: readonly string[], most: number, separator: string): string {
	return items.slice(0, most).join(separator) + (items.length > most ? `${separator}and ${items.length - most} more` : "");
}

/**
 * The volume a Series' newest group measured, from what each of its counted
 * Runs recorded: every counted Run must have recorded a complete spec, and
 * all the same one; read from ec2_volumes only when every Run's was, else
 * from the provision record. None when any counted Run recorded none (naming
 * how many, which and why), or when two recorded different specs. Pure.
 */
export function volumeOfGroup(disk: string, runIds: readonly string[], evidence: VolumeEvidence | undefined): { volume: ObservedVolume; reason: null } | { volume: null; reason: string } {
	if (runIds.length === 0) return { volume: null, reason: `the newest group has no counted Run to read volume ${disk}'s provisioning from` };
	const recorded = runIds.map((id): [string, RunVolume] => [id, evidence !== undefined && Object.hasOwn(evidence.runs, id) ? (evidence.runs[id] as RunVolume) : { volume: null, reason: "no evidence was gathered for it" }]);
	const missing = recorded.flatMap(([id, one]) => (one.volume === null ? [{ id, reason: one.reason }] : []));
	if (missing.length > 0) {
		const ids = listed(missing.map(({ id }) => id).sort(compareText), 5, ", ");
		const reasons = listed([...new Set(missing.map(({ reason }) => reason))].sort(compareText), 3, "; ");
		return {
			volume: null,
			reason: `${missing.length} of the ${runIds.length} counted Runs of the newest group recorded no complete provisioning of volume ${disk} (Run${missing.length === 1 ? "" : "s"} ${ids}: ${reasons}); every counted Run must, and no other source is read`,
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
			.join("; ");
		return { volume: null, reason: `the counted Runs of the newest group recorded volume ${disk} provisioned differently: ${seen}` };
	}
	const [{ spec }] = [...specs.values()] as [{ spec: VolumeSpec; runs: number }];
	return { volume: { ...spec, source: ec2 ? "ec2_volumes" : "provision" }, reason: null };
}
