/**
 * Checks that every figure on the built pages (`/`, `/regions` and each operation page,
 * /op/<benchmark>) is one the tree holds, exactly.
 *
 *     bun scripts/check-figures.ts [DIR] --tree TREE     (or LEDGERMATH_TREE=TREE; DIR defaults to dist/client)
 *
 * TREE must be the tree DIR was built from. The check reads each page's HTML (src/pages.text.ts)
 * and holds every rendered figure, dash, price, round, and title attribute to the tree:
 *
 *  - Home (`index.html`):
 *    - Machine pills: every machine type the price file names, in order, with its exact vCPU,
 *      memory, processor, description and hourly price in its title.
 *    - Timetable (`table.tt`): every row in TIMETABLE_ROWS, in order, with its Reference-stack
 *      P50, P99 (and P99/P50 multiplier when ≥ 2×), Rate, Unit cost, and Host (or dash with its
 *      exact reason in its title when absent). A unit cost is per physical core where economics v1
 *      gives one (per_physical_core, a single-threaded CPU Series), with every basis in its title,
 *      else the whole box's (treeCost), on every page that shows one.
 *    - "Latest runs": present iff the tree gives recent_rounds, each round with its exact start in
 *      its <time>'s datetime, title and aria-label and no words (the page says its age once it is running),
 *      its machine and Run counts, and its passed and failed Runs in the title.
 *    - Timetable note: the price file's region, newest Run timestamp, and price date.
 *  - Between Regions (`regions/index.html`):
 *    - Header note: the matrix machine type and AWS.
 *    - Beside the caption, the "still collecting" words (src/regions/said.ts's collecting) when the
 *      default matrix has more than eight dashes, and none otherwise.
 *    - Matrix (`table.mx`): all 7×7 AWS Region pairs for the default view (S3 throughput,
 *      16 connections), every figure and dash title matching the tree's Series.
 *    - Same AZ vs cross AZ (`table.az-table`): its two column headers, Same AZ then Cross AZ; every row (RTT P50, P99 and P99/P50, throughput by
 *      streams, the transfer price) linking to its operation page, each scope's figure and title
 *      (or dash and its reason) the tree's, and the note's Region and machine types.
 *  - Each operation page (`op/<benchmark>/index.html`, checkOpFigures): one for each benchmark of
 *    the tree and no other; its table's rows the Series its default filter shows, each figure
 *    and title as the tree gives it; the charts' marks' titles, the checked rows' labels, the
 *    tail chart's time axis (tailTickProblems: per what the table says it per, so mutex's ticks
 *    are nanoseconds per critical section, never microseconds per repetition), the
 *    README's words and the code and configuration of the row checked last; and its race
 *    (src/race/lanes.ts's opRace, raceProblems), when the checked rows make one: a lane a row,
 *    each lane's name whole, its figure and its title the tree's, each ball at the freeze-frame's
 *    place on its track, and no crossing counted.
 *  - The showdowns' index (`compare/index.html`, checkCompareFigures): one card per showdown, in
 *    order, each headline figure (or dash, with its reason) as the showdown's table says it, and
 *    its state (how many figures are live, and why the others are not).
 *  - Each showdown (`compare/<slug>/index.html`, checkCompareFigures): every entry of every
 *    section, in order, its label, its machine (with its facts and price) and each column's figure
 *    or dash as the tree gives it; the charts' marks' titles; each section's race as for an
 *    operation page (src/compare/said.ts's sectionRace), and none where the showdown races
 *    nothing; the code and configuration of its first entry.
 *  - The machine directory (`machines/index.html`, checkMachineFigures): every type the newest price
 *    file names, cheapest first, its facts as AWS writes them, its price, its Spot price from
 *    Method probes v1 (or a dash with why when absent), and its memory, NVMe and S3 figures or
 *    dashes as the timetable's cells give them; every column's head a button that sorts by it,
 *    with its arrow, and only $/hr's saying the page is sorted by it (aria-sort ascending).
 *  - Each machine profile (`machines/<type>/index.html`, one for each type the price file names and
 *    no other): its facts, price, Spot price and probes, and zones; every row of each group, its
 *    link, badges and five cells; the rows not measured on it; and how many Series of each
 *    benchmark ran on it. Every figure is also held to the tree's own row of its Series, read
 *    without src/data (rawCellProblems).
 *  - The findings (`findings/index.html`, checkFindingsFigures): the kind and severity filters'
 *    counts, each the API's own (by_kind, by_severity, count in v1/findings.json, or the table of
 *    contents' list when the tree has no v1/findings.json); one card per finding, in the API's rank
 *    order, each with its kind, severity, id, Series, summary (verbatim), figures, cited Runs and
 *    links as the tree gives them; and its notes and empty state.
 *  - The scratchpad (`math/index.html`, checkMathFigures): one catalog row per operation of
 *    src/math/catalog.ts, each its timetable row's Reference-stack cell, held to the tree's own row
 *    of its Series, with its link, machine, figures and titles (or dashes and their reasons); every
 *    estimate (data-est) exactly what src/math/math.ts computes for the default workload from that
 *    catalog, and nothing else computed; its inputs and presets that workload's.
 *  - Every table of every page (tableProblems), the documentation's pages too: each column head a
 *    button that sorts by its column, with its arrow, but the home timetable's, the inter-Region
 *    matrix's and the Same-AZ vs cross-AZ card's (UNSORTED_TABLES), a checkbox's or a colour's
 *    column (UNSORTED_HEADS), and a documentation table of a kind that does not sort
 *    (src/docs/tables.ts: parameters, keys of the output, exit codes, prose, ...), whose heads must
 *    then be plain; no table but the machine directory loading sorted by a column; and every table
 *    of the site's own figures (not the documentation's, whose figures are quoted in prose) that
 *    shows a P50 and a P99 (in its heads, or its rows' names) showing their ratio too.
 *  - Anything else on a page that holds a digit, in its text or in a `title`, must be one of the
 *    page's fixed words (row labels, badges, subsystem titles, region names): otherwise it is a
 *    figure this check does not know, and fails.
 *
 * Exit 0 when every figure is the tree's, 1 when one is not (each problem listed), 2 with no tree.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	AWS_REGIONS,
	formatCount,
	formatMoment,
	formatUsd,
	siteData,
	SUBSYSTEMS,
	TIMETABLE_ROWS,
	type PageMachine,
	type TimetableCell,
	type TimetableRow,
} from "../src/data";
import { dimValue, isGraviton, opBenchmarks, opData, type AboutSegment, type OpData, type OpRow, paramsOf } from "../src/data/ops";
import { statusOf } from "../src/data/compare";
import { readTree, type Tree } from "../src/data/tree";
import { overlaps, type Flag, rowFlags, type SiteWindow, WINDOW_LABELS, windowedTree, windowInfo, windowTitle, type WindowInfo } from "../src/data/windows";
import { matchesRow } from "../src/data/timetable";
import { EXCERPTS, excerptId, githubUrl, isArm } from "../src/home/excerpts";
import { badgeDims, configLines, differing, groupName, hostTitle as opHostTitle, isFig, leadLabel, PERCENTILES, phaseTitle, rowBadges, rowCells, seriesLabel, SPREAD, spreadTitle, sweepCurves, noP99Note, omittedNote, spreadSubtitle, historySubtitle, sweepTitle, tailTitle, valueLabel } from "../src/op/said";
import { buildSaturationModel, SATURATION_HEADING, saturationKnownTexts, saturationKnownTitles } from "../src/op/saturation";
import { tailPlot, tickDuration } from "../src/op/axes";
import { costShown, duration, exactly, type PerTb, perTbSaid, rate, roundCounts, said, tail } from "../src/home/format";
import { basisFigure } from "../src/data/corecost";
import { COMPARE, FINDINGS, HOME, MACHINES, MATH, PAGES, REGIONS, SHOWDOWN_PAGES } from "../src/pages.text";
import { MATH_OPS, mathCatalog } from "../src/math/catalog";
import { ASSUMPTIONS, DEFAULT_WORKLOAD, estimates, EXCLUDED, FRAME_LEAD, FRAME_TEXT, MATH_GROUPS, type MathOp, PRESETS, rowResult, workloadResult } from "../src/math/math";
import { cardBenchmarks, contextLine, emptyNote, findingsDocs, filterCards, KIND_TABS, runLabel, SEVERITY_ORDER } from "../src/data/findings";
import { treeFindings } from "./findings-page";
import { DIRECTORY_FIGURES, isMachineCell, machinePath, machinesData, PROFILE_GROUPS, type ProfileRow, type SpotProbe, tierOf } from "../src/data/machines";
import { archLabel, type Cell as MachineSaidCell, dashTitle, DEFAULT_ORDER, DIRECTORY_CAPTION, DIRECTORY_SORTS, directoryCell, isFig as isMachineFig, knownDirectoryWords, knownProfileWords, priceFig, probeFig, probeLine, profileCells, seriesCount, spotCell } from "../src/machines/said";
import { compareCards, compareData, entryRow } from "../src/data/compare";
import { COLUMN_HEAD, entryCells, knownIndexWords, knownWords, ladderTitle, ladderValues, primaryOf, sectionRace, sectionRows, statusWords, sweepChecked, sweepFilter } from "../src/compare/said";
import { colorOf, opRace, type Race, raceTexts, raceTiming } from "../src/race/lanes";
import { BALL_R, staticPosition } from "../src/race/math";
import { azNote, azRows, caption, cellTitle, collecting, CONTROL_WORDS } from "../src/regions/said";
import { docsTableUnsorted } from "../src/docs/tables";
import { NO_TREE, REPOSITORY, treeArgument } from "./build";
import { decodeEntities } from "./check-output";
import { aboutOf, readmeOf } from "./op-pages";
import { machinePages, opPages } from "./site-pages";

// ---------------------------------------------------------------- reading the HTML the build wrote

export type Element = { tag: string; attributes: Map<string, string>; children: Node[]; parent: Element | null };
export type Text = { text: string; parent: Element };
export type Node = Element | Text;

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const isElement = (node: Node): node is Element => "tag" in node;

/** The HTML as a tree of elements and text: enough for the well-formed HTML Solid's server renderer writes, no more. */
export function parseHtml(html: string): Element {
	const root: Element = { tag: "#document", attributes: new Map(), children: [], parent: null };
	let current = root;
	const token =
		/<!--[\s\S]*?-->|<!doctype[^>]*>|<(script|style)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|<\/([a-z][\w:-]*)\s*>|<([a-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gi;
	for (const m of html.matchAll(token)) {
		if (m[1]) {
			current.children.push({ tag: m[1].toLowerCase(), attributes: attributesOf(m[2] ?? ""), children: [], parent: current });
		} else if (m[4]) {
			const tag = m[4].toLowerCase();
			let open: Element | null = current;
			while (open && open.tag !== tag) open = open.parent;
			if (open?.parent) current = open.parent;
		} else if (m[5]) {
			const tag = m[5].toLowerCase();
			const raw = m[6] ?? "";
			const element: Element = { tag, attributes: attributesOf(raw), children: [], parent: current };
			current.children.push(element);
			if (!VOID.has(tag) && !/\/\s*$/.test(raw)) current = element;
		} else if (m[7]) {
			current.children.push({ text: decodeEntities(m[7]), parent: current });
		}
	}
	return root;
}

function attributesOf(raw: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of raw.matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
		map.set(m[1]!.toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
	}
	return map;
}

function* walk(node: Node): Generator<Node> {
	yield node;
	if (isElement(node)) for (const child of node.children) yield* walk(child);
}

const elements = (root: Element, keep: (element: Element) => boolean): Element[] => [...walk(root)].filter((n): n is Element => isElement(n) && keep(n));
const children = (element: Element, tag?: string): Element[] => element.children.filter((n): n is Element => isElement(n) && (tag === undefined || n.tag === tag));
const hasClass = (element: Element, name: string) => (element.attributes.get("class") ?? "").split(/\s+/).includes(name);
const textOf = (node: Node): string => (isElement(node) ? node.children.map(textOf).join("") : node.text);
const normalizeSpace = (text: string) => text.replace(/\s+/g, " ").trim();

function describe(node: Node): string {
	const e = isElement(node) ? node : node.parent;
	const cls = e.attributes.get("class");
	return `<${e.tag}${cls ? ` class="${cls}"` : ""}>`;
}

// ---------------------------------------------------------------- exact page helpers (mirroring Timetable / Regions)

const isCell = (c: TimetableRow["cells"][number] | undefined): c is TimetableCell => !!c && "id" in c;
const SHORT_REGIONS = new Set(["use2", "use1", "usw2", "euw1", "euc1", "apne1", "apse1"]);
const hostTitle = (m: PageMachine, az: string | null) =>
	`${m.instanceType}: ${m.vcpu} vCPU, ${m.memory}, ${m.processor}. ${m.price.description} ($${formatUsd(m.price.usdPerHour).full}/h).${az ? ` Ran in ${az}.` : ""}`;

export type FiguresResult = { problems: string[]; figures: number; prices: number; rounds: number; dashes: number };

/** TREE in its default window (src/data/windows.ts), once per tree. */
const viewed = new WeakMap<Tree, { view: Tree; info: WindowInfo; flags: ReadonlyMap<string, Flag[]> }>();
function viewOf(tree: Tree) {
	let v = viewed.get(tree);
	if (!v) {
		const info = windowInfo(tree);
		const view = windowedTree(tree, info.default);
		const flags: ReadonlyMap<string, Flag[]> = new Map(
			view.seriesList.series.flatMap((row) => {
				const f = rowFlags(row);
				return f ? [[row.id, f] as [string, Flag[]]] : [];
			}),
		);
		v = { view, info, flags };
		viewed.set(tree, v);
	}
	return v;
}

/**
 * A page's HTML and TREE as one page's check reads them: its window switch and flags held to the tree
 * and taken out (windowUi, each problem into PROBLEMS), and the tree in its default window, whose
 * figures the build rendered.
 */
function inWindow(html: string, tree: Tree, page: string, problems: string[], opts: { switch?: boolean } = {}): { html: string; tree: Tree; ui: WindowUi; flags: ReadonlyMap<string, Flag[]> } {
	const v = viewOf(tree);
	const ui = windowUi(html, page, v.info, v.flags, opts);
	problems.push(...ui.problems);
	return { html: ui.html, tree: v.view, ui, flags: v.flags };
}

/**
 * Checks the figures of one page's HTML against TREE; see the comment at the top. PAGE names the
 * page in problems; `home` says it is the home page (`index.html`), `regions` says `/regions`.
 */
export function checkFigures(
	html: string,
	tree: Tree,
	page = "index.html",
	{ home = page === HOME.file, regions = page === REGIONS.file } = {},
): FiguresResult {
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const windowed = inWindow(html, tree, page, problems, { switch: home || regions });
	html = windowed.html;
	tree = windowed.tree;
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0 };

	const data = siteData(tree);
	if (home) {
		const refs = data.timetable.flatMap((row) => (row.refIndex === null ? [] : [row.cells[row.refIndex]]).flatMap((c) => (isCell(c) ? [c.id] : [])));
		problems.push(...unflagged(page, windowed.ui, refs, windowed.flags));
	}
	const machines: PageMachine[] = data.machines.map((m) => ({
		instanceType: m.instanceType,
		vcpu: m.vcpu,
		memory: m.memory,
		processor: m.processor,
		price: { usdPerHour: m.price.usdPerHour, description: m.price.description },
	}));

	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);

	let figures = 0;
	let priceCount = 0;
	let roundCount = 0;
	let dashes = 0;

	const checkDash = (cellEl: Element, expectedWhy: string, where: string) => {
		const dash = elements(cellEl, (e) => hasClass(e, "dash"))[0];
		if (!dash || textOf(dash).trim() !== "—") {
			say(`${where} has no dash where the tree gives no figure`);
			return;
		}
		dashes += 1;
		const title = dash.attributes.get("title") ?? "";
		const expectedTitle = `No figure: ${expectedWhy}.`;
		if (title !== expectedTitle) say(`the dash in ${where} says ${JSON.stringify(title)}; expected ${JSON.stringify(expectedTitle)}`);
		claim(dash);
		claimedTitles.add(dash);
	};

	const pickRef = (row: TimetableRow): { index: number; cell: TimetableCell | null; absent: string } => {
		const index = row.refIndex;
		if (index === null) return { index: -1, cell: null, absent: "no machine type is priced for this row" };
		const c = row.cells[index];
		return { index, cell: isCell(c) ? c : null, absent: c && "absent" in c && c.absent ? c.absent : "the data give none" };
	};

	// ---------------------------------------------------------------- Home page (Timetable)
	if (home) {
		// 1. Latest runs
		const latest = elements(body, (e) => hasClass(e, "latest"));
		const rounds = tree.index.recent_rounds?.rounds ?? [];
		if (rounds.length === 0 && latest.length > 0) say(`"Latest runs" is on the page, but the tree gives ${tree.index.recent_rounds ? "no round" : "no recent_rounds"}`);
		if (rounds.length > 0 && latest.length === 0) say(`the tree gives recent_rounds, but the page has no "Latest runs"`);
		for (const section of latest) {
			const items = elements(section, (e) => e.tag === "li");
			if (items.length !== Math.min(3, rounds.length)) say(`"Latest runs" lists ${items.length} rounds; the tree gives ${rounds.length}, of which the page shows the newest 3`);
			items.forEach((li, i) => {
				const round = rounds[i];
				const time = elements(li, (e) => e.tag === "time")[0];
				const span = elements(li, (e) => e.tag === "span")[0];
				if (!round || !time || !span) {
					say(`"Latest runs" item ${i + 1} is not a round the tree gives`);
					return;
				}
				roundCount += 1;
				const at = formatMoment(round.started_at);
				if (time.attributes.get("datetime") !== round.started_at || time.attributes.get("title") !== at.full || time.attributes.get("aria-label") !== at.full) {
					say(`"Latest runs" item ${i + 1}'s <time> is ${time.attributes.get("datetime")} (title ${time.attributes.get("title")}, aria-label ${time.attributes.get("aria-label")}); the tree's round started at ${round.started_at}, ${at.full}`);
				}
				// Its age is said in the browser, from the moment the page is read: the built page says none.
				if (normalizeSpace(textOf(time)) !== "") say(`"Latest runs" item ${i + 1}'s <time> says ${JSON.stringify(normalizeSpace(textOf(time)))} in the built page; its age is the browser's to say`);
				const counts = roundCounts({ boots: round.boots, runs: round.runs, failedRuns: round.failed_runs });
				if (normalizeSpace(textOf(span)) !== counts.text) say(`"Latest runs" item ${i + 1} says ${JSON.stringify(normalizeSpace(textOf(span)))}; the tree gives ${JSON.stringify(counts.text)}`);
				if (span.attributes.get("title") !== counts.title) say(`"Latest runs" item ${i + 1}'s title is ${JSON.stringify(span.attributes.get("title"))}; the tree gives ${JSON.stringify(counts.title)}`);
				claim(li);
				claimedTitles.add(time);
				claimedTitles.add(span);
			});
		}

		// 2. Selected numbers header note: AWS <region> · click any row to explore more
		const ttNotes = elements(body, (e) => hasClass(e, "note"));
		if (ttNotes.length !== 1) say(`expected 1 timetable note, found ${ttNotes.length}`);
		for (const note of ttNotes) {
			const text = normalizeSpace(textOf(note));
			const expected = `AWS ${data.region} · click any row to explore more`;
			if (text !== expected) say(`the timetable note says ${JSON.stringify(text)}; expected ${JSON.stringify(expected)}`);
			claim(note);
		}

		// 3. Machine selector pills (prices & hardware specs in titles)
		const controls = elements(body, (e) => hasClass(e, "controls"))[0];
		if (controls) {
			const pills = elements(controls, (e) => hasClass(e, "pill"));
			const machinePills = pills.filter((p) => machines.some((m) => m.instanceType === normalizeSpace(textOf(p))));
			if (machinePills.length !== machines.length) say(`found ${machinePills.length} machine pills; expected ${machines.length}`);
			machinePills.forEach((pill, i) => {
				const m = machines[i];
				const text = normalizeSpace(textOf(pill));
				const title = pill.attributes.get("title") ?? "";
				if (!m || text !== m.instanceType) say(`machine pill ${i + 1} is ${JSON.stringify(text)}; expected ${JSON.stringify(m?.instanceType ?? "?")}`);
				else {
					const expectedTitle = hostTitle(m, null);
					if (title !== expectedTitle) say(`${m.instanceType} pill title is ${JSON.stringify(title)}; expected ${JSON.stringify(expectedTitle)}`);
					priceCount += 1;
				}
				claim(pill);
				claimedTitles.add(pill);
			});
			// Fixed subsystem pills (e.g. "S3")
			for (const pill of pills) {
				if (SUBSYSTEMS.some((s) => s.pill === normalizeSpace(textOf(pill)))) claim(pill);
			}
		}

		// 4. Timetable table
		const table = elements(body, (e) => e.tag === "table" && hasClass(e, "tt"))[0];
		if (!table) say("the page has no timetable table");
		else {
			const thead = elements(table, (e) => e.tag === "thead")[0];
			const cols = thead ? elements(thead, (e) => e.tag === "th").map((th) => normalizeSpace(textOf(th))) : [];
			const expectedCols = ["Operation", "P50", "P99 (tail)", "Rate", "Unit cost", "Host"];
			if (cols.join("|") !== expectedCols.join("|")) say(`the timetable columns are ${JSON.stringify(cols)}; expected ${JSON.stringify(expectedCols)}`);
			if (thead) {
				for (const th of elements(thead, (e) => e.tag === "th")) {
					claim(th);
					if (hasClass(th, "cost-head")) claimedTitles.add(th);
				}
			}

			for (const sec of elements(table, (e) => e.tag === "tr" && hasClass(e, "section"))) {
				const th = children(sec, "th")[0];
				if (th) {
					const titleSpan = children(th, "span")[0];
					const titleText = titleSpan ? normalizeSpace(textOf(titleSpan)) : "";
					if (SUBSYSTEMS.some((s) => s.title === titleText)) claim(titleSpan!);
					const link = elements(th, (e) => hasClass(e, "section-link"))[0];
					if (link && normalizeSpace(textOf(link)) === "All 7 regions →") claim(link);
				}
			}

			const trs = elements(table, (e) => e.tag === "tr" && hasClass(e, "row"));
			if (trs.length !== data.timetable.length) say(`the timetable has ${trs.length} rows; expected ${data.timetable.length}`);
			const byId = new Map(trs.map((tr) => [tr.attributes.get("id") ?? "", tr]));

			for (const row of data.timetable) {
				const tr = byId.get(`row-${row.key}`);
				if (!tr) {
					say(`the timetable has no row for ${JSON.stringify(row.label)} (#row-${row.key})`);
					continue;
				}
				const whereRow = `row ${JSON.stringify(row.label)}`;
				const rowTh = children(tr, "th")[0];
				if (rowTh) {
					const opBtn = elements(rowTh, (e) => hasClass(e, "op"))[0];
					if (opBtn && normalizeSpace(textOf(opBtn)) === row.label) claim(opBtn);
					const badges = elements(rowTh, (e) => hasClass(e, "badge"));
					badges.forEach((b, bi) => {
						if (normalizeSpace(textOf(b)) === row.badges[bi]) claim(b);
					});
				}

				const tds = children(tr, "td");
				if (tds.length !== 5) {
					say(`${whereRow} has ${tds.length} data cells; expected 5`);
					continue;
				}
				const picked = pickRef(row);
				const cell = picked.cell;
				const host = picked.index >= 0 ? machines[picked.index] : undefined;
				const per = cell?.per ?? row.per;
				const perLabel = row.perCount ? `/ ${row.perCount.of}` : per ? `/ ${per}` : cell?.method === "ops_v1" ? "/ op" : "/ request";

				// P50 cell
				const p50Td = tds[0]!;
				if (cell && cell.p50 !== null) {
					const d = duration(cell.p50, row);
					const span = children(p50Td, "span")[0];
					const expectedText = `${d.short} ${d.unit}`;
					const expectedTitle = `P50 ${exactly(d)} ${perLabel}${cell.method === "runs_v1" ? ` (median across ${formatCount(cell.runs?.count ?? 0).full} runs)` : ""}`;
					if (!span || normalizeSpace(textOf(span)) !== expectedText) say(`${whereRow} P50 shows ${JSON.stringify(normalizeSpace(textOf(p50Td)))}; expected ${JSON.stringify(expectedText)}`);
					if (!span || (span.attributes.get("title") ?? "") !== expectedTitle) say(`${whereRow} P50 title is ${JSON.stringify(span?.attributes.get("title") ?? "")}; expected ${JSON.stringify(expectedTitle)}`);
					figures += 1;
					claim(p50Td);
					if (span) claimedTitles.add(span);
				} else {
					checkDash(p50Td, cell?.absent ?? picked.absent, `${whereRow} P50`);
				}

				// P99 cell
				const p99Td = tds[1]!;
				if (cell && cell.p99 !== null) {
					const d = duration(cell.p99, row);
					const w = tail(cell.p50, cell.p99);
					const span = children(p99Td, "span")[0];
					const expectedText = w ? `${d.short} ${d.unit}${w.text}` : `${d.short} ${d.unit}`;
					const actualText = normalizeSpace(textOf(p99Td)).replace(/\s+(×)/g, "$1");
					const expectedTitle = `P99 ${exactly(d)}${w ? ` · P99/P50 = ${w.ratio.toFixed(2)}` : ""}`;
					if (!span || actualText !== expectedText) say(`${whereRow} P99 shows ${JSON.stringify(actualText)}; expected ${JSON.stringify(expectedText)}`);
					if (!span || (span.attributes.get("title") ?? "") !== expectedTitle) say(`${whereRow} P99 title is ${JSON.stringify(span?.attributes.get("title") ?? "")}; expected ${JSON.stringify(expectedTitle)}`);
					figures += 1;
					claim(p99Td);
					if (span) claimedTitles.add(span);
				} else {
					const expectedWhy = !cell
						? picked.absent
						: cell.method === "runs_v1"
							? "Timed as a loop, so no per-operation tail is recorded"
							: (cell.absent ?? "Too few operations for P99 (needs 100)");
					checkDash(p99Td, expectedWhy, `${whereRow} P99`);
				}

				// Rate cell
				const rateTd = tds[2]!;
				if (cell?.rate != null) {
					const r = rate(cell.rate);
					const span = children(rateTd, "span")[0];
					const expectedText = `${r.short} ${r.unit}`;
					const expectedTitle = `Median throughput: ${exactly(r)}`;
					if (!span || normalizeSpace(textOf(span)) !== expectedText) say(`${whereRow} Rate shows ${JSON.stringify(normalizeSpace(textOf(rateTd)))}; expected ${JSON.stringify(expectedText)}`);
					if (!span || (span.attributes.get("title") ?? "") !== expectedTitle) say(`${whereRow} Rate title is ${JSON.stringify(span?.attributes.get("title") ?? "")}; expected ${JSON.stringify(expectedTitle)}`);
					figures += 1;
					claim(rateTd);
					if (span) claimedTitles.add(span);
				} else if (row.rate) {
					checkDash(rateTd, cell ? "No throughput observed" : picked.absent, `${whereRow} Rate`);
				} else {
					const dash = elements(rateTd, (e) => hasClass(e, "dash"))[0];
					if (dash && textOf(dash).trim() === "—") {
						dashes += 1;
						claim(dash);
					} else {
						say(`${whereRow} Rate has no dash`);
					}
				}

				// Unit cost cell
				const costTd = tds[3]!;
				if (row.cost && cell?.cost != null) {
					const c = costShown(row.cost, cell.cost, cell.core);
					const span = children(costTd, "span")[0];
					const expectedText = `${c.short} ${c.unit}`;
					if (!span || normalizeSpace(textOf(span)) !== expectedText) say(`${whereRow} Unit cost shows ${JSON.stringify(normalizeSpace(textOf(costTd)))}; expected ${JSON.stringify(expectedText)}`);
					if (!span || (span.attributes.get("title") ?? "") !== c.title) say(`${whereRow} Unit cost title is ${JSON.stringify(span?.attributes.get("title") ?? "")}; expected ${JSON.stringify(c.title)}`);
					figures += 1;
					claim(costTd);
					if (span) claimedTitles.add(span);
				} else {
					const expectedWhy = !row.cost ? "No unit cost for this benchmark" : cell ? "Not covered by pricing" : picked.absent;
					checkDash(costTd, expectedWhy, `${whereRow} Unit cost`);
				}
				for (const p of perTbProblems(costTd, cell ? perTbSaid(row.benchmark, cell.service ?? null, row.cost, cell.cost, cell.fee) : null, `${whereRow} Unit cost`, claimedTitles)) say(p);
				if (cell && perTbSaid(row.benchmark, cell.service ?? null, row.cost, cell.cost, cell.fee)) figures += 1;

				// Host cell
				const hostTd = tds[4]!;
				if (host && cell) {
					const span = children(hostTd, "span")[0];
					const expectedTitle = hostTitle(host, cell.az);
					if (!span || normalizeSpace(textOf(span)) !== host.instanceType) say(`${whereRow} Host shows ${JSON.stringify(normalizeSpace(textOf(hostTd)))}; expected ${JSON.stringify(host.instanceType)}`);
					if (!span || (span.attributes.get("title") ?? "") !== expectedTitle) say(`${whereRow} Host title is ${JSON.stringify(span?.attributes.get("title") ?? "")}; expected ${JSON.stringify(expectedTitle)}`);
					claim(hostTd);
					if (span) claimedTitles.add(span);
				} else if (host) {
					const span = children(hostTd, "span")[0];
					if (!span || normalizeSpace(textOf(span)) !== host.instanceType) say(`${whereRow} Host shows ${JSON.stringify(normalizeSpace(textOf(hostTd)))}; expected ${JSON.stringify(host.instanceType)}`);
					claim(hostTd);
				} else {
					checkDash(hostTd, picked.absent, `${whereRow} Host`);
				}
			}
		}
	}

	// ---------------------------------------------------------------- /regions page
	if (regions) {
		const { regions: regionList, matrices, machine } = data.regions;
		const note = elements(body, (e) => hasClass(e, "note"))[0];
		if (!note || normalizeSpace(textOf(note)) !== `From a ${machine} in each Region · AWS`) {
			say(`/regions note is ${JSON.stringify(note ? normalizeSpace(textOf(note)) : "")}; expected ${JSON.stringify(`From a ${machine} in each Region · AWS`)}`);
		} else {
			claim(note);
		}
		// Control pills (the measures, "16", "64", the percentiles) and caption
		for (const pill of elements(body, (e) => hasClass(e, "pill"))) {
			const t = normalizeSpace(textOf(pill));
			if (CONTROL_WORDS.includes(t)) claim(pill);
		}
		const matrix = matrices.find((m) => m.key === "s3-throughput-16")!;
		const what = elements(body, (e) => hasClass(e, "rg-what"))[0];
		const expectedWhat = caption("throughput", matrix.row, "p50");
		if (!what || normalizeSpace(textOf(what)) !== expectedWhat) say(`/regions caption is ${JSON.stringify(what ? normalizeSpace(textOf(what)) : "")}; expected ${JSON.stringify(expectedWhat)}`);
		else claim(what);
		// Still collecting: present only while the default matrix is mostly dashes, and its words the page's own.
		const notice = elements(body, (e) => hasClass(e, "rg-collecting"))[0];
		const expectedNotice = collecting("throughput", matrix.cells, "p50", data.windows.default, data.windows.available, data.regions.cadence?.[matrix.key]);
		const noticeText = notice ? normalizeSpace(textOf(notice)) : null;
		if (noticeText !== expectedNotice) say(`/regions says ${JSON.stringify(noticeText)} beside the caption; expected ${JSON.stringify(expectedNotice)}`);
		else if (notice) claim(notice);

		const table = elements(body, (e) => e.tag === "table" && hasClass(e, "mx"))[0];
		if (!table) say("/regions has no matrix table");
		else {
			// Region labels in column and row headers
			for (const th of elements(table, (e) => e.tag === "th")) {
				const t = normalizeSpace(textOf(th));
				if (AWS_REGIONS.includes(t as (typeof AWS_REGIONS)[number])) claim(th);
				const thTitle = th.attributes.get("title") ?? "";
				if (AWS_REGIONS.includes(thTitle as (typeof AWS_REGIONS)[number])) claimedTitles.add(th);
				for (const s of children(th, "span")) {
					const st = normalizeSpace(textOf(s));
					if (AWS_REGIONS.includes(st as (typeof AWS_REGIONS)[number]) || SHORT_REGIONS.has(st)) claim(s);
				}
			}
			const tbody = elements(table, (e) => e.tag === "tbody")[0];
			const trs = tbody ? children(tbody, "tr") : [];
			if (trs.length !== regionList.length) say(`/regions matrix has ${trs.length} rows; expected ${regionList.length}`);
			trs.forEach((tr, fi) => {
				const from = regionList[fi]!;
				const tds = children(tr, "td");
				if (tds.length !== regionList.length) say(`/regions row ${from} has ${tds.length} cells; expected ${regionList.length}`);
				tds.forEach((td, ti) => {
					const to = regionList[ti]!;
					const btn = elements(td, (e) => hasClass(e, "mx-cell"))[0];
					const rawCell = matrix.cells[fi]?.[ti];
					const cell = isCell(rawCell) ? rawCell : null;
					const title = btn?.attributes.get("title") ?? "";
					if (cell && cell.rate != null) {
						const r = rate(cell.rate);
						const expectedText = `${r.short} ${r.unit}`;
						const expectedTitle = `${from} → ${to}: ${exactly(r)}`;
						if (!btn || normalizeSpace(textOf(btn)) !== expectedText) say(`/regions ${from} → ${to} shows ${JSON.stringify(btn ? normalizeSpace(textOf(btn)) : "")}; expected ${JSON.stringify(expectedText)}`);
						if (!btn || title !== expectedTitle) say(`/regions ${from} → ${to} title is ${JSON.stringify(title)}; expected ${JSON.stringify(expectedTitle)}`);
						figures += 1;
						if (btn) {
							claim(btn);
							claimedTitles.add(btn);
						}
					} else {
						const expectedTitle = cellTitle("throughput", matrix.row, from, to, cell, "p50", rawCell && !isCell(rawCell) ? rawCell.absent : undefined);
						if (!btn || normalizeSpace(textOf(btn)) !== "—") say(`/regions ${from} → ${to} shows ${JSON.stringify(btn ? normalizeSpace(textOf(btn)) : "")}; expected "—"`);
						if (!btn || title !== expectedTitle) say(`/regions ${from} → ${to} title is ${JSON.stringify(title)}; expected ${JSON.stringify(expectedTitle)}`);
						dashes += 1;
						if (btn) {
							claim(btn);
							claimedTitles.add(btn);
						}
					}
				});
			});
		}
	}

	// ---------------------------------------------------------------- /regions: same AZ vs cross AZ
	if (regions) {
		const card = data.regions.az;
		const section = elements(body, (e) => e.tag === "section" && hasClass(e, "az"))[0];
		if (!section) say("/regions has no Same AZ vs cross AZ card");
		else {
			const note = elements(section, (e) => hasClass(e, "note"))[0];
			const expectedNote = azNote(card);
			if (!note || normalizeSpace(textOf(note)) !== expectedNote) say(`/regions card note is ${JSON.stringify(note ? normalizeSpace(textOf(note)) : "")}; expected ${JSON.stringify(expectedNote)}`);
			else claim(note);
			const table = elements(section, (e) => e.tag === "table" && hasClass(e, "az-table"))[0];
			// The two columns are told apart by their headers alone: both must be there, in this order.
			const thead = table ? elements(table, (e) => e.tag === "thead")[0] : undefined;
			const heads = (thead ? elements(thead, (e) => e.tag === "th") : []).map((th) => normalizeSpace(textOf(th)));
			if (JSON.stringify(heads) !== JSON.stringify(["Same AZ", "Cross AZ"])) say(`/regions card columns are ${JSON.stringify(heads)}; expected ["Same AZ","Cross AZ"]`);
			const tbody = table ? elements(table, (e) => e.tag === "tbody")[0] : undefined;
			const trs = tbody ? children(tbody, "tr") : [];
			const rows = azRows(card);
			if (trs.length !== rows.length) say(`/regions card has ${trs.length} rows; expected ${rows.length}`);
			rows.forEach((row, ri) => {
				const tr = trs[ri];
				if (!tr) return;
				const where = `/regions card row ${JSON.stringify(row.label)}`;
				const th = children(tr, "th")[0];
				const link = th ? elements(th, (e) => e.tag === "a")[0] : undefined;
				if (!th || normalizeSpace(textOf(th)) !== row.label) say(`${where} is labelled ${JSON.stringify(th ? normalizeSpace(textOf(th)) : "")}`);
				else if ((link?.attributes.get("href") ?? null) !== row.href) say(`${where} links to ${JSON.stringify(link?.attributes.get("href") ?? null)}; expected ${JSON.stringify(row.href)}`);
				else claim(th);
				const tds = children(tr, "td");
				(["same", "cross"] as const).forEach((at, ci) => {
					const td = tds[ci];
					const want = row.by[at];
					const span = td ? children(td, "span")[0] : undefined;
					const text = span ? normalizeSpace(textOf(span)) : "";
					const title = span?.attributes.get("title") ?? "";
					if ("text" in want) {
						if (text !== want.text || title !== want.title) say(`${where}, ${at} AZ shows ${JSON.stringify(text)} titled ${JSON.stringify(title)}; expected ${JSON.stringify(want.text)} titled ${JSON.stringify(want.title)}`);
						else if (want.text.startsWith("$")) priceCount += 1;
						else figures += 1;
					} else {
						if (text !== "—" || title !== want.dash) say(`${where}, ${at} AZ shows ${JSON.stringify(text)} titled ${JSON.stringify(title)}; expected "—" titled ${JSON.stringify(want.dash)}`);
						else dashes += 1;
					}
					if (span) {
						claim(span);
						claimedTitles.add(span);
					}
				});
			});
		}
	}

	// Anything else with a digit is a figure this check does not know.
	const accounted = (node: Node): boolean => {
		for (let at: Node | null = node; at; at = at.parent) if (claimed.has(at)) return true;
		return false;
	};
	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
			continue;
		}
		if (/\d/.test(node.text) && !accounted(node)) say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(node.text.trim())}`);
	}

	return { problems, figures, prices: priceCount, rounds: roundCount, dashes };
}

/**
 * What is wrong with the per-TB line (.per-tb) of a Unit cost cell EL: where WANT is one
 * (../src/home/format's perTbSaid), its words and title as it says them; where WANT is null, no
 * such line at all. The line's title is claimed in CLAIMED, so its digits are known.
 */
export function perTbProblems(el: Element, want: PerTb | null, where: string, claimed: Set<Element>): string[] {
	const line = elements(el, (e) => hasClass(e, "per-tb"))[0];
	if (line) claimed.add(line);
	if (!want) return line ? [`${where} shows a cost per TB, ${JSON.stringify(normalizeSpace(textOf(line)))}; expected none`] : [];
	const text = `${want.short} ${want.unit}`;
	if (!line) return [`${where} has no cost per TB; expected ${JSON.stringify(text)}`];
	const problems: string[] = [];
	if (normalizeSpace(textOf(line)) !== text) problems.push(`${where} cost per TB shows ${JSON.stringify(normalizeSpace(textOf(line)))}; expected ${JSON.stringify(text)}`);
	if ((line.attributes.get("title") ?? "") !== want.title) problems.push(`${where} cost per TB title is ${JSON.stringify(line.attributes.get("title") ?? "")}; expected ${JSON.stringify(want.title)}`);
	return problems;
}

// ---------------------------------------------------------------- every table: its heads sort, and a P50 and a P99 come with their ratio

/** A column head's words: a sortable head's label's (its arrow, aria-hidden, says only the direction), else its own. */
const headLabel = (th: Element) => normalizeSpace(textOf(elements(th, (e) => hasClass(e, "sorter-label"))[0] ?? th));

/** The tables whose heads do not sort, each for its reason: the home timetable (each row opens a drawer, and its rows are the timetable's order), the inter-Region matrix (a grid: its rows and columns are the same Regions), and the Same-AZ vs cross-AZ card (each row a different quantity, in its own unit, so no column orders them). */
export const UNSORTED_TABLES = ["tt", "mx", "az-table"] as const;
/** Heads that do not sort, in a table whose others do: a checkbox's or a colour swatch's column. */
export const UNSORTED_HEADS = ["Compare", "Colour"] as const;

/**
 * The problems of every table on PAGE (its HTML): each column head of a sortable table (all but
 * UNSORTED_TABLES) a button that sorts by its column (data-sort), with its arrow (↑ or ↓,
 * aria-hidden) always there, but UNSORTED_HEADS; at most one head saying the table is sorted by it
 * (aria-sort), and that only on the machine directory, which loads cheapest first: every other table
 * loads in its own order. And wherever a table shows both a P50 and a P99, in its heads or its rows'
 * names, it shows their ratio too: a P99/P50 column (or row), or the tail's badge in the P99 cell
 * (the heads say "P99 (tail)", and the page's own check holds each badge to the tree).
 */
export function tableProblems(html: string, page: string): string[] {
	const problems: string[] = [];
	const body = elements(parseHtml(html), (e) => e.tag === "body")[0];
	if (!body) return problems;
	const docs = page.startsWith("docs/");
	elements(body, (e) => e.tag === "table").forEach((table, n) => {
		const where = `${page}: table ${n + 1} (${table.attributes.get("class") ?? "no class"})`;
		const heads = elements(table, (e) => e.tag === "th" && e.attributes.get("scope") === "col");
		const labels = heads.map(headLabel);
		const rows = elements(table, (e) => e.tag === "tbody").flatMap((b) => children(b, "tr")).length;
		// A documentation table of a kind that does not sort (src/docs/tables.ts): no head of it may offer to.
		const plainDocs = docs ? docsTableUnsorted(labels, rows) : null;
		if (plainDocs !== null) {
			for (const [i, th] of heads.entries()) if (children(th, "button").length > 0 || th.attributes.has("data-sort") || th.attributes.has("aria-sort")) problems.push(`${where}: its ${JSON.stringify(labels[i])} head sorts, though the table is ${plainDocs}`);
			return;
		}
		if (!UNSORTED_TABLES.some((c) => hasClass(table, c)) && (heads.length > 1 || docs)) {
			for (const [i, th] of heads.entries()) {
				const button = children(th, "button").find((b) => hasClass(b, "sorter"));
				const arrow = button ? elements(button, (e) => hasClass(e, "sorter-arrow"))[0] : undefined;
				if ((UNSORTED_HEADS as readonly string[]).includes(labels[i]!)) {
					if (button || th.attributes.has("aria-sort")) problems.push(`${where}: its ${labels[i]} head sorts, though nothing in its column can be ordered`);
					continue;
				}
				if (!button || !th.attributes.get("data-sort")) problems.push(`${where}: its ${JSON.stringify(labels[i])} head is not a button that sorts by its column`);
				else if (!arrow || arrow.attributes.get("aria-hidden") !== "true" || !["↑", "↓"].includes(normalizeSpace(textOf(arrow)))) problems.push(`${where}: its ${JSON.stringify(labels[i])} head has no arrow (↑ or ↓, aria-hidden) to keep its room`);
			}
			const sorted = heads.filter((th) => th.attributes.has("aria-sort"));
			if (sorted.length > (hasClass(table, "mctbl") ? 1 : 0)) problems.push(`${where}: it loads saying it is sorted by ${sorted.map((th) => `${headLabel(th)} (${th.attributes.get("aria-sort")})`).join(", ")}; it loads in its own order`);
		}
		if (docs) return;
		const has = (words: readonly string[], want: string) => words.includes(want);
		if (has(labels, "P50") && (has(labels, "P99") || has(labels, "P99 (tail)")) && !has(labels, "P99/P50") && !has(labels, "P99 (tail)")) problems.push(`${where}: it shows P50 and P99 without P99/P50`);
		const names = elements(table, (e) => e.tag === "th" && e.attributes.get("scope") === "row").map((th) => normalizeSpace(textOf(th)));
		for (const name of names) {
			if (!name.endsWith(" P50")) continue;
			const stem = name.slice(0, -" P50".length);
			if (has(names, `${stem} P99`) && !has(names, `${stem} P99/P50`)) problems.push(`${where}: it shows ${stem} P50 and P99 without ${stem} P99/P50`);
		}
	});
	return problems;
}

/** Every documentation page the build wrote under DIR (an index.html at any depth under docs/), each as its path under DIR. */
export function docsPageFiles(dir: string): string[] {
	const out: string[] = [];
	const walk = (rel: string) => {
		const abs = join(dir, rel);
		if (!existsSync(abs)) return;
		for (const name of readdirSync(abs).sort()) {
			const child = `${rel}/${name}`;
			if (statSync(join(dir, child)).isDirectory()) walk(child);
			else if (name === "index.html") out.push(child);
		}
	};
	walk("docs");
	return out;
}

// ---------------------------------------------------------------- an operation page (/op/<benchmark>)

/** The words of an operation page's chrome that hold a digit: its headings and notes. */
const OP_FIXED = new Set([
	"P50",
	"P99",
	"P99/P50",
	"Tail: P50 → P99.9",
	"Saturation: throughput against P99",
	SATURATION_HEADING,
	"each phase's own P50, one scale",
	"newest counted Runs, each Run's P50",
	...PERCENTILES,
	...SPREAD,
]);

/** An axis label: a round number and its unit, drawing only (where a tick falls), never a figure of the data. */
const TICK = /^\d+(\.\d+)?( (ns|µs|ms|s|B\/s|kB\/s|MB\/s|GB\/s|TB\/s|IOPS)|[kM]( IOPS)?)$/;

/**
 * Checks the figures of BENCHMARK's operation page (op/<benchmark>/index.html) against TREE, as the
 * build renders it: the table's rows are the Series the page opens on (its default filter), each
 * with every figure (P50, P99, rate, unit cost, Runs) and title as the tree gives it; the rows
 * checked on load, their labels, the charts' titles (every percentile, rate and phase a mark
 * stands for), the code and configuration of the row checked last, and what the README says.
 * Anything else holding a digit fails, as on the other pages.
 */
const squash = (text: string) => text.replace(/\s+/g, "");

const TICK_UNITS: Record<string, number> = { ns: 1, "µs": 1e3, ms: 1e6, s: 1e9 };

/**
 * What is wrong with the tail chart's time axis (src/op/charts.tsx's TailPercentileCurve) inside
 * EL, for ROWS (OPOF a row's own benchmark, in a showdown): its ticks are the ones src/op/axes.ts's
 * tailPlot draws, and, held to the tree's figures without it, each falls within the padded range of
 * the times the table says, per what it says them per. A benchmark whose repetition holds many
 * parts (mutex: 10,000 critical sections) is plotted per part, as its cells say it: a tick at the
 * repetition's time (175 µs, where the table says 17.5 ns) is refused.
 */
export function tailTickProblems(el: Element | undefined, op: OpData, rows: readonly OpRow[], where: string, opOf?: (row: OpRow) => OpData): string[] {
	const panel = el ? elements(el, (e) => e.tag === "section" && e.attributes.get("aria-label") === "Tail")[0] : undefined;
	if (!panel) return [];
	const shown = elements(panel, (e) => hasClass(e, "tick") && !!e.parent && hasClass(e.parent, "op-yaxis")).map((e) => normalizeSpace(textOf(e)));
	const plot = tailPlot(op, rows, opOf);
	const want = plot.axis ? plot.axis.ticks.map(tickDuration) : [];
	const problems: string[] = [];
	if (shown.join(" | ") !== want.join(" | ")) problems.push(`${where}'s tail chart's axis says ${JSON.stringify(shown)}; expected ${JSON.stringify(want)}`);
	// Independently of tailPlot: the times the table says, per operation or per part of a repetition.
	const spread = rows.every((row) => !row.q);
	const times = rows.flatMap((row) => {
		const per = (opOf?.(row) ?? op).perCount?.count ?? 1;
		const values = spread ? (row.runs?.slice(0, 3) ?? []) : (row.q ?? []);
		return values.flatMap((v) => (typeof v === "number" && v > 0 ? [v / per] : []));
	});
	if (times.length === 0) return problems;
	const lo = Math.min(...times);
	const hi = Math.max(...times);
	const pad = 10 ** Math.max(Math.log10(hi / lo) * 0.08, 0.05) * 1.01;
	for (const t of shown) {
		const m = /^(\d+(?:\.\d+)?) (ns|µs|ms|s)$/.exec(t);
		const ns = m ? Number(m[1]) * TICK_UNITS[m[2]!]! : NaN;
		if (!(ns >= lo / pad && ns <= hi * pad)) problems.push(`${where}'s tail chart has a tick at ${JSON.stringify(t)}, outside the times its table says (${tickDuration(lo)} to ${tickDuration(hi)}${spread && op.perCount ? ` per ${op.perCount.of}` : ""})`);
	}
	return problems;
}

