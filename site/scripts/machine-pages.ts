/**
 * The machine pages' modules (/machines and /machines/<instance type>, src/machines/), written at
 * build time: the directory, holding one entry per machine type, and one per type, holding its
 * profile, as src/data/machines.ts makes them from the site's data. Each is a route of its own, a
 * lazy() component in a chunk of its own (scripts/build.ts, virtual:ledgermath-pages), so that a page
 * loads its own figures and no other page's.
 */
import { writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { MACHINES_PATH, machineChunk, machinesData, machinePath } from "../src/data/machines";
import { type WindowViews, windowedModule } from "./window-packs";

/** A machine page's module: its address, its file, and the name of its chunk (its file's, without .tsx). */
export type MachineModule = { path: string; file: string; chunk: string; type: string | null };

/** Writes the directory's module and each type's into DIR, each with the default window's figures and the other windows' packs; returns them, for the module that lists the routes. */
export function writeMachineModules(views: WindowViews, dir: string, root: string): MachineModule[] {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const types = JSON.stringify(rel(dir, join(root, "src", "data")));
	const machines = JSON.stringify(`${rel(dir, join(root, "src", "data"))}/machines`);
	const windows = rel(dir, join(root, "src", "windows"));
	const of = new Map<string, ReturnType<typeof machinesData>>();
	const dataOf = (d: WindowViews["baked"], w: string) => {
		if (!of.has(w)) of.set(w, machinesData(d));
		return of.get(w)!;
	};
	const { entries, profiles } = dataOf(views.baked, "baked");
	const index = join(dir, "machines-index.tsx");
	writeFileSync(
		index,
		windowedModule({
			imports: [`import type { PageData } from ${types};`, `import type { DirectoryEntry } from ${machines};`, `import MachinesIndex from ${JSON.stringify(rel(dir, join(root, "src", "machines", "Index")))};`],
			windows,
			name: "entries",
			type: "DirectoryEntry[]",
			value: entries,
			packs: views.packs("machines-index", (d, w) => dataOf(d, w).entries),
			component: "Machines",
			render: "<MachinesIndex data={props.data} entries={entries} />",
		}),
	);
	const modules: MachineModule[] = [{ path: MACHINES_PATH, file: index, chunk: "machines-index", type: null }];
	for (const profile of profiles) {
		const type = profile.facts.instanceType;
		const chunk = machineChunk(type);
		const file = join(dir, `${chunk}.tsx`);
		writeFileSync(
			file,
			windowedModule({
				imports: [`import type { PageData } from ${types};`, `import type { MachineProfile } from ${machines};`, `import MachinePage from ${JSON.stringify(rel(dir, join(root, "src", "machines", "Page")))};`],
				windows,
				name: "profile",
				type: "MachineProfile",
				value: profile,
				packs: views.packs(chunk, (d, w) => dataOf(d, w).profiles.find((p) => p.facts.instanceType === type) ?? profile),
				component: "Machine",
				render: "<MachinePage data={props.data} profile={profile} />",
			}),
		);
		modules.push({ path: machinePath(type), file, chunk, type });
	}
	return modules;
}
