/**
 * The machine pages' modules (/machines and /machines/<instance type>, src/machines/), written at
 * build time: the directory, holding one entry per machine type, and one per type, holding its
 * profile, as src/data/machines.ts makes them from the site's data. Each is a route of its own, a
 * lazy() component in a chunk of its own (scripts/build.ts, virtual:ledgermath-pages), so that a page
 * loads its own figures and no other page's.
 */
import { writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { SiteData } from "../src/data";
import { MACHINES_PATH, machineChunk, machinesData, machinePath } from "../src/data/machines";

/** A machine page's module: its address, its file, and the name of its chunk (its file's, without .tsx). */
export type MachineModule = { path: string; file: string; chunk: string; type: string | null };

/** Writes the directory's module and each type's into DIR; returns them, for the module that lists the routes. */
export function writeMachineModules(data: Pick<SiteData, "machines" | "series" | "timetable" | "region">, dir: string, root: string): MachineModule[] {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const types = JSON.stringify(rel(dir, join(root, "src", "data")));
	const machines = JSON.stringify(`${rel(dir, join(root, "src", "data"))}/machines`);
	const { entries, profiles } = machinesData(data);
	const index = join(dir, "machines-index.tsx");
	writeFileSync(
		index,
		[
			`import type { PageData } from ${types};`,
			`import type { DirectoryEntry } from ${machines};`,
			`import MachinesIndex from ${JSON.stringify(rel(dir, join(root, "src", "machines", "Index")))};`,
			`const entries: DirectoryEntry[] = ${JSON.stringify(entries)};`,
			"export default function Machines(props: { data: PageData }) {",
			"\treturn <MachinesIndex data={props.data} entries={entries} />;",
			"}",
			"",
		].join("\n"),
	);
	const modules: MachineModule[] = [{ path: MACHINES_PATH, file: index, chunk: "machines-index", type: null }];
	for (const profile of profiles) {
		const type = profile.facts.instanceType;
		const chunk = machineChunk(type);
		const file = join(dir, `${chunk}.tsx`);
		writeFileSync(
			file,
			[
				`import type { PageData } from ${types};`,
				`import type { MachineProfile } from ${machines};`,
				`import MachinePage from ${JSON.stringify(rel(dir, join(root, "src", "machines", "Page")))};`,
				`const profile: MachineProfile = ${JSON.stringify(profile)};`,
				"export default function Machine(props: { data: PageData }) {",
				"\treturn <MachinePage data={props.data} profile={profile} />;",
				"}",
				"",
			].join("\n"),
		);
		modules.push({ path: machinePath(type), file, chunk, type });
	}
	return modules;
}