/**
 * What is wrong with the race charts (src/race) inside EL, against RACE, the race the build draws
 * there (null: none): one chart, one ball per lane, each lane named by its label and titled with
 * every digit of its figure, every ball standing on the freeze-frame (the built page shows the race
 * still), and no crossing counted (the counters are the browser's alone); and the race paused, its
 * frames not running, under a Playback switch of Play and Pause with Pause pressed.
 */
export function raceProblems(el: Element | undefined, race: Race | null, where: string): string[] {
	const charts = el ? elements(el, (e) => hasClass(e, "rc")) : [];
	if (!race) return charts.length ? [`${where} draws a race, but its figures make none`] : [];
	if (charts.length !== 1) return [`${where} draws ${charts.length} races; its figures make one`];
	const chart = charts[0]!;
	const out: string[] = [];
	const state = chart.attributes.get("data-state");
	if (state !== "paused") out.push(`${where}'s race is built ${JSON.stringify(state ?? "")}; it starts paused`);
	const running = chart.attributes.get("data-running");
	if (running !== "false") out.push(`${where}'s race is built with data-running ${JSON.stringify(running ?? "")}; its frames run only once Play is pressed`);
	const playback = elements(chart, (e) => hasClass(e, "seg") && e.attributes.get("aria-label") === "Playback");
	if (playback.length !== 1) out.push(`${where}'s race has ${playback.length} Playback switches; it has one`);
	else {
		const buttons = elements(playback[0]!, (e) => e.tag === "button").map((b) => `${normalizeSpace(textOf(b))}=${b.attributes.get("aria-pressed") ?? ""}`);
		if (buttons.join(" ") !== "Play=false Pause=true") out.push(`${where}'s race's Playback switch is built ${JSON.stringify(buttons.join(" "))}; expected Play not pressed and Pause pressed`);
	}
	const lanes = elements(chart, (e) => hasClass(e, "rc-lane"));
	const periods = raceTiming(race, "main", false).periods;
	const fastest = Math.min(...periods);
	if (lanes.length !== race.lanes.length) out.push(`${where}'s race has ${lanes.length} lanes; its figures make ${race.lanes.length}`);
	race.lanes.forEach((lane, i) => {
		const g = lanes[i];
		if (!g) return;
		const title = elements(g, (e) => e.tag === "title")[0];
		const name = elements(g, (e) => hasClass(e, "rc-name"))[0];
		const fig = elements(g, (e) => hasClass(e, "rc-fig"))[0];
		if (!title || normalizeSpace(textOf(title)) !== lane.main.title) out.push(`${where}'s race lane ${i + 1} is titled ${JSON.stringify(title ? textOf(title) : "")}; expected ${JSON.stringify(lane.main.title)}`);
		if (!name || textOf(name) !== lane.label) out.push(`${where}'s race lane ${i + 1} is named ${JSON.stringify(name ? textOf(name) : "")}; expected ${JSON.stringify(lane.label)}, whole`);
		if (!fig || normalizeSpace(textOf(fig)) !== lane.main.text) out.push(`${where}'s race lane ${i + 1} says ${JSON.stringify(fig ? textOf(fig) : "")}; expected ${JSON.stringify(lane.main.text)}`);
		const ball = elements(g, (e) => hasClass(e, "rc-ball"));
		const track = elements(g, (e) => hasClass(e, "rc-track"))[0];
		if (ball.length !== 1 || !track) out.push(`${where}'s race lane ${i + 1} has no ball on a track`);
		else {
			// Where the ball stands, as a share of its track: the freeze-frame's, the fastest lane at wall B.
			const x = Number(/translate\(([-\d.]+)/.exec(ball[0]!.attributes.get("transform") ?? "")?.[1]);
			const [x0, x1] = [Number(track.attributes.get("x1")), Number(track.attributes.get("x2"))];
			const share = (x - x0 - BALL_R) / (x1 - x0 - 2 * BALL_R);
			const want = staticPosition(periods[i]!, fastest);
			if (!(Math.abs(share - want) < 0.005)) out.push(`${where}'s race lane ${i + 1} stands ${share.toFixed(3)} of the way across its track in the built page; the freeze-frame puts it at ${want.toFixed(3)}`);
		}
		const n = elements(g, (e) => hasClass(e, "rc-n"))[0];
		if (n && normalizeSpace(textOf(n)) !== "") out.push(`${where}'s race lane ${i + 1} counts ${JSON.stringify(textOf(n))} crossings in the built page; its counter is the browser's`);
	});
	return out;
}

export function checkOpFigures(html: string, tree: Tree, benchmark: string, repository: string): FiguresResult {
	const page = `op/${benchmark}/index.html`;
	const problems: string[] = [];
	({ html, tree } = inWindow(html, tree, page, problems, { switch: true }));
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0 };
	const data = siteData(tree);
	const op = opData(benchmark, data.series, data.region, data.machines.map((m) => m.instanceType));
	const byId = new Map(op.rows.map((row) => [row.id, row]));
	const machineOf = (type: string | null) => data.machines.find((m) => m.instanceType === type);
	const filter = op.defaults;
	const shown = op.rows.filter((row) => op.dims.every((dim) => filter[dim.key] === "*" || dimValue(op, row, dim.key) === filter[dim.key]));
	const checkedRows = op.checked.map((id) => byId.get(id)!);
	const keys = differing(op, checkedRows);
	const label = (row: OpRow) => seriesLabel(op, row, keys);
	const primary = checkedRows.at(-1) ?? shown[0];

	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);
	const titles = new Set<string>(["Each phase's own P50 median"]);
	const texts = new Set<string>(OP_FIXED);
	let figures = 0;
	let dashes = 0;
	let prices = 0;

	// Every title a mark of the charts the build draws may carry, and every label.
	for (const m of data.machines) for (const row of op.rows) if (row.type === m.instanceType) titles.add(opHostTitle(m, row.az));
	for (const row of checkedRows) {
		texts.add(label(row));
		for (const [i, ns] of (row.q ?? []).entries()) if (ns !== null) titles.add(tailTitle(op, label(row), PERCENTILES[i]!, ns));
		for (const [i, ns] of (row.runs?.slice(0, 3) ?? []).entries()) if (typeof ns === "number") titles.add(spreadTitle(op, label(row), SPREAD[i]!, ns, row));
		for (const [phase, ns] of Object.entries(row.phases ?? {})) titles.add(phaseTitle(label(row), phase, ns));
	}
	texts.add(spreadSubtitle(op, checkedRows));
	for (const row of checkedRows) texts.add(historySubtitle(op, row.method, checkedRows));
	// The race of the checked rows, coloured as the page colours them (src/op/Page.tsx).
	const race = opRace(op, checkedRows, label, (row) => colorOf(Math.max(0, op.checked.indexOf(row.id))));
	if (race) for (const t of raceTexts(race)) texts.add(t);
	problems.push(...raceProblems(body, race, page));
	problems.push(...tailTickProblems(body, op, checkedRows, page));
	if (op.kind === "sweep") {
		const { curves, total } = sweepCurves(op, shown, op.checked);
		if (total > curves.length) texts.add(omittedNote(curves.length, total));
		const missing = noP99Note(op, shown, filter);
		if (missing) texts.add(missing);
		const model = buildSaturationModel(op, shown, filter, op.checked);
		for (const t of saturationKnownTexts(model, op)) texts.add(t);
		for (const t of saturationKnownTitles(model, op)) titles.add(t);
	}
	for (const row of shown) {
		titles.add(sweepTitle(op, row, filter));
		texts.add(groupName(op, row, filter));
		texts.add(leadLabel(op, row));
	}
	for (const dim of op.dims) for (const v of dim.values) texts.add(valueLabel(dim.key, v));

	// The header: the name, and how many Series on how many machine types.
	const types = new Set(op.rows.map((row) => row.type).filter(Boolean)).size;
	const sub = elements(body, (e) => hasClass(e, "op-sub"))[0];
	const expectedSub = `${benchmark} · compared ${{ machine: "across machine types", sweep: "along a sweep", service: "across Services" }[op.kind]} · ${formatCount(op.rows.length).full} Series on ${formatCount(types).full} machine types · AWS ${data.region}`;
	if (!sub || normalizeSpace(textOf(sub)) !== expectedSub) say(`the heading's line says ${JSON.stringify(sub ? normalizeSpace(textOf(sub)) : "")}; expected ${JSON.stringify(expectedSub)}`);
	else claim(sub);
	for (const e of elements(body, (e) => e.tag === "h1" || (e.tag === "a" && !!e.parent && hasClass(e.parent, "op-top")))) {
		const t = normalizeSpace(textOf(e));
		if (t === op.title || t === `How ${benchmark} works`) claim(e);
	}

	// The table: the Series the default filter shows, each row's figures as the tree gives them.
	const table = elements(body, (e) => e.tag === "table" && hasClass(e, "optbl"))[0];
	if (!table) say("the page has no table of Series");
	else {
		const trs = elements(table, (e) => e.tag === "tr" && e.attributes.has("data-id"));
		const ids = trs.map((tr) => tr.attributes.get("data-id")!);
		const want = shown.map((row) => row.id);
		if ([...ids].sort().join() !== [...want].sort().join()) say(`the table shows Series ${ids.join(", ")}; the default filter shows ${want.join(", ")}`);
		const hasRate = op.rows.some((row) => row.rate !== null);
		for (const tr of trs) {
			const row = byId.get(tr.attributes.get("data-id")!);
			if (!row) {
				say(`the table has a row for Series ${tr.attributes.get("data-id")}, which the tree's ${benchmark} does not have`);
				continue;
			}
			const where = `row ${row.id}`;
			const cells = rowCells(op, row);
			// The unit cost independently of the page's helpers: the tree's own row (per physical core where economics v1 gives one, else the whole box's).
			const treeRow = tree.seriesList.series.find((s) => s.id === row.id);
			if (op.cost && treeRow) for (const p of costProblems(treeRow, op.cost, row, where)) say(p);
			// P99/P50 independently of the page's helpers: the timetable's ratio of the row's own P50 and P99.
			const t = tail(row.q?.[0] ?? null, row.q?.[3] ?? null);
			if (isFig(cells.tail) !== !!t || (t && isFig(cells.tail) && (cells.tail.short !== t.text || cells.tail.title !== `P99/P50 = ${t.ratio.toFixed(2)}`))) say(`${where}'s P99/P50 is ${JSON.stringify(cells.tail)}; its P50 and P99 give ${JSON.stringify(t)}`);
			const expected = [cells.p50, cells.p99, cells.tail, ...(hasRate ? [cells.rate] : []), ...(op.cost ? [cells.cost] : [])];
			const nums = children(tr, "td").filter((td) => hasClass(td, "num"));
			if (nums.length !== expected.length + 1) {
				say(`${where} has ${nums.length} figure cells; expected ${expected.length + 1}`);
				continue;
			}
			expected.forEach((cell, i) => {
				const td = nums[i]!;
				const span = children(td, "span")[0];
				const title = span?.attributes.get("title") ?? "";
				if (isFig(cell)) {
					const text = normalizeSpace(`${cell.short} ${cell.unit}`);
					if (!span || normalizeSpace(textOf(span)) !== text || title !== cell.title) say(`${where} cell ${i + 1} shows ${JSON.stringify(normalizeSpace(textOf(td)))} (${JSON.stringify(title)}); expected ${JSON.stringify(text)} (${JSON.stringify(cell.title)})`);
					else figures += 1;
				} else {
					const why = `No figure: ${cell.why}.`;
					if (!span || !hasClass(span, "dash") || title !== why) say(`${where} cell ${i + 1} has ${JSON.stringify(title)}; expected the dash ${JSON.stringify(why)}`);
					else dashes += 1;
				}
				if (span) claimedTitles.add(span);
				if (cell === cells.cost) {
					for (const p of perTbProblems(td, cells.perTb, `${where} Unit cost`, claimedTitles)) say(p);
					if (cells.perTb) figures += 1;
				}
			});
			const runs = nums[expected.length]!;
			const runsSpan = children(runs, "span")[0];
			const runsText = normalizeSpace(`${cells.runs.short} ${cells.runs.unit}`);
			if (!runsSpan || normalizeSpace(textOf(runsSpan)) !== runsText || runsSpan.attributes.get("title") !== cells.runs.title) say(`${where} Runs shows ${JSON.stringify(normalizeSpace(textOf(runs)))}; expected ${JSON.stringify(runsText)}`);
			else figures += 1;
			if (runsSpan) claimedTitles.add(runsSpan);
			// Its name, its machine and its badges.
			const badges = rowBadges(op, row, badgeDims(op, filter));
			const shownBadges = elements(tr, (e) => hasClass(e, "badge")).map((b) => normalizeSpace(textOf(b)));
			if (shownBadges.join(" | ") !== badges.join(" | ")) say(`${where} has badges ${JSON.stringify(shownBadges)}; expected ${JSON.stringify(badges)}`);
			const lead = elements(tr, (e) => hasClass(e, "lead"))[0];
			const leadWant = op.kind === "machine" ? (row.type ?? "—") : leadLabel(op, row);
			if (!lead || normalizeSpace(textOf(lead)) !== leadWant) say(`${where} is named ${JSON.stringify(lead ? normalizeSpace(textOf(lead)) : "")}; expected ${JSON.stringify(leadWant)}`);
			const m = machineOf(row.type);
			for (const span of elements(tr, (e) => e.tag === "span" && e.attributes.has("title") && normalizeSpace(textOf(e)) === row.type)) {
				if (m && span.attributes.get("title") === opHostTitle(m, row.az)) {
					claimedTitles.add(span);
					prices += 1;
				}
			}
			const check = elements(tr, (e) => e.tag === "input")[0];
			if (check && (check.attributes.has("checked") !== op.checked.includes(row.id))) say(`${where} is ${check.attributes.has("checked") ? "" : "not "}checked; the page opens with ${op.checked.join(", ")} checked`);
			claim(tr);
		}
	}

	// What the README says, as the build takes it.
	const about = elements(body, (e) => hasClass(e, "op-about"))[0];
	if (about) {
		const a = aboutOf(readmeOf(repository, benchmark));
		const say_ = (parts: AboutSegment[]) => normalizeSpace(parts.map((p) => (typeof p === "string" ? p : p.code)).join(""));
		// Compared without spaces: the page's headings and items are elements, not words with spaces between.
		const want = squash(`What this measures ${say_(a.measures)} What it does not measure ${a.not.map(say_).join(" ")}`);
		if (!squash(textOf(about)).startsWith(want)) say(`what the page says the benchmark measures is not its README's: ${JSON.stringify(normalizeSpace(textOf(about)).slice(0, 200))}`);
		else claim(about);
	}

	// Code & config: the row checked last, its excerpt and what its Series fixed.
	const pv = elements(body, (e) => hasClass(e, "op-pv"))[0];
	if (pv && primary) {
		const forRow = elements(pv, (e) => hasClass(e, "op-for"))[0];
		if (!forRow || normalizeSpace(textOf(forRow)) !== seriesLabel(op, primary)) say(`Code & config is for ${JSON.stringify(forRow ? textOf(forRow) : "")}; expected ${JSON.stringify(seriesLabel(op, primary))}`);
		else claim(forRow);
		const id = excerptId(benchmark, paramsOf(op, primary), isArm(primary.type ?? ""));
		const excerpt = id ? EXCERPTS[id] : undefined;
		const code = elements(pv, (e) => hasClass(e, "pv-code"))[0];
		if (excerpt && (!code || code.attributes.get("href") !== githubUrl(excerpt))) say(`Code & config does not show the excerpt ${id} (${githubUrl(excerpt)})`);
		else if (code) {
			const numbers = elements(code, (e) => hasClass(e, "pv-no")).map((e) => normalizeSpace(textOf(e))).filter(Boolean);
			const lines = excerpt!.lines.flatMap((l) => ("gap" in l ? [] : [String(l.line)]));
			if (numbers.join(",") !== lines.join(",")) say(`the excerpt's line numbers are not ${id}'s`);
			else claim(code);
		}
		const items = elements(pv, (e) => e.tag === "li" && !!e.parent && hasClass(e.parent.parent ?? e, "pv-env"));
		const config = configLines(op, primary).map(([k, v]) => squash(k + v));
		const listed = items.map((li) => squash(textOf(li)));
		if (listed.join(" | ") !== config.join(" | ")) say(`Configuration lists ${JSON.stringify(listed)}; expected ${JSON.stringify(config)}`);
		else items.forEach(claim);
		const build = elements(pv, (e) => hasClass(e, "op-build"))[0];
		if (build && normalizeSpace(textOf(build)) === `Show the ${primary.build} build behind the newest Run: compiler, flags, SHA-256`) claim(build);
	}

	// Anything else with a digit: a label, a chart's mark, or a figure this check does not know.
	const accounted = (node: Node): boolean => {
		for (let at: Node | null = node; at; at = at.parent) if (claimed.has(at)) return true;
		return false;
	};
	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node) && !titles.has(title)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
			continue;
		}
		const t = normalizeSpace(node.text);
		if (!/\d/.test(t) || accounted(node)) continue;
		if (texts.has(t) || (hasClass(node.parent, "tick") && TICK.test(t))) continue;
		say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(t)}`);
	}
	return { problems, figures, prices, rounds: 0, dashes };
}

// ---------------------------------------------------------------- the showdowns (/compare, /compare/<slug>)

/**
 * Checks the figures of the showdowns' index (SLUG null, compare/index.html) or of one showdown
 * (compare/<slug>/index.html) against TREE: every figure and dash a table or a card shows is the
 * one src/data/compare.ts chooses, said as src/compare/said.ts says it; anything else holding a
 * digit must be one of the page's known words (its labels, badges, notes, its charts' titles), as
 * on the other pages.
 */
export function checkCompareFigures(html: string, tree: Tree, slug: string | null, repository: string): FiguresResult {
	const page = slug ? `compare/${slug}/index.html` : COMPARE.file;
	const problems: string[] = [];
	({ html, tree } = inWindow(html, tree, page, problems, { switch: true }));
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0 };
	const data = siteData(tree);
	const shows = compareData(data.series, data.region, data.machines.map((m) => m.instanceType));
	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);
	let texts = new Set<string>([data.region]);
	let titles = new Set<string>();
	let figures = 0;
	let dashes = 0;
	let prices = 0;

	/** A cell's figure or dash, as the showdown's own words give it. */
	const checkCell = (el: Element | undefined, cell: ReturnType<typeof entryCells>["cells"]["p50"], where: string) => {
		const span = el ? children(el, "span")[0] : undefined;
		const title = span?.attributes.get("title") ?? "";
		if (isFig(cell)) {
			const text = normalizeSpace(`${cell.short} ${cell.unit}`);
			if (!span || normalizeSpace(textOf(span)) !== text || title !== cell.title) say(`${where} shows ${JSON.stringify(el ? normalizeSpace(textOf(el)) : "")} (${JSON.stringify(title)}); expected ${JSON.stringify(text)} (${JSON.stringify(cell.title)})`);
			else figures += 1;
		} else {
			const why = `No figure: ${cell.why}.`;
			if (!span || !hasClass(span, "dash") || title !== why) say(`${where} has ${JSON.stringify(title)}; expected the dash ${JSON.stringify(why)}`);
			else dashes += 1;
		}
		if (span) claimedTitles.add(span);
	};

	if (!slug) {
		const cards = compareCards(shows);
		texts = new Set([...texts, ...knownIndexWords(cards)]);
		const sub = elements(body, (e) => hasClass(e, "op-sub"))[0];
		const subWant = `AWS ${data.region}`;
		if (!sub || normalizeSpace(textOf(sub)) !== subWant) say(`the index's line says ${JSON.stringify(sub ? normalizeSpace(textOf(sub)) : "")}; expected ${JSON.stringify(subWant)}`);
		else claim(sub);
		const lis = elements(body, (e) => e.tag === "li" && hasClass(e, "cmp-card"));
		if (lis.length !== cards.length) say(`the index has ${lis.length} cards; expected ${cards.length}`);
		cards.forEach((card, i) => {
			const li = lis[i];
			if (!li) return;
			const h2 = elements(li, (e) => e.tag === "h2")[0];
			if (!h2 || normalizeSpace(textOf(h2)) !== card.title) say(`card ${i + 1} is ${JSON.stringify(h2 ? textOf(h2) : "")}; expected ${JSON.stringify(card.title)}`);
			const dds = elements(li, (e) => e.tag === "dd");
			if (dds.length !== card.headlines.length) say(`card ${card.slug} shows ${dds.length} headline figures; expected ${card.headlines.length}`);
			card.headlines.forEach((h, j) => {
				const dt = elements(li, (e) => e.tag === "dt")[j];
				if (!dt || squash(textOf(dt)) !== squash(`${h.label} ${h.section}`)) say(`card ${card.slug} headline ${j + 1} is ${JSON.stringify(dt ? normalizeSpace(textOf(dt)) : "")}; expected ${JSON.stringify(`${h.label} ${h.section}`)}`);
				checkCell(dds[j], entryCells(h.op, h.row, h.entry).cells[h.column], `card ${card.slug} headline ${JSON.stringify(h.label)}`);
				if (dds[j]) claim(dds[j]!);
			});
		});
	} else {
		const show = shows.find((s) => s.slug === slug);
		if (!show) return { problems: [`${page}: src/data/compare.ts has no showdown ${slug}`], figures: 0, prices: 0, rounds: 0, dashes: 0 };
		const known = knownWords(show, data.machines);
		texts = new Set([...texts, ...known.texts]);
		titles = known.titles;
		const words = statusWords(statusOf(show));
		const status = elements(body, (e) => hasClass(e, "cmp-status"))[0];
		const line = normalizeSpace(`${words.badge} ${words.line} · AWS ${data.region}`);
		if (!status || squash(textOf(status)) !== squash(line)) say(`the showdown's state says ${JSON.stringify(status ? normalizeSpace(textOf(status)) : "")}; expected ${JSON.stringify(line)}`);
		else claim(status);
		const machineOf = (type: string | null) => data.machines.find((m) => m.instanceType === type);
		const trs = elements(body, (e) => e.tag === "tr" && e.attributes.has("data-entry"));
		const want = show.sections.flatMap((section) => section.entries.map((_, i) => `${section.key}/${i}`));
		const have = trs.map((tr) => tr.attributes.get("data-entry")!);
		if (have.join() !== want.join()) say(`the tables show entries ${have.join(", ")}; expected ${want.join(", ")}`);
		const heads = elements(body, (e) => e.tag === "table" && hasClass(e, "cmptbl")).map((t) => elements(t, (e) => e.tag === "th" && e.attributes.get("scope") === "col").map(headLabel));
		show.sections.forEach((section, k) => {
			const expected = ["Colour", "Setup", "Variant", "Machine", ...section.columns.map((c) => COLUMN_HEAD[c]), "Runs"];
			if ((heads[k] ?? []).join(" | ") !== expected.join(" | ")) say(`section ${section.key}'s columns are ${JSON.stringify(heads[k])}; expected ${JSON.stringify(expected)}`);
			section.entries.forEach((entry, i) => {
				const tr = trs.find((t) => t.attributes.get("data-entry") === `${section.key}/${i}`);
				if (!tr) return;
				const where = `${section.key} ${JSON.stringify(entry.label)}`;
				const op = show.ops[entry.benchmark];
				const row = entryRow(show, entry);
				const lead = elements(tr, (e) => hasClass(e, "lead"))[0];
				const link = lead ? elements(lead, (e) => e.tag === "a")[0] : undefined;
				if (entry.linked ? !link || normalizeSpace(textOf(link)) !== entry.label || link.attributes.get("href") !== `/op/${entry.benchmark}` : !lead || !!link || normalizeSpace(textOf(lead)) !== entry.label) say(`${where} is not named ${JSON.stringify(entry.label)}${entry.linked ? ` with a link to /op/${entry.benchmark}` : ", unlinked (the site has no page for its benchmark)"}`);
				const host = elements(tr, (e) => hasClass(e, "host"))[0];
				const hostSpan = host ? children(host, "span")[0] : undefined;
				const m = machineOf(row?.type ?? null);
				if (row && m) {
					if (!hostSpan || normalizeSpace(textOf(hostSpan)) !== row.type || hostSpan.attributes.get("title") !== opHostTitle(m, row.az)) say(`${where} ran on ${JSON.stringify(hostSpan ? textOf(hostSpan) : "")}; expected ${row.type} with its facts`);
					else {
						claimedTitles.add(hostSpan);
						prices += 1;
					}
				} else if (!hostSpan || normalizeSpace(textOf(hostSpan)) !== entry.preferred) say(`${where} names ${JSON.stringify(hostSpan ? textOf(hostSpan) : "")}; expected ${entry.preferred}`);
				const badges = elements(tr, (e) => hasClass(e, "badge")).map((b) => normalizeSpace(textOf(b)));
				const wantBadges = [...entry.badges, ...(entry.machine && entry.machine !== entry.preferred ? [`instead of ${entry.preferred}`] : [])];
				if (badges.join(" | ") !== wantBadges.join(" | ")) say(`${where} has badges ${JSON.stringify(badges)}; expected ${JSON.stringify(wantBadges)}`);
				const { cells, perTb, runs } = entryCells(op, row, entry);
				const nums = children(tr, "td").filter((td) => hasClass(td, "num"));
				if (nums.length !== section.columns.length + 1) {
					say(`${where} has ${nums.length} figure cells; expected ${section.columns.length + 1}`);
					return;
				}
				section.columns.forEach((c, j) => {
					checkCell(nums[j], cells[c], `${where} ${COLUMN_HEAD[c]}`);
					if (nums[j]) for (const p of perTbProblems(nums[j]!, c === "cost" ? perTb : null, `${where} ${COLUMN_HEAD[c]}`, claimedTitles)) say(p);
				});
				const runsEl = nums[section.columns.length]!;
				const runsSpan = children(runsEl, "span")[0];
				if (runs) {
					const text = normalizeSpace(`${runs.short} ${runs.unit}`);
					if (!runsSpan || normalizeSpace(textOf(runsSpan)) !== text || runsSpan.attributes.get("title") !== runs.title) say(`${where} Runs shows ${JSON.stringify(normalizeSpace(textOf(runsEl)))}; expected ${JSON.stringify(text)}`);
					else figures += 1;
					if (runsSpan) claimedTitles.add(runsSpan);
				} else if (!runsSpan || normalizeSpace(textOf(runsSpan)) !== "—") say(`${where} Runs has no dash`);
				claim(tr);
			});
			// Its charts: every mark the build draws for the section's figures is on the page, so a chart cannot go missing unseen.
			const el = elements(body, (e) => e.tag === "section" && e.attributes.get("id") === section.key)[0];
			const drawn = new Set(el ? elements(el, (e) => e.attributes.has("title")).map((e) => e.attributes.get("title")!) : []);
			const rows = sectionRows(show, section);
			const marks: [string, string[]][] = [];
			if (section.charts.includes("tail")) {
				if (rows.length > 0) problems.push(...tailTickProblems(el, rows[0]!.op, rows.map(({ row }) => row), `${page}: section ${section.key}`, (row) => rows.find((r) => r.row === row)?.op ?? rows[0]!.op));
				const spread = rows.every(({ row }) => !row.q);
				marks.push([
					"tail",
					rows.flatMap(({ entry, row, op }) => {
						const values = spread ? (row.runs ? [row.runs[0], row.runs[1], row.runs[2]] : []) : (row.q ?? []);
						return values.flatMap((v, i) => (typeof v === "number" && v > 0 ? [spread ? spreadTitle(op, entry.label, SPREAD[i]!, v, row) : tailTitle(op, entry.label, PERCENTILES[i]!, v)] : []));
					}),
				]);
			}
			if (section.charts.includes("phases")) marks.push(["phases", rows.flatMap(({ entry, row }) => Object.entries(row.phases ?? {}).flatMap(([phase, ns]) => (ns != null ? [phaseTitle(entry.label, phase, ns)] : [])))]);
			if (section.charts.includes("ladder")) {
				marks.push([
					"ladder",
					rows.flatMap(({ entry, row, op }) => {
						const v = ladderValues(row);
						if (v.p50 === null || v.p50 <= 0) return [];
						return [ladderTitle(op, entry.label, "P50", v.p50), ...(v.p99 ? [ladderTitle(op, entry.label, "P99", v.p99)] : [])];
					}),
				]);
			}
			if (section.sweep) {
				const op = section.sweep.op;
				const { curves } = sweepCurves(op, op.rows, sweepChecked(show, section));
				marks.push(["sweep", curves.flatMap((c) => c.points.map((row) => sweepTitle(op, row, sweepFilter(op))))]);
			}
			problems.push(...raceProblems(el, sectionRace(show, section), `${page}: section ${section.key}`));
			for (const [chart, want] of marks) {
				const missing = want.filter((t) => !drawn.has(t));
				if (missing.length) say(`section ${section.key}'s ${chart} chart lacks ${missing.length} of its ${want.length} marks, the first ${JSON.stringify(missing[0])}`);
			}
		});
		// Code & config: the first entry with a Series, its excerpt and what its Series fixed.
		const pv = elements(body, (e) => hasClass(e, "cmp-pv"))[0];
		const primary = primaryOf(show);
		if (pv && primary) {
			const id = excerptId(primary.op.benchmark, paramsOf(primary.op, primary.row), isArm(primary.row.type ?? ""));
			const excerpt = id ? EXCERPTS[id] : undefined;
			const code = elements(pv, (e) => hasClass(e, "pv-code"))[0];
			if (excerpt && (!code || code.attributes.get("href") !== githubUrl(excerpt))) say(`Code & config does not show the excerpt ${id} (${githubUrl(excerpt)})`);
			else if (code) {
				const numbers = elements(code, (e) => hasClass(e, "pv-no")).map((e) => normalizeSpace(textOf(e))).filter(Boolean);
				const lines = excerpt!.lines.flatMap((l) => ("gap" in l ? [] : [String(l.line)]));
				if (numbers.join(",") !== lines.join(",")) say(`the excerpt's line numbers are not ${id}'s`);
				else claim(code);
			}
			const items = elements(pv, (e) => e.tag === "li" && !!e.parent && hasClass(e.parent.parent ?? e, "pv-env"));
			const config = configLines(primary.op, primary.row).map(([k, v]) => squash(k + v));
			const listed = items.map((li) => squash(textOf(li)));
			if (listed.join(" | ") !== config.join(" | ")) say(`Configuration lists ${JSON.stringify(listed)}; expected ${JSON.stringify(config)}`);
			else items.forEach(claim);
		}
	}

	const accounted = (node: Node): boolean => {
		for (let at: Node | null = node; at; at = at.parent) if (claimed.has(at)) return true;
		return false;
	};
	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node) && !titles.has(title)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
			continue;
		}
		const t = normalizeSpace(node.text);
		if (!/\d/.test(t) || accounted(node)) continue;
		if (texts.has(t) || (hasClass(node.parent, "tick") && TICK.test(t))) continue;
		say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(t)}`);
	}
	return { problems, figures, prices, rounds: 0, dashes };
}

// ---------------------------------------------------------------- the machine pages (/machines, /machines/<type>)

/**
 * What is wrong with CELL, a cell the timetable's row DEF picked on TYPE, against the tree's own row
 * of its Series, read here without src/data: that the Series is in the tree, ran on TYPE from REGION
 * and is one DEF selects, and that its P50, P99, rate and unit cost are the very numbers its
 * Methods hold. Empty when every one is.
 */
export function rawCellProblems(cell: TimetableCell, def: (typeof TIMETABLE_ROWS)[number], tree: Tree, type: string, region: string): string[] {
	const row = tree.seriesList.series.find((r) => r.id === cell.id);
	if (!row) return [`Series ${cell.id} is not in the tree's Series list`];
	const out: string[] = [];
	if (row.url !== cell.url) out.push(`Series ${cell.id}'s address is ${row.url}, not ${cell.url}`);
	if (row.target.instance_type !== type) out.push(`Series ${cell.id} ran on ${String(row.target.instance_type)}, not ${type}`);
	const az = row.target.availability_zone_id;
	if (typeof az !== "string" || !az.startsWith(region === "us-east-2" ? "use2-" : "")) out.push(`Series ${cell.id} ran in ${String(az)}, not in ${region}`);
	if (!matchesRow(def, row)) out.push(`Series ${cell.id} is not one the timetable's row ${def.key} selects`);
	const d = row.derivations as Record<string, any>;
	const requests = d.requests_v2 ? d.requests_v2 : d.requests_v1;
	const p50 = def.metric ? d.ops_v1?.pool?.metrics?.[def.metric]?.p50_ns : requests && !def.metric ? requests.pool?.phases?.total?.p50 : d.runs_v1?.percentiles?.time_per_repetition_ns?.p50;
	const p99 = def.metric ? d.ops_v1?.pool?.metrics?.[def.metric]?.p99_ns : requests ? requests.pool?.phases?.total?.p99 : null;
	if ((p50 ?? null) !== cell.p50 && !(def.benchmark.startsWith("http_") && !requests && cell.p50 === null)) out.push(`Series ${cell.id}'s P50 is ${p50} in the tree, the page's ${cell.p50}`);
	if ((p99 ?? null) !== cell.p99) out.push(`Series ${cell.id}'s P99 is ${p99} in the tree, the page's ${cell.p99}`);
	// The rate: ops v1's own pooled rate where the cell's percentiles are ops v1's and it publishes one; runs v1's otherwise.
	const opsRate = def.metric ? d.ops_v1?.pool?.bytes_per_second : undefined;
	const rate = !def.rate ? null : opsRate != null ? (opsRate.p50 ?? null) : (d.runs_v1?.percentiles?.bytes_per_second?.p50 ?? null);
	const rateMethod = rate === null ? null : opsRate != null ? "ops_v1" : "runs_v1";
	if (rate !== cell.rate) out.push(`Series ${cell.id}'s rate is ${rate} in the tree, the page's ${cell.rate}`);
	else if (rateMethod !== cell.rateMethod) out.push(`Series ${cell.id}'s rate is ${rateMethod}'s in the tree, the page says ${cell.rateMethod}'s`);
	out.push(...costProblems(row, def.cost, cell, `Series ${cell.id}`));
	return out;
}

