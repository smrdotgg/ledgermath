/**
 * The machine pages: the directory (/machines), one row per instance type the newest price file
 * names, and each type's profile (/machines/<instance type>), every operation of the home timetable
 * on that one box.
 *
 * Nothing here is measured or computed anew. A type's facts are AWS's own words in the newest price
 * file (vCPU, memory, instance store, processor, clock speed, network performance, the On-Demand
 * hourly price and its description); its architecture is read off AWS's name for its processor
 * (an AWS Graviton is arm64; an Intel or AMD processor x86_64). Each figure is a cell of the home
 * timetable (./timetable.ts, selectCells: the Series its row's rule picks on the type, its figures
 * copied from the Series list), so a profile's row and the timetable's cell for the same machine
 * are the same Series, figure for figure. The Availability Zones are the ones the type's Series ran
 * in, as the Series list gives them.
 *
 * The Spot price: ec2_launch_probe in mode spot_price reads a type's Spot price in one zone. When
 * the Series list carries Method probes v1's pooled Spot price summary (derivations.probes_v1.pool
 * .spot_price), the pages show its latest hourly price (with median, range and sample count in its
 * title); otherwise they fall back to a dash explaining why, alongside any ops v1 probe call timing.
 *
 * Plain TypeScript with no file system: the build (scripts/machine-pages.ts), the checks
 * (scripts/check-figures.ts) and the pages (src/machines/) all import it.
 */
import type { Machine, SiteData } from "./index";
import { opBenchmarks } from "./ops";
import { expressLocalityBadge, type RowDef, SUBSYSTEMS, type Subsystem, type TimetableCell, type TimetableRow, TIMETABLE_ROWS, withLocalityBadge } from "./timetable";
import { instanceTypeOf, regionOf, type SeriesRow } from "./tree";

/** The address of the directory, and of a type's profile. */
export const MACHINES_PATH = "/machines";
export const machinePath = (type: string) => `${MACHINES_PATH}/${type}`;
/** The name of a profile's chunk (its module's file, without .tsx): no dots, which a chunk's name would keep. */
export const machineChunk = (type: string) => `machine-${type.replace(/[^a-z0-9]+/gi, "-")}`;

export type Arch = "x86_64" | "arm64";

/** A type's architecture, from AWS's name for its processor: arm64 for an AWS Graviton, x86_64 for an Intel or AMD one; null for any other. */
export function archOf(processor: string): Arch | null {
	if (/\bgraviton/i.test(processor)) return "arm64";
	if (/\b(intel|amd)\b/i.test(processor)) return "x86_64";
	return null;
}

/** AWS's word for a type with no instance store. */
export const EBS_ONLY = "EBS only";

export type MachineFacts = {
	instanceType: string;
	arch: Arch | null;
	/** AWS's words, as the price file holds them. */
	vcpu: string;
	memory: string;
	storage: string;
	processor: string;
	clockSpeed: string;
	network: string;
	price: { usdPerHour: string; description: string };
	/** Whether the price file gives the type an instance store (its storage is not "EBS only"). */
	localDisk: boolean;
	/** The Availability Zone IDs the type's Series ran in, by Region: the price file's Region first, then the others by name. */
	zones: { region: string; azs: string[] }[];
	/** How many Series ran on the type, from any Region. */
	series: number;
};

/** Pooled Spot price observations from Method probes v1 (derivations.probes_v1.pool.spot_price). */
export type SpotPriceSummary = {
	runs: number;
	count: number;
	latestUsd: number;
	latestAt: string;
	minUsd: number;
	p50Usd: number;
	maxUsd: number;
};

/** One ec2_launch_probe Series that reads the type's Spot price: where, from what, its probes v1 Spot price summary, and the time of its calls (ops v1's ec2_probe_latency). */
export type SpotProbe = {
	id: string;
	url: string;
	/** The zone it reads the price in (its target_zone), as the Series' params give it. */
	zone: string | null;
	/** The instance type the probe ran on. */
	from: string | null;
	/** The calls' median time, in nanoseconds, and how many probe samples (each times both EC2 calls) it rests on; null when the Series has none. */
	p50: number | null;
	calls: number | null;
	counted: number;
	/** Pooled Spot price summary from Method probes v1; null when no counted probes v1 Spot price observation exists yet. */
	spotPrice: SpotPriceSummary | null;
};

export type Spot = { probes: SpotProbe[]; region?: string };

const zoneRegion = (zone: string | null): string | null => (zone ? zone.replace(/[a-z]$/, "") : null);

/**
 * The probe whose Spot price the pages display: among those with a probes v1 Spot price,
 * scoped to `spot.region` when set (so a remote-Region quote never replaces the page's Region
 * alongside its On-Demand price), preferring the newest latestAt (tie-breaking by Series id);
 * null when none has one yet.
 */
