// How the machine pages (./Index.tsx, ./Page.tsx) say their figures: a timetable cell in the words
// the home timetable gives it (../home/Timetable.tsx: the same titles, the same reasons for a
// dash), a price in AWS's words, and every other word with a digit the pages show (instance types,
// row labels, badges, zones), listed by knownWords, which scripts/check-figures.ts holds the pages
// to. Plain TypeScript, so the checks import it.
import { formatCount, formatUsd, plain } from "../data";
import { DIRECTORY_FIGURES, type DirectoryEntry, type DirectoryFigure, isMachineCell, type MachineFacts, type MachineProfile, primarySpotProbe, type ProfileRow, type Spot, tierOf } from "../data/machines";
import { costShown, duration, exactly, rate, tail } from "../home/format";
import { type Direction, grouped, nextOrder as nextSortOrder, runsSortValue, type Order as SortOrder, sortRows, type SortValue } from "../tables/sort";

/** A figure: its rounded form and unit, its title with every digit; for a P99, its multiple of the P50 and whether that is 2 or more. */
export type Fig = { short: string; unit: string; title: string; mult?: string; wide?: boolean };
/** A dash, and why (said in its title as "No figure: WHY."); an empty why is a dash with no title, where no figure belongs. */
export type Dash = { why: string };
export type Cell = Fig | Dash;
export const isFig = (cell: Cell): cell is Fig => "short" in cell;

/** The title of a dash. */
export const dashTitle = (why: string) => `No figure: ${why}.`;

/** What one P50 is per: one of a repetition's parts (mutex), what a repetition is, an operation or a request (the timetable's words). */
export const perLabel = (row: ProfileRow) => (row.perCount ? `/ ${row.perCount.of}` : row.per ? `/ ${row.per}` : isMachineCell(row.cell) && row.cell.method === "ops_v1" ? "/ op" : "/ request");

/** A Method in the words of a title: "ops v1", "runs v1". */
const methodWords = (method: string) => method.replace("_v", " v");

/** A row's P50, P99 (with its multiple of the P50), rate, unit cost and Runs, as the home timetable says them for the same cell. */
export function profileCells(row: ProfileRow): { p50: Cell; p99: Cell; rate: Cell; cost: Cell; runs: Cell } {
	const cell = isMachineCell(row.cell) ? row.cell : null;
	const absent = isMachineCell(row.cell) ? (row.cell.absent ?? "the data give none") : row.cell.absent;
	let p50: Cell = { why: absent };
	if (cell && cell.p50 !== null) {
		const d = duration(cell.p50, row);
		p50 = { short: d.short, unit: d.unit, title: `P50 ${exactly(d)} ${perLabel(row)}${cell.method === "runs_v1" ? ` (median across ${formatCount(cell.runs?.count ?? 0).full} runs)` : ""}` };
	}
	let p99: Cell = { why: !cell ? absent : cell.method === "runs_v1" ? "Timed as a loop, so no per-operation tail is recorded" : (cell.absent ?? "Too few operations for P99 (needs 100)") };
	if (cell && cell.p99 !== null) {
		const d = duration(cell.p99, row);
		const w = tail(cell.p50, cell.p99);
		p99 = { short: d.short, unit: d.unit, title: `P99 ${exactly(d)}${w ? ` · P99/P50 = ${w.ratio.toFixed(2)}` : ""}`, ...(w ? { mult: w.text, wide: w.ratio >= 2 } : {}) };
	}
	let r: Cell = { why: row.rate ? (cell ? "No throughput observed" : absent) : "No rate for this benchmark" };
	if (cell?.rate != null) {
		const s = rate(cell.rate);
		r = { short: s.short, unit: s.unit, title: `Median throughput (${methodWords(cell.rateMethod ?? "runs_v1")}): ${exactly(s)}` };
	}
	let cost: Cell = { why: !row.cost ? "No unit cost for this benchmark" : cell ? "Not covered by pricing" : absent };
	if (row.cost && cell?.cost != null) {
		const c = costShown(row.cost, cell.cost, cell.core);
		cost = { short: c.short, unit: c.unit, title: c.title };
	}
	const runs: Cell = cell
		? {
				short: formatCount(cell.counted).full,
				unit: cell.failed > 0 ? `+${formatCount(cell.failed).full} failed` : "",
				title: `${formatCount(cell.counted).full} counted Runs, ${formatCount(cell.failed).full} failed (${methodWords(cell.method)}), Series ${cell.id}`,
			}
		: { why: "no Runs yet" };
	return { p50, p99, rate: r, cost, runs };
}