/** The cost keys economics v1 also gives per physical core and per vCPU (methods/economics/v1/ratios.ts, UnitRatios). */
const UNIT_COST_KEYS: readonly string[] = ["usd_per_gb_s", "usd_per_1m_ops", "compute_usd_per_1m_ops"];

/**
 * The unit cost a cell of tree row ROW must show for KEY, read here without src/data: per physical
 * core where economics v1 gives one (per_physical_core, a single-threaded CPU Series), else the whole
 * box's figure (the row's figures, when covered); and what the cell must carry of each basis
 * (per_physical_core, per_vcpu, the box, and the box's topology), undefined where the API gives no
 * per_physical_core (any other Series, or a tree written before the API gave it).
 */
export function treeCost(row: { derivations: unknown }, key: string | null): { cost: number | null; core: unknown } {
	const e = (row.derivations as Record<string, any>)?.economics_v1;
	const box: number | null = key && e?.covered ? (e.figures?.[key] ?? null) : null;
	const pc = e?.per_physical_core;
	if (!key || !UNIT_COST_KEYS.includes(key) || !pc || typeof pc !== "object") return { cost: box, core: undefined };
	const c = e.cpu;
	const core = { core: pc[key] ?? null, vcpu: e.per_vcpu?.[key] ?? null, box, cpu: c && typeof c === "object" ? { vcpus: c.vcpus, cores: c.physical_cores, smt: c.threads_per_core } : null };
	return { cost: core.core ?? box, core };
}