export function primarySpotProbe(spot: Spot): SpotProbe | null {
	const priced = spot.probes.filter((p) => p.spotPrice !== null && (spot.region === undefined || zoneRegion(p.zone) === spot.region));
	if (priced.length === 0) return null;
	return [...priced].sort((a, b) => (b.spotPrice!.latestAt < a.spotPrice!.latestAt ? -1 : b.spotPrice!.latestAt > a.spotPrice!.latestAt ? 1 : a.id.localeCompare(b.id)))[0]!;
}

/** A cell: the Series the timetable's row picks on the type, or why there is none. */
export type MachineCell = TimetableCell | { absent: string };
export const isMachineCell = (cell: MachineCell): cell is TimetableCell => "id" in cell;

/** A timetable row on one machine type. */
export type ProfileRow = Pick<TimetableRow, "key" | "subsystem" | "label" | "benchmark" | "per" | "perCount" | "rate" | "cost" | "badges"> & {
	cell: MachineCell;
	/** Whether the site has the benchmark's operation page (/op/<benchmark>): one for each benchmark the tree has Series of. */
	linked: boolean;
};

export type ProfileGroup = {
	key: string;
	title: string;
	/** The rows with a Series on the type, or whose usual hosts (the row's `ref`) include it, in the timetable's order. */
	rows: ProfileRow[];
	/** The group's other rows: not measured on the type, and not usually. */
	elsewhere: string[];
};

/** The profile's groups: the timetable's subsystems, gathered. */
export const PROFILE_GROUPS: readonly { key: string; title: string; subsystems: readonly Subsystem[] }[] = [
	{ key: "cpu", title: "CPU & Memory", subsystems: ["cpu", "os"] },
	{ key: "storage", title: "Storage", subsystems: ["nvme", "ebs"] },
	{ key: "net", title: "Network", subsystems: ["net"] },
	{ key: "s3", title: "Object storage (S3)", subsystems: ["s3"] },
];

/** The tier a row's badge names in a group of more than one subsystem ("OS", "NVMe", "EBS"); null for CPU & memory, network and S3. */
export const tierOf = (subsystem: Subsystem): string | null => (subsystem === "os" || subsystem === "nvme" || subsystem === "ebs" ? SUBSYSTEMS.find((s) => s.id === subsystem)!.pill : null);

/** The directory's three figures, each a timetable row: its key, and the column's name. */
export const DIRECTORY_FIGURES = [
	{ key: "memory", row: "memory-read-all", head: "Memory", what: "sequential read, all cores, median rate" },
	{ key: "nvme", row: "nvme-read", head: "NVMe", what: "random read, idle, 8 KiB, P50" },
	{ key: "s3", row: "s3-get", head: "S3", what: "Standard GET 4 KiB, repeated key, P50" },
] as const;
export type DirectoryFigure = (typeof DIRECTORY_FIGURES)[number]["key"];

export type DirectoryEntry = { facts: MachineFacts; spot: Spot; figures: Record<DirectoryFigure, ProfileRow> };