/** A directory figure: the row's rate (Memory) or P50 (NVMe, S3), its title naming the row; a dash says why, the NVMe column of a type with no instance store in AWS's words. */
export function directoryCell(entry: DirectoryEntry, key: DirectoryFigure): Cell {
	const row = entry.figures[key];
	const cells = profileCells(row);
	if (key === "nvme" && !entry.facts.localDisk) return { why: `${entry.facts.instanceType} has no instance store: AWS's price list says ${JSON.stringify(entry.facts.storage)}` };
	const cell = key === "memory" ? cells.rate : cells.p50;
	if (!isFig(cell)) return cell.why ? cell : { why: "the data give none" };
	return { ...cell, title: `${row.label}: ${cell.title}` };
}

/** A column the directory sorts by: Machine, Arch, vCPU, RAM, Local disk, $/hr, Spot and the three figures. */
export type DirectorySort = "name" | "arch" | "vcpu" | "ram" | "disk" | "price" | "spot" | DirectoryFigure;
export type { Direction };
export type Order = SortOrder<DirectorySort>;

/** The sortable columns, in the table's order: each one's head, and the direction its first click sorts in (the best first: the cheapest, the fastest, the most). */
export const DIRECTORY_SORTS: readonly { key: DirectorySort; head: string; first: Direction }[] = [
	{ key: "name", head: "Machine", first: "ascending" },
	{ key: "arch", head: "Arch", first: "ascending" },
	{ key: "vcpu", head: "vCPU", first: "descending" },
	{ key: "ram", head: "RAM", first: "descending" },
	{ key: "disk", head: "Local disk", first: "descending" },
	{ key: "price", head: "$/hr", first: "ascending" },
	{ key: "spot", head: "Spot", first: "ascending" },
	...DIRECTORY_FIGURES.map((f) => ({ key: f.key, head: f.head, first: f.key === "memory" ? ("descending" as const) : ("ascending" as const) })),
];

/** The directory's order when the page loads: the price file's, cheapest first. */
export const DEFAULT_ORDER: Order = { key: "price", dir: "ascending" };

/** The order after a click on KEY's head: the other direction of the column sorted by, else KEY's first direction. */
export const nextOrder = (now: Order, key: DirectorySort): Order => nextSortOrder(now, key, DIRECTORY_SORTS.find((s) => s.key === key)?.first ?? "ascending");

/** A number AWS writes first in a fact ("16 GiB", "8"); null when it writes none. */
const leading = (words: string) => {
	const n = Number.parseFloat(words.replace(/,/g, ""));
	return Number.isFinite(n) ? n : null;
};

/** Memory size normalised to GiB ("512 MiB", "16 GiB", "1 TiB") so mixed units sort in order. */
const MEM_GIB: Record<string, number> = { kib: 1 / 1048576, kb: 1e3 / 1073741824, mib: 1 / 1024, mb: 1e6 / 1073741824, gib: 1, gb: 1e9 / 1073741824, tib: 1024, tb: 1e12 / 1073741824 };
const memoryGiB = (words: string) => {
	const m = /^\s*([\d.,]+)\s*(kib|kb|mib|mb|gib|gb|tib|tb)\b/i.exec(words);
	if (!m) return leading(words);
	const n = Number.parseFloat(m[1]!.replace(/,/g, ""));
	return Number.isFinite(n) ? n * MEM_GIB[m[2]!.toLowerCase()]! : null;
};