/** What is wrong with the unit cost of SHOWN (a cell, an operation page's row) against tree row ROW for KEY: its figure and its bases (treeCost). */
function costProblems(row: { derivations: unknown }, key: string | null, shown: { cost: number | null; core?: unknown }, where: string): string[] {
	const want = treeCost(row, key);
	const out: string[] = [];
	if (want.cost !== shown.cost) out.push(`${where}'s ${key} is ${want.cost} in the tree (per physical core where economics v1 gives one, else the whole box's), the page's ${shown.cost}`);
	if (JSON.stringify(want.core) !== JSON.stringify(shown.core)) out.push(`${where}'s cost bases are ${JSON.stringify(want.core)} in the tree, the page's ${JSON.stringify(shown.core)}`);
	return out;
}

/** Checks a machine page (the directory when TYPE is null, else TYPE's profile) against TREE. */
export function checkMachineFigures(html: string, tree: Tree, type: string | null): FiguresResult {
	const page = type ? `machines/${type}/index.html` : MACHINES.file;
	const problems: string[] = [];
	({ html, tree } = inWindow(html, tree, page, problems, { switch: true }));
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0 };
	const data = siteData(tree);
	const { entries, profiles } = machinesData(data);
	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);
	// The pages' fixed words that hold a digit: column heads, a group's title, the probe's benchmark.
	let texts = new Set<string>([data.region, data.priceDate, "P50", "P99 (tail)", "ec2_launch_probe", "S3", "x86_64", "arm64", ...PROFILE_GROUPS.map((g) => g.title)]);
	let figures = 0;
	let dashes = 0;
	let prices = 0;
	const defOf = (key: string) => TIMETABLE_ROWS.find((r) => r.key === key)!;

	/** A cell as ./said gives it: its figure (text and title), or a dash with why in its title (none when why is empty). */
	const checkCell = (el: Element | undefined, cell: MachineSaidCell, where: string) => {
		const span = el ? elements(el, (e) => e.tag === "span" && (e.attributes.has("title") || hasClass(e, "dash")))[0] : undefined;
		const title = span?.attributes.get("title") ?? "";
		if (isMachineFig(cell)) {
			const text = normalizeSpace(`${cell.short} ${cell.unit}${cell.mult ?? ""}`);
			if (!span || !el || squash(textOf(span)) !== squash(text) || squash(textOf(el)) !== squash(text) || title !== cell.title) say(`${where} shows ${JSON.stringify(el ? normalizeSpace(textOf(el)) : "")} (${JSON.stringify(title)}); expected ${JSON.stringify(text)} (${JSON.stringify(cell.title)})`);
			else figures += 1;
			if (el && cell.wide !== undefined && hasClass(el, "wide") !== cell.wide) say(`${where}'s tail is ${cell.wide ? "not " : ""}marked wide; its P99/P50 is ${cell.wide ? "" : "not "}2 or more`);
		} else {
			const want = cell.why ? dashTitle(cell.why) : "";
			if (!span || !el || !hasClass(span, "dash") || normalizeSpace(textOf(span)) !== "—" || normalizeSpace(textOf(el)) !== "—" || title !== want) say(`${where} has ${JSON.stringify(el ? normalizeSpace(textOf(el)) : "")} (${JSON.stringify(title)}); expected the dash ${JSON.stringify(want)}`);
			else dashes += 1;
		}
		if (span) claimedTitles.add(span);
		if (el) claim(el);
	};
	const checkRaw = (row: ProfileRow, typeOf: string, where: string) => {
		if (!isMachineCell(row.cell)) return;
		for (const p of rawCellProblems(row.cell, defOf(row.key), tree, typeOf, data.region)) say(`${where}: ${p}`);
	};
	const checkProbe = (probe: SpotProbe) => {
		const row = tree.seriesList.series.find((r) => r.id === probe.id);
		const d = row?.derivations as Record<string, any> | undefined;
		const m = d?.ops_v1?.pool?.metrics?.ec2_probe_latency;
		if (!row || (m?.p50_ns ?? null) !== probe.p50 || (m?.count ?? null) !== probe.calls) say(`the Spot probe ${probe.id}'s calls are not the tree's (P50 ${m?.p50_ns}, ${m?.count} calls)`);
		const sp = d?.probes_v1?.pool?.spot_price ?? null;
		const want = sp
			? { runs: sp.runs, count: sp.count, latestUsd: sp.latest_usd, latestAt: sp.latest_at, minUsd: sp.min_usd, p50Usd: sp.p50_usd, maxUsd: sp.max_usd }
			: null;
		if (JSON.stringify(probe.spotPrice) !== JSON.stringify(want)) say(`the Spot probe ${probe.id}'s price is ${JSON.stringify(probe.spotPrice)}; the tree's probes v1 gives ${JSON.stringify(want)}`);
	};

	if (!type) {
		texts = new Set([...texts, ...knownDirectoryWords(entries)]);
		const sub = elements(body, (e) => hasClass(e, "op-sub"))[0];
		const subWant = `Every machine type LedgerMath runs on: AWS's facts and On-Demand price from the newest price file, and three figures of the timetable on each · AWS ${data.region} · prices ${data.priceDate}`;
		if (!sub || normalizeSpace(textOf(sub)) !== subWant) say(`the directory's line says ${JSON.stringify(sub ? normalizeSpace(textOf(sub)) : "")}; expected ${JSON.stringify(subWant)}`);
		else claim(sub);
		const headCells = elements(body, (e) => e.tag === "table" && hasClass(e, "mctbl")).flatMap((t) => elements(t, (e) => e.tag === "th" && e.attributes.get("scope") === "col"));
		// A sortable head's words are its label's; its arrow (aria-hidden) says only the direction.
		const labelOf = (th: Element) => elements(th, (e) => hasClass(e, "sorter-label"))[0] ?? th;
		const heads = headCells.map((th) => normalizeSpace(textOf(labelOf(th))));
		const headsWant = ["Machine", "Arch", "vCPU", "RAM", "Local disk", "$/hr", "Spot", ...DIRECTORY_FIGURES.map((f) => f.head)];
		if (heads.join(" | ") !== headsWant.join(" | ")) say(`the directory's columns are ${JSON.stringify(heads)}; expected ${JSON.stringify(headsWant)}`);
		// Every head but Spot is a button that sorts by its column, its arrow always there; the page loads sorted by DEFAULT_ORDER, and only its head says so.
		for (const th of headCells) {
			const head = normalizeSpace(textOf(labelOf(th)));
			const sort = DIRECTORY_SORTS.find((s) => s.head === head);
			const button = elements(th, (e) => e.tag === "button" && hasClass(e, "sorter"))[0];
			const arrow = button ? elements(button, (e) => hasClass(e, "sorter-arrow"))[0] : undefined;
			const arrowText = arrow ? normalizeSpace(textOf(arrow)) : "";
			const ariaSort = th.attributes.get("aria-sort");
			if (!sort) {
				if (button || ariaSort !== undefined) say(`the directory's ${head} head sorts; no column of DIRECTORY_SORTS is ${head}`);
				continue;
			}
			if (!button || th.attributes.get("data-sort") !== sort.key) say(`the directory's ${head} head is not a button that sorts by ${sort.key}`);
			else if (!arrow || arrow.attributes.get("aria-hidden") !== "true" || !["↑", "↓"].includes(arrowText)) say(`the directory's ${head} head has no arrow (↑ or ↓, aria-hidden) to keep its room`);
			const dir = sort.key === DEFAULT_ORDER.key ? DEFAULT_ORDER.dir : undefined;
			if (ariaSort !== dir) say(`the directory's ${head} head has aria-sort ${JSON.stringify(ariaSort ?? null)}; the page loads sorted by ${DEFAULT_ORDER.key} (${DEFAULT_ORDER.dir}), so expected ${JSON.stringify(dir ?? null)}`);
			const arrowWant = (dir ?? sort.first) === "ascending" ? "↑" : "↓";
			if (["↑", "↓"].includes(arrowText) && arrowText !== arrowWant) say(`the directory's ${head} head's arrow is ${arrowText}; expected ${arrowWant}`);
		}
		const trs = elements(body, (e) => e.tag === "tr" && e.attributes.has("data-machine"));
		const have = trs.map((tr) => tr.attributes.get("data-machine"));
		const want = data.machines.map((m) => m.instanceType);
		if (have.join() !== want.join()) say(`the directory lists ${have.join(", ")}; expected every type the newest price file names, cheapest first: ${want.join(", ")}`);
		for (const entry of entries) {
			const f = entry.facts;
			const tr = trs.find((t) => t.attributes.get("data-machine") === f.instanceType);
			if (!tr) continue;
			const where = f.instanceType;
			const link = elements(tr, (e) => e.tag === "a")[0];
			if (!link || normalizeSpace(textOf(link)) !== f.instanceType || link.attributes.get("href") !== machinePath(f.instanceType)) say(`${where} is not a link to ${machinePath(f.instanceType)}`);
			if ((f.arch === "arm64") !== isGraviton(f.instanceType)) say(`${where} is said to be ${f.arch}, which its name contradicts`);
			const tds = children(tr, "td");
			if (tds.length !== 6 + DIRECTORY_FIGURES.length) {
				say(`${where} has ${tds.length} cells; expected ${6 + DIRECTORY_FIGURES.length}`);
				continue;
			}
			const facts: [string, string][] = [
				["Arch", archLabel(f)],
				["vCPU", f.vcpu],
				["RAM", f.memory],
				["Local disk", f.storage],
			];
			facts.forEach(([name, value], i) => {
				if (normalizeSpace(textOf(tds[i]!)) !== value) say(`${where} ${name} says ${JSON.stringify(normalizeSpace(textOf(tds[i]!)))}; the price file says ${JSON.stringify(value)}`);
			});
			checkCell(tds[4], priceFig(f), `${where} $/hr`);
			prices += 1;
			checkCell(tds[5], spotCell(f.instanceType, entry.spot), `${where} Spot`);
			entry.spot.probes.forEach(checkProbe);
			DIRECTORY_FIGURES.forEach((fig, j) => {
				checkCell(tds[6 + j], directoryCell(entry, fig.key), `${where} ${fig.head}`);
				checkRaw(entry.figures[fig.key], f.instanceType, `${where} ${fig.head}`);
			});
			claim(tr);
		}
		const caption = elements(body, (e) => hasClass(e, "mc-caption"))[0];
		if (!caption || normalizeSpace(textOf(caption)) !== DIRECTORY_CAPTION) say(`the directory's caption is ${JSON.stringify(caption ? textOf(caption) : "")}; expected ${JSON.stringify(DIRECTORY_CAPTION)}`);
	} else {
		const profile = profiles.find((p) => p.facts.instanceType === type);
		if (!profile) return { problems: [`${page}: the newest price file names no ${type}`], figures: 0, prices: 0, rounds: 0, dashes: 0 };
		const f = profile.facts;
		texts = new Set([...texts, ...knownProfileWords(profile).texts]);
		const top = elements(body, (e) => hasClass(e, "op-top"))[0];
		const topSpan = top ? children(top, "span")[0] : undefined;
		const topWant = `AWS ${data.region} · prices ${data.priceDate}`;
		if (!topSpan || normalizeSpace(textOf(topSpan)) !== topWant) say(`its line at the top says ${JSON.stringify(topSpan ? normalizeSpace(textOf(topSpan)) : "")}; expected ${JSON.stringify(topWant)}`);
		else claim(topSpan);
		const h1 = elements(body, (e) => e.tag === "h1")[0];
		if (!h1 || normalizeSpace(textOf(h1)) !== type) say(`the heading is ${JSON.stringify(h1 ? textOf(h1) : "")}; expected ${type}`);
		const fact = (key: string) => elements(body, (e) => e.attributes.get("data-fact") === key)[0];
		const dd = (key: string) => {
			const el = fact(key);
			return el ? elements(el, (e) => e.tag === "dd")[0] : undefined;
		};
		for (const [key, value] of [
			["arch", archLabel(f)],
			["vcpu", f.vcpu],
			["memory", f.memory],
			["storage", f.storage],
			["clock", f.clockSpeed],
			["network", f.network],
			["series", seriesCount(f.series)],
		] as const) {
			const el = dd(key);
			if (!el || normalizeSpace(textOf(el)) !== value) say(`its ${key} says ${JSON.stringify(el ? normalizeSpace(textOf(el)) : "")}; expected ${JSON.stringify(value)}`);
			else claim(el);
		}
		const seriesHere = tree.seriesList.series.filter((r) => r.target.instance_type === type).length;
		if (seriesHere !== f.series) say(`it counts ${f.series} Series; the tree has ${seriesHere} on ${type}`);
		const priceDd = dd("price");
		checkCell(priceDd, priceFig(f), "its On-Demand price");
		prices += 1;
		const spotDd = dd("spot");
		const spotEl = spotDd ? children(spotDd, "span")[0] : undefined;
		checkCell(spotEl, spotCell(type, profile.spot), "its Spot price");
		const probes = spotDd ? elements(spotDd, (e) => e.attributes.has("data-probe")) : [];
		if (probes.map((p) => p.attributes.get("data-probe")).join() !== profile.spot.probes.map((p) => p.id).join()) say(`it names the Spot probes ${probes.map((p) => p.attributes.get("data-probe")).join(", ")}; expected ${profile.spot.probes.map((p) => p.id).join(", ")}`);
		profile.spot.probes.forEach((probe, i) => {
			checkProbe(probe);
			const el = probes[i];
			if (!el) return;
			const line = children(el, "span")[0];
			if (!line || normalizeSpace(textOf(line)) !== probeLine(probe)) say(`its Spot probe ${probe.id} says ${JSON.stringify(line ? textOf(line) : "")}`);
			const fig = children(el, "span")[1];
			checkCell(fig, probeFig(probe), `its Spot probe ${probe.id}`);
		});
		const zonesDd = dd("zones");
		const zonesWant = f.zones.length ? f.zones.map((z) => `${z.region} ${z.azs.join(" ")}`).join(" ") : "none yet";
		if (!zonesDd || squash(textOf(zonesDd)) !== squash(zonesWant)) say(`its zones say ${JSON.stringify(zonesDd ? normalizeSpace(textOf(zonesDd)) : "")}; expected ${JSON.stringify(zonesWant)}`);
		const azsHere = new Set(tree.seriesList.series.filter((r) => r.target.instance_type === type).map((r) => String(r.target.availability_zone_id)));
		const azsShown = new Set(f.zones.flatMap((z) => z.azs));
		if ([...azsHere].sort().join() !== [...azsShown].sort().join()) say(`it names the zones ${[...azsShown].join(", ")}; the tree's Series of ${type} ran in ${[...azsHere].join(", ")}`);
		const pending = elements(body, (e) => hasClass(e, "mc-pending"))[0];
		if ((f.series === 0) !== !!pending) say(f.series === 0 ? "it has no Series and does not say so" : "it says it has no Series, and it has");
		// The profile says every dash gives its reason in its title: hold it to that.
		const untitled = elements(body, (e) => hasClass(e, "dash") && !e.attributes.get("title")).length;
		if (untitled) say(`${untitled} of its dashes have no title saying why`);
		const sections = elements(body, (e) => e.tag === "section" && hasClass(e, "cmp-section"));
		for (const group of profile.groups) {
			const section = sections.find((s) => s.attributes.get("id") === group.key);
			if (!section) {
				say(`it has no section ${group.key} (${group.title})`);
				continue;
			}
			const trs = elements(section, (e) => e.tag === "tr" && e.attributes.has("data-row"));
			const have = trs.map((tr) => tr.attributes.get("data-row"));
			if (have.join() !== group.rows.map((r) => r.key).join()) say(`section ${group.key} shows rows ${have.join(", ")}; expected ${group.rows.map((r) => r.key).join(", ")}`);
			for (const row of group.rows) {
				const tr = trs.find((t) => t.attributes.get("data-row") === row.key);
				if (!tr) continue;
				const where = `${group.key} ${JSON.stringify(row.label)}`;
				const lead = elements(tr, (e) => hasClass(e, "lead"))[0];
				const link = lead ? elements(lead, (e) => e.tag === "a")[0] : undefined;
				const linked = opBenchmarks(tree.seriesList.series).includes(row.benchmark);
				if (linked ? !link || normalizeSpace(textOf(link)) !== row.label || link.attributes.get("href") !== `/op/${row.benchmark}` : !lead || !!link || normalizeSpace(textOf(lead)) !== row.label) say(`${where} is not named ${JSON.stringify(row.label)}${linked ? ` with a link to /op/${row.benchmark}` : ", unlinked (the site has no page for its benchmark)"}`);
				const badges = elements(tr, (e) => hasClass(e, "badge")).map((b) => normalizeSpace(textOf(b)));
				const tier = tierOf(row.subsystem);
				const badgesWant = [...(tier ? [tier] : []), ...row.badges];
				if (badges.join(" | ") !== badgesWant.join(" | ")) say(`${where} has badges ${JSON.stringify(badges)}; expected ${JSON.stringify(badgesWant)}`);
				const tds = children(tr, "td").filter((td) => hasClass(td, "num"));
				if (tds.length !== 5) {
					say(`${where} has ${tds.length} figure cells; expected 5`);
					continue;
				}
				const cells = profileCells(row);
				checkCell(tds[0], cells.p50, `${where} P50`);
				checkCell(tds[1], cells.p99, `${where} P99`);
				checkCell(tds[2], cells.rate, `${where} Rate`);
				checkCell(tds[3], cells.cost, `${where} Unit cost`);
				checkCell(tds[4], cells.runs, `${where} Runs`);
				checkRaw(row, type, where);
				if (isMachineCell(row.cell)) {
					const def = defOf(row.key);
					const r = tree.seriesList.series.find((s) => s.id === (row.cell as TimetableCell).id);
					const counted = def.metric ? (r?.derivations as any)?.ops_v1?.counted_runs : undefined;
					if (counted !== undefined && counted !== row.cell.counted) say(`${where}'s counted Runs are ${row.cell.counted}; the tree's ops v1 counts ${counted}`);
				}
				claim(tr);
			}
			const elsewhere = elements(section, (e) => hasClass(e, "mc-elsewhere"))[0];
			const words = group.elsewhere.join(" · ");
			if (group.elsewhere.length ? !elsewhere || squash(textOf(elsewhere)) !== squash(`Not measured on this machine: ${words}`) : !!elsewhere) say(`section ${group.key} does not name the rows not measured here (${JSON.stringify(words)})`);
		}
		const lis = elements(body, (e) => e.tag === "li" && e.attributes.has("data-benchmark"));
		const counts = new Map<string, number>();
		for (const r of tree.seriesList.series) if (r.target.instance_type === type) counts.set(r.benchmark, (counts.get(r.benchmark) ?? 0) + 1);
		if (lis.length !== counts.size) say(`it lists ${lis.length} benchmarks; the tree has Series of ${counts.size} on ${type}`);
		for (const li of lis) {
			const b = li.attributes.get("data-benchmark")!;
			const want = seriesCount(counts.get(b) ?? 0);
			const n = children(li, "span").find((s) => hasClass(s, "muted"));
			if (!n || normalizeSpace(textOf(n)) !== want) say(`it says ${b} has ${JSON.stringify(n ? textOf(n) : "")} on ${type}; the tree has ${want}`);
			else {
				figures += 1;
				claim(li);
			}
		}
	}

	const accounted = (node: Node): boolean => {
		for (let at: Node | null = node; at; at = at.parent) if (claimed.has(at)) return true;
		return false;
	};
	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
			continue;
		}
		const t = normalizeSpace(node.text);
		if (!/\d/.test(t) || accounted(node) || texts.has(t)) continue;
		say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(t)}`);
	}
	return { problems, figures, prices, rounds: 0, dashes };
}

// ---------------------------------------------------------------- the findings (/findings)

/**
 * Checks the findings page (findings/index.html) against TREE, as the build renders it into DIR: every
 * filter's count, each as the API counts it; one card per finding in rank order, each word and
 * figure of it the finding's own; the notes, or the empty state. Anything else holding a digit fails.
 */
export function checkFindingsFigures(html: string, tree: Tree, dir?: string): FiguresResult & { cards: number } {
	const page = FINDINGS.file;
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${page}: ${what}`);
	// The cards are the tree's, and filtered by the default window here (no flag shows on /findings).
	html = inWindow(html, tree, page, problems, { switch: true }).html;
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0, cards: 0 };
	const data = treeFindings(tree);
	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);
	let figures = 0;

	// The API's own counts: v1/findings.json's, else what the table of contents lists; in a window
	// (the default window of a layout 4 tree), the findings whose dates overlap it, counted here.
	const file = tree.findings ?? null;
	const listed = file ? file.findings : (tree.index.findings?.list ?? []);
	const info = windowInfo(tree);
	const bounds = info.bounds[info.default] ?? null;
	const windowed = !!bounds?.start;
	const listedIn = listed.filter((f) => overlaps(f as { started_at?: string; ended_at?: string }, bounds));
	const apiKind = (k: string) => (file && !windowed ? (file.by_kind[k as keyof typeof file.by_kind] ?? 0) : listedIn.filter((f) => f.kind === k).length);
	const apiSeverity = (v: string) => (file && !windowed ? file.by_severity[v as keyof typeof file.by_severity] : listedIn.filter((f) => f.severity === v).length);
	if (data.cards.length !== listed.length) say(`the build made ${data.cards.length} cards of the ${listed.length} findings the tree lists`);
	const shownCards = filterCards(data.cards, "all", "all", "all", bounds);
	const byId = new Map(listed.map((f) => [f.id, f as Record<string, unknown>]));

	const sub = elements(body, (e) => hasClass(e, "op-sub"))[0];
	const subWant = `What Method findings v${data.version} reads from the data, each by a fixed rule, ranked by severity, kind and size · How the rules work${data.url ? " · findings.json" : ""}`;
	const docsLink = sub ? elements(sub, (e) => e.tag === "a")[0] : undefined;
	if (!sub || normalizeSpace(textOf(sub)) !== subWant) say(`its line says ${JSON.stringify(sub ? normalizeSpace(textOf(sub)) : "")}; expected ${JSON.stringify(subWant)}`);
	else if (docsLink?.attributes.get("href") !== findingsDocs(data.version)) say(`"How the rules work" links to ${JSON.stringify(docsLink?.attributes.get("href"))}; expected ${findingsDocs(data.version)}`);
	else if (data.url && elements(sub, (e) => e.tag === "a")[1]?.attributes.get("href") !== data.url) say(`"findings.json" does not link to ${data.url}`);
	else claim(sub);

	const notes = elements(body, (e) => hasClass(e, "fd-note")).map((n) => normalizeSpace(textOf(n)));
	if (notes.join(" | ") !== data.notes.join(" | ")) say(`its notes are ${JSON.stringify(notes)}; expected ${JSON.stringify(data.notes)}`);
	for (const n of elements(body, (e) => hasClass(e, "fd-note"))) claim(n);

	// The filters: each pill's count, on load (every kind, every severity, every benchmark).
	const pills = elements(body, (e) => e.tag === "button" && hasClass(e, "pill"));
	const checkPill = (attribute: string, value: string, name: string, count: number, api: number) => {
		const pill = pills.find((b) => b.attributes.get(attribute) === value);
		const want = `${name} ${count}`;
		if (!pill || normalizeSpace(textOf(pill)) !== want) say(`the ${attribute.slice(5)} filter ${JSON.stringify(name)} says ${JSON.stringify(pill ? normalizeSpace(textOf(pill)) : "")}; expected ${JSON.stringify(want)}`);
		else if (count !== api) say(`the ${attribute.slice(5)} filter ${JSON.stringify(name)} counts ${count}; the API counts ${api}`);
		else {
			claim(pill);
			figures += 1;
		}
		const pressed = value === "all" ? "true" : "false";
		if (pill && pill.attributes.get("aria-pressed") !== pressed) say(`the ${attribute.slice(5)} filter ${JSON.stringify(name)} is ${pressed === "true" ? "not " : ""}pressed on load`);
	};
	checkPill("data-kind", "all", "All", filterCards(data.cards, "all", "all", "all", bounds).length, listedIn.length);
	for (const t of KIND_TABS) checkPill("data-kind", t.kind, t.tab, filterCards(data.cards, t.kind, "all", "all", bounds).length, apiKind(t.kind));
	checkPill("data-severity", "all", "All", filterCards(data.cards, "all", "all", "all", bounds).length, listedIn.length);
	for (const v of SEVERITY_ORDER) checkPill("data-severity", v, v, filterCards(data.cards, "all", v, "all", bounds).length, apiSeverity(v));
	if (file && file.count !== listed.length) say(`v1/findings.json counts ${file.count} findings and lists ${listed.length}`);
	const options = elements(body, (e) => e.tag === "option");
	const benchmarks = cardBenchmarks(shownCards);
	const wantOptions = benchmarks.length > 1 ? ["All", ...benchmarks] : [];
	// Each option's value, what the filter matches a card's benchmark against, as well as its label.
	const wantValues = benchmarks.length > 1 ? ["all", ...benchmarks] : [];
	const values = options.map((o) => o.attributes.get("value") ?? null);
	if (options.map((o) => normalizeSpace(textOf(o))).join(" | ") !== wantOptions.join(" | ")) say(`the benchmark filter offers ${JSON.stringify(options.map((o) => normalizeSpace(textOf(o))))}; expected ${JSON.stringify(wantOptions)}`);
	else if (values.join(" | ") !== wantValues.join(" | ")) say(`the benchmark filter's options have the values ${JSON.stringify(values)}; expected ${JSON.stringify(wantValues)}`);
	else options.forEach(claim);

	// The cards: one per finding in the window, in rank order, each the finding's own.
	const lis = elements(body, (e) => e.tag === "li" && hasClass(e, "fd-card"));
	if (lis.map((li) => li.attributes.get("data-finding")).join() !== shownCards.map((c) => c.id).join()) say(`its cards are ${lis.length} findings (${lis.slice(0, 3).map((li) => li.attributes.get("data-finding")).join(", ")}…); expected the ${shownCards.length} the tree lists${windowed ? ` in the ${info.default} window` : ""}, in its order`);
	// The operation pages the site has: DIR's, else those the build makes, one per benchmark of the tree.
	const opFiles = new Set(dir ? opPages(dir).map((p) => p.path) : opBenchmarks(tree.seriesList.series).map((b) => `/op/${b}`));
	shownCards.forEach((card, i) => {
		const li = lis[i];
		if (!li || li.attributes.get("data-finding") !== card.id) return;
		const where = `card ${card.id}`;
		const finding = byId.get(card.id);
		if (li.attributes.get("id") !== `f-${card.id}`) say(`${where} has the id ${JSON.stringify(li.attributes.get("id"))}; expected f-${card.id}, where a flag of it links`);
		if (!finding || finding.id !== card.id) say(`${where} is not one of the tree's findings`);
		else if (finding.summary !== card.summary) say(`${where}'s summary is not the tree's, verbatim`);
		else if (finding.url !== card.seriesUrl) say(`${where} links its Series as ${card.seriesUrl}; the tree gives ${String(finding.url)}`);
		const one = (cls: string) => elements(li, (e) => hasClass(e, cls))[0];
		const text = (el: Element | undefined) => (el ? normalizeSpace(textOf(el)) : "");
		if (text(one("fd-kind")) !== card.kind) say(`${where}'s kind says ${JSON.stringify(text(one("fd-kind")))}; expected ${card.kind}`);
		if (text(one("fd-sev")) !== card.severity || !hasClass(one("fd-sev")!, card.severity)) say(`${where}'s severity says ${JSON.stringify(text(one("fd-sev")))}; expected ${card.severity}`);
		if (text(one("fd-id")) !== card.id) say(`${where}'s id says ${JSON.stringify(text(one("fd-id")))}`);
		else claim(one("fd-id")!);
		const when = one("fd-when");
		if (card.startedAt && card.endedAt) {
			const a = formatMoment(card.startedAt);
			const b = formatMoment(card.endedAt);
			const want = `${a.date}${a.date === b.date ? "" : ` → ${b.date}`}`;
			const title = `${a.full} to ${b.full}`;
			if (text(when) !== want || when?.attributes.get("title") !== title) say(`${where}'s dates say ${JSON.stringify(text(when))} (${JSON.stringify(when?.attributes.get("title"))}); expected ${JSON.stringify(want)} (${JSON.stringify(title)})`);
			else {
				claim(when!);
				claimedTitles.add(when!);
				figures += 1;
			}
		} else if (when) say(`${where} shows dates, though the finding gives none`);
		const ctx = one("fd-ctx");
		const ctxWords = ctx ? children(ctx, "span").map((s) => normalizeSpace(textOf(s))) : [];
		if (ctxWords.join(" · ") !== contextLine(card)) say(`${where} is of ${JSON.stringify(ctxWords.join(" · "))}; expected ${JSON.stringify(contextLine(card))}`);
		else if (ctx) claim(ctx);
		if (text(one("fd-summary")) !== normalizeSpace(card.summary)) say(`${where}'s summary is ${JSON.stringify(text(one("fd-summary")))}; expected the finding's, verbatim`);
		else claim(one("fd-summary")!);
		const rows = elements(li, (e) => e.tag === "div" && !!e.parent && hasClass(e.parent, "fd-figs"));
		if (rows.length !== card.figures.length) say(`${where} shows ${rows.length} figures; expected ${card.figures.length}`);
		card.figures.forEach((f, j) => {
			const row = rows[j];
			if (!row) return;
			const dt = children(row, "dt")[0];
			const dd = children(row, "dd")[0];
			const title = dd?.attributes.get("title") ?? null;
			if (text(dt) !== f.label || text(dd) !== f.text || title !== f.title) say(`${where}'s figure ${j + 1} is ${JSON.stringify(`${text(dt)}: ${text(dd)}`)} (${JSON.stringify(title)}); expected ${JSON.stringify(`${f.label}: ${f.text}`)} (${JSON.stringify(f.title)})`);
			else {
				claim(row);
				if (dd) claimedTitles.add(dd);
				figures += 1;
			}
		});
		const runs = one("fd-runs");
		const cited = runs ? elements(runs, (e) => (e.tag === "a" || e.tag === "code") && e.attributes.has("title")) : [];
		const citedWant = card.runs.map((r) => `${r.id}|${r.href ?? ""}|${runLabel(r.id)}`);
		const citedHave = cited.map((e) => `${e.attributes.get("title")}|${e.tag === "a" ? (e.attributes.get("href") ?? "") : ""}|${text(e)}`);
		if (citedHave.join() !== citedWant.join()) say(`${where} cites Runs ${JSON.stringify(citedHave)}; expected ${JSON.stringify(citedWant)}`);
		else if (runs) {
			const moreWant = card.runsMore > 0 ? `+${card.runsMore} more in the Series JSON` : "";
			const more = elements(runs, (e) => e.tag === "span" && hasClass(e, "muted")).map(text).filter((t) => t !== "Runs cited").join("");
			if (more !== moreWant) say(`${where} says ${JSON.stringify(more)} of its other Runs; expected ${JSON.stringify(moreWant)}`);
			else {
				claim(runs);
				cited.forEach((e) => claimedTitles.add(e));
			}
		}
		const links = one("fd-links");
		const hrefs = links ? elements(links, (e) => e.tag === "a").map((a) => `${text(a)}|${a.attributes.get("href")}`) : [];
		const want = [...(card.opPath ? [`${card.opPath}|${card.opPath}`] : []), `Series JSON|${card.seriesUrl}`, ...card.related.map((r) => `${r.label}|${r.href}`)];
		if (hrefs.join() !== want.join()) say(`${where} links ${JSON.stringify(hrefs)}; expected ${JSON.stringify(want)}`);
		else if (links) claim(links);
		if (card.opPath && !opFiles.has(card.opPath)) say(`${where} links ${card.opPath}, a page the site lacks`);
		if (!card.opPath && card.benchmark && opFiles.has(`/op/${card.benchmark}`)) say(`${where} does not link /op/${card.benchmark}, which the site has`);
	});
	const empty = elements(body, (e) => hasClass(e, "fd-empty"))[0];
	if (shownCards.length === 0) {
		const want = emptyNote(data, "all", windowed);
		if (text0(empty) !== want) say(`its empty state says ${JSON.stringify(text0(empty))}; expected ${JSON.stringify(want)}`);
	} else if (empty) say("it shows its empty state, though the tree gives findings");

	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
			continue;
		}
		const t = normalizeSpace(node.text);
		if (!/\d/.test(t)) continue;
		let at: Node | null = node;
		while (at && !claimed.has(at)) at = at.parent;
		if (!at) say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(t)}`);
	}
	return { problems, figures, prices: 0, rounds: 0, dashes: 0, cards: lis.length };
}

const text0 = (el: Element | undefined) => (el ? normalizeSpace(textOf(el)) : "");

/**
 * What is wrong with the hourly price a /math operation (OP, of Series ID) costs box time at, held
 * to TREE's own economics v1 rather than to the scratchpad's choice: one physical core's hourly
 * price (per_physical_core's usd_per_hour) where the tree prices the operation's cost key per
 * physical core and gives that price, else the whole box's (total_usd_per_hour). And a data volume
 * of 1 GiB at the operation's rate, costed by box time, must cost that hourly price × its seconds:
 * the arithmetic done here, not by the scratchpad's estimator.
 */
export function mathHourProblems(op: MathOp, tree: Tree, id: string): string[] {
	const out: string[] = [];
	const series = tree.seriesList.series.find((s) => s.id === id);
	const e = (series?.derivations as Record<string, any> | undefined)?.economics_v1;
	const total = e?.covered && typeof e.figures?.total_usd_per_hour === "number" ? (e.figures.total_usd_per_hour as number) : null;
	const core = e?.per_physical_core;
	const coreFigure = op.costKey && core && typeof core === "object" ? basisFigure(core, op.costKey) : null;
	const coreHour = typeof coreFigure === "number" && core && typeof core.usd_per_hour === "number" ? (core.usd_per_hour as number) : null;
	const wantHour = coreHour ?? total;
	const wantBasis = coreHour !== null ? "core" : "box";
	const source = coreHour !== null ? "per_physical_core usd_per_hour (its cost is per physical core)" : "total_usd_per_hour";
	if (op.usdPerHour !== wantHour || (op.usdPerHourBasis ?? "box") !== wantBasis) out.push(`its price per hour is ${op.usdPerHour} (${op.usdPerHourBasis ?? "box"}); the tree's economics v1 ${source} is ${wantHour}`);
	// A data volume costed by box time (not priced per GB/s or per GB moved).
	if (op.rate !== null && op.rate > 0 && op.p50 !== null && wantHour !== null && op.costKey !== "usd_per_gb_s" && op.costKey !== "transfer_usd_per_gb") {
		const r = rowResult({ op: op.key, mode: "volume", n: 1, unit: "GiB" }, [op]);
		const want = (wantHour * (2 ** 30 / op.rate)) / 3600;
		if (r.cost === null || Math.abs(r.cost - want) > want * 1e-9) out.push(`1 GiB costs ${r.cost} in the scratchpad; the tree's ${source} of ${wantHour}/h × 2³⁰ B ÷ ${op.rate} B/s is ${want}`);
	}
	return out;
}

