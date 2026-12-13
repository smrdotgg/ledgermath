/**
 * How fast each cell of the /regions matrices fills, read from schedule.json at build time: how
 * many times a day the machine of the cell's origin boots (its target's boots_utc, primary in the
 * home Region, remote elsewhere), and how many operations each of those boots gives the cell's
 * Series (the samples of the schedule entry that runs it). The still-collecting words beside the
 * matrix (src/regions/said.ts's collecting) are counted from it, so a new machine type or a new
 * boot time in schedule.json changes them with no change here.
 *
 * Build time only: siteData (./index.ts) gives the page what this returns, as plain numbers.
 */
import scheduleFile from "../../../schedule.json";
import { MATRICES, type MatrixKey } from "./regions";
import { AWS_REGIONS, matchesRow, type RowDef } from "./timetable";
import type { SeriesRow } from "./tree";

/** One cell's pace: boots a day of its origin's machine, and the operations each boot gives its Series. */
export type Cadence = readonly [bootsPerDay: number, opsPerBoot: number];
/** Each matrix's cells' paces, [origin][destination] in AWS_REGIONS' order; null where the schedule runs none. */
export type MatrixCadence = Partial<Record<MatrixKey, (Cadence | null)[][]>>;

type Entry = { name: string; builds: string[]; samples: number; params: Record<string, unknown>[]; instance_types?: string[]; service?: string; scope?: "primary" | "remote"; utc_hours?: number[] };
type Target = { instance_type: string; zone: string; boots_utc: string[]; days_of_week_utc?: string[]; benchmarks?: string[] };
export type ScheduleFile = { targets: Target[]; remote_targets?: Target[]; benchmarks: Entry[] };

/** us-east-2c → us-east-2. */
const regionOfZone = (zone: string) => zone.replace(/[a-z]$/, "");

/** The pace of the cell DEF selects, from ORIGIN, on MACHINE: null when no target boots there or no entry runs it. */
export function cellCadence(schedule: ScheduleFile, def: RowDef, origin: string, machine: string): Cadence | null {
	const home = regionOfZone(schedule.targets[0]!.zone);
	const remote = origin !== home;
	const target = remote
		? schedule.remote_targets?.find((t) => regionOfZone(t.zone) === origin && t.instance_type === machine)
		: schedule.targets.find((t) => t.instance_type === machine);
	if (!target) return null;
	let best: Cadence | null = null;
	for (const entry of schedule.benchmarks) {
		if (entry.name !== def.benchmark || entry.scope === (remote ? "primary" : "remote")) continue;
		if (remote && !target.benchmarks?.includes(entry.name)) continue;
		if (entry.instance_types && !entry.instance_types.includes(machine)) continue;
		if (!entry.builds.includes(def.build ?? "static")) continue;
		const runs = entry.params.some((params) =>
			matchesRow(def, { benchmark: entry.name, build: def.build ?? "static", service: entry.service ?? null, params, target: { instance_type: machine, availability_zone_id: null } } as unknown as SeriesRow),
		);
		if (!runs) continue;
		const boots = target.boots_utc.filter((t) => !entry.utc_hours || entry.utc_hours.includes(Number(t.slice(0, 2)))).length;
		const daysPerWeek = target.days_of_week_utc ? target.days_of_week_utc.length : 7;
		const bootsPerDay = boots * (daysPerWeek / 7);
		if (bootsPerDay > 0 && (!best || bootsPerDay * entry.samples > best[0] * best[1])) best = [bootsPerDay, entry.samples];
	}
	return best;
}

/** Every matrix's cells' paces on MACHINE, the machine type the matrices show. */
export function matrixCadence(machine: string, schedule: ScheduleFile = scheduleFile as unknown as ScheduleFile): MatrixCadence {
	const out: MatrixCadence = {};
	for (const { key, def, to } of MATRICES) {
		out[key] = AWS_REGIONS.map((origin) =>
			AWS_REGIONS.map((destination) => {
				const at = { ...def, ...to(destination) };
				at.params = { ...def.params, ...(to(destination).params ?? {}) };
				return cellCadence(schedule, at, origin, machine);
			}),
		);
	}
	return out;
}