/** The value a directory column sorts by: a name, a fact's number, the price, a figure (a rate or a P50); null for a dash or no instance store, which sorts last either way. */
export function sortValue(entry: DirectoryEntry, key: DirectorySort): number | string | null {
	const f = entry.facts;
	switch (key) {
		case "name":
			return f.instanceType;
		case "arch":
			return archLabel(f);
		case "vcpu":
			return leading(f.vcpu);
		case "ram":
			return memoryGiB(f.memory);
		case "disk": {
			// "2 x 1900 NVMe SSD": the instance store's total GB.
			const m = f.localDisk ? /^\s*([\d.]+)\s*x\s*([\d.,]+)/i.exec(f.storage) : null;
			return m ? Number(m[1]) * Number(m[2]!.replace(/,/g, "")) : null;
		}
		case "price":
			return Number(f.price.usdPerHour);
		case "spot":
			return primarySpotProbe(entry.spot)?.spotPrice?.latestUsd ?? null;
	}
	const row = entry.figures[key];
	if (key === "nvme" && !f.localDisk) return null;
	if (!isMachineCell(row.cell)) return null;
	return key === "memory" ? row.cell.rate : row.cell.p50;
}

/** ENTRIES in ORDER: a dash last whichever the direction, and ties in the entries' own order (the price file's, cheapest first). */
export const sortEntries = (entries: readonly DirectoryEntry[], order: Order): DirectoryEntry[] => sortRows(entries, order, sortValue);

/** A column of a profile's table that sorts: all seven. */
export type ProfileSort = "op" | "variant" | "p50" | "p99" | "rate" | "cost" | "runs";

/** A profile table's heads, in order, each with the direction its first click sorts in: words A to Z, figures the best first. */
export const PROFILE_SORTS: readonly { key: ProfileSort; head: string; first: Direction }[] = [
	{ key: "op", head: "Operation", first: "ascending" },
	{ key: "variant", head: "Variant", first: "ascending" },
	{ key: "p50", head: "P50", first: "ascending" },
	{ key: "p99", head: "P99 (tail)", first: "ascending" },
	{ key: "rate", head: "Rate", first: "descending" },
	{ key: "cost", head: "Unit cost", first: "ascending" },
	{ key: "runs", head: "Runs", first: "descending" },
];

/** The badges a profile row's Variant cell shows: its tier, then its own. */
export const profileBadges = (row: ProfileRow) => {
	const tier = tierOf(row.subsystem);
	return [...(tier ? [tier] : []), ...row.badges];
};

/**
 * The value a profile row sorts by in KEY's column: its label, its badges, or what its cell shows
 * (a time per operation, or per one of a repetition's parts, as it is shown; a rate, a cost, a count
 * of Runs; a unit cost among those of its unit only). Null for a dash, which sorts last.
 */
export function profileSortValue(row: ProfileRow, key: ProfileSort): SortValue {
	if (key === "op") return row.label;
	if (key === "variant") return profileBadges(row).join(" ") || null;
	if (!isMachineCell(row.cell)) return null;
	const c = row.cell;
	if (key === "runs") return runsSortValue(c.counted, c.failed);
	const cells = profileCells(row);
	if (!isFig(cells[key])) return null;
	const per = row.perCount?.count ?? 1;
	// Among the unit costs of its unit and basis only: the unit the cell shows ("/1M ops·core" is not "/1M ops").
	if (key === "cost") return row.cost && isFig(cells.cost) ? grouped(cells.cost.unit, c.cost) : null;
	return key === "p50" ? (c.p50 ?? Number.NaN) / per : key === "p99" ? (c.p99 ?? Number.NaN) / per : c.rate;
}

/** The On-Demand hourly price, as AWS writes it, and its words. */
export function priceFig(facts: Pick<MachineFacts, "price">): Fig {
	const usd = formatUsd(facts.price.usdPerHour);
	return { short: `$${usd.short}`, unit: "/h", title: `${facts.price.description} (the price file: ${usd.source})` };
}

/** Why the Spot price is a dash when no counted probes v1 Spot price observation is published yet. */
export function spotWhy(type: string, spot: Spot): string {
	if (spot.probes.length === 0) return `no ec2_launch_probe Series reads the Spot price of ${type}`;
	const zones = [...new Set(spot.probes.map((p) => p.zone ?? "an unnamed zone"))].join(", ");
	return `ec2_launch_probe reads the Spot price of ${type} in ${zones}, and no counted probes v1 Spot price observation is published yet`;
}