/**
 * Checks the scratchpad (`math/index.html`) against TREE. Its catalog: one row per MATH_OPS
 * operation, in order, each the Reference-stack cell of its timetable row, held to the tree's own
 * row of its Series (rawCellProblems), with its link, machine, and each figure and title as the home
 * timetable says it (src/home/format.ts), or a dash with its reason. Its estimates: every element
 * that carries data-est, which is everything the page computes, must be exactly what the
 * scratchpad's arithmetic (src/math/math.ts) gives for the default workload from that catalog,
 * before any histogram is held, and nothing else; and the inputs must say that workload. Every
 * other digit on the page must be one of its fixed words.
 */
export function checkMathFigures(html: string, tree: Tree): FiguresResult & { estimates: number } {
	const page = MATH.file;
	const problems: string[] = [];
	// Of every Run: the scratchpad has no window switch, and its figures are of the tree as it is.
	html = inWindow(html, tree, page, problems).html;
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const doc = parseHtml(html);
	const body = elements(doc, (e) => e.tag === "body")[0];
	if (!body) return { problems: [`${page}: has no <body>`], figures: 0, prices: 0, rounds: 0, dashes: 0, estimates: 0 };
	const data = siteData(tree);
	const catalog = mathCatalog(data);
	const claimed = new Set<Node>();
	const claimedTitles = new Set<Element>();
	const claim = (node: Node) => claimed.add(node);
	let figures = 0;
	let dashes = 0;
	let prices = 0;

	// The catalog: each row the timetable's Reference-stack cell, and that cell the tree's.
	const trs = elements(body, (e) => e.tag === "tr" && e.attributes.has("data-op"));
	if (trs.map((tr) => tr.attributes.get("data-op")).join() !== MATH_OPS.map((o) => o.key).join()) say(`its catalog lists ${JSON.stringify(trs.map((tr) => tr.attributes.get("data-op")))}; expected ${JSON.stringify(MATH_OPS.map((o) => o.key))}`);
	catalog.forEach((op, i) => {
		const where = `catalog row ${op.key}`;
		const def = TIMETABLE_ROWS.find((r) => r.key === op.key)!;
		const row = data.timetable.find((r) => r.key === op.key)!;
		const cell = row.refIndex === null ? undefined : row.cells[row.refIndex];
		const type = row.refIndex === null ? null : (data.machines[row.refIndex]?.instanceType ?? null);
		if (op.machine !== type) say(`${where} names the machine ${op.machine}; the timetable's Reference stack names ${type}`);
		if (isCell(cell)) {
			const copied = { id: op.seriesId, url: op.url, p50: op.p50, p99: op.p99, rate: op.rate, cost: op.cost };
			const want = { id: cell.id, url: cell.url, p50: cell.p50, p99: cell.p99, rate: cell.rate, cost: cell.cost };
			if (JSON.stringify(copied) !== JSON.stringify(want)) say(`${where}'s figures ${JSON.stringify(copied)} are not its timetable cell's ${JSON.stringify(want)}`);
			for (const p of rawCellProblems(cell, def, tree, type!, data.region)) say(`${where}: ${p}`);
			for (const p of mathHourProblems(op, tree, cell.id)) say(`${where}: ${p}`);
		} else if (op.p50 !== null || op.seriesId !== null) say(`${where} has figures, though its timetable row has no Reference-stack cell`);
		const tr = trs[i];
		if (!tr || tr.attributes.get("data-op") !== op.key) return;
		const th = children(tr, "th")[0];
		const wantName = `${op.label}${op.per ? ` per ${op.per}` : ""}`;
		const link = th ? elements(th, (e) => e.tag === "a")[0] : undefined;
		if (!th || normalizeSpace(textOf(th)) !== wantName) say(`${where} is called ${JSON.stringify(th ? normalizeSpace(textOf(th)) : "")}; expected ${JSON.stringify(wantName)}`);
		else if (op.seriesId ? link?.attributes.get("href") !== `/op/${op.benchmark}` : !!link) say(`${where} links ${JSON.stringify(link?.attributes.get("href") ?? null)}; expected ${op.seriesId ? `/op/${op.benchmark}` : "nothing"}`);
		else claim(th);
		const tds = children(tr, "td");
		const machineTd = tds[0];
		if (text0(machineTd) !== (op.machine ?? "—")) say(`${where}'s machine says ${JSON.stringify(text0(machineTd))}; expected ${JSON.stringify(op.machine ?? "—")}`);
		else if (machineTd) claim(machineTd);
		// Each figure as the home timetable says it, independently of the page's own helpers.
		const time = (ns: number | null) => (ns === null ? null : { text: said(duration(ns, {})), title: exactly(duration(ns, {})) });
		// The cost as the timetable's cell says it: per physical core where the cell carries the bases (a single-threaded CPU operation), else the whole box's.
		const costShownHere = op.costKey && op.cost !== null ? costShown(op.costKey, op.cost, isCell(cell) ? cell.core : undefined) : null;
		const want = [
			{ name: "P50", fig: time(op.p50), dash: op.absent ?? "the Method publishes none" },
			{ name: "P99", fig: time(op.p99), dash: op.absent ?? "runs v1 publishes no P99: it times a loop, not single operations" },
			{
				name: "P99/P50",
				fig: (() => {
					const t = tail(op.p50, op.p99);
					return t ? { text: t.text, title: `P99/P50 = ${t.ratio.toFixed(2)}` } : null;
				})(),
				dash: op.absent ?? (op.p99 === null ? "runs v1 publishes no P99: it times a loop, not single operations" : op.p50 === null ? "the Method publishes none" : "no P99/P50: its P50 and P99 give no finite ratio above zero"),
			},
			{ name: "Rate", fig: op.rate === null ? null : { text: said(rate(op.rate)), title: exactly(rate(op.rate)) }, dash: "no rate: the operation moves no bytes at a measured rate" },
			{ name: "Unit cost", fig: costShownHere ? { text: `${costShownHere.short} ${costShownHere.unit}`, title: costShownHere.title } : null, dash: "economics v1 gives this operation no price" },
		];
		want.forEach((w, j) => {
			const td = tds[j + 1];
			const text = text0(td);
			const title = td?.attributes.get("title") ?? null;
			const wantText = w.fig?.text ?? "—";
			const wantTitle = w.fig?.title ?? w.dash;
			if (!td || td.attributes.get("data-label") !== w.name) say(`${where} has no ${w.name} cell where expected`);
			else if (text !== wantText || title !== wantTitle) say(`${where}'s ${w.name} says ${JSON.stringify(text)} (${JSON.stringify(title)}); expected ${JSON.stringify(wantText)} (${JSON.stringify(wantTitle)})`);
			else {
				claim(td);
				claimedTitles.add(td);
				if (!w.fig) dashes += 1;
				else if (w.name === "Unit cost") prices += 1;
				else figures += 1;
			}
		});
	});

	// The estimates: the default workload, from that catalog, before any histogram is held.
	const wantEst = estimates(DEFAULT_WORKLOAD, workloadResult(DEFAULT_WORKLOAD, catalog));
	const ests = elements(body, (e) => e.attributes.has("data-est"));
	const haveNames = ests.map((e) => e.attributes.get("data-est")!).sort();
	const wantNames = Object.keys(wantEst).sort();
	if (haveNames.join() !== wantNames.join()) say(`its estimates are ${JSON.stringify(haveNames)}; expected ${JSON.stringify(wantNames)}`);
	for (const e of ests) {
		const name = e.attributes.get("data-est")!;
		const text = normalizeSpace(textOf(e));
		if (!(name in wantEst)) continue;
		if (text !== normalizeSpace(wantEst[name]!)) say(`its estimate ${name} says ${JSON.stringify(text)}; the scratchpad's arithmetic gives ${JSON.stringify(wantEst[name])} for the default workload`);
		else claim(e);
	}
	// The inputs say the default workload.
	const rows = elements(body, (e) => e.tag === "li" && hasClass(e, "nm-row"));
	const rowsHave = rows.map((li) => {
		const input = elements(li, (e) => e.tag === "input")[0];
		const selected = elements(li, (e) => e.tag === "option" && e.attributes.has("selected")).map((o) => o.attributes.get("value"));
		return `${li.attributes.get("data-row")}|${li.attributes.get("data-mode")}|${input?.attributes.get("value")}|${selected.join("+")}`;
	});
	const rowsWant = DEFAULT_WORKLOAD.rows.map((r) => `${r.op}|${r.mode}|${r.n}|${[r.op, r.mode, ...(r.mode === "volume" ? [r.unit] : [])].join("+")}`);
	if (rowsHave.join() !== rowsWant.join()) say(`its workload's rows are ${JSON.stringify(rowsHave)}; expected the default workload, ${JSON.stringify(rowsWant)}`);
	const presets = elements(body, (e) => e.tag === "button" && e.attributes.has("data-preset"));
	if (presets.map((b) => `${b.attributes.get("data-preset")}|${text0(b)}|${b.attributes.get("aria-pressed")}`).join() !== PRESETS.map((p, i) => `${p.id}|${p.title}|${i === 0}`).join()) say("its presets are not PRESETS, in order, with the first pressed");
	for (const b of presets) {
		const p = PRESETS.find((x) => x.id === b.attributes.get("data-preset"));
		if (p && b.attributes.get("title") === p.note) claimedTitles.add(b);
	}

	// Every other digit: one of the page's fixed words.
	const known = new Set<string>([
		...MATH_OPS.map((o) => o.label),
		...MATH_GROUPS,
		...PRESETS.map((p) => p.title),
		...ASSUMPTIONS,
		...EXCLUDED,
		`${FRAME_LEAD} ${FRAME_TEXT}`,
		"P50",
		"P99",
		"P99/P50",
		"Sum of P50s",
		"Sum of P99s",
	]);
	for (const node of walk(body)) {
		if (isElement(node)) {
			if (node.tag === "script" || node.tag === "style") continue;
			if (!claimed.has(node) && known.has(normalizeSpace(textOf(node)))) claim(node);
			const title = node.attributes.get("title");
			if (title && /\d/.test(title) && !claimedTitles.has(node)) say(`a title this check does not know holds a digit, on ${describe(node)}: ${JSON.stringify(title)}`);
		}
	}
	for (const node of walk(body)) {
		if (isElement(node)) continue;
		const t = normalizeSpace(node.text);
		if (!/\d/.test(t)) continue;
		let at: Node | null = node;
		while (at && !claimed.has(at)) at = at.parent;
		if (!at) say(`a figure this check does not know, in ${describe(node)}: ${JSON.stringify(t)}`);
	}
	return { problems, figures, prices, rounds: 0, dashes, estimates: ests.length };
}