export type MachineProfile = {
	facts: MachineFacts;
	spot: Spot;
	groups: ProfileGroup[];
	/** Every benchmark with a Series on the type, in the operation pages' order, with how many Series. */
	benchmarks: { benchmark: string; series: number; linked: boolean }[];
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function factsOf(machine: Machine, series: readonly SeriesRow[], home: string): MachineFacts {
	const mine = series.filter((row) => instanceTypeOf(row) === machine.instanceType);
	const byRegion = new Map<string, Set<string>>();
	for (const row of mine) {
		const az = row.target.availability_zone_id;
		const region = regionOf(row);
		if (typeof az !== "string" || !region) continue;
		byRegion.set(region, (byRegion.get(region) ?? new Set()).add(az));
	}
	const zones = [...byRegion.entries()]
		.map(([region, azs]) => ({ region, azs: [...azs].sort() }))
		.sort((a, b) => (a.region === home ? -1 : b.region === home ? 1 : a.region.localeCompare(b.region)));
	return {
		instanceType: machine.instanceType,
		arch: archOf(machine.processor),
		vcpu: machine.vcpu,
		memory: machine.memory,
		storage: machine.storage,
		processor: machine.processor,
		clockSpeed: machine.clockSpeed,
		network: machine.network,
		price: { usdPerHour: machine.price.usdPerHour, description: machine.price.description },
		localDisk: machine.storage !== "" && machine.storage !== EBS_ONLY,
		zones,
		series: mine.length,
	};
}

function spotPriceOf(raw: unknown): SpotPriceSummary | null {
	if (typeof raw !== "object" || raw === null) return null;
	const sp = raw as Record<string, unknown>;
	const runs = num(sp.runs);
	const count = num(sp.count);
	const latestUsd = num(sp.latest_usd);
	const minUsd = num(sp.min_usd);
	const p50Usd = num(sp.p50_usd);
	const maxUsd = num(sp.max_usd);
	const latestAt = typeof sp.latest_at === "string" ? sp.latest_at : null;
	if (runs === null || count === null || latestUsd === null || minUsd === null || p50Usd === null || maxUsd === null || latestAt === null) return null;
	return { runs, count, latestUsd, latestAt, minUsd, p50Usd, maxUsd };
}

/** The ec2_launch_probe Series that read TYPE's Spot price, by id. */
export function spotOf(type: string, series: readonly SeriesRow[], region?: string): Spot {
	const probes = series
		.filter((row) => row.benchmark === "ec2_launch_probe" && row.params.mode === "spot_price" && row.params.target_instance_type === type)
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((row): SpotProbe => {
			const derivations = row.derivations as Record<string, any>;
			const ops = derivations.ops_v1;
			const m = ops?.pool?.metrics?.ec2_probe_latency;
			const spotPrice = spotPriceOf(derivations.probes_v1?.pool?.spot_price);
			return {
				id: row.id,
				url: row.url,
				zone: typeof row.params.target_zone === "string" ? row.params.target_zone : null,
				from: instanceTypeOf(row),
				p50: num(m?.p50_ns),
				calls: num(m?.count),
				counted: num(ops?.counted_runs) ?? 0,
				spotPrice,
			};
		});
	return region === undefined ? { probes } : { probes, region };
}

const profileRow = (row: TimetableRow, def: RowDef | undefined, index: number, region: string, linked: ReadonlySet<string>): ProfileRow => {
	const cell: MachineCell = row.cells[index] ?? { absent: "the data give none" };
	const cellAz = isMachineCell(cell) ? cell.az : null;
	const badges = def ? withLocalityBadge(def.badges, expressLocalityBadge(def.service, cellAz, region)) : row.badges;
	return {
		key: row.key,
		subsystem: row.subsystem,
		label: row.label,
		benchmark: row.benchmark,
		...((isMachineCell(cell) && cell.per) || row.per ? { per: (isMachineCell(cell) && cell.per) || row.per } : {}),
		...(row.perCount ? { perCount: row.perCount } : {}),
		...(row.rate ? { rate: row.rate } : {}),
		cost: row.cost,
		badges,
		cell,
		linked: linked.has(row.benchmark),
	};
};

/** The directory and every profile, from DATA (siteData's): one entry and one profile per machine type, in DATA's order. */
export function machinesData(data: Pick<SiteData, "machines" | "series" | "timetable" | "region">): { entries: DirectoryEntry[]; profiles: MachineProfile[] } {
	const linked = new Set(opBenchmarks(data.series));
	const defByKey = new Map(TIMETABLE_ROWS.map((def) => [def.key, def]));
	const entries: DirectoryEntry[] = [];
	const profiles: MachineProfile[] = [];
	data.machines.forEach((machine, index) => {
		const type = machine.instanceType;
		const facts = factsOf(machine, data.series, data.region);
		const spot = spotOf(type, data.series, data.region);
		const rowOf = (key: string) => {
			const row = data.timetable.find((r) => r.key === key);
			if (!row) throw new Error(`src/data/machines.ts names the timetable row ${key}, which src/data/timetable.ts no longer has`);
			return profileRow(row, defByKey.get(row.key), index, data.region, linked);
		};
		const figures = Object.fromEntries(DIRECTORY_FIGURES.map((f) => [f.key, rowOf(f.row)])) as Record<DirectoryFigure, ProfileRow>;
		entries.push({ facts, spot, figures });
		const groups = PROFILE_GROUPS.map((group): ProfileGroup => {
			const rows: ProfileRow[] = [];
			const elsewhere: string[] = [];
			for (const row of data.timetable) {
				if (!group.subsystems.includes(row.subsystem)) continue;
				const def = defByKey.get(row.key);
				const shown = profileRow(row, def, index, data.region, linked);
				const tier = tierOf(row.subsystem);
				if (isMachineCell(shown.cell) || (def?.ref ?? []).includes(type)) rows.push(shown);
				else elsewhere.push(tier ? `${row.label} (${tier})` : row.label);
			}
			return { key: group.key, title: group.title, rows, elsewhere };
		});
		const counts = new Map<string, number>();
		for (const row of data.series) if (instanceTypeOf(row) === type) counts.set(row.benchmark, (counts.get(row.benchmark) ?? 0) + 1);
		const order = opBenchmarks(data.series);
		const benchmarks = [...counts.entries()]
			.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
			.map(([benchmark, series]) => ({ benchmark, series, linked: linked.has(benchmark) }));
		profiles.push({ facts, spot, groups, benchmarks });
	});
	return { entries, profiles };
}