/** The Spot hourly price from Method probes v1 when published, formatted like On-Demand ($0.1315 /h), else a dash explaining why. */
export function spotCell(type: string, spot: Spot): Cell {
	const probe = primarySpotProbe(spot);
	if (!probe || !probe.spotPrice) return { why: spotWhy(type, spot) };
	const sp = probe.spotPrice;
	const latest = formatUsd(plain(sp.latestUsd));
	const p50 = formatUsd(plain(sp.p50Usd));
	const min = formatUsd(plain(sp.minUsd));
	const max = formatUsd(plain(sp.maxUsd));
	const zone = probe.zone ?? "an unnamed zone";
	return {
		short: `$${latest.short}`,
		unit: "/h",
		title: `${zone}: latest $${latest.full}/h · P50 $${p50.full}/h ($${min.full}–$${max.full}) over ${formatCount(sp.count).full} observations across ${formatCount(sp.runs).full} Runs (probes v1), Series ${probe.id}`,
	};
}

/** A Spot probe's calls, as the profile says them: their median time and how many probe samples (each times both EC2 calls). */
export function probeFig(probe: Spot["probes"][number]): Cell {
	if (probe.p50 === null) return { why: probe.counted === 0 ? "no Run of this Series counts yet" : "too few probe samples for a median" };
	const d = duration(probe.p50, {});
	return { short: d.short, unit: d.unit, title: `P50 ${exactly(d)} / both calls, over ${formatCount(probe.calls ?? 0).full} probe samples (ops v1, ec2_probe_latency), Series ${probe.id}` };
}

/** A probe's line on a profile, before its figure. */
export const probeLine = (probe: Spot["probes"][number]) => `Read in ${probe.zone ?? "an unnamed zone"} from ${probe.from ?? "an unknown machine"}; the two EC2 calls took`;

/** The facts a type's line under its name says: its processor and architecture. */
export const archLabel = (facts: Pick<MachineFacts, "arch">) => facts.arch ?? "unknown";

/** "8 Series" */
export const seriesCount = (n: number) => `${formatCount(n).full} Series`;

/** The fixed text of the directory's caption: what each figure column is. */
export const DIRECTORY_CAPTION = DIRECTORY_FIGURES.map((f) => `${f.head}: ${f.what}`).join(" · ");

/** The pending note of a profile whose type has no Series. */
export const pendingNote = (type: string) => `No Series has run on ${type} yet: every row shows a dash, and its title says why.`;

/** Every word with a digit the directory may show, besides its figures, prices and dashes. */
export function knownDirectoryWords(entries: readonly DirectoryEntry[]): Set<string> {
	const words = new Set<string>([DIRECTORY_CAPTION]);
	for (const e of entries) for (const w of factWords(e.facts)) words.add(w);
	return words;
}

/** Every word with a digit a profile may show, besides its figures, prices and dashes; and every title with one. */
export function knownProfileWords(profile: MachineProfile): { texts: Set<string>; titles: Set<string> } {
	const texts = new Set<string>(factWords(profile.facts));
	const titles = new Set<string>();
	texts.add(pendingNote(profile.facts.instanceType));
	for (const z of profile.facts.zones) {
		texts.add(z.region);
		for (const az of z.azs) texts.add(az);
	}
	texts.add(seriesCount(profile.facts.series));
	for (const p of profile.spot.probes) {
		texts.add(probeLine(p));
		if (p.from) texts.add(p.from);
	}
	for (const g of profile.groups) {
		for (const row of g.rows) {
			texts.add(row.label);
			for (const b of row.badges) texts.add(b);
			const tier = tierOf(row.subsystem);
			if (tier) texts.add(tier);
		}
		if (g.elsewhere.length) texts.add(g.elsewhere.join(" · "));
	}
	for (const b of profile.benchmarks) {
		texts.add(b.benchmark);
		texts.add(seriesCount(b.series));
	}
	return { texts, titles };
}

/** The words of a type's facts that may hold a digit: its name, vCPU, memory, storage, processor, clock and network (AWS's words). */
const factWords = (f: MachineFacts) => [f.instanceType, f.vcpu, f.memory, f.storage, f.processor, f.clockSpeed, f.network, ...(f.arch ? [f.arch] : [])];