// ---------------------------------------------------------------- the window switch and a P50's flags

/** Each element TAG whose opening tag matches OPEN, in HTML: where it starts and ends, and what it holds. */
function elementsAt(html: string, tag: string, open: RegExp): { start: number; end: number; inner: string; open: string }[] {
	const out: { start: number; end: number; inner: string; open: string }[] = [];
	const starts = new RegExp(open.source, "g");
	for (let m = starts.exec(html); m; m = starts.exec(html)) {
		const tags = new RegExp(`<${tag}\\b|</${tag}>`, "g");
		tags.lastIndex = m.index + m[0].length;
		let depth = 1;
		let end = -1;
		for (let t = tags.exec(html); t; t = tags.exec(html)) {
			if (t[0].startsWith("</")) depth -= 1;
			else depth += 1;
			if (depth === 0) {
				end = t.index + t[0].length;
				break;
			}
		}
		if (end < 0) break;
		out.push({ start: m.index, end, open: m[0], inner: html.slice(m.index + m[0].length, end - `</${tag}>`.length) });
		starts.lastIndex = end;
	}
	return out;
}

const FLAGS_OPEN = /<span\b[^>]*\bclass="flags"[^>]*>/;
const WIN_OPEN = /<div\b[^>]*\bclass="win(?: [^"]*)?"[^>]*>/;

/** What windowUi() found: the page's HTML without the switch and the flags, what was wrong with them, and which Series' flags it holds. */
export type WindowUi = { html: string; problems: string[]; flags: number; switches: number; flagged: Set<string> };

/**
 * Holds PAGE's window switch and every P50's flags to the tree, and takes them out of HTML, so that
 * the rest of the checks read the page's figures alone. A switch must be there when SWITCH is true
 * and the tree gives more than one window (one, its windows those INFO gives, in order, the default
 * pressed, each button's title its bounds), and nowhere else. Every flag must be one FLAGS gives its
 * Series (src/data/windows.ts, treeFlags: its text, kind and title), in its order, and, when it is a
 * link, lead to its finding's card; a Series with flags must show them all.
 */
export function windowUi(html: string, page: string, info: WindowInfo, flags: ReadonlyMap<string, Flag[]>, { switch: wants = false } = {}): WindowUi {
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${page}: ${what}`);
	const cut: [number, number][] = [];
	const flagged = new Set<string>();
	let flagCount = 0;
	for (const at of elementsAt(html, "span", FLAGS_OPEN)) {
		cut.push([at.start, at.end]);
		const sid = /\bdata-s="([^"]*)"/.exec(at.open)?.[1] ?? "";
		const want = flags.get(sid) ?? [];
		const shown = elements(parseHtml(`<body>${at.inner}</body>`), (e) => hasClass(e, "flag"));
		const have = shown.map((e) => `${(e.attributes.get("class") ?? "").split(/\s+/).find((c) => c.startsWith("flag-")) ?? ""}|${normalizeSpace(textOf(e))}|${e.attributes.get("title") ?? ""}`);
		const expected = want.map((f) => `flag-${f.k}|${f.t}|${f.h}`);
		if (have.join("\n") !== expected.join("\n")) say(`the flags of Series ${sid} are ${JSON.stringify(have)}; expected ${JSON.stringify(expected)}`);
		shown.forEach((e, j) => {
			const f = want[j];
			if (e.tag === "a" && (!f?.f || e.attributes.get("href") !== `/findings#f-${f.f}`)) say(`the flag ${JSON.stringify(normalizeSpace(textOf(e)))} of Series ${sid} links ${JSON.stringify(e.attributes.get("href"))}; expected its finding's card`);
		});
		flagged.add(sid);
		flagCount += shown.length;
	}
	const wins = elementsAt(html, "div", WIN_OPEN);
	const expectSwitch = wants && info.available.length > 1;
	if (wins.length !== (expectSwitch ? 1 : 0)) say(`it has ${wins.length} window switches; expected ${expectSwitch ? 1 : 0}`);
	for (const at of wins) {
		cut.push([at.start, at.end]);
		const doc = parseHtml(`<body>${at.inner}</body>`);
		const buttons = elements(doc, (e) => e.tag === "button");
		const have = buttons.map((b) => `${normalizeSpace(textOf(b))}|${b.attributes.get("aria-pressed")}|${b.attributes.get("title")}`);
		const want = info.available.map((w: SiteWindow) => `${WINDOW_LABELS[w].short}|${w === info.default ? "true" : "false"}|${windowTitle(info, w)}`);
		if (have.join("\n") !== want.join("\n")) say(`its window switch is ${JSON.stringify(have)}; expected ${JSON.stringify(want)}`);
		if (elements(doc, (e) => hasClass(e, "win-state")).length > 0) say("its window switch says it is loading or failed, on load");
	}
	cut.sort((a, b) => a[0] - b[0]);
	let out = "";
	let from = 0;
	for (const [a, b] of cut) {
		if (a < from) continue;
		out += html.slice(from, a);
		from = b;
	}
	out += html.slice(from);
	return { html: out, problems, flags: flagCount, switches: wins.length, flagged };
}

/** Of the Series FLAGS gives flags, those whose flags PAGE should show but does not (UI, windowUi's), each a problem. */
const unflagged = (page: string, ui: WindowUi, ids: Iterable<string>, flags: ReadonlyMap<string, Flag[]>) =>
	[...new Set(ids)].filter((id) => (flags.get(id)?.length ?? 0) > 0 && !ui.flagged.has(id)).map((id) => `${page}: the P50 of Series ${id} shows none of its flags (${flags.get(id)!.map((f) => f.t).join(", ")})`);

/**
 * Every check of the site built into DIR from TREE (see the comment at the top): each page's figures
 * in the tree's default window (src/data/windows.ts, windowedTree), but the scratchpad's, which are
 * of every Run; and every page's window switch and flags (windowUi). Returns the problems and a line of what was checked.
 */
export function checkSite(dir: string, tree: Tree, treeDir = tree.dir): { problems: string[]; lines: string[] } {
	const { view, info, flags } = viewOf(tree);
	const problems: string[] = [];
	const lines: string[] = [];
	let flagCount = 0;
	let switches = 0;
	/** The page FILE in DIR, its switches and flags counted (each page's check holds them to the tree); null when it is missing. */
	const read = (file: string): { html: string } | null => {
		const path = join(dir, file);
		if (!existsSync(path)) return null;
		const html = readFileSync(path, "utf8");
		const ui = windowUi(html, file, info, flags);
		flagCount += ui.flags;
		switches += ui.switches;
		return { html };
	};
	for (const page of PAGES) {
		const got = read(page.file);
		if (!got) {
			problems.push(`${page.file} is missing (run \`bun run build\` first)`);
			continue;
		}
		const result = checkFigures(got.html, tree, page.file, { home: page === HOME, regions: page === REGIONS });
		problems.push(...result.problems);
		lines.push(`${page.file}: ${result.figures} figures, ${result.dashes} dashes, ${result.prices} prices, ${result.rounds} rounds`);
	}
	// The operation pages: one for each benchmark of the tree, and no other.
	const built = opPages(dir).map((p) => p.path.slice("/op/".length));
	const benchmarks = opBenchmarks(tree.seriesList.series);
	for (const b of benchmarks.filter((b) => !built.includes(b))) problems.push(`op/${b}/index.html is missing: the tree has Series of ${b}`);
	for (const b of built.filter((b) => !benchmarks.includes(b))) problems.push(`op/${b}/index.html is a page for ${b}, of which the tree has no Series`);
	let opFigures = 0;
	for (const b of benchmarks.filter((b) => built.includes(b))) {
		const file = `op/${b}/index.html`;
		const got = read(file)!;
		const result = checkOpFigures(got.html, tree, b, REPOSITORY);
		problems.push(...result.problems);
		opFigures += result.figures;
	}
	lines.push(`${built.length} operation pages: ${opFigures} figures`);
	// The showdowns: the index, and each showdown.
	let compareFigures = 0;
	let compareDashes = 0;
	for (const [slug, file] of [[null, COMPARE.file] as const, ...SHOWDOWN_PAGES.map((p) => [p.path.slice("/compare/".length), p.file] as const)]) {
		const got = read(file);
		if (!got) {
			problems.push(`${file} is missing (run \`bun run build\` first)`);
			continue;
		}
		const result = checkCompareFigures(got.html, tree, slug, REPOSITORY);
		problems.push(...result.problems);
		compareFigures += result.figures;
		compareDashes += result.dashes;
	}
	lines.push(`${SHOWDOWN_PAGES.length + 1} showdown pages: ${compareFigures} figures, ${compareDashes} dashes`);
	// The machine pages: the directory, and a profile for each type the newest price file names, and no other.
	const machineData = siteData(view);
	const builtTypes = machinePages(dir).slice(1).map((p) => p.path.slice("/machines/".length));
	const priced = machineData.machines.map((m) => m.instanceType);
	if (!existsSync(join(dir, MACHINES.file))) problems.push(`${MACHINES.file} is missing (run \`bun run build\` first)`);
	for (const t of priced.filter((t) => !builtTypes.includes(t))) problems.push(`machines/${t}/index.html is missing: the newest price file names ${t}`);
	for (const t of builtTypes.filter((t) => !priced.includes(t))) problems.push(`machines/${t}/index.html is a page for ${t}, which the newest price file does not name`);
	let machineFigures = 0;
	let machineDashes = 0;
	let machinePrices = 0;
	for (const t of [null, ...priced.filter((t) => builtTypes.includes(t))]) {
		const file = t ? `machines/${t}/index.html` : MACHINES.file;
		const got = read(file);
		if (!got) continue;
		const result = checkMachineFigures(got.html, tree, t);
		problems.push(...result.problems);
		machineFigures += result.figures;
		machineDashes += result.dashes;
		machinePrices += result.prices;
	}
	lines.push(`${builtTypes.length + 1} machine pages: ${machineFigures} figures, ${machineDashes} dashes, ${machinePrices} prices`);
	// The findings.
	{
		const got = read(FINDINGS.file);
		if (!got) problems.push(`${FINDINGS.file} is missing (run \`bun run build\` first)`);
		else {
			const result = checkFindingsFigures(got.html, tree, dir);
			problems.push(...result.problems);
			lines.push(`${FINDINGS.file}: ${result.cards} findings, ${result.figures} figures and counts`);
		}
	}
	// The scratchpad.
	{
		const got = read(MATH.file);
		if (!got) problems.push(`${MATH.file} is missing (run \`bun run build\` first)`);
		else {
			const result = checkMathFigures(got.html, tree);
			problems.push(...result.problems);
			lines.push(`${MATH.file}: ${result.figures} catalog figures, ${result.prices} unit costs, ${result.dashes} dashes, ${result.estimates} estimates of the default workload`);
		}
	}
	// Every table of every page: its heads sort, and a P50 and a P99 come with their ratio.
	{
		const files = new Set<string>([...PAGES.map((p) => p.file), ...built.map((b) => `op/${b}/index.html`), COMPARE.file, ...SHOWDOWN_PAGES.map((p) => p.file), MACHINES.file, ...builtTypes.map((t) => `machines/${t}/index.html`), FINDINGS.file, MATH.file, ...docsPageFiles(dir)]);
		let tables = 0;
		for (const file of files) {
			const path = join(dir, file);
			if (!existsSync(path)) continue;
			const html = windowUi(readFileSync(path, "utf8"), file, info, flags, { switch: true }).html;
			tables += (html.match(/<table\b/g) ?? []).length;
			problems.push(...tableProblems(html, file));
		}
		lines.push(`${tables} tables on ${files.size} pages, the documentation's included: each sortable but ${UNSORTED_TABLES.join(", ")} and the documentation's references and prose (src/docs/tables.ts), and every P50 and P99 of the site's own figures with their ratio`);
	}
	lines.push(`the window switch on ${switches} pages (${info.available.join(", ")}; ${info.default} on load) and ${flagCount} flags on the P50s, each the tree's`);
	void treeDir;
	return { problems, lines };
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const treeDir = treeArgument(argv);
	if (!treeDir) {
		console.error(`${NO_TREE}\nThe figures are checked against the tree the site was built from.`);
		process.exit(2);
	}
	const words = argv.filter((arg, i) => !arg.startsWith("--tree") && argv[i - 1] !== "--tree");
	const dir = resolve(words[0] ?? join(import.meta.dir, "..", "dist", "client"));
	const tree = readTree(treeDir);
	const { problems, lines } = checkSite(dir, tree, treeDir);
	if (problems.length > 0) {
		for (const problem of problems) console.error(problem);
		process.exit(1);
	}
	console.log(`${lines.join("; ")}: every one as the tree at ${treeDir} holds it (newest Run ${tree.index.newest_run_started_at})`);
}
