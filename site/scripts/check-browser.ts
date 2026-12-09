/**
 * A quick browser smoke test of the built site, by the `site` workflow and by hand:
 *
 *     bun run check:browser [DIR]     (DIR defaults to dist/client)
 *
 * It serves DIR as a static host would, on 127.0.0.1 at a free port, and loads /, /regions,
 * /docs/, up to three operation pages (/op/<benchmark>, those OP_PATHS names that DIR has, else
 * the first it has), the showdowns (COMPARE_PATHS) and the machine pages (MACHINE_PATHS), those DIR has, and
 * /findings, /math, /blog and its first post (BLOG_PATHS) (when DIR has them) in
 * Playwright's Chromium (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, when set, names the
 * browser) at desktop size (1440×900) and phone size (390×844):
 *
 *  1. No console error, no uncaught error, no request that fails or answers 400 or more, and no
 *     request to another origin, the data API's included (each is refused, and counted): a page
 *     fetches a Series file only when the reader points at or opens a row. When DIR has a drawers
 *     pack (assets/drawers-<hash>.json, scripts/drawers-pack.ts), /, /regions and /math fetch it
 *     once, same-origin, after they load, and no other page does; and what an open drawer asks of
 *     the data API beside it (a month of a Series' Runs, a Series' own file for the pooled
 *     histograms the pack leaves out) is played: a month without points, the pack's entry with a
 *     histogram made up from each tally's own figures.
 *  2. The application takes the page over: the performance mark "hydrated" (src/app.tsx).
 *  3. At 390 px wide, no horizontal scroll of the page (a wide table may scroll in its own box),
 *     and no two tick labels of a chart's x axis overlapping.
 *  4. At desktop size, the header's links change the page in place: / → /regions → /docs/ → /,
 *     with no new document.
 *  4b. When DIR has window packs (assets/window-*.json, scripts/window-packs.ts), at desktop size:
 *     on /, picking another window in the switch says it in the address (?window=) with no new
 *     document, fetches that window's pack of / once, same-origin, and shows the page in it (its
 *     button pressed, the switch saying no "loading…" or failure); the header's "Regions" then
 *     keeps the window, in place, fetching /regions' pack of it once; and picking the window the
 *     pages were rendered in again fetches nothing and drops ?window= from the address.
 *  5. At desktop size, a row's drawer on / leads to the row's operation page in place: open the
 *     first row with a figure, follow "Explore all variants →", and land on /op/<benchmark> with
 *     no new document. Opening a row fetches its Series file from the data API; here that request
 *     is refused without counting, and so is the console's word that it failed; with a drawers
 *     pack, the drawer has its file from it, and a request to the data API before the operation
 *     page counts (the operation page may fetch a variant the pack does not hold).
 *  6. With a drawers pack, at both sizes: drawers open from it at once, asking the data API for
 *     nothing it holds. On /, every row's drawer opens with its figures (no "Loading…"), on another machine
 *     too, and a cross-region row's drawer on each destination; then /regions, in place, without
 *     fetching the pack again, its first cells' drawers likewise; and at 390 px no sideways scroll.
 *  7. At both sizes, on /regions: each measure (src/regions/said.ts's MEASURES) and each of its
 *     options and percentiles shows the 7×7 matrix with its own caption, the first cell with a
 *     figure opens its drawer (from the pack, when DIR has one: nothing asked of the data API;
 *     else its file's request is refused without counting), the Same AZ vs cross AZ card is
 *     there, and at 390 px nothing scrolls sideways.
 *     Then each of the other views (src/regions/said.ts's VIEWS: Reciprocity, Given vs received,
 *     Same vs cross) for every one of those choices: its chart drawn (a mark for each pair or
 *     Region with figures, or its word that there are none), within its box, no two of its labels
 *     overlapping, and at 390 px nothing scrolling sideways; for each view and measure, a click on
 *     its first mark of a cell with a Series opens that cell's drawer, and on Reciprocity the drawer's "Show B → A" turns it
 *     round, the keyboard's focus staying on that button, and Close gives the focus back to the
 *     mark that opened the drawer. No mark that opens nothing is a button or takes the focus; every
 *     pair has a row of Reciprocity's table and every Region with a same-Region figure a button in
 *     Given vs received's, which opens its drawer. Reciprocity's readout is always of the matrix
 *     shown: a pair focused under TCP RTT, then Throughput chosen, says Throughput's figures. At
 *     1280 and at 390 px wide, every view and every choice of the controls leaves the top of the
 *     view, of its plot (and of the heatmap's table) where it was: the controls keep their rows
 *     whatever is chosen, so nothing below them moves; and at 390 px nothing scrolls sideways.
 *  8. At desktop size, the showdowns change the page in place: / → the header's "Compare" →
 *     the first card's showdown → its first entry's operation page, with no new document, and no
 *     request to the data API before the operation page (where the pointer, resting on a row after
 *     the click, may prefetch its Series file: refused without counting, as in 5).
 *  8b. The race charts (src/race/RaceChart.tsx), with the data API answered by a made-up Series
 *     (RACE_FILE): on the showdowns that race and RACE_OPS, at both sizes, each race's freeze-frame
 *     (each ball where the built page put it), its lanes within its box and not overlapping, and
 *     axe-core's WCAG 2.1 A and AA rules on it; at desktop size, Play, Pause, Reset, P99, 1× real
 *     time and Live tail, with no request to the data API before Live tail is pressed. RACE_NONE
 *     draw no race. On /regions' Race view, at both sizes, from each Region at TCP RTT: a lane a
 *     destination, each named from its Region, a click and Enter opening its pair's drawer, Close
 *     giving the focus back to the lane, and to it still when P99 is chosen with its drawer open;
 *     one slow motion for P50, P99 and P99.9 of each latency matrix, its Live tail taking the lanes'
 *     own Series files (played, as in 1) and none before it is pressed; a throughput race offers no
 *     Live tail and runs in real time. With motion allowed, /compare/s3#small starts paused, plays
 *     once Play is pressed, runs no frames off screen and runs them again back on it; paused,
 *     scrolling starts nothing. A live tail whose histograms arrive late and one at a time sends no
 *     lane's counter back. The speed slider: at desktop size, with every race's controls, a slider
 *     named Speed at 1×, its keys hopping to 2×, 10× and 0.1×, the caption and the streaks following,
 *     no paused ball moved by it, a double click on its readout, 1× real time and Slow-mo bringing it
 *     back to 1×; on an operation page, at P50 and in a live tail, 10× counting many times the
 *     crossings of 0.1× in the same time, no counter going back as the speed changes. The race's
 *     controls at 1280 and 390 px, dark and light, within the chart and passing axe-core. On
 *     /compare/s3 in both schemes, a race lane's name and figure, selected, show their glyphs on
 *     the selection (an SVG text's fill turns with ::selection).
 *  9. At desktop size, the machine pages change the page in place: / → the header's "Machines" →
 *     a click on c8i.2xlarge's row (not its link: the row itself leads there) → its profile's first
 *     operation's page, with no new document and no request to the data API before the operation
 *     page. The machine pages (MACHINE_PATHS, those DIR has) are among the pages of 1 to 3.
 * 10. At both sizes, on /findings: the kind filters All and each of the four kinds, and the
 *     severity filters, each showing as many cards as its count says, every card of its kind and
 *     severity (or the empty state, when it says 0), and a benchmark of its filter narrowing the
 *     cards to that benchmark's, with no request to the data API or any other
 *     origin, and at 390 px nothing scrolling sideways; then at desktop size, / → the header's
 *     "Findings" → the first card's operation page in place, with no new document.
 * 11. On /math, at desktop size in the dark scheme and at phone size in the light: the framing is
 *     shown, the address says nothing until the reader changes something, and (with a drawers pack)
 *     the first preset's fan-out reads its histogram from the pack; each preset makes its rows,
 *     is pressed, and puts the workload in the address; a row added and two removed; a quantity
 *     changed moves its row's figure and the address; a shared address opens its workload, and a
 *     hostile one the default workload with nothing run or put on the page; no request to any other
 *     origin, and at 390 px nothing scrolling sideways. Then, at desktop size, /docs/ → the footer's
 *     "Math" → /math in place, with no new document.
 * 12. When DIR has the Run inspector (runs/index.html), at both sizes, against a data API played
 *     by the check (every request to it answered here, from FIXTURE_RUN and its blobs; nothing
 *     reaches the network): /runs/<id> of a Run whose file is on the day after its ID's (as for a
 *     Run launched a moment before midnight) finds it there, shows its facts, its compiler and its
 *     parameters; "Show events" shows the stream's summary with its failure flagged and its lines;
 *     "Show environment dump" lists the sections, "Expand all" opens them with their sources, and
 *     the filter narrows them; at 390 px nothing scrolls sideways; no console error but the
 *     browser's words for the 403 and 404 the API is played to answer, no uncaught error. A Run the
 *     API has on no day says so, with Retry, which finds it once the API has it; a network failure
 *     says so too, with Retry. At desktop size, from /runs: the lookup takes a pasted Run ID to its
 *     page, and a recent Run's link changes the page in place (no new document), asking nothing of
 *     the data API before the click; /runs/index.html, the page's own file, is the lookup too (no
 *     data-run, no Run named "index.html"), asking nothing of the data API; and leaving a Run whose
 *     stream is still loading gives the request up.
 * 13. With a drawers pack, at desktop size, on /regions: the first drawer whose histogram (from its
 *     Series' own file, played as in 1) has a
 *     tail past P99 (its Range control offering P1–P99, P0.1–P99.9 and Max): in Log and in Linear, Max →
 *     P1–P99 → P0.1–P99.9 → Max, each pressed when chosen, P99.9's mark on the plot but at P1–P99, the legend
 *     saying P99.9 throughout, a note of the ops left off at P1–P99 and P0.1–P99.9 when bins are and none
 *     at Max, at least two tick labels, every tick and mark inside the axis; then P1–P99 chosen
 *     holds for the next cell's drawer, and P0.1–P99.9 chosen shows Max on a cell without P99.9 and
 *     P0.1–P99.9 again back on the first. Then at 390 px wide, in Log and Linear at each range: at least
 *     two tick labels, none clipped by the axis's edges and no two overlapping.
 * 14. With a drawers pack, at desktop size: P1–P99 chosen in a drawer on /regions holds on its
 *     operation page, reached in place by "Explore all variants →": the overlay of the checked
 *     rows' histograms (their Series' own files, played as in 1) shows P99 pressed.
 * 15. At both sizes, on /machines (when DIR has it): it loads sorted by $/hr, ascending, and only
 *     that head says so (aria-sort); then for each sortable column (src/machines/said.ts's
 *     DIRECTORY_SORTS), two clicks at one point of its head: the first sorts by it in its first
 *     direction, the second turns it round, its arrow shown each time, the dashes (and, under
 *     Local disk, the types with no instance store) last both ways, and no head's button or label
 *     moving by any amount.
 * 16. At desktop size, on /: the timetable's head is above the fold, and the page stands where it
 *     stands without JavaScript. When the page has "Latest runs" (a tree without recent_rounds
 *     builds none), it says each round's age ("4 hours ago") once the page is running, and again
 *     after / → /regions → / in place; the built page, read without JavaScript, says none (the age
 *     moves nothing).
 * 17. At both sizes, on a documentation page, "Copy page" (src/docs/Page.tsx): offered, it says
 *     "Copying" while the Markdown comes (its fetch held), then "Copied", the Markdown on the
 *     clipboard, then "Copy page" again after COPY_SHOWN_FOR; refused by the clipboard, "Copy
 *     failed", then "Copy page" again. One label seen at a time, which names the button, and no
 *     text shown beside it; disabled (aria-disabled) but while offered, a click then fetching
 *     nothing; and the button, "View as Markdown" and the breadcrumb moving by no amount in any
 *     state. Then copied, another page in place offers it at once, and the first page's timer,
 *     falling due while the next page's copy is under way, leaves that copy alone. And a copy
 *     dropped (the reader gone to another page while its Markdown was held) writes nothing: the
 *     page copied since keeps the clipboard when the dropped page's Markdown comes, whether the
 *     copy writes a ClipboardItem or (no clipboard.write) the text.
 * 18. At 1280×800 and 1440×900, on a documentation page (DOCS_PAGE, else /docs/): at the top of the
 *     page, the list of pages scrolled to its end shows its last link whole, above the fold; and
 *     with the page scrolled down, the list stuck to the top of the window, its last link whole too.
 * 19. At both sizes and at 1100 px, the other sortable tables (src/tables/SortHead.tsx): every
 *     showdown section's on /compare/nvme-vs-ebs, the Series table of /op/http_get, every
 *     subsystem table of /machines/c8i.2xlarge, the Reciprocity and Given vs received tables of
 *     /regions, every group of /math's catalog (on a phone, its cards and the row of buttons above
 *     them that sort them), and the tables that compare things on every documentation page that
 *     has one, found in the build (docsSorted; src/docs/tables.ts). Each loads in its own order, no head saying it is sorted by it, but
 *     Reciprocity's (the most uneven pair first). Before any click, every row's words and, column
 *     by column, the value it sorts by are read from its cells alone, never from the page's sort:
 *     a time or a rate the first figure of the cell's title (every digit, in the unit shown), a unit
 *     cost its dollars (from its title) grouped by the unit the cell shows (per core or not), a Runs cell its counted and failed Runs,
 *     P99/P50 the row's P99 over its P50, words as shown, and a column of words that all start with a
 *     figure by that figure (a documentation table's: a time of day by its hours and minutes, a
 *     range by its first figure, times, rates and IOPS each in their own group). Then for each head, two clicks at one
 *     point of it: the first sorts by it in the direction its arrow showed (or turns round the
 *     order it loaded in), the second turns it round, the head alone saying so (aria-sort) with its
 *     arrow shown, no head's button or label moving by any amount, and the rows, body by body, in
 *     exactly the order those values give (a dash last both ways, unit costs by unit, each unit
 *     where the rows first show it; ties in the table's own order, in any order only where the
 *     cells give their figures rounded or the table loaded sorted). Then from the keyboard: each
 *     head's button, focused, is on top where it is (no sticky column over it) and whole inside
 *     the box that scrolls it, and Enter sorts by it. Wherever a table shows a P50 and a P99 it
 *     shows P99/P50, each row's "×N.N" and its title "P99/P50 = N.NN" the row's own P99 over its own
 *     P50 as their cells' titles give them, else a dash. And at each width the page itself never
 *     scrolls sideways: a table wider than the page scrolls inside its own box.
 * 20. At desktop size, every click finds its page's chunk loaded ahead (src/app.tsx: the router's
 *     eagerPreload, once the page has loaded and the browser is idle, and again for the links of
 *     each page reached in place): from /, after what loads ahead has come before each click, the
 *     header's "Compare" → a showdown → its first operation page → "Regions" → "Machines" → a
 *     machine's profile → "Docs" → a documentation page → "Blog" → a post → "Compare" → the footer's "Math" → the
 *     wordmark (/) → a row's drawer's "Explore all variants →" (a link made after the page
 *     loaded) → its operation page (each step where DIR has its pages), with no script on its way
 *     at the click, and none on its way at any moment between a click and the address changing
 *     (none asked for then, none asked for before and still coming), and no new document. And with Save-Data, / loads
 *     no script ahead, and its header's "Compare" still changes the page in place.
 *     A click's moment is when its button went down (a link is taken then, src/press.ts), or the
 *     click itself for the keyboard's Enter.
 * 21. At desktop size, the fonts: each blog page set in Geist Serif (its built <html> has
 *     data-serif), loaded cold, preloads Geist Serif and shows its first frame in it, not in the
 *     fallback faces; / does not hold its first frame for Geist Serif, loads it (and the other
 *     scheme's pixel face) only after its load event, so the tab's spinner is not kept going, and
 *     has it within 15 s; with Save-Data, / has not loaded it 6 s after loading.
 * 22. At desktop size, a press on a link: the button down on the header's "Docs" changes the
 *     address before it comes up, adding one entry to the history; Enter on a focused link
 *     changes the page in place; a middle click and a click with Control leave the page where it
 *     is; a press on "View as Markdown" (target="_self") changes nothing while the button is down.
 *     Then the documentation page → "Blog" → its first post → its breadcrumb's "Blog", in place, "Blog" marked in the
 *     header.
 *
 * Exit 0 when every check passes, 1 when one fails (each failure listed).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page, type Request } from "playwright";
import { MATH_PATH, PRESETS } from "../src/math/math";
import { RUN_PAGE, RUN_PAGE_ADDRESS } from "../../infra/site/site-functions";
import { COPY_LABELS, COPY_SHOWN_FOR } from "../src/docs/sections";
import { DIRECTORY_SORTS } from "../src/machines/said";
import { MEASURES, PCTS, VIEWS } from "../src/regions/said";
import { SHOWDOWNS } from "../src/data/compare";
import { OP_META } from "../src/data/ops";
import { BALL_R } from "../src/race/math";
import { binOf } from "../../methods/requests/v1/numbers";

const PATHS = ["/", "/regions", "/docs/"];
/** Every choice of the /regions controls: each measure, its option (the group and the pill) and its percentile. */
const REGION_CHOICES = MEASURES.flatMap((m) => {
	const options = m.id === "throughput" ? (["16", "64"] as const).map((o) => ["rg-conns", o] as const) : m.id === "warm" || m.id === "aged" ? (["reused", "new"] as const).map((o) => ["rg-connection", o] as const) : [null];
	const pcts = m.id === "throughput" ? [null] : PCTS.map((p) => p.pill);
	return options.flatMap((option) => pcts.map((pct) => ({ measure: m.pill, option, pct, where: [m.pill, option?.[1], pct].filter(Boolean).join(", ") })));
});
/** Presses the pills of CHOICE on PAGE. */
async function choose(page: Page, choice: (typeof REGION_CHOICES)[number]) {
	const pill = (group: string, name: string) => page.locator(`.pills[aria-labelledby="${group}"]`).getByRole("button", { name, exact: true });
	await pill("rg-measure", choice.measure).click();
	if (choice.option) await pill(choice.option[0], choice.option[1]).click();
	if (choice.pct) await pill("rg-pct", choice.pct).click();
}
/** The operation pages loaded when DIR has them: one of each kind (sweep, Service, machine). */
const OP_PATHS = ["/op/disk_read_io_uring", "/op/http_get", "/op/hash"];
/** The showdowns loaded when DIR has them: the index, and every showdown (sweeps, a ladder, the most tables). */
const COMPARE_PATHS = ["/compare", ...SHOWDOWNS.map((show) => `/compare/${show.slug}`)];
/** The machine pages loaded when DIR has them: the directory, a profile with every group measured, and one with no Series yet. */
const MACHINE_PATHS = ["/machines", "/machines/c8i.2xlarge", "/machines/m6id.2xlarge"];
/** The findings page, loaded when DIR has it. */
const FINDINGS_PATH = "/findings";
/** Its kind filters, as their data-kind gives them: every kind, then each of the four. */
const FINDING_KINDS = ["all", "cloud_drift", "code_or_kernel_shift", "multimodal_levels", "best_value"];
const SEVERITIES = ["all", "high", "medium", "info"];
/** The scratchpad's presets: each one's id, how many rows it makes, and the first's operations (the default workload). */
const PRESET_IDS = PRESETS.map((p) => p.id);
const PRESET_ROWS: Record<string, number> = Object.fromEntries(PRESETS.map((p) => [p.id, p.workload.rows.length]));
const PRESET_FIRST = PRESETS[0]!.workload.rows.map((r) => r.op).join();
/** The Run inspector's page, loaded when DIR has it: with no Run, it asks the data API for nothing. */
const RUNS_PATHS = ["/runs"];

const DOCS_PAGE = "/docs/glossary/";
/** The blog's pages, loaded when DIR has them: the list of posts, and the first post (set in Geist Serif). */
const BLOG_PATHS = ["/blog", "/blog/what-is-ledgermath"];
const API = "https://api.ledgermath.com";
/** The drawers pack's address, and the pages that fetch it once they have loaded (the scratchpad for its fan-outs' histograms). */
const PACK = /^\/assets\/drawers-[0-9a-f]{12}\.json$/;
const PACK_PAGES = ["/", "/regions", MATH_PATH];

/** Whether ROOT has a drawers pack. */
const hasPack = (root: string) => existsSync(join(root, "assets")) && readdirSync(join(root, "assets")).some((name) => PACK.test(`/assets/${name}`));

type Loose = Record<string, any>;

/** The files of ROOT's drawers pack, by each one's address in the API; none without one. */
function packFiles(root: string): Map<string, Loose> {
	const dir = join(root, "assets");
	const name = existsSync(dir) ? readdirSync(dir).find((n) => PACK.test(`/assets/${n}`)) : undefined;
	if (!name) return new Map();
	const json = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, Loose>;
	return new Map(Object.values(json).map((f) => [f.url as string, f]));
}
/** The drawers pack of the site being checked (checkBrowser sets it). */
let PACK_FILES = new Map<string, Loose>();
/** A month of a Series' Runs in the data API, which an open drawer fetches when its window reaches back past the newest points (src/home/runpoints.ts). */
const MONTH_FILE = /^https:\/\/api\.ledgermath\.com\/v1\/series\/[0-9a-f]+\/\d{4}-\d{2}\.json$/;
/**
 * Whether URL is what an open drawer asks of the data API beside the drawers pack
 * (src/home/loader.ts, take): a month of a Series' Runs, which no pack holds, or a Series' own file
 * whose pack entry leaves its pooled histograms out (deferred).
 */
const isDrawerRead = (url: string) => MONTH_FILE.test(url) || !!PACK_FILES.get(url)?.deferred;

/** A histogram made up for tally T from its own figures (its bins at its min, percentiles and max), so that a drawer has one to draw. */
function madeUpHistogram(t: Loose): [number, number][] | undefined {
	const at = ["min", "p50", "p90", "p95", "p99", "p99.9", "max"].map((k) => t[k] ?? t[`${k.replace(".", "_")}_ns`]).filter((v): v is number => typeof v === "number" && v > 0);
	if (at.length === 0) return undefined;
	const counts = [5, 50, 20, 10, 8, 4, 1];
	const bins = new Map<number, number>();
	at.map((v) => Math.round(v)).forEach((v, i) => bins.set(binOf(v), (bins.get(binOf(v)) ?? 0) + counts[i]!));
	return [...bins].sort((a, b) => a[0] - b[0]);
}

/** A Series' own file as the data API is played to answer it: its pack entry, every pooled tally with a made-up histogram. */
function wholeOf(entry: Loose): Loose {
	const file = structuredClone(entry);
	delete file.deferred;
	for (const d of Object.values((file.derivations ?? {}) as Loose))
		for (const tallies of [d?.pool?.metrics, d?.pool?.phases]) for (const t of Object.values((tallies ?? {}) as Loose)) if (t && typeof t === "object" && !t.histogram) t.histogram = madeUpHistogram(t);
	return file;
}

/** The operation pages of ROOT to load: those OP_PATHS names that it has, else the first it has. */
function opPaths(root: string): string[] {
	const dir = join(root, "op");
	if (!existsSync(dir)) return [];
	const has = (path: string) => existsSync(join(root, path.slice(1), "index.html"));
	const named = OP_PATHS.filter(has);
	if (named.length) return named;
	const first = readdirSync(dir).sort().map((name) => `/op/${name}`).find(has);
	return first ? [first] : [];
}
const SIZES = [
	{ name: "desktop", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false },
	{ name: "phone", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true },
];

/** A narrower desktop, between the two: where the showdowns' and the profiles' tables are wider than the page and /math's catalog is near its own width. */
const MID = { name: "1100 px", viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1, isMobile: false };

/** Every documentation page the build wrote under ROOT with a table that sorts (src/docs/tables.ts: the tables that compare things), by its address. */
function docsSorted(root: string): string[] {
	const out: string[] = [];
	const walk = (rel: string) => {
		for (const name of readdirSync(join(root, rel)).sort()) {
			const child = `${rel}/${name}`;
			if (statSync(join(root, child)).isDirectory()) walk(child);
			else if (name === "index.html" && readFileSync(join(root, child), "utf8").includes(' data-sort="')) out.push(`/${rel}`);
		}
	};
	if (existsSync(join(root, "docs"))) walk("docs");
	return out;
}

/** Serves ROOT as a static host would: a directory's index.html for the directory, the Run inspector's page for a Run's address (infra/site/site-functions.ts), 404 for anything else. */
function serve(root: string) {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			let path: string;
			try {
				path = decodeURIComponent(new URL(request.url).pathname);
				if (new RegExp(RUN_PAGE_ADDRESS).test(path)) path = RUN_PAGE;
			} catch {
				return new Response("Bad request", { status: 400 });
			}
			let file = resolve(root, `.${path}`);
			if (file !== root && !file.startsWith(`${root}/`)) return new Response("Not found", { status: 404 });
			if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
			if (!existsSync(file)) return new Response("Not found", { status: 404 });
			return new Response(Bun.file(file));
		},
	});
	return { origin: server.url.href.replace(/\/$/, ""), stop: () => server.stop(true) };
}

/**
 * Records on PAGE console errors, uncaught errors, failed requests, and requests to another origin
 * (refused), and counts documents; with a drawers pack, plays what an open drawer asks of the data
 * API beside it (isDrawerRead), and counts those.
 */
async function watch(page: Page, origin: string, quiet?: string) {
	const seen = { problems: [] as string[], documents: 0, packs: 0, packsDone: 0, drawerReads: 0 };
	const isQuiet = (url: string) => !!quiet && url.startsWith(`${quiet}/`);
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(data|blob|about):/i.test(url) || new URL(url).origin === origin) return route.continue();
		if (!isQuiet(url)) seen.problems.push(`request to another origin: ${url}`);
		return route.abort("blockedbyclient");
	});
	// What an open drawer asks of the data API beside the pack, played (and counted, not a problem): a
	// month as one without points, a Series' own file as its pack entry with made-up histograms.
	if (PACK_FILES.size > 0)
		await page.route(`${API}/v1/series/**`, (route) => {
			const url = route.request().url();
			const cors = { "access-control-allow-origin": "*" };
			if (MONTH_FILE.test(url)) {
				seen.drawerReads++;
				return route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify({ schema: "ledgermath.api.series-month/1", url, derivations: {} }) });
			}
			const entry = PACK_FILES.get(url);
			if (entry?.deferred) {
				seen.drawerReads++;
				return route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(wholeOf(entry)) });
			}
			return route.fallback();
		});
	page.on("console", (m) => m.type() === "error" && !isQuiet(m.location().url) && seen.problems.push(`console error: ${m.text()}`));
	page.on("pageerror", (e) => seen.problems.push(`uncaught error: ${e.message}`));
	page.on("requestfailed", (r) => new URL(r.url()).origin === origin && seen.problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`));
	page.on("response", (r) => r.status() >= 400 && seen.problems.push(`${r.status()} for ${r.url()}`));
	page.on("request", (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && seen.documents++);
	const isPack = (url: string) => new URL(url).origin === origin && PACK.test(new URL(url).pathname);
	page.on("request", (r) => isPack(r.url()) && seen.packs++);
	page.on("requestfinished", (r) => isPack(r.url()) && seen.packsDone++);
	return seen;
}

/** Waits until DRAWER has its file, and its histogram (the Series' own file, when the pack leaves it out) is drawn or said to be none. */
const histogramSettled = (drawer: Locator) => drawer.locator('.ins-dist:not([data-hist="loading"]), .ins-main > .ins-title').first().waitFor({ timeout: 10000 }).then(() => drawer.locator('.ins-dist[data-hist="loading"]').waitFor({ state: "detached", timeout: 10000 }));

/** Waits until the page has fetched the drawers pack, or says it did not within 10 s. */
async function packIn(page: Page, seen: Awaited<ReturnType<typeof watch>>) {
	for (let waited = 0; seen.packsDone === 0; waited += 50) {
		if (waited > 10_000) {
			seen.problems.push("the drawers pack was not fetched within 10 s of the page loading");
			return;
		}
		await page.waitForTimeout(50);
	}
}

/** Problems with the drawers open on PAGE: any still loading (none should be: the pack holds their files). */
const stillLoading = (page: Page, where: string) =>
	page.evaluate((where) => [...document.querySelectorAll(".inspector")].filter((el) => el.querySelector(".ins-wait") || /loading…/.test(el.textContent ?? "")).map((el) => `${where}: a drawer shows "${(el.querySelector(".ins-wait") ?? el).textContent?.trim().slice(0, 60)}", not its figures`), where);

/** Problems with the charts' x axes on PAGE: two shown tick labels of one axis that overlap. */
const overlappingTicks = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll(".op-xaxis")].flatMap((axis) => {
			const ticks = [...axis.querySelectorAll<HTMLElement>(".tick")].filter((t) => t.offsetParent !== null).map((t) => ({ text: t.textContent ?? "", box: t.getBoundingClientRect() }));
			ticks.sort((a, b) => a.box.left - b.box.left);
			const out: string[] = [];
			for (let i = 1; i < ticks.length; i++) if (ticks[i]!.box.left < ticks[i - 1]!.box.right) out.push(`x-axis ticks "${ticks[i - 1]!.text}" and "${ticks[i]!.text}" overlap at 390 px wide`);
			return out;
		}),
	);

// ---------------------------------------------------------------- the data API, played for the Run inspector (9)

/** A Run whose ID's day (2026-12-02) is not its file's: the file is on 2026-12-03, as for a Run launched a moment before midnight. */
const FIXTURE_ID = "01a23888-9a92-7b99-89f3-1daeb662c2e5";
/** The days its file is asked for, in order: the ID's day (404), then the day after (found). */
const FIXTURE_FILES = [`${API}/runs/2026/12/02/${FIXTURE_ID}.json`, `${API}/runs/2026/12/03/${FIXTURE_ID}.json`];
/** A Run the played API lacks until a test lets it have it (and then serves FIXTURE_RUN for it). */
const MISSING_ID = "01a23888-9a92-7b99-89f3-000000000001";
const hex = (c: string) => c.repeat(64);
const FIXTURE_LINES = [
	{ event: "started", t: 0, schema: "ledgermath.events/1", wall_utc: "2026-12-03T00:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20 },
	{ event: "sample_started", t: 1, sample: 0, warmup: true, repetitions: 1 },
	{ event: "sample_ended", t: 2, sample: 0 },
	{ event: "sample_started", t: 3, sample: 1, warmup: false, repetitions: 1 },
	{ event: "request_failed", t: 4, request: 1, phase: "connect", error: "refused", detail: "ECONNREFUSED" },
	{ event: "sample_ended", t: 5, sample: 1 },
	{ event: "sample_started", t: 6, sample: 2, warmup: false, repetitions: 1 },
	{ event: "sample_ended", t: 7, sample: 2 },
	{ event: "verified", t: 8, checksum: "0x0123456789abcdef" },
	{ event: "finished", t: 9 },
];
const FIXTURE_RUN = {
	schema: "ledgermath.run/1",
	id: FIXTURE_ID,
	boot: "53cbed37-f318-4931-94c2-83de67ae5bd1",
	started_at: "2026-12-03T00:00:00.000100000Z",
	ended_at: "2026-12-03T00:00:01.500100000Z",
	benchmark: "hash",
	params: { size_bytes: 4096, algorithm: "xxh3" },
	samples: 2,
	source_commit: "3832aa95cea7d118b3c682c943722277d9b5bf8d",
	source: `sha256:${hex("1")}`,
	binary: { blob: `sha256:${hex("2")}`, build: "static", compiler: "cc (GCC) 11.5.0 20240719 (Red Hat 11.5.0-5)", command: "cc -O3 -march=native -static -o build/static/hash hash.c", resolved_flags: `sha256:${hex("3")}` },
	provider: { name: "aws", instance_type: "c8i.2xlarge", region: "us-east-1", availability_zone: "us-east-1a", availability_zone_id: "use1-az4", image_id: "ami-0", instance_id: "i-0" },
	environment: { before: `sha256:${hex("4")}`, after: `sha256:${hex("5")}` },
	runner: `sha256:${hex("6")}`,
	exit: { code: 0 },
	stdout: `sha256:${hex("7")}`,
	stdout_bytes: 0,
	stdout_lines: FIXTURE_LINES.length,
	stderr: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
};
const FIXTURE_BLOBS: Record<string, string> = {
	[hex("3")]: "-march=  cooperlake\n",
	[hex("4")]: JSON.stringify({ schema: "ledgermath.dump/1", taken_at: "2026-12-03T00:00:00.000000000Z", sections: { lscpu: `sha256:${hex("8")}`, kernel: `sha256:${hex("9")}` } }),
	[hex("5")]: JSON.stringify({ schema: "ledgermath.dump/1", taken_at: "2026-12-03T00:00:01.600000000Z", sections: { lscpu: `sha256:${hex("8")}`, kernel: `sha256:${hex("a")}` } }),
	[hex("7")]: `${FIXTURE_LINES.map((l) => JSON.stringify(l)).join("\n")}\n`,
	[hex("8")]: JSON.stringify({ "$ lscpu -J": { exit: 0, stdout: '{"lscpu": []}', stderr: "" } }),
	[hex("9")]: JSON.stringify({ "$ uname -a": { exit: 0, stdout: "Linux fixture 6.1.0 x86_64\n", stderr: "" }, "/proc/sys/kernel/missing": null }),
	[hex("a")]: JSON.stringify({ "$ uname -a": { exit: 0, stdout: "Linux fixture 6.1.0 x86_64 (after)\n", stderr: "" } }),
};

/**
 * Plays the data API on PAGE: FIXTURE_RUN's file on the day after its ID's (under any ID ALIAS maps
 * to it, and MISSING_ID's unless MISSING holds it), its blobs (but those HELD, never answered), and
 * 403 for anything else, as the private bucket answers; or a network failure for everything while
 * DOWN. Records what was asked.
 */
function playApi(page: Page) {
	const state = { asked: [] as string[], missing: new Set<string>(), alias: new Map<string, string>(), down: false, held: new Set<string>() };
	void page.route(`${API}/**`, (route) => {
		const url = route.request().url();
		state.asked.push(url);
		if (state.down) return route.abort("internetdisconnected");
		const cors = { "access-control-allow-origin": "*" };
		const run = /\/runs\/(\d{4}\/\d{2}\/\d{2})\/([0-9a-f-]{36})\.json$/.exec(url);
		if (run) {
			const id = run[2]!;
			const known = id === FIXTURE_ID || state.alias.has(id) || (id === MISSING_ID && !state.missing.has(id));
			if (known && (run[1] === "2026/12/03" || state.alias.has(id))) return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ ...FIXTURE_RUN, id }) });
			if (known && run[1] === "2026/12/02") return route.fulfill({ status: 404, headers: cors, body: "" });
		}
		const blob = /\/blobs\/sha256\/([0-9a-f]{64})$/.exec(url);
		// A held blob is never answered: the page must give up the request itself.
		if (blob && state.held.has(blob[1]!)) return;
		if (blob && FIXTURE_BLOBS[blob[1]!] !== undefined) return route.fulfill({ status: 200, headers: { ...cors, "content-type": "binary/octet-stream" }, body: FIXTURE_BLOBS[blob[1]!]! });
		return route.fulfill({ status: 403, headers: { ...cors, "content-type": "application/xml" }, body: "<Error><Code>AccessDenied</Code></Error>" });
	});
	return state;
}

/** Problems on PAGE for the Run inspector's checks: console errors (but the browser's words for a 4xx or a failed fetch of the played API), uncaught errors, failed same-origin requests. */
function watchRuns(page: Page, origin: string): string[] {
	const problems: string[] = [];
	page.on("console", (m) => m.type() === "error" && !/^Failed to load resource/.test(m.text()) && problems.push(`console error: ${m.text()}`));
	page.on("pageerror", (e) => problems.push(`uncaught error: ${e.message}`));
	page.on("requestfailed", (r) => new URL(r.url()).origin === origin && problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`));
	page.on("response", (r) => new URL(r.url()).origin === origin && r.status() >= 400 && problems.push(`${r.status()} for ${r.url()}`));
	return problems;
}

/** A row of a sortable table as the check reads it from the page alone: what it is (its words), and the value it sorts by in one column; exact unless the cell gives its figure rounded (no title with every digit). */
type ReadRow = { id: string; key: null | number | string | [number, number] | { group: string; by: number }; exact: boolean };

/**
 * Every row of TABLE, body by body (a sweep's groups each sort apart; a section row is no row), and
 * the value it sorts by in KEY's column, read from the cells as the page shows them and never from
 * the page's own sort (src/tables/sort.ts): a time or a rate the first figure of the cell's title
 * (every digit, in the unit shown, per critical section where the page says so), else of its
 * text, in nanoseconds or bytes per second; a unit cost its title's dollars, grouped by the unit
 * the cell shows beside them; a Runs cell its counted Runs and its failed; P99/P50 the row's own P99 over its
 * own P50, from their cells; words as shown (a cell's badges joined by spaces; a Region pair by
 * its Regions' names); a column whose every cell starts with a number (a documentation table's) by
 * that number. A dash, "—", "none" or an empty cell is null.
 */
const readRows = (table: Locator, key: string) =>
	table.evaluate((t, key): ReadRow[][] => {
		const UNITS: Record<string, number> = { ns: 1, "µs": 1e3, us: 1e3, ms: 1e6, s: 1e9, "B/s": 1, "KB/s": 1e3, "MB/s": 1e6, "GB/s": 1e9, "TB/s": 1e12, "KiB/s": 1024, "MiB/s": 1048576, "GiB/s": 1073741824 };
		const FIGURE = /(-?\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?)\s*(ns|µs|us|ms|s|[KMGT]?i?B\/s)(?![\w/])/;
		const heads = [...t.querySelectorAll("thead tr:first-child > *")];
		const col = (k: string) => heads.findIndex((th) => th.getAttribute("data-sort") === k);
		// A P50's flags (src/windows.tsx) are not its figure: read around them.
		const unflagged = (el: Element) => {
			if (!el.querySelector(".flags")) return el;
			const copy = el.cloneNode(true) as Element;
			for (const f of copy.querySelectorAll(".flags")) f.remove();
			return copy;
		};
		const words = (el: Element | null | undefined) => (el ? (unflagged(el).textContent ?? "") : "").replace(/\s+/g, " ").trim();
		const dash = (cell: Element | null | undefined) => !cell || !!cell.querySelector(".dash") || ["", "—", "-", "none"].includes(words(cell));
		const titleOf = (cell: Element) => unflagged(cell).querySelector("[title]")?.getAttribute("title") ?? cell.getAttribute("title") ?? "";
		const figure = (cell: Element): { v: number; exact: boolean } | null => {
			const title = titleOf(cell);
			const fromTitle = FIGURE.exec(title.replace(/\(the data:[^)]*\)/g, ""));
			if (fromTitle) return { v: Number(fromTitle[1]!.replaceAll(",", "")) * UNITS[fromTitle[2]!]!, exact: true };
			const fromText = FIGURE.exec(words(cell));
			if (fromText) return { v: Number(fromText[1]!.replaceAll(",", "")) * UNITS[fromText[2]!]!, exact: false };
			const times = /^×(\d+(?:\.\d+)?)/.exec(words(cell));
			return times ? { v: Number(times[1]), exact: false } : null;
		};
		/** The figure words start with, by the unit's dimension: a time of day in minutes ("04:50" is 290), a range's first figure, a time in ns and a rate in B/s whatever unit is written, "IOPS" and "%" themselves, else no unit. */
		const leading = (text: string): { group: string; by: number } | null => {
			const clock = /^(\d{1,2}):(\d{2})(?!\d)/.exec(text);
			if (clock) return { group: "time of day", by: Number(clock[1]) * 60 + Number(clock[2]) };
			const m = /^(?:about\s+|~|≈)?([-−]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?)(?:\s*(?:to|and|–)\s*[-−]?\.?\d[\d,.]*)?(?:\s*([^\s,;()]+))?/.exec(text);
			if (!m || !/\d/.test(m[1]!)) return null;
			const n = Number(m[1]!.replace("−", "-").replaceAll(",", ""));
			const unit = m[2] ?? "";
			if (UNITS[unit] !== undefined) return { group: /\/s$/.test(unit) ? "rate" : "time", by: n * UNITS[unit]! };
			return { group: unit === "%" || unit === "IOPS" ? unit : "", by: n };
		};
		const i = col(key);
		const bodies = [...t.querySelectorAll("tbody")].map((body) => [...body.querySelectorAll("tr")].filter((tr) => !tr.classList.contains("section")));
		const read = (tr: Element): ReadRow => {
			const id = (tr.textContent ?? "").replace(/\s+/g, " ").trim(); // the row as the order check reads it, its flags too
			const cell = tr.children[i];
			if (key === "tail" && col("p50") >= 0 && col("p99") >= 0) {
				const [p50, p99] = [tr.children[col("p50")], tr.children[col("p99")]];
				const a = !dash(p50) && p50 ? figure(p50) : null;
				const b = !dash(p99) && p99 ? figure(p99) : null;
				const r = a && b && a.v > 0 && b.v > 0 ? b.v / a.v : null;
				return { id, key: r !== null && Number.isFinite(r) ? r : null, exact: !!(a?.exact && b?.exact) };
			}
			if (dash(cell)) return { id, key: null, exact: true };
			if (key === "runs") {
				const m = /^([\d,]+) counted Runs, ([\d,]+) failed/.exec(titleOf(cell!));
				return { id, key: m ? [Number(m[1]!.replaceAll(",", "")), -Number(m[2]!.replaceAll(",", ""))] : null, exact: true };
			}
			if (key === "cost") {
				// Its dollars every digit, from its title; its group the unit the cell shows beside them ("/1M ops", or "/1M ops·core" per physical core).
				const m = /^\$(\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?) /.exec(titleOf(cell!));
				const unit = /^\$[\d,.e+-]+\s+(.+)$/.exec(words(cell));
				return { id, key: m && unit ? { group: unit[1]!, by: Number(m[1]!.replaceAll(",", "")) } : null, exact: !!m && !!unit };
			}
			if (["p50", "p99", "rate", "ab", "ba", "row", "col", "apart", "ratio", "tail"].includes(key)) {
				const f = figure(cell!);
				return { id, key: f?.v ?? Number.NaN, exact: f?.exact ?? false };
			}
			const pair = cell!.querySelector('button[aria-label^="Open "]')?.getAttribute("aria-label");
			if (pair && words(cell).includes("↔")) {
				const m = /^Open (.+?) → (.+?):/.exec(pair);
				if (m) return { id, key: `${m[1]} ${m[2]}`, exact: true };
			}
			const badges = [...cell!.querySelectorAll(".badge")].map(words);
			return { id, key: badges.length ? badges.join(" ") : words(cell), exact: true };
		};
		return bodies.map((rows) => {
			const out = rows.map(read);
			// Words that all start with a figure (a sweep's steps, a documentation table's measurements) sort as those figures, by unit.
			const texts = out.filter((r) => typeof r.key === "string");
			if (texts.length && texts.length === out.filter((r) => r.key !== null).length && texts.every((r) => leading(r.key as string) !== null)) {
				const docs = !!t.closest("article.prose");
				for (const r of texts) r.key = docs ? leading(r.key as string) : leading(r.key as string)!.by;
			}
			return out;
		});
	}, key);

/**
 * The rows of one body in the order a click on a head sorting DIR must leave them, from ROWS as they
 * loaded (the table's own order, which breaks ties): a dash last both ways in their own order;
 * unit costs by unit first, each unit where the rows first show it, then by price; the rest by
 * value. Sorted in the page, so that words compare as the reader's browser compares them.
 */
const expectedOrder = (page: Page, rows: ReadRow[], dir: string) =>
	page.evaluate(
		({ rows, dir }) => {
			const sign = dir === "ascending" ? 1 : -1;
			const missing = (k: ReadRow["key"]) => k === null || (typeof k === "number" && !Number.isFinite(k));
			const groups = new Map<string, number>();
			for (const r of rows) if (r.key && typeof r.key === "object" && !Array.isArray(r.key) && !groups.has(r.key.group)) groups.set(r.key.group, groups.size);
			const cmp = (a: ReadRow["key"], b: ReadRow["key"]): number => {
				if (Array.isArray(a) && Array.isArray(b)) return a[0] - b[0] || a[1] - b[1];
				if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) return a.by - b.by;
				if (typeof a === "number" && typeof b === "number") return a - b;
				return String(a).localeCompare(String(b));
			};
			const group = (k: ReadRow["key"]) => (k && typeof k === "object" && !Array.isArray(k) ? groups.get(k.group)! : -1);
			return rows
				.map((r, i) => ({ r, i }))
				.sort((x, y) => {
					const [xm, ym] = [missing(x.r.key), missing(y.r.key)];
					if (xm || ym) return xm && ym ? x.i - y.i : xm ? 1 : -1;
					return group(x.r.key) - group(y.r.key) || sign * cmp(x.r.key, y.r.key) || x.i - y.i;
				})
				.map((x) => ({ id: x.r.id, key: JSON.stringify(x.r.key) }));
		},
		{ rows, dir },
	);

/** Whether GOT holds EXPECTED's rows with each run of tied values (equal keys) in place, the rows within a run in any order. */
function sameRuns(got: readonly string[], expected: readonly { id: string; key: string }[]): boolean {
	if (got.length !== expected.length) return false;
	for (let j = 0; j < expected.length; ) {
		let k = j;
		while (k < expected.length && expected[k]!.key === expected[j]!.key) k++;
		if (expected.slice(j, k).map((x) => x.id).sort().join("\n") !== got.slice(j, k).sort().join("\n")) return false;
		j = k;
	}
	return true;
}

/**
 * The problems of one sortable table (TABLE, on PAGE): see 19. in this file's head. LOADED is the
 * order it must load in ("key direction"), or "" for its own. Leaves the table sorted.
 */
async function sortableTableProblems(page: Page, table: Locator, where: string, loaded = ""): Promise<string[]> {
	const problems: string[] = [];
	const said = (what: string) => problems.push(`${where}: ${what}`);
	const keys = await table.locator("thead th[data-sort]").evaluateAll((ths) => ths.map((th) => th.getAttribute("data-sort")!));
	if (keys.length === 0) return [`${where}: no head sorts`];
	const sorted = () => table.locator("thead th[aria-sort]").evaluateAll((ths) => ths.map((th) => `${th.getAttribute("data-sort")} ${th.getAttribute("aria-sort")}`).join());
	const at = await sorted();
	if (at !== loaded) said(`it loads with ${JSON.stringify(at)} sorted; expected ${JSON.stringify(loaded)}`);
	// Every column's rows and sort values as the table loaded, before any click: its own order (or, for a table that loads sorted, that order).
	const asLoaded = new Map<string, ReadRow[][]>();
	for (const key of keys) asLoaded.set(key, await readRows(table, key));
	/** Every head's button and label, where they are on the page, to 1/100 px. */
	const boxes = () =>
		table.locator("thead .sorter, thead .sorter-label").evaluateAll((els) =>
			els.map((el) => {
				const r = el.getBoundingClientRect();
				return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 100) / 100).join(",");
			}),
		);
	const flip = (d: string) => (d === "ascending" ? "descending" : "ascending");
	for (const key of keys) {
		const th = table.locator(`thead th[data-sort="${key}"]`);
		const button = th.locator("> button.sorter");
		await button.scrollIntoViewIfNeeded();
		const before = await boxes();
		const box = await button.boundingBox();
		if (!box) {
			said(`the ${key} head's button is not on the page`);
			continue;
		}
		const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
		const now = await th.getAttribute("aria-sort");
		const shown = (await button.locator(".sorter-arrow").textContent())?.trim();
		const first = now ? flip(now) : shown === "↑" ? "ascending" : "descending";
		const bodies = asLoaded.get(key)!;
		if (bodies.flat().some((r) => typeof r.key === "number" && Number.isNaN(r.key))) said(`${key}: a cell that is not a dash shows no figure the check can read (${bodies.flat().filter((r) => Number.isNaN(r.key)).map((r) => r.id).slice(0, 2).join("; ")})`);
		// Ties keep the table's own order; where the cells give their figures rounded, or the table loads already sorted, rows whose shown values tie may come in any order.
		const tiesFree = loaded !== "" || bodies.flat().some((r) => !r.exact);
		for (const want of [first, flip(first)]) {
			await page.mouse.click(x, y);
			const after = await sorted();
			if (after !== `${key} ${want}`) said(`a click on ${key} at (${x}, ${y}) left ${JSON.stringify(after)} sorted; expected ${key} ${want}, alone`);
			const arrow = await button.locator(".sorter-arrow").evaluate((el) => ({ text: el.textContent, opacity: getComputedStyle(el).opacity }));
			if (arrow.text !== (want === "ascending" ? "↑" : "↓") || arrow.opacity !== "1") said(`${key}, ${want}, shows the arrow ${JSON.stringify(arrow.text)} at opacity ${arrow.opacity}`);
			const moved = (await boxes()).map((b, i) => (b === before[i] ? null : `${before[i]} → ${b}`)).filter(Boolean);
			if (moved.length) said(`a click on ${key} (${want}) moved ${moved.length} head buttons or labels: ${moved.slice(0, 3).join("; ")}`);
			const actual = await table.evaluate((t) => [...t.querySelectorAll("tbody")].map((body) => [...body.querySelectorAll("tr")].filter((tr) => !tr.classList.contains("section")).map((tr) => (tr.textContent ?? "").replace(/\s+/g, " ").trim())));
			for (const [b, rows] of bodies.entries()) {
				const expected = await expectedOrder(page, rows, want);
				const got = actual[b] ?? [];
				const same = tiesFree ? sameRuns(got, expected) : got.join("\n") === expected.map((e) => e.id).join("\n");
				if (!same) said(`${key}, ${want}: the rows${bodies.length > 1 ? ` of body ${b + 1}` : ""} are ${JSON.stringify(got.map((s) => s.slice(0, 40)))}; their cells say ${JSON.stringify(expected.map((e) => e.id.slice(0, 40)))}`);
			}
		}
	}
	// From the keyboard: Tab from head to head, each button focused (and so shown whole, inside the box that scrolls it) the element on top at its middle; Enter on the first sorts by it.
	const firstButton = table.locator(`thead th[data-sort="${keys[0]}"] > button.sorter`);
	await firstButton.focus();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Tab");
	for (const [i, key] of keys.entries()) {
		if (i > 0) await page.keyboard.press("Tab");
		const top = await table.locator(`thead th[data-sort="${key}"] > button.sorter`).evaluate((b) => {
			const r = b.getBoundingClientRect();
			const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
			// The nearest box around the button that scrolls sideways (overflow-x auto or scroll): the table's own, or none.
			let scroller: Element | null = b.parentElement;
			while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
			const box = scroller?.getBoundingClientRect();
			const whole = !box || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5);
			return { focused: document.activeElement === b, onTop: !!el && (el === b || b.contains(el)), whole, over: el ? `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}` : "nothing" };
		});
		if (!top.focused) said(`Tab does not reach the ${key} head's button next`);
		else if (!top.onTop) said(`the ${key} head's button, reached by Tab, is under ${top.over}`);
		else if (!top.whole) said(`the ${key} head's button, reached by Tab, is cut by its table's box`);
	}
	const firstKey = keys[0]!;
	const was = await table.locator(`thead th[data-sort="${firstKey}"]`).getAttribute("aria-sort");
	const arrowNow = (await table.locator(`thead th[data-sort="${firstKey}"] .sorter-arrow`).textContent())?.trim();
	await table.locator(`thead th[data-sort="${firstKey}"] > button.sorter`).focus();
	await page.keyboard.press("Enter");
	const want = was ? flip(was) : arrowNow === "↑" ? "ascending" : "descending";
	if ((await sorted()) !== `${firstKey} ${want}`) said(`Enter on the focused ${firstKey} head left ${JSON.stringify(await sorted())} sorted; expected ${firstKey} ${want}`);
	return problems;
}

/**
 * The problems of TABLE's P99/P50 column, where it shows P50, P99 and P99/P50: each row's ratio
 * computed here from the row's own P50 and P99 cells (the first figure of each title, every digit),
 * never from the ratio cell's own title: "×N.N" to one decimal and the title "P99/P50 = N.NN" to two
 * wherever both are figures above zero with a finite quotient, else a dash.
 */
const ratioProblems = (table: Locator, where: string) =>
	table.evaluate((t, where) => {
		const UNITS: Record<string, number> = { ns: 1, "µs": 1e3, us: 1e3, ms: 1e6, s: 1e9 };
		const FIGURE = /(-?\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?)\s*(ns|µs|us|ms|s)(?![\w/])/;
		const heads = [...t.querySelectorAll("thead tr:first-child > *")].map((th) => (th.querySelector(".sorter-label") ?? th).textContent?.trim() ?? "");
		const [p50, p99, tail] = ["P50", "P99", "P99/P50"].map((h) => heads.indexOf(h)) as [number, number, number];
		if (p50 < 0 || p99 < 0) return [];
		if (tail < 0) return [`${where}: it shows P50 and P99 without P99/P50 (${heads.join(", ")})`];
		const out: string[] = [];
		// A P50's flags (src/windows.tsx) are not its figure: read around them.
		const unflagged = (el: Element) => {
			if (!el.querySelector(".flags")) return el;
			const copy = el.cloneNode(true) as Element;
			for (const f of copy.querySelectorAll(".flags")) f.remove();
			return copy;
		};
		const words = (el: Element | undefined) => (el ? (unflagged(el).textContent ?? "") : "").replace(/\s+/g, " ").trim();
		const dash = (cell: Element | undefined) => !cell || !!cell.querySelector(".dash") || ["", "—"].includes(words(cell));
		const value = (cell: Element | undefined) => {
			if (dash(cell)) return null;
			const title = (unflagged(cell!).querySelector("[title]")?.getAttribute("title") ?? cell!.getAttribute("title") ?? "").replace(/\(the data:[^)]*\)/g, "");
			const m = FIGURE.exec(title);
			return m ? Number(m[1]!.replaceAll(",", "")) * UNITS[m[2]!]! : Number.NaN;
		};
		for (const tr of t.querySelectorAll("tbody tr")) {
			if (tr.classList.contains("section")) continue;
			const [a, b] = [value(tr.children[p50]), value(tr.children[p99])];
			const cell = tr.children[tail];
			const title = cell?.querySelector("[title]")?.getAttribute("title") ?? cell?.getAttribute("title") ?? "";
			if (Number.isNaN(a) || Number.isNaN(b)) {
				out.push(`${where}: row ${JSON.stringify(words(tr).slice(0, 50))} has a P50 or P99 whose title gives no figure`);
				continue;
			}
			const r = a !== null && b !== null && a > 0 && b > 0 ? b / a : null;
			if (r !== null && Number.isFinite(r)) {
				if (words(cell) !== `×${r.toFixed(1)}` || title !== `P99/P50 = ${r.toFixed(2)}`) out.push(`${where}: row ${JSON.stringify(words(tr).slice(0, 50))}'s P99/P50 says ${JSON.stringify(words(cell))} (${JSON.stringify(title)}); its P99 over its P50 is ${r} (×${r.toFixed(1)}, ${r.toFixed(2)})`);
			} else if (!dash(cell)) out.push(`${where}: row ${JSON.stringify(words(tr).slice(0, 50))} has no P50 and P99 to divide, yet its P99/P50 says ${JSON.stringify(words(cell))}`);
		}
		return out;
	}, where);

// ---------------------------------------------------------------- the race charts (src/race)

/** The showdowns, the operation pages and the /regions view that race, and the pages that must not. */
const RACE_COMPARE = ["/compare/nvme-vs-ebs", "/compare/s3", "/compare/network", "/compare/local-nvme", "/compare/network-optimized"];
const RACE_NONE = ["/compare/x86-vs-arm", "/compare/flagship-96-vcpu", "/op/hash"];
const RACE_OPS = ["/op/http_get", "/op/disk_read_io_uring"];
const AXE = join(import.meta.dir, "..", "node_modules", "axe-core", "axe.min.js");

/**
 * A Series file the data API is played to answer for a live tail: one pooled histogram, for every
 * metric an operation page may show and for the requests Methods' total, so that whichever the race
 * reads, it has one. A long tail: most observations near 1 ms, a few at 5 to 40 ms.
 */
const RACE_FILE = (() => {
	const histogram = [
		[binOf(900_000), 40],
		[binOf(1_000_000), 120],
		[binOf(1_200_000), 60],
		[binOf(5_000_000), 6],
		[binOf(40_000_000), 2],
	];
	const tally = { histogram, count: 228, p50_ns: 1_000_000, p99_ns: 40_000_000, p50: 1_000_000, p99: 40_000_000 };
	const metrics = Object.fromEntries(OP_META.flatMap((m) => (m.metric ? [[m.metric, tally]] : [])));
	return JSON.stringify({ derivations: { ops_v1: { pool: { metrics } }, requests_v1: { pool: { phases: { total: tally } } }, requests_v2: { pool: { phases: { total: tally } } } } });
})();

/** Each ball of the race CHART: how far across its track it stands (0 wall A, 1 wall B), and its lane's crossing counter. */
const raceBalls = (chart: Locator) =>
	chart.evaluate((el, r) => {
		return [...el.querySelectorAll(".rc-lane")].map((g) => {
			const t = g.querySelector(".rc-track")!;
			const x = Number(/translate\(([-\d.]+)/.exec(g.querySelector(".rc-ball")?.getAttribute("transform") ?? "")?.[1]);
			const [x0, x1] = [Number(t.getAttribute("x1")), Number(t.getAttribute("x2"))];
			return { share: (x - x0 - r) / (x1 - x0 - 2 * r), count: g.querySelector(".rc-n")?.textContent ?? "" };
		});
	}, BALL_R);

/** What is wrong with the layout of the race CHART: an SVG wider than its box, two lanes over one another, a name not clipped short of its figure, a figure over the track or the counter. */
const raceLayoutProblems = (chart: Locator) =>
	chart.evaluate((el) => {
		const out: string[] = [];
		const svg = el.querySelector(".rc-plot svg") as SVGSVGElement | null;
		if (!svg) return ["no SVG"];
		const box = el.querySelector(".rc-plot")!.getBoundingClientRect();
		const w = svg.getBoundingClientRect().width;
		if (w > box.width + 0.5) out.push(`the race is ${w} px wide in a box of ${box.width}`);
		const narrow = svg.classList.contains("narrow");
		let last = -Infinity;
		for (const [i, g] of [...svg.querySelectorAll(".rc-lane")].entries()) {
			const hit = g.querySelector(".rc-hit")!;
			const top = Number(hit.getAttribute("y"));
			if (top < last - 0.5) out.push(`lane ${i + 1} overlaps the lane above it`);
			last = top + Number(hit.getAttribute("height"));
			const name = g.querySelector(".rc-name") as SVGTextElement;
			const id = /url\(#(.+)\)/.exec(name.getAttribute("clip-path") ?? "")?.[1] ?? "";
			const clip = id ? document.getElementById(id)?.querySelector("rect") : null;
			if (!clip) {
				out.push(`lane ${i + 1}'s name is not clipped`);
				continue;
			}
			const clipEnd = Number(clip.getAttribute("x")) + Number(clip.getAttribute("width"));
			const fig = (g.querySelector(".rc-fig") as SVGTextElement).getBBox();
			const n = (g.querySelector(".rc-n") as SVGTextElement).getBBox();
			const t = g.querySelector(".rc-track")!;
			const [x0, x1] = [Number(t.getAttribute("x1")), Number(t.getAttribute("x2"))];
			if (clipEnd > fig.x - 2) out.push(`lane ${i + 1}'s name runs to ${clipEnd.toFixed(1)}, into its figure at ${fig.x.toFixed(1)}`);
			if (fig.x < -0.5 || n.x + n.width > svg.viewBox.baseVal.width + 0.5) out.push(`lane ${i + 1}'s figure or counter is outside the chart`);
			if (!narrow && fig.x + fig.width > x0 - 2) out.push(`lane ${i + 1}'s figure runs onto its track`);
			if (!narrow && n.width > 0 && n.x < x1 + 2) out.push(`lane ${i + 1}'s counter runs onto its track`);
			if (narrow && n.width > 0 && n.x < fig.x + fig.width + 2) out.push(`lane ${i + 1}'s counter runs into its figure`);
		}
		return out;
	});

/** Accessibility violations axe-core finds in the race CHART (WCAG 2.1 A and AA). */
async function raceAxe(page: Page, chart: Locator): Promise<string[]> {
	if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: AXE });
	const handle = await chart.elementHandle();
	return page.evaluate(async (el) => {
		const axe = (window as unknown as { axe: { run: (c: Element, o: object) => Promise<{ violations: { id: string; help: string; nodes: unknown[] }[] }> } }).axe;
		const r = await axe.run(el as Element, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
		return r.violations.map((v) => `axe: ${v.id} (${v.help}) on ${v.nodes.length} elements`);
	}, handle);
}

/**
 * What is wrong with the race CHART on PAGE, reached with reduced motion: it stands still on its
 * freeze-frame (the fastest ball at wall B, every other short of it, no crossing counted); its layout
 * (raceLayoutProblems); axe-core's findings; and, when FULL, its controls: the Playback switch with
 * Pause pressed, Play pressed again or Pause pressed while paused changing nothing, Play moving the
 * balls and counting crossings, Pause holding them, Reset putting every ball at wall A and leaving the
 * race paused, the P99 saying its figures, real
 * time says so, and Live tail draws from histograms (API counts the data API's requests: none before
 * Live tail is pressed; LIVE_API says whether Live tail may ask it for them).
 */
async function raceProblems(page: Page, chart: Locator, where: string, full: boolean, api: () => number, liveApi: boolean): Promise<string[]> {
	const out: string[] = [];
	const say = (what: string) => out.push(`${where}: ${what}`);
	await chart.scrollIntoViewIfNeeded();
	if ((await chart.getAttribute("data-state")) !== "paused") say(`with reduced motion the race is ${await chart.getAttribute("data-state")}, not paused`);
	const still = await raceBalls(chart);
	if (still.length < 2) say(`${still.length} lanes`);
	const most = Math.max(...still.map((b) => b.share));
	if (Math.abs(most - 1) > 0.01) say(`on the freeze-frame the fastest ball stands ${most.toFixed(3)} of the way across, not at wall B`);
	if (still.some((b) => !(b.share >= -0.001 && b.share <= 1.001))) say("a ball stands off its track");
	if (still.some((b) => b.count !== "")) say(`the freeze-frame counts crossings: ${still.map((b) => b.count).join(", ")}`);
	for (const p of await raceLayoutProblems(chart)) say(p);
	for (const p of await raceAxe(page, chart)) say(p);
	if (!full) return out;
	const button = (name: string) => chart.locator(".rc-bar").getByRole("button", { name, exact: true });
	// Play and Pause are both always there, side by side in one switch; the one pressed says the state.
	const playback = chart.locator(".rc-bar .seg[aria-label='Playback']");
	const pressed = async () => `Play ${await button("Play").getAttribute("aria-pressed")}, Pause ${await button("Pause").getAttribute("aria-pressed")}`;
	const expectState = async (state: "playing" | "paused", when: string) => {
		const want = state === "playing" ? "Play true, Pause false" : "Play false, Pause true";
		if ((await chart.getAttribute("data-state")) !== state) say(`${when}, the race is ${await chart.getAttribute("data-state")}, not ${state}`);
		if ((await pressed()) !== want) say(`${when}, the Playback switch says ${await pressed()}`);
		if (state === "paused" && (await chart.getAttribute("data-running")) !== "false") say(`${when}, paused, its frames are ${await chart.getAttribute("data-running") ?? "unsaid"}`);
	};
	if ((await playback.count()) !== 1 || (await playback.getByRole("button").allTextContents()).map((t) => t.trim()).join(" ") !== "Play Pause") say(`the Playback switch is ${JSON.stringify(await playback.getByRole("button").allTextContents())}, not Play and Pause`);
	await expectState("paused", "on load");
	await button("Pause").click();
	await page.waitForTimeout(150);
	await expectState("paused", "Pause pressed while paused");
	if (JSON.stringify(await raceBalls(chart)) !== JSON.stringify(still)) say("Pause pressed while paused moved a ball or counted a crossing");
	await button("Play").click();
	await expectState("playing", "once Play is pressed");
	if ((await chart.getAttribute("data-running")) !== "true") say(`once Play is pressed on screen, its frames are ${await chart.getAttribute("data-running")}`);
	await page.waitForTimeout(200);
	await button("Play").click();
	await expectState("playing", "Play pressed again while playing");
	await page.waitForTimeout(200);
	const moved = await raceBalls(chart);
	if (!moved.some((b, i) => Math.abs(b.share - still[i]!.share) > 0.01)) say("no ball moved once Play was pressed");
	if (!moved.every((b) => /^×\d+$/.test(b.count))) say(`once playing, the counters say ${JSON.stringify(moved.map((b) => b.count))}`);
	await button("Pause").click();
	await expectState("paused", "once Pause is pressed");
	const held = await raceBalls(chart);
	await page.waitForTimeout(250);
	if (JSON.stringify(await raceBalls(chart)) !== JSON.stringify(held)) say("the balls moved while paused");
	await button("Reset").click();
	const reset = await raceBalls(chart);
	if (!reset.every((b) => Math.abs(b.share) < 0.005 && b.count === "×0")) say(`Reset left the balls at ${reset.map((b) => b.share.toFixed(3)).join(", ")} (${reset.map((b) => b.count).join(", ")}), not at wall A, uncounted`);
	await page.waitForTimeout(250);
	await expectState("paused", "after Reset while paused");
	if (JSON.stringify(await raceBalls(chart)) !== JSON.stringify(reset)) say("the balls moved after Reset while paused");
	const figs = () => chart.locator(".rc-fig").allTextContents();
	const caption = async () => ((await chart.locator(".rc-scale").textContent()) ?? "").trim();
	if ((await button("P99").count()) > 0) {
		const before = await figs();
		await button("P99").click();
		if ((await button("P99").getAttribute("aria-pressed")) !== "true") say("P99 is not pressed once chosen");
		if (JSON.stringify(await figs()) === JSON.stringify(before)) say("P99 shows the same figures as P50");
		if (!(await caption()).includes("P99")) say(`at P99 the caption says ${JSON.stringify(await caption())}`);
		await button("P50").click();
	}
	if ((await button("1× real time").count()) > 0 && (await button("1× real time").isVisible())) {
		await button("1× real time").click();
		if (!(await caption()).endsWith("real time")) say(`in real time the caption says ${JSON.stringify(await caption())}`);
		await button("Slow-mo").click();
		if (!(await caption()).endsWith("slow motion")) say(`back in slow motion the caption says ${JSON.stringify(await caption())}`);
	}
	for (const p of await speedProblems(page, chart, button, caption)) say(p);
	if (api() > 0) say(`${api()} requests to the data API before Live tail was pressed`);
	const live = button("Live tail");
	if ((await live.count()) > 0 && (await live.isVisible())) {
		await live.click();
		if ((await chart.getAttribute("data-mode")) !== "live") say("Live tail did not start the live tail");
		await chart.locator(".rc-note").waitFor({ state: "detached", timeout: 5000 }).catch(() => say("Live tail: not every lane had its histogram within 5 s"));
		if (!liveApi && api() > 0) say(`Live tail asked the data API ${api()} times, when the page holds the histograms`);
		if (liveApi && api() === 0) say("Live tail asked the data API for nothing, though the page held no histogram");
		await button("Play").click();
		await page.waitForTimeout(500);
		if (!(await raceBalls(chart)).every((b) => /^×\d+$/.test(b.count))) say("a live tail counts no crossings");
		await button("Pause").click();
	}
	return out;
}

/** The race CHART's speed slider and its readout. */
const speedOf = (chart: Locator) => ({ slider: chart.getByRole("slider", { name: "Speed", exact: true }), readout: async () => ((await chart.locator(".rc-speed output").textContent()) ?? "").trim() });

/**
 * What is wrong with the speed slider of the race CHART, paused: it is a slider named Speed at 1×
 * (readout and aria-valuetext), its arrow keys hop 1× → 2× and End and Home go to 10× and 0.1×, the
 * caption changing with it, no lane streaking at 0.1× that does not at 1×, nor at 1× that does not at
 * 10×; no change of speed moves a paused ball or touches its counter; a double click on the readout
 * brings it back to 1×; and, where the race offers it, 1× real time and Slow-mo each bring it back
 * to 1×, the caption saying real time.
 */
async function speedProblems(page: Page, chart: Locator, button: (name: string) => Locator, caption: () => Promise<string>): Promise<string[]> {
	const out: string[] = [];
	const { slider, readout } = speedOf(chart);
	if ((await slider.count()) !== 1) return [`${await slider.count()} sliders named Speed`];
	if (await slider.isDisabled()) out.push("the Speed slider is disabled");
	const at = async (want: string, how: string) => {
		const [r, v, d] = [await readout(), await slider.getAttribute("aria-valuetext"), await chart.getAttribute("data-speed")];
		if (r !== want || v !== `${want} speed`) out.push(`${how}: the Speed readout says ${JSON.stringify(r)} and its aria-valuetext ${JSON.stringify(v)}; expected ${JSON.stringify(want)}`);
		return Number(d);
	};
	await at("1×", "on load");
	const balls = JSON.stringify(await raceBalls(chart));
	const home = await caption();
	const fast = () => chart.locator(".rc-lane.fast").count();
	const f1 = await fast();
	await slider.focus();
	await page.keyboard.press("ArrowRight");
	if ((await at("2×", "ArrowRight from 1×")) !== 2) out.push(`at 2× the chart says it plays at ${await chart.getAttribute("data-speed")}`);
	if ((await caption()) === home) out.push(`at 2× the caption still says ${JSON.stringify(home)}`);
	await page.keyboard.press("End");
	await at("10×", "End");
	const f10 = await fast();
	await page.keyboard.press("Home");
	await at("0.1×", "Home");
	const f01 = await fast();
	if (!(f01 <= f1 && f1 <= f10)) out.push(`lanes streaking: ${f01} at 0.1×, ${f1} at 1×, ${f10} at 10×; slower should streak no more`);
	if (JSON.stringify(await raceBalls(chart)) !== balls) out.push("a change of speed moved a paused ball or changed its counter");
	await page.keyboard.press("End");
	await chart.locator(".rc-speed output").dblclick();
	await at("1×", "a double click on the readout");
	if ((await caption()) !== home) out.push(`back at 1× the caption says ${JSON.stringify(await caption())}, not ${JSON.stringify(home)}`);
	if ((await button("1× real time").count()) > 0 && (await button("1× real time").isVisible())) {
		await slider.focus();
		await page.keyboard.press("End");
		await button("1× real time").click();
		await at("1×", "1× real time, from 10×");
		if (!(await caption()).endsWith(" · real time")) out.push(`1× real time, from 10×: the caption says ${JSON.stringify(await caption())}`);
		await slider.focus();
		await page.keyboard.press("Home");
		await button("Slow-mo").click();
		await at("1×", "Slow-mo, from 0.1×");
		if ((await caption()) !== home) out.push(`Slow-mo, from 0.1×: the caption says ${JSON.stringify(await caption())}, not ${JSON.stringify(home)}`);
	}
	return out;
}

/** What is wrong with the layout of the race CHART's controls: a control past the chart's edge, the slider's name, track and readout over one another, or the page scrolling sideways. */
const raceBarProblems = (chart: Locator) =>
	chart.evaluate((el) => {
		const out: string[] = [];
		const box = el.getBoundingClientRect();
		for (const c of el.querySelectorAll(".rc-bar > *")) {
			const r = c.getBoundingClientRect();
			if (r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5)) out.push(`${c.className || c.tagName} runs from ${r.left.toFixed(0)} to ${r.right.toFixed(0)}, outside the chart (${box.left.toFixed(0)} to ${box.right.toFixed(0)})`);
		}
		const parts = [...el.querySelectorAll(".rc-speed > *")].map((c) => c.getBoundingClientRect());
		if (parts.length !== 3) out.push(`the speed control has ${parts.length} parts, not its name, slider and readout`);
		for (let i = 1; i < parts.length; i++) if (parts[i]!.left < parts[i - 1]!.right - 0.5) out.push(`the speed control's part ${i + 1} overlaps part ${i}`);
		const input = el.querySelector(".rc-speed input") as HTMLInputElement | null;
		if (input && getComputedStyle(input).appearance !== "none") out.push("the slider keeps the browser's own look");
		const over = document.documentElement.scrollWidth - window.innerWidth;
		if (over > 0) out.push(`the page scrolls sideways by ${over} px`);
		return out;
	});

const hydrated = (page: Page) => page.waitForFunction(() => performance.getEntriesByName("hydrated", "mark").length > 0, undefined, { timeout: 15000 });

/**
 * A page's init script: when each click came, and when the router next changed the address
 * (history.pushState), on the page's clock. A click on a link is taken when the button goes down
 * (src/press.ts), so a click's moment is its mousedown, or, for a click with no press before it
 * (the keyboard's Enter: detail 0), the click itself. The router holds a click whose page's chunk
 * the tab has not loaded until it has (src/app.tsx, useBeforeLeave), so a chunk asked for between
 * the two is one the click waited for; the chunks the next page's links load ahead are asked for
 * after the address has changed.
 */
function recordClicks() {
	performance.setResourceTimingBufferSize(100_000);
	const w = window as unknown as { __clicked?: number; __moved?: number };
	const clicked = () => {
		w.__clicked = performance.now();
		w.__moved = undefined;
	};
	document.addEventListener("mousedown", (event) => event.button === 0 && clicked(), { capture: true });
	document.addEventListener("click", (event) => event.detail === 0 && clicked(), { capture: true });
	const push = history.pushState.bind(history);
	history.pushState = (...args: Parameters<History["pushState"]>) => {
		if (w.__clicked !== undefined && w.__moved === undefined) w.__moved = performance.now();
		return push(...args);
	};
}

/**
 * In the page, after a click recordClicks saw and once its requests have finished: the scripts on
 * their way at any moment between the click and the address changing (asked for then, or asked for
 * before and still coming then), or null if the address did not change in place. A resource's entry
 * is written when it has come, so a script still on its way when this runs is not in it: run it
 * once nothing is (settled).
 */
function waitedFor(): string[] | null {
	const w = window as unknown as { __clicked?: number; __moved?: number };
	if (w.__clicked === undefined || w.__moved === undefined) return null;
	const [from, to] = [w.__clicked, w.__moved];
	return (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
		.filter((e) => e.startTime <= to && e.responseEnd >= from && new URL(e.name).pathname.endsWith(".js"))
		.map((e) => new URL(e.name).pathname);
}

/**
 * A function that resolves once what the router loads ahead of PAGE's links has come, and throws if
 * that takes more than 20 s. The router asks for it when the browser is next idle (eagerPreload:
 * requestIdleCallback, once the page has loaded and again for each link made after), which on a slow
 * machine can be well after the network last went quiet. So each round waits for an idle callback
 * asked for after the router's (idle callbacks run in the order they were asked for), then a task,
 * for the chunks it asked for to be on their way, then until no request has been under way for
 * 300 ms; and it goes round again until a round sees no new request. Its pending() gives the
 * requests under way now.
 *
 * Headless Chromium gives no idle period while it waits for a frame, and after some changes of page
 * in place no frame comes until something asks for one: an idle callback was still waiting after
 * 20 s, and ran 11 ms after a requestAnimationFrame. The router's waits with it, and a click asks
 * for frames (Playwright waits for the link to hold still), so the router's chunks set off in the
 * middle of the click. So while each round waits for its idle callback it asks for a frame every
 * frame.
 */
function settled(page: Page): (() => Promise<void>) & { pending(): string[] } {
	const inflight = new Set<Request>();
	let asked = 0;
	page.on("request", (r) => {
		inflight.add(r);
		asked++;
	});
	page.on("requestfinished", (r) => inflight.delete(r));
	page.on("requestfailed", (r) => inflight.delete(r));
	const pending = () => [...inflight].map((r) => new URL(r.url()).pathname);
	const idle = () =>
		page.evaluate(
			() =>
				new Promise<void>((done) => {
					let ran = false;
					const frame = () => ran || requestAnimationFrame(frame);
					(window.requestIdleCallback ?? setTimeout)(() => {
						ran = true;
						setTimeout(done, 0);
					});
					frame();
				}),
		);
	const wait = async () => {
		const until = Date.now() + 20_000;
		const left = () => Math.max(0, until - Date.now());
		while (Date.now() < until) {
			const before = asked;
			// A page on its way to another document has no idle callback to give: the requests are what tell.
			const woke = await Promise.race([idle().then(() => true, () => true), page.waitForTimeout(left()).then(() => false)]);
			if (!woke) throw new Error("no idle callback ran within 20 s");
			for (let still = 0; still < 3 && Date.now() < until; ) {
				await page.waitForTimeout(100);
				still = inflight.size === 0 ? still + 1 : 0;
			}
			if (asked === before && inflight.size === 0) return;
		}
		throw new Error(inflight.size > 0 ? `${pending().join(", ")} still on its way after 20 s` : "requests kept setting off for 20 s");
	};
	return Object.assign(wait, { pending });
}

export async function checkBrowser(dir: string): Promise<{ name: string; problems: string[] }[]> {
	const root = resolve(dir);
	const { origin, stop } = serve(root);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const browser = await chromium.launch(executablePath ? { executablePath } : undefined);
	type Result = { name: string; problems: string[] };
	const tasks: Array<() => Promise<void>> = [];
	const quietTasks: Array<() => Promise<void>> = [];
	const slots: Result[][] = [];
	const add = (fn: (results: Result[]) => Promise<void>, quiet = false) => {
		const slot: Result[] = [];
		slots.push(slot);
		(quiet ? quietTasks : tasks).push(() => fn(slot));
	};
	const pack = hasPack(root);
	PACK_FILES = packFiles(root);
	try {
		const hasFindings = existsSync(join(root, FINDINGS_PATH.slice(1), "index.html"));
		const hasMath = existsSync(join(root, MATH_PATH.slice(1), "index.html"));
		const paths = [...PATHS, ...opPaths(root), ...[...COMPARE_PATHS, ...MACHINE_PATHS].filter((path) => existsSync(join(root, path.slice(1), "index.html"))), ...(hasFindings ? [FINDINGS_PATH] : []), ...(hasMath ? [MATH_PATH] : []), ...[...RUNS_PATHS, ...BLOG_PATHS].filter((path) => existsSync(join(root, path.slice(1), "index.html")))];
		for (const size of SIZES) {
			for (const path of paths) {
				add(async (results) => {
				const name = `${path} at ${size.name} size`;
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
				const page = await context.newPage();
				const seen = await watch(page, origin);
				try {
					const response = await page.goto(origin + path, { waitUntil: "load" });
					if (!response || response.status() !== 200) seen.problems.push(`${path} answered ${response?.status() ?? "nothing"}`);
					await hydrated(page).catch(() => seen.problems.push(`no "hydrated" mark within 15 s`));
					if (size.name === "phone") {
						const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
						if (over > 0) seen.problems.push(`the page scrolls sideways by ${over} px at 390 px wide`);
						seen.problems.push(...(await overlappingTicks(page)));
					}
					if (pack && PACK_PAGES.includes(path)) {
						await packIn(page, seen);
						await page.waitForTimeout(200);
						if (seen.packs !== 1) seen.problems.push(`the drawers pack was asked for ${seen.packs} times, not once`);
					} else if (seen.packs > 0) seen.problems.push(`${path} fetched the drawers pack, which only ${PACK_PAGES.join(" and ")} use`);
				} catch (error) {
					seen.problems.push(`load failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name, problems: seen.problems });
				await context.close();
				});
			}
		}

		// The home page: the timetable's head above the fold, and, when the page has "Latest runs"
		// (check-figures holds it to the tree: there iff the tree gives recent_rounds), each round's
		// age said once the page is running, moving nothing.
		if (existsSync(join(root, "index.html"))) add(async (results) => {
			const where = () =>
				Array.from(document.querySelectorAll(".latest li, table.tt thead")).map((e) => {
					const r = e.getBoundingClientRect();
					return `${Math.round(r.top)}+${Math.round(r.height)}`;
				});
			const ages = () => Array.from(document.querySelectorAll(".latest time")).map((t) => t.textContent ?? "");
			const AGE = /^(just now|(a|an|\d+) (minute|hour|day|month|year)s? ago)$/;
			const problems: string[] = [];
			const still = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce", javaScriptEnabled: false });
			const built = await still.newPage();
			await built.goto(`${origin}/`, { waitUntil: "load" });
			const before = await built.evaluate(where);
			const unsaid = await built.evaluate(ages);
			const latest = await built.evaluate(() => document.querySelector(".latest") !== null);
			await still.close();
			if (latest && unsaid.length === 0) problems.push(`the built page has "Latest runs" but no round under it`);
			if (unsaid.some((t) => t.trim() !== "")) problems.push(`the built page says the rounds' ages: ${JSON.stringify(unsaid)}`);
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				const said = async (when: string) => {
					if (!latest) return;
					await page.waitForFunction((n) => document.querySelectorAll(".latest time").length === n && Array.from(document.querySelectorAll(".latest time")).every((t) => (t.textContent ?? "") !== ""), unsaid.length, { timeout: 5000 }).catch(() => undefined);
					const now = await page.evaluate(ages);
					if (now.length !== unsaid.length || !now.every((t) => AGE.test(t))) problems.push(`${when}, "Latest runs" says ${JSON.stringify(now)}, not each round's age`);
				};
				await said("once the page is running");
				const after = await page.evaluate(where);
				if (JSON.stringify(after) !== JSON.stringify(before)) problems.push(`running the page moved it: ${JSON.stringify(before)} without JavaScript, ${JSON.stringify(after)} with it`);
				const head = await page.evaluate(() => document.querySelector("table.tt thead")?.getBoundingClientRect().bottom ?? Infinity);
				if (head > SIZES[0]!.viewport.height) problems.push(`the timetable's head ends ${Math.round(head)} px down, below the fold of ${SIZES[0]!.viewport.height} px`);
				if (latest) {
					const nav = page.getByRole("navigation", { name: "Site" });
					await nav.getByRole("link", { name: "Regions", exact: true }).click();
					await page.waitForURL(/\/regions$/, { timeout: 10000 });
					await page.locator("header a.mark").click();
					await page.waitForURL(/\/$/, { timeout: 10000 });
					await said("after / → /regions → / in place");
					if (seen.documents !== 1) problems.push(`${seen.documents} documents were loaded; only the first should be`);
				}
			} catch (error) {
				problems.push(`the home page failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: latest ? `the home page: the timetable's head above the fold; "Latest runs" says each round's age, moving nothing` : `the home page (no "Latest runs"): the timetable's head above the fold`, problems: [...seen.problems, ...problems] });
			await context.close();
		});

		// The documentation's list of pages: its last link in reach wherever the page stands.
		for (const viewport of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) add(async (results) => {
			const path = existsSync(join(root, DOCS_PAGE.slice(1), "index.html")) ? DOCS_PAGE : "/docs/";
			const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			try {
				await page.goto(origin + path);
				await hydrated(page);
				// The list scrolled to its end, the page scrolled to Y; where its last link and the list's box then stand.
				const at = (y: number) =>
					page.evaluate(async (y) => {
						window.scrollTo(0, y);
						const nav = document.querySelector<HTMLElement>("nav.pages");
						if (!nav) return null;
						nav.scrollTop = nav.scrollHeight;
						await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
						const link = [...nav.querySelectorAll("a")].at(-1)?.getBoundingClientRect();
						return { scrollY: window.scrollY, height: window.innerHeight, top: nav.getBoundingClientRect().top, last: link ? { top: link.top, bottom: link.bottom } : null };
					}, y);
				const top = await at(0);
				if (!top) throw new Error(`${path} has no nav.pages`);
				if (!top.last) throw new Error(`${path}'s nav.pages has no link`);
				if (top.scrollY !== 0) seen.problems.push(`the page stands at scrollY ${top.scrollY}, not at its top`);
				if (top.last.bottom > top.height || top.last.top < 0) seen.problems.push(`at the top of the page, the list scrolled to its end shows its last link at ${Math.round(top.last.top)}–${Math.round(top.last.bottom)} px, not whole in the window's ${top.height} px`);
				// Scrolled 100 px past where the list starts, the list sticks to the window's top and its last link is in reach as well.
				const y = Math.round(top.top) + 100;
				const down = await at(y);
				if (down?.last && down.scrollY === y) {
					if (Math.abs(down.top) > 1) seen.problems.push(`scrolled to ${down.scrollY} px, the list stands ${Math.round(down.top)} px from the window's top, not stuck to it`);
					if (down.last.bottom > down.height || down.last.top < 0) seen.problems.push(`scrolled to ${down.scrollY} px, the list scrolled to its end shows its last link at ${Math.round(down.last.top)}–${Math.round(down.last.bottom)} px, not whole in the window's ${down.height} px`);
				}
			} catch (error) {
				seen.problems.push(`${path} failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `${path} at ${viewport.width}×${viewport.height}: the list of pages scrolled to its end shows its last link, at the top of the page and scrolled down`, problems: seen.problems });
			await context.close();
		});

		// In-app navigation, from the header's links.
		add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				const nav = page.getByRole("navigation", { name: "Site" });
				for (const [link, to] of [
					[nav.getByRole("link", { name: "Regions", exact: true }), /\/regions$/],
					[nav.getByRole("link", { name: "Docs", exact: true }), /\/docs\/$/],
					[page.locator("header a.mark"), /\/$/],
				] as const) {
					await link.click();
					await page.waitForURL(to, { timeout: 10000 });
					await page.waitForLoadState("load");
					const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
					if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				}
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/ → /regions → /docs/ → / in place", problems: seen.problems });
			await context.close();
		});

		// The window switch (4b).
		if (existsSync(join(root, "index.html")) && existsSync(join(root, "assets")) && readdirSync(join(root, "assets")).some((f) => /^window-.*\.json$/.test(f))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			const packs: string[] = [];
			page.on("request", (r) => /\/assets\/window-[^/]*\.json$/.test(new URL(r.url()).pathname) && packs.push(new URL(r.url()).pathname));
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				const win = page.locator("div.win").first();
				const pressed = async () => ((await win.locator('button[aria-pressed="true"]').textContent()) ?? "").trim();
				const names = (await win.locator("button").allTextContents()).map((t) => t.trim());
				const first = await pressed();
				const other = names.find((n) => n !== first && n !== "all") ?? names.find((n) => n !== first);
				if (!other) seen.problems.push(`the window switch offers ${JSON.stringify(names)}: nothing to pick but ${first}`);
				else {
					/** Waits until the switch shows window W pressed and nothing on its way. */
					const settledOn = async (w: string) => {
						for (let waited = 0; ; waited += 50) {
							if ((await pressed()) === w && (await win.locator(".win-state").count()) === 0) return;
							if (waited > 10_000) {
								seen.problems.push(`the switch did not settle on ${w} within 10 s (pressed: ${await pressed()}; ${await win.locator(".win-state").count()} state words)`);
								return;
							}
							await page.waitForTimeout(50);
						}
					};
					await win.getByRole("button", { name: other, exact: true }).click();
					await page.waitForURL(new RegExp(`[?&]window=${other}\\b`), { timeout: 10000 });
					await settledOn(other);
					const home = packs.filter((p) => p.includes(`/window-${other}-home-`));
					if (packs.length !== 1 || home.length !== 1) seen.problems.push(`picking ${other} on / fetched ${JSON.stringify(packs)}; expected its pack of / alone, once`);
					await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Regions", exact: true }).click();
					await page.waitForURL(new RegExp(`/regions\\?window=${other}\\b`), { timeout: 10000 });
					await page.waitForLoadState("load");
					const rwin = page.locator("div.win").first();
					for (let waited = 0; ((await rwin.locator('button[aria-pressed="true"]').textContent()) ?? "").trim() !== other || (await rwin.locator(".win-state").count()) > 0; waited += 50) {
						if (waited > 10_000) {
							seen.problems.push(`/regions did not show ${other} within 10 s of the header's link`);
							break;
						}
						await page.waitForTimeout(50);
					}
					if (packs.filter((p) => p.includes(`/window-${other}-regions-`)).length !== 1) seen.problems.push(`/regions in ${other} fetched ${JSON.stringify(packs.slice(1))}; expected its pack of /regions, once`);
					const before = packs.length;
					await rwin.getByRole("button", { name: first, exact: true }).click();
					for (let waited = 0; new URL(page.url()).searchParams.has("window"); waited += 50) {
						if (waited > 5_000) {
							seen.problems.push(`picking ${first}, the window the pages were rendered in, left ${page.url()}`);
							break;
						}
						await page.waitForTimeout(50);
					}
					if (packs.length !== before) seen.problems.push(`picking ${first}, the window the pages were rendered in, fetched ${JSON.stringify(packs.slice(before))}`);
					if (!(await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1))) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
					if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
				}
			} catch (error) {
				seen.problems.push(`the window switch failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "the window switch: / in another window, its pack once, kept by /regions in place, and back", problems: seen.problems });
			await context.close();
		});

		// Every click finds its page's chunk loaded ahead (20).
		add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			await context.addInitScript(recordClicks);
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			const quiet = settled(page);
			const has = (path: string) => existsSync(join(root, path));
			const nav = page.getByRole("navigation", { name: "Site" });
			const header = (name: string) => nav.getByRole("link", { name, exact: true });
			const main = (prefix: string) => page.locator(`main a[href^="${prefix}"]:not([target])`).first();
			const steps: { link: () => Locator; to: RegExp; needs: string[]; first?: () => Promise<unknown> }[] = [
				{ link: () => header("Compare"), to: /^\/compare$/, needs: ["compare/index.html"] },
				{ link: () => main("/compare/"), to: /^\/compare\/[^/]+$/, needs: ["compare/index.html"] },
				{ link: () => main("/op/"), to: /^\/op\/[^/]+$/, needs: ["compare/index.html", "op"] },
				{ link: () => header("Regions"), to: /^\/regions$/, needs: [] },
				{ link: () => header("Machines"), to: /^\/machines$/, needs: ["machines/index.html"] },
				{ link: () => main("/machines/"), to: /^\/machines\/[^/]+$/, needs: ["machines/index.html"] },
				{ link: () => header("Docs"), to: /^\/docs\/$/, needs: [] },
				{ link: () => page.locator('a[href^="/docs/"]:not([href="/docs/"]):not([target])').first(), to: /^\/docs\/.+/, needs: [] },
				{ link: () => header("Blog"), to: /^\/blog$/, needs: ["blog/index.html"] },
				{ link: () => page.locator("a.post-open").first(), to: /^\/blog\/.+/, needs: ["blog/index.html"] },
				{ link: () => header("Compare"), to: /^\/compare$/, needs: ["compare/index.html"] },
				{ link: () => page.locator('footer a[href="/math"]'), to: /^\/math$/, needs: [MATH_PATH.slice(1)] },
				{ link: () => page.locator("header a.mark"), to: /^\/$/, needs: [] },
				// A link that appears after the page has loaded: a row's drawer's "Explore all variants →".
				{ link: () => page.getByRole("link", { name: "Explore all variants →" }).first(), to: /^\/op\/[^/]+$/, needs: ["op"], first: () => page.locator("button.op:not([disabled])").first().click() },
			];
			const walked: string[] = [];
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				for (const step of steps) {
					if (!step.needs.every(has)) continue;
					await step.first?.();
					await quiet();
					const link = step.link();
					const from = new URL(page.url()).pathname;
					const href = await link.getAttribute("href", { timeout: 10000 });
					const coming = quiet.pending().filter((path) => path.endsWith(".js"));
					if (coming.length > 0) seen.problems.push(`${from} → ${href}: ${coming.join(", ")} still on its way at the click`);
					await link.click();
					await page.waitForURL((url) => step.to.test(url.pathname), { timeout: 10000 });
					walked.push(new URL(page.url()).pathname);
					// Once every request has finished, so that each script's entry is written.
					await quiet();
					const waited = await page.evaluate(waitedFor);
					if (waited === null) seen.problems.push(`${from} → ${href}: the click changed no address in place`);
					else if (waited.length > 0) seen.problems.push(`${from} → ${href}: the click waited for ${waited.join(", ")}, not loaded ahead`);
				}
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed after ${["/", ...walked].join(" → ")}: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `a click finds its page's chunk loaded ahead: ${["/", ...walked].join(" → ")}`, problems: seen.problems });
			await context.close();
		}, true);

		// A reader who asks to save data is spared what the router loads ahead, and a click still changes the page in place (20).
		if (existsSync(join(root, "compare", "index.html"))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			await context.addInitScript(() => Object.defineProperty(navigator, "connection", { value: { saveData: true, effectiveType: "4g" } }));
			await context.addInitScript(recordClicks);
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await settled(page)();
				await page.waitForTimeout(500);
				const ahead = await page.evaluate(() => {
					const at = performance.getEntriesByName("hydrated", "mark")[0]!.startTime;
					return performance.getEntriesByType("resource").filter((e) => e.startTime > at && new URL(e.name).pathname.endsWith(".js")).map((e) => new URL(e.name).pathname);
				});
				if (ahead.length > 0) seen.problems.push(`with Save-Data, / loaded ${ahead.join(", ")} ahead`);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Compare", exact: true }).click();
				await page.waitForURL(/\/compare$/, { timeout: 10000 });
				await page.locator("main h1").waitFor({ timeout: 10000 });
				if (!(await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1))) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "with Save-Data: nothing loaded ahead, and / → /compare in place", problems: seen.problems });
			await context.close();
		});

		// The fonts (21): a page set in Geist Serif, loaded cold, shows its first frame in it; every
		// other face comes in the background once the page has loaded and the browser is idle, and not
		// at all for a reader who asks to save data.
		add(async (results) => {
			const serifLoaded = () => [...document.fonts].some((f) => f.family.replace(/"/g, "") === "Geist Serif" && f.status === "loaded");
			const serifPages = ["/blog", ...(existsSync(join(root, "blog")) ? readdirSync(join(root, "blog")).map((name) => `/blog/${name}`) : [])].filter((path) => {
				const file = join(root, path.slice(1), "index.html");
				return existsSync(file) && /<html[^>]* data-serif/.test(readFileSync(file, "utf8"));
			});
			for (const path of serifPages) {
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
				// When the inline script in <head> shows the body (takes "font-loading" away): whether Geist Serif had come, and whether it showed the fallback faces instead.
				await context.addInitScript(() => {
					const w = window as unknown as { __shown?: { serif: boolean; fallback: boolean; at: number } };
					let held = false;
					new MutationObserver(() => {
						const root = document.documentElement;
						if (root.classList.contains("font-loading")) held = true;
						else if (held && !w.__shown) w.__shown = { serif: document.fonts.check('1em "Geist Serif"'), fallback: root.classList.contains("font-fallback"), at: performance.now() };
					}).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"] });
				});
				const page = await context.newPage();
				const seen = await watch(page, origin);
				try {
					await page.goto(origin + path, { waitUntil: "load" });
					await hydrated(page);
					const shown = await page.evaluate(() => (window as unknown as { __shown?: { serif: boolean; fallback: boolean; at: number } }).__shown);
					if (!shown) seen.problems.push(`${path} was never held for its fonts (no "font-loading" on <html>)`);
					else {
						if (!shown.serif) seen.problems.push(`${path} showed its first frame ${Math.round(shown.at)} ms in, before Geist Serif had come`);
						if (shown.fallback) seen.problems.push(`${path} showed its first frame in the fallback faces, not Geist Serif`);
					}
					const preloaded = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel="preload"][as="font"]')].some((l) => /GeistSerif/.test(l.href)));
					if (!preloaded) seen.problems.push(`${path} does not preload Geist Serif`);
				} catch (error) {
					seen.problems.push(`${path} failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `${path}, loaded cold: its first frame in Geist Serif`, problems: seen.problems });
				await context.close();
			}
			for (const saveData of [false, true]) {
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
				if (saveData) await context.addInitScript(() => Object.defineProperty(navigator, "connection", { value: { saveData: true, effectiveType: "4g" } }));
				const page = await context.newPage();
				const seen = await watch(page, origin);
				try {
					await page.goto(`${origin}/`, { waitUntil: "load" });
					await hydrated(page);
					if (await page.evaluate(() => document.documentElement.hasAttribute("data-serif"))) seen.problems.push(`/ holds its first frame for Geist Serif, which it does not use`);
					if (saveData) {
						// Past the idle callback's own timeout (src/entry-client.tsx, warmFonts).
						await page.waitForTimeout(6000);
						if (await page.evaluate(serifLoaded)) seen.problems.push(`with Save-Data, / loaded Geist Serif, which it does not use`);
					} else {
						// The faces / does not use: Geist Serif, and the pixel face of the scheme it is not in (--pixel, site.css).
						const unused = () => {
							const pixel = getComputedStyle(document.documentElement).getPropertyValue("--pixel").replace(/"/g, "").trim();
							return { families: ["Geist Serif", pixel === "Geist Pixel Square" ? "Geist Pixel Circle" : "Geist Pixel Square"], files: ["GeistSerif", pixel === "Geist Pixel Square" ? "GeistPixel-Circle" : "GeistPixel-Square"] };
						};
						await page
							.waitForFunction((families) => families.every((family) => [...document.fonts].some((f) => f.family.replace(/"/g, "") === family && f.status === "loaded")), (await page.evaluate(unused)).families, { timeout: 15000 })
							.catch(() => seen.problems.push(`/ had not loaded Geist Serif and the other scheme's pixel face 15 s after loading`));
						const early = await page.evaluate((files) => {
							const loaded = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).loadEventEnd;
							return (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((e) => e.name.endsWith(".woff2") && files.some((file) => e.name.includes(file)) && e.startTime < loaded).map((e) => new URL(e.name).pathname);
						}, (await page.evaluate(unused)).files);
						if (early.length > 0) seen.problems.push(`/ asked for ${early.join(", ")} before its load event, keeping the tab's spinner going`);
					}
				} catch (error) {
					seen.problems.push(`/ failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: saveData ? "with Save-Data: / loads no face it does not use" : "/ loads Geist Serif and the other scheme's pixel face in the background, after its load event", problems: seen.problems });
				await context.close();
			}
		});

		// A press on a link (22): taken when the button goes down (src/press.ts), one entry in the
		// history, and not taken from the keyboard's Enter, a middle click, a click with a modifier,
		// or a link the browser is to load itself (target="_self").
		add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			const path = () => new URL(page.url()).pathname;
			const mark = () => page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
			const kept = () => page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
			const centre = async (link: Locator) => {
				const box = await link.boundingBox({ timeout: 10000 });
				if (!box) throw new Error("a link with no box");
				return [box.x + box.width / 2, box.y + box.height / 2] as const;
			};
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await mark();
				const nav = page.getByRole("navigation", { name: "Site" });
				const entries = await page.evaluate(() => history.length);
				// The button goes down on "Docs": the address changes before it comes up.
				const [x, y] = await centre(nav.getByRole("link", { name: "Docs", exact: true }));
				await page.mouse.move(x, y);
				await page.mouse.down();
				await page.waitForURL(/\/docs\/$/, { timeout: 10000 }).catch(() => seen.problems.push(`a press on "Docs" left the address at ${path()} while the button was down`));
				await page.mouse.up();
				await page.waitForTimeout(300);
				if (path() !== "/docs/") seen.problems.push(`after a press on "Docs", the address is ${path()}, not /docs/`);
				const added = (await page.evaluate(() => history.length)) - entries;
				if (added !== 1) seen.problems.push(`a press on "Docs" added ${added} entries to the history, not 1`);
				// The keyboard's Enter on a focused link still changes the page in place.
				await nav.getByRole("link", { name: "Regions", exact: true }).focus();
				await page.keyboard.press("Enter");
				await page.waitForURL(/\/regions$/, { timeout: 10000 }).catch(() => seen.problems.push(`Enter on "Regions" left the address at ${path()}`));
				// A middle click and a click with Control are the browser's (a new tab): the page stays.
				for (const [how, options] of [
					["a middle click", { button: "middle" }],
					["a click with Control", { modifiers: ["Control"] }],
				] satisfies [string, Parameters<Locator["click"]>[0]][]) {
					const at = path();
					await nav.getByRole("link", { name: "Docs", exact: true }).click(options);
					await page.waitForTimeout(300);
					if (path() !== at) seen.problems.push(`${how} on "Docs" changed the page to ${path()}`);
					for (const other of context.pages()) if (other !== page) await other.close();
				}
				// A link the browser loads itself (target="_self": "View as Markdown") is not taken on the press.
				await page.goto(origin + (existsSync(join(root, DOCS_PAGE.slice(1), "index.html")) ? DOCS_PAGE : "/docs/"));
				await hydrated(page);
				const markdown = page.locator('main.doc .doc-actions a[target="_self"]').first();
				if ((await markdown.count()) > 0) {
					const at = path();
					const [mx, my] = await centre(markdown);
					await page.mouse.move(mx, my);
					await page.mouse.down();
					await page.waitForTimeout(300);
					if (path() !== at) seen.problems.push(`a press on "View as Markdown" (target="_self") changed the address to ${path()} while the button was down`);
					await page.mouse.move(2, 2);
					await page.mouse.up();
				} else seen.problems.push(`${path()} has no "View as Markdown" link with target="_self"`);
				// The blog, in place: the header's "Blog", a post, and its breadcrumb back.
				if (existsSync(join(root, "blog", "index.html"))) {
					await mark();
					await nav.getByRole("link", { name: "Blog", exact: true }).click();
					await page.waitForURL(/\/blog$/, { timeout: 10000 });
					if ((await nav.getByRole("link", { name: "Blog", exact: true }).getAttribute("class"))?.includes("on") !== true) seen.problems.push(`on /blog, the header's "Blog" is not marked as the section`);
					const post = page.locator("a.post-open").first();
					if ((await post.count()) > 0) {
						const href = await post.getAttribute("href");
						await post.click();
						await page.waitForURL((url) => url.pathname === href, { timeout: 10000 });
						await page.locator("main.post .prose h1").waitFor({ timeout: 10000 });
						await page.locator('main.post nav.crumbs a[href="/blog"]').click();
						await page.waitForURL(/\/blog$/, { timeout: 10000 });
					}
					if (!(await kept())) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				}
				// / and the documentation page, each by page.goto; every other page in place.
				if (seen.documents !== 2) seen.problems.push(`${seen.documents} documents were loaded; only / and the documentation page should be`);
			} catch (error) {
				seen.problems.push(`pressing links failed at ${path()}: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "a press on a link is taken when the button goes down, once; Enter works; middle, Control and target=_self clicks are the browser's; the blog in place", problems: seen.problems });
			await context.close();
		});

		// In-app navigation, from a row's drawer to its operation page.
		if (existsSync(join(root, "op"))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			// With a drawers pack the drawer's file comes from it: a request to the data API from / counts, but for what the pack leaves out (isDrawerRead).
			const fromHome: string[] = [];
			const onHome = (r: { url(): string }) => r.url().startsWith(`${API}/`) && !isDrawerRead(r.url()) && new URL(page.url()).pathname === "/" && fromHome.push(r.url());
			if (pack) page.on("request", onHome);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				if (pack) await packIn(page, seen);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.locator("button.op:not([disabled])").first().click();
				const explore = page.getByRole("link", { name: "Explore all variants →" }).first();
				const href = await explore.getAttribute("href", { timeout: 10000 });
				if (!href || !/^\/op\/[a-z0-9_]+$/.test(href)) throw new Error(`"Explore all variants →" leads to ${href}, not an operation page`);
				page.off("request", onHome);
				for (const url of fromHome) seen.problems.push(`the drawer on / asked the data API for ${url}, which the drawers pack holds`);
				await explore.click();
				await page.waitForURL((url) => url.pathname === href, { timeout: 10000 });
				await page.locator("main.op-page h1").waitFor({ timeout: 10000 });
				const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
				if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/ → a row's drawer → its operation page in place", problems: seen.problems });
			await context.close();
		});

		// Drawers from the pack, at both sizes: at once, and nothing asked of the data API.
		if (pack) {
			for (const size of SIZES) add(async (results) => {
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
				const page = await context.newPage();
				const seen = await watch(page, origin);
				let opened = 0;
				try {
					await page.goto(`${origin}/`);
					await hydrated(page);
					await packIn(page, seen);
					const rows = page.locator("button.op:not([disabled])");
					for (let i = 0; i < (await rows.count()); i++) {
						await rows.nth(i).click();
						opened++;
					}
					seen.problems.push(...(await stillLoading(page, "/, every row open")));
					// Another machine: inside an open drawer, picking another machine shows its Series from the pack.
					const otherMachine = page.locator('.across button.dest[aria-pressed="false"]:not([disabled])').first();
					if ((await otherMachine.count()) > 0) {
						await otherMachine.click();
						seen.problems.push(...(await stillLoading(page, "/, on another machine")));
					}
					const dests = page.locator(".dests button.dest:not([disabled])");
					for (let i = 0; i < Math.min(await dests.count(), 7); i++) {
						await dests.nth(i).click();
						seen.problems.push(...(await stillLoading(page, `/, destination ${i + 1}`)));
					}
					if (size.name === "phone") {
						const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
						if (over > 0) seen.problems.push(`/ with its drawers open scrolls sideways by ${over} px at 390 px wide`);
					}
					await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Regions", exact: true }).click();
					await page.waitForURL(/\/regions$/, { timeout: 10000 });
					const cells = page.locator("td button:not([disabled])");
					await cells.first().waitFor({ timeout: 10000 });
					for (let i = 0; i < Math.min(await cells.count(), 6); i++) {
						await cells.nth(i).click();
						seen.problems.push(...(await stillLoading(page, `/regions, cell ${i + 1}`)));
					}
					if (seen.packs !== 1) seen.problems.push(`the drawers pack was asked for ${seen.packs} times across / and /regions, not once`);
					if (opened < 2) seen.problems.push(`only ${opened} rows on / could be opened`);
				} catch (error) {
					seen.problems.push(`drawers failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `drawers on / and /regions from the pack, nothing from the data API, at ${size.name} size`, problems: seen.problems });
				await context.close();
			});
		}

		// /regions: every measure, option and percentile, and a drawer of each.
		for (const size of SIZES) add(async (results) => {
			const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, pack ? undefined : API);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				if (pack) await packIn(page, seen);
				const pill = (group: string, name: string) => page.locator(`.pills[aria-labelledby="${group}"]`).getByRole("button", { name, exact: true });
				const captions = new Set<string>();
				const look = async (where: string) => {
					const cells = await page.locator("table.mx td button.mx-cell").count();
					if (cells !== 49) seen.problems.push(`/regions, ${where}: ${cells} cells, not 49`);
					const caption = (await page.locator(".rg-what").textContent())?.trim() ?? "";
					if (captions.has(caption)) seen.problems.push(`/regions, ${where}: the caption ${JSON.stringify(caption)} is another view's`);
					captions.add(caption);
					const first = page.locator("table.mx td button.mx-cell:not([disabled])").filter({ hasNot: page.locator(".dash") }).first();
					if ((await first.count()) === 0) return;
					await first.click();
					await page.locator(".rg-detail .inspector").waitFor({ timeout: 10000 });
					if (pack) seen.problems.push(...(await stillLoading(page, `/regions, ${where}`)));
					if (size.name === "phone") {
						// Against 390 px, not innerWidth: a mobile viewport widens to fit what overflows it.
						const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
						if (over > 0) seen.problems.push(`/regions, ${where}, with a drawer open, scrolls sideways by ${over} px at 390 px wide`);
					}
					await page.locator(".rg-detail-head button.rg-close").click();
				};
				for (const m of MEASURES) {
					await pill("rg-measure", m.pill).click();
					const options = m.id === "throughput" ? (["16", "64"] as const).map((o) => ["rg-conns", o] as const) : m.id === "warm" || m.id === "aged" ? (["reused", "new"] as const).map((o) => ["rg-connection", o] as const) : [null];
					for (const option of options) {
						if (option) await pill(option[0], option[1]).click();
						const pcts = m.id === "throughput" ? [null] : PCTS.map((p) => p.pill);
						for (const pct of pcts) {
							if (pct) await pill("rg-pct", pct).click();
							await look([m.pill, option?.[1], pct].filter(Boolean).join(", "));
						}
					}
				}
				if ((await page.locator("section.az table.az-table tbody tr").count()) === 0) seen.problems.push("/regions has no Same AZ vs cross AZ card");
			} catch (error) {
				seen.problems.push(`/regions views failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `/regions: every measure, option and percentile, a drawer of each, at ${size.name} size`, problems: seen.problems });
			await context.close();
		});

		// A histogram's range: P99, P99.9 or Max, in a drawer on /regions.
		if (pack) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				await packIn(page, seen);
				const drawer = page.locator(".rg-detail .inspector");
				const range = drawer.locator('.seg[aria-label="Range"]');
				const cells = page.locator("table.mx td button.mx-cell:not([disabled])").filter({ hasNot: page.locator(".dash") });
				/** Opens cells from the Nth on until one's drawer has a Range control of LENGTH buttons; its index, or -1. */
				const openWith = async (from: number, length: number) => {
					for (let i = from; i < (await cells.count()); i++) {
						await cells.nth(i).click();
						await drawer.waitFor({ timeout: 10000 });
						await histogramSettled(drawer);
						if ((await range.locator("button").count()) === length) return i;
					}
					return -1;
				};
				const at = await openWith(0, 3);
				if (at < 0) throw new Error("no drawer on /regions offers P1–P99, P0.1–P99.9 and Max");
				const shares = async (selector: string) => drawer.locator(selector).evaluateAll((els) => els.map((e) => parseFloat((e as HTMLElement).style.left)));
				for (const scale of ["Log", "Linear"]) {
					await drawer.locator('.seg[aria-label="Scale"]').getByRole("button", { name: scale, exact: true }).click();
					for (const r of ["Max", "P1–P99", "P0.1–P99.9", "Max"]) {
						const where = `/regions, cell ${at + 1}, ${scale}, ${r}`;
						await range.getByRole("button", { name: r, exact: true }).click();
						const pressed = await range.locator('button[aria-pressed="true"]').allTextContents();
						if (pressed.join() !== r) seen.problems.push(`${where}: ${JSON.stringify(pressed)} pressed, not ${r}`);
						const marks = (await drawer.locator(".hist-mark > span").allTextContents()).map((t) => t.trim());
						if (!marks.includes("P99")) seen.problems.push(`${where}: no P99 mark on the plot`);
						if (marks.includes("P99.9") === (r === "P1–P99")) seen.problems.push(`${where}: P99.9's mark ${r === "P1–P99" ? "on" : "off"} the plot`);
						if (!(await drawer.locator(".hist-legend").textContent())?.includes("P99.9")) seen.problems.push(`${where}: the legend does not say P99.9`);
						const note = drawer.locator(".hist-hidden");
						if (r === "Max" && (await note.count()) > 0) seen.problems.push(`${where}: a note of hidden ops at Max`);
						if (r === "P1–P99" && !/(below P1|above P99).*hidden$/.test(((await note.textContent({ timeout: 2000 }).catch(() => "")) ?? "").trim())) seen.problems.push(`${where}: no note of the ops outside P1–P99 hidden`);
						const ticks = await shares(".hist-axis > span");
						if (ticks.length < 2) seen.problems.push(`${where}: ${ticks.length} tick labels`);
						for (const v of [...ticks, ...(await shares(".hist-mark"))]) if (!(v >= 0 && v <= 100)) seen.problems.push(`${where}: a tick or mark at ${v}%, outside the axis`);
					}
				}
				const pressedIs = async (want: string, where: string) => {
					const pressed = await range.locator('button[aria-pressed="true"]').allTextContents();
					if (pressed.join() !== want) seen.problems.push(`${where}: ${JSON.stringify(pressed)} pressed, not ${want}`);
				};
				await range.getByRole("button", { name: "P1–P99", exact: true }).click();
				let next = -1;
				let fallback = -1;
				let lastClicked = at;
				for (let i = 0; i < (await cells.count()); i++) {
					if (i === at) continue;
					await cells.nth(i).click();
					lastClicked = i;
					await drawer.waitFor({ timeout: 10000 });
					await histogramSettled(drawer);
					const count = await range.locator("button").count();
					if (count === 2) {
						next = i;
						break;
					}
					if (count === 3 && fallback < 0) fallback = i;
				}
				if (next < 0 && fallback >= 0) {
					next = fallback;
					if (next !== lastClicked) {
						await cells.nth(next).click();
						await drawer.waitFor({ timeout: 10000 });
						await histogramSettled(drawer);
					}
				}
				if (next < 0) throw new Error("no second drawer on /regions offers P1–P99 and Max");
				await pressedIs("P1–P99", `/regions, cell ${next + 1}, after P1–P99 was chosen in cell ${at + 1}`);
				await cells.nth(at).click();
				await range.getByRole("button", { name: "P0.1–P99.9", exact: true }).click();
				await cells.nth(next).click();
				const lacks = (await range.locator("button").count()) === 2;
				await pressedIs(lacks ? "Max" : "P0.1–P99.9", `/regions, cell ${next + 1}, after P0.1–P99.9 was chosen in cell ${at + 1}`);
				await cells.nth(at).click();
				await pressedIs("P0.1–P99.9", `/regions, cell ${at + 1}, chosen at P0.1–P99.9 and opened again`);
				// At 390 px wide: every tick label inside the axis, none overlapping another.
				await page.setViewportSize(SIZES[1]!.viewport);
				for (const scale of ["Log", "Linear"]) {
					await drawer.locator('.seg[aria-label="Scale"]').getByRole("button", { name: scale, exact: true }).click();
					for (const r of ["Max", "P1–P99", "P0.1–P99.9"]) {
						const where = `/regions at 390 px, cell ${at + 1}, ${scale}, ${r}`;
						await range.getByRole("button", { name: r, exact: true }).click();
						const found = await drawer.locator(".hist-axis").evaluate((axis) => {
							const edge = axis.getBoundingClientRect();
							const boxes = [...axis.querySelectorAll<HTMLElement>(":scope > span")].map((t) => ({ text: t.textContent ?? "", box: t.getBoundingClientRect() })).sort((a, b) => a.box.left - b.box.left);
							const out: string[] = [];
							for (const t of boxes) if (t.box.left < edge.left - 0.5 || t.box.right > edge.right + 0.5) out.push(`tick "${t.text}" clipped by the axis's edge`);
							for (let i = 1; i < boxes.length; i++) if (boxes[i]!.box.left < boxes[i - 1]!.box.right) out.push(`ticks "${boxes[i - 1]!.text}" and "${boxes[i]!.text}" overlap`);
							return { count: boxes.length, out };
						});
						if (found.count < 2) seen.problems.push(`${where}: ${found.count} tick labels`);
						for (const problem of found.out) seen.problems.push(`${where}: ${problem}`);
					}
				}
			} catch (error) {
				seen.problems.push(`the histogram's range failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/regions: a drawer's histogram at P1–P99, P0.1–P99.9 and Max, in Log and Linear, the choice kept; its ticks clear at 390 px", problems: seen.problems });
			await context.close();
		});

		// The range is the tab's: P1–P99 chosen in a drawer on /regions holds on the operation page's overlay.
		if (pack) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			// The operation page may fetch a checked row the pack lacks: refused without counting, as in 5.
			const seen = await watch(page, origin, API);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				await packIn(page, seen);
				const drawer = page.locator(".rg-detail .inspector");
				const cells = page.locator("table.mx td button.mx-cell:not([disabled])").filter({ hasNot: page.locator(".dash") });
				let chosen = false;
				for (let i = 0; i < (await cells.count()) && !chosen; i++) {
					await cells.nth(i).click();
					await histogramSettled(drawer);
					const p99 = drawer.locator('.seg[aria-label="Range"]').getByRole("button", { name: "P1–P99", exact: true });
					if ((await p99.count()) === 0) continue;
					await p99.click();
					chosen = true;
				}
				if (!chosen) throw new Error("no drawer on /regions offers P1–P99");
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				const explore = drawer.getByRole("link", { name: "Explore all variants →" }).first();
				const href = await explore.getAttribute("href", { timeout: 10000 });
				await explore.click();
				await page.waitForURL((url) => url.pathname === href, { timeout: 10000 });
				await page.locator("main.op-page h1").waitFor({ timeout: 10000 });
				if (!(await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1))) seen.problems.push(`${href} was loaded as a new document, not changed in place`);
				const panel = page.locator('section.op-panel[aria-label="Histograms"]');
				const ask = panel.locator(".op-ask button");
				if ((await ask.count()) > 0) await ask.click();
				const range = panel.locator('.seg[aria-label="Range"]');
				await range.waitFor({ timeout: 10000 });
				const pressed = await range.locator('button[aria-pressed="true"]').allTextContents();
				if (pressed.join() !== "P99") seen.problems.push(`${href}: the overlay's range shows ${JSON.stringify(pressed)} pressed, not the P99 chosen on /regions`);
			} catch (error) {
				seen.problems.push(`the range across pages failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/regions → its operation page in place: the histogram's range chosen in a drawer holds on the overlay", problems: seen.problems });
			await context.close();
		});

		// /regions: the other views of every matrix, and a drawer from each.
		for (const size of SIZES) add(async (results) => {
			const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, pack ? undefined : API);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				if (pack) await packIn(page, seen);
				for (const view of VIEWS.filter((v) => v.id !== "heatmap")) {
					await page.locator('.pills[aria-labelledby="rg-view"]').getByRole("button", { name: view.pill, exact: true }).click();
					const opened = new Set<string>();
					for (const choice of REGION_CHOICES) {
						await choose(page, choice);
						const where = `/regions, ${view.pill}, ${choice.where}`;
						const chart = page.locator(`.rg-chart[data-view="${view.id}"]`);
						await chart.waitFor({ timeout: 5000 });
						await page.waitForTimeout(30);
						const drawn = await chart.evaluate((el) => {
							const svg = el.querySelector("svg");
							const box = (e: Element) => e.getBoundingClientRect();
							const labels = [...el.querySelectorAll("svg text.lbl")].map(box);
							let overlaps = 0;
							for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) if (labels[i]!.left < labels[j]!.right && labels[j]!.left < labels[i]!.right && labels[i]!.top < labels[j]!.bottom && labels[j]!.top < labels[i]!.bottom) overlaps++;
							const idle = [...el.querySelectorAll("svg [role=button], svg [tabindex]")].filter((m) => !m.hasAttribute("data-open")).length;
							return {
								svg: !!svg,
								none: !!el.querySelector(".rg-none"),
								marks: el.querySelectorAll("svg .pt, svg .dumb").length,
								open: el.querySelectorAll("svg [data-open]").length,
								width: svg ? box(svg).width : 0,
								room: box(el).width,
								overlaps,
								idle,
								table: el.querySelectorAll("table.rg-table tbody tr").length,
								buttons: el.querySelectorAll("table.rg-table tbody th button").length,
							};
						});
						if (!drawn.svg && !drawn.none) seen.problems.push(`${where}: no chart and no word that there is nothing to draw`);
						if (drawn.svg && drawn.marks === 0) seen.problems.push(`${where}: a chart with no marks`);
						if (drawn.svg && (drawn.width <= 0 || drawn.width > drawn.room + 0.5)) seen.problems.push(`${where}: the chart is ${drawn.width} px wide in a box of ${drawn.room}`);
						if (drawn.overlaps) seen.problems.push(`${where}: ${drawn.overlaps} pairs of labels overlap`);
						if (view.id === "given" && drawn.table !== 7) seen.problems.push(`${where}: the summary table has ${drawn.table} rows, not 7`);
						if (drawn.idle) seen.problems.push(`${where}: ${drawn.idle} marks that open nothing are buttons or take the focus`);
						if (view.id === "reciprocity" && (drawn.table !== drawn.marks || drawn.buttons !== drawn.marks)) seen.problems.push(`${where}: ${drawn.marks} pairs drawn, but the table has ${drawn.table} rows and ${drawn.buttons} buttons`);

						if (size.name === "phone") {
							const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
							if (over > 0) seen.problems.push(`${where}: the page scrolls sideways by ${over} px at 390 px wide`);
						}
						const mark = chart.locator("svg [data-open]").last();
						if (opened.has(choice.measure) || (await mark.count()) === 0) continue;
						opened.add(choice.measure);
						const label = (await mark.getAttribute("aria-label")) ?? "";
						await mark.click();
						await page.locator(".rg-detail .inspector").waitFor({ timeout: 10000 });
						if (pack) seen.problems.push(...(await stillLoading(page, where)));
						const heading = async () => (await page.locator(".rg-detail-head h2").textContent())?.replace(/\s+/g, " ").trim() ?? "";
						const head = await heading();
						const [from, to] = head.split(" → ");
						if (!from || !to || !label.includes(from)) seen.problems.push(`${where}: the first mark (${JSON.stringify(label)}) opened the drawer of ${JSON.stringify(head)}`);
						if (view.id === "given" && !label.startsWith(`Open same-region details for ${from}`)) seen.problems.push(`${where}: the first mark's label ${JSON.stringify(label)} does not say what it opens`);
						/** Whether the keyboard's focus is on the element LOCATOR finds. */
						const focused = (locator: ReturnType<typeof page.locator>) => locator.evaluate((el) => el === document.activeElement);
						if (view.id === "reciprocity" && from && to) {
							const flip = page.locator(".rg-detail-head button.rg-flip");
							if ((await flip.count()) !== 1) seen.problems.push(`${where}: the drawer of a pair offers no "Show ${to} → ${from}"`);
							else {
								await flip.focus();
								await page.keyboard.press("Enter");
								const back = await heading();
								if (back !== `${to} → ${from}`) seen.problems.push(`${where}: "Show ${to} → ${from}" opened ${JSON.stringify(back)}`);
								if (!(await focused(flip))) seen.problems.push(`${where}: the focus left "Show ${to} → ${from}" once it was pressed (on ${await page.evaluate(() => document.activeElement?.tagName)})`);
							}
						}
						if (size.name === "phone") {
							const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
							if (over > 0) seen.problems.push(`${where}, with a drawer open, scrolls sideways by ${over} px at 390 px wide`);
						}
						const close = page.locator(".rg-detail-head button.rg-close");
						await close.focus();
						await page.keyboard.press("Enter");
						if ((await page.locator(".rg-detail").count()) !== 0) seen.problems.push(`${where}: Close left the drawer open`);
						else if (!(await focused(mark))) seen.problems.push(`${where}: Close did not give the focus back to the mark that opened the drawer (on ${await page.evaluate(() => document.activeElement?.tagName)})`);
						// From the keyboard alone: Enter on the mark opens it, and Close returns there.
						await mark.focus();
						await page.keyboard.press("Enter");
						await page.locator(".rg-detail .inspector").waitFor({ timeout: 10000 });
						await close.focus();
						await page.keyboard.press("Enter");
						if (!(await focused(mark))) seen.problems.push(`${where}: Close, after Enter on a mark, did not give the focus back to it`);
						// Every pair and every Region with a same-Region figure, from the table below the chart: however close their marks.
						const rows = chart.locator("table.rg-table tbody th button");
						const n = await rows.count();
						for (let i = 0; i < n; i++) {
							const row = rows.nth(i);
							const name = (await row.textContent())?.replace(/\s+/g, " ").trim() ?? "";
							await row.click();
							const opened = await heading();
							if (view.id === "given" && opened !== `${name} → ${name}`) seen.problems.push(`${where}: the table's ${name} opened ${JSON.stringify(opened)}`);
							if (view.id === "reciprocity" && !opened.includes(" → ")) seen.problems.push(`${where}: the table's ${name} opened no drawer`);
							await close.click();
							if (!(await focused(row))) seen.problems.push(`${where}: Close did not give the focus back to the table's ${name}`);
						}
						if (view.id === "given" && n === 0) seen.problems.push(`${where}: no Region of the summary table opens its drawer`);
					}
				}
			} catch (error) {
				seen.problems.push(`/regions views failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `/regions: Reciprocity, Given vs received and Same vs cross for every choice, a drawer from each, at ${size.name} size`, problems: seen.problems });
			await context.close();
		});

		// /regions, Reciprocity: the readout is of the matrix shown, never a pair's figures from the one before.
		add(async (results) => {
			const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, pack ? undefined : API);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				await page.locator('.pills[aria-labelledby="rg-view"]').getByRole("button", { name: "Reciprocity", exact: true }).click();
				const pill = (group: string, name: string) => page.locator(`.pills[aria-labelledby="${group}"]`).getByRole("button", { name, exact: true });
				const tcp = MEASURES.find((m) => m.id === "tcp")!.pill;
				for (const next of MEASURES.filter((m) => m.id === "throughput" || m.id === "aged")) {
					await pill("rg-measure", tcp).click();
					await pill("rg-pct", "P50").click();
					const marks = page.locator('.rg-chart[data-view="reciprocity"] svg .pt');
					if ((await marks.count()) === 0) continue;
					const mark = marks.last();
					await mark.focus();
					const said = async () => (await page.locator(".rg-readout").textContent())?.trim() ?? "";
					if ((await said()) !== (await mark.getAttribute("aria-label"))) seen.problems.push(`/regions, Reciprocity, ${tcp}: the readout is not of the pair focused`);
					await pill("rg-measure", next.pill).click();
					const labels = await page.locator('.rg-chart[data-view="reciprocity"] svg .pt').evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
					const now = await said();
					if (labels.length ? !labels.includes(now) : now !== "") seen.problems.push(`/regions, Reciprocity, ${tcp} then ${next.pill}: the readout says ${JSON.stringify(now)}, no pair of the matrix shown`);
				}
			} catch (error) {
				seen.problems.push(`/regions readout failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/regions, Reciprocity: a pair focused, then another measure: the readout is the new matrix's", problems: seen.problems });
			await context.close();
		});

		// /regions at 1280 and 390 px: nothing below the controls moves, whatever is chosen.
		for (const size of [{ name: "1280 px", viewport: { width: 1280, height: 900 }, isMobile: false, deviceScaleFactor: 1 }, { ...SIZES[1]!, name: "390 px" }]) add(async (results) => {
			const context = await browser.newContext({ viewport: size.viewport, isMobile: size.isMobile, deviceScaleFactor: size.deviceScaleFactor, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, pack ? undefined : API);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				const top = (selector: string) => page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
				const base = await top(".rg-view");
				const table = await top("table.mx");
				for (const view of VIEWS) {
					await page.locator('.pills[aria-labelledby="rg-view"]').getByRole("button", { name: view.pill, exact: true }).click();
					let plot: number | null = null;
					for (const choice of REGION_CHOICES) {
						await choose(page, choice);
						const where = `/regions at ${size.name}, ${view.pill}, ${choice.where}`;
						const at = await top(".rg-view");
						if (Math.abs(at - base) >= 1) seen.problems.push(`${where}: the view's top moved by ${(at - base).toFixed(1)} px`);
						if (view.id === "heatmap") {
							const t = await top("table.mx");
							if (Math.abs(t - table) >= 1) seen.problems.push(`${where}: the heatmap's top moved by ${(t - table).toFixed(1)} px`);
						} else {
							// The plot, and the chart in it: hovering or focusing a mark, or another measure, never moves them.
							const p = await top(".rg-plot");
							plot ??= p;
							if (Math.abs(p - plot) >= 1) seen.problems.push(`${where}: the plot's top moved by ${(p - plot).toFixed(1)} px`);
							const marks = page.locator(".rg-plot svg .pt");
							if ((await marks.count()) > 0) {
								// Live region pairs can share the same pixel at 390 px; force avoids a neighbor circle intercepting the hover.
								await marks.first().hover({ force: true });
								await marks.last().focus();
								const q = await top(".rg-plot svg");
								if (Math.abs(q - plot) >= 1) seen.problems.push(`${where}: with a mark pointed at and focused, the chart's top is ${(q - plot).toFixed(1)} px from the plot's first`);
							}
						}
						if (size.isMobile) {
							const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
							if (over > 0) seen.problems.push(`${where}: the page scrolls sideways by ${over} px at 390 px wide`);
						}
					}
				}
			} catch (error) {
				seen.problems.push(`/regions layout failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `/regions at ${size.name}: no view or choice of the controls, and no mark pointed at, moves what is below them`, problems: seen.problems });
			await context.close();
		});

		// The race charts: on the showdowns' sections that race, the operation pages that race, and
		// /regions' Race view; at both sizes, each standing on its freeze-frame with reduced motion, laid
		// out within its box (at 390 px, a lane on two lines), passing axe-core; at desktop size (dark)
		// each control doing what it says, Live tail drawing from histograms the API is played to give
		// (only once asked) or, on /regions, from the drawers pack (nothing asked of the API).
		for (const size of SIZES) add(async (results) => {
			const full = size.name === "desktop";
			const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce", colorScheme: full ? "dark" : "light" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			let api = 0;
			await page.route(`${API}/**`, (route) => {
				api++;
				return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: RACE_FILE });
			});
			try {
				for (const path of [...RACE_COMPARE, ...RACE_OPS, ...RACE_NONE].filter((p) => existsSync(join(root, p.slice(1), "index.html")))) {
					await page.waitForLoadState("networkidle");
					await page.goto(origin + path);
					await hydrated(page);
					const charts = page.locator(".rc");
					const n = await charts.count();
					if (RACE_NONE.includes(path)) {
						if (n > 0) seen.problems.push(`${path} draws ${n} races; it races nothing`);
						continue;
					}
					if (n === 0) seen.problems.push(`${path} draws no race`);
					const slug = path.startsWith("/compare/") ? path.slice("/compare/".length) : null;
					const def = slug ? SHOWDOWNS.find((d) => d.slug === slug) : undefined;
					for (const section of def?.sections ?? []) if (!section.race && (await page.locator(`section#${section.key} .rc`).count()) > 0) seen.problems.push(`${path}#${section.key} draws a race; the showdown races nothing there`);
					for (let i = 0; i < n; i++) {
						const chart = charts.nth(i);
						const at = slug ? `${path}#${await chart.evaluate((el) => el.closest("section.cmp-section")?.id ?? "?")}` : path;
						api = 0;
						seen.problems.push(...(await raceProblems(page, chart, `${at} at ${size.name} size`, full, () => api, true)));
						const out = await chart.evaluate((el) => Math.ceil(el.getBoundingClientRect().right - window.innerWidth));
						if (out > 0) seen.problems.push(`${at} at ${size.name} size: the race runs ${out} px past the window's edge`);
					}
				}
			} catch (error) {
				seen.problems.push(`the races failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `the race charts of the showdowns and operation pages: freeze-frame, layout, axe-core${full ? ", every control, Live tail only once asked" : ""}, at ${size.name} size`, problems: seen.problems });
			await context.close();
		});
		// /regions' Race view, at both sizes: from each Region, for TCP RTT, a lane a destination, each opening its pair's drawer and Close giving the focus back to it; Live tail from the lanes' own Series files.
		for (const size of SIZES) add(async (results) => {
			const full = size.name === "desktop";
			const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce", colorScheme: full ? "light" : "dark" });
			const page = await context.newPage();
			const seen = await watch(page, origin, pack ? undefined : API);
			let api = 0;
			page.on("request", (r) => r.url().startsWith(`${API}/`) && api++);
			try {
				await page.goto(`${origin}/regions`);
				await hydrated(page);
				if (pack) await packIn(page, seen);
				const pill = (group: string, name: string) => page.locator(`.pills[aria-labelledby="${group}"]`).getByRole("button", { name, exact: true });
				await pill("rg-view", "Race").click();
				await pill("rg-measure", MEASURES.find((m) => m.id === "tcp")!.pill).click();
				const view = page.locator('.rg-chart[data-view="race"]');
				const chart = view.locator(".rc");
				const from = view.locator('.pills[aria-labelledby="rg-from"] button');
				if ((await from.count()) !== 7) seen.problems.push(`/regions, Race: ${await from.count()} Regions to race from, not 7`);
				if (((await view.locator('.pills[aria-labelledby="rg-from"] button[aria-pressed="true"]').textContent()) ?? "").trim() !== "us-east-2") seen.problems.push("/regions, Race: the race does not start from us-east-2");
				for (let i = 0; i < (await from.count()); i++) {
					const name = ((await from.nth(i).textContent()) ?? "").trim();
					await from.nth(i).click();
					const where = `/regions, Race, TCP RTT from ${name}, at ${size.name} size`;
					if ((await chart.locator("svg").count()) === 0) {
						if ((await view.locator(".rg-none").count()) === 0) seen.problems.push(`${where}: no race and no word why`);
						continue;
					}
					seen.problems.push(...(await raceProblems(page, chart, where, false, () => api, false)));
					const lanes = chart.locator("svg .rc-lane[data-open]");
					const labels = await lanes.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
					if (labels.some((l) => !l.startsWith(`${name} → `))) seen.problems.push(`${where}: a lane's name does not say it is from ${name}: ${JSON.stringify(labels[0])}`);
					// A lane by the pointer and by the keyboard opens its pair's drawer, and Close gives the focus back to that very lane.
					const k = (await lanes.count()) - 1;
					const lane = lanes.nth(k);
					const to = labels[k]?.split(" → ")[1]?.split(" ")[0] ?? "";
					for (const how of ["click", "Enter"] as const) {
						if (how === "click") await lane.click();
						else {
							await lane.focus();
							await page.keyboard.press("Enter");
						}
						await page.locator(".rg-detail .inspector").waitFor({ timeout: 10000 });
						const head = ((await page.locator(".rg-detail-head h2").textContent()) ?? "").replace(/\s+/g, " ").trim();
						if (head !== `${name} → ${to}`) seen.problems.push(`${where}: a ${how} on the lane to ${to} opened ${JSON.stringify(head)}`);
						await page.locator(".rg-detail-head button.rg-close").click();
						if (!(await lane.evaluate((el) => el === document.activeElement))) seen.problems.push(`${where}: Close, after a ${how} on the lane to ${to}, did not give the focus back to it`);
					}
					if (size.name === "phone") {
						const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
						if (over > 0) seen.problems.push(`${where}: the page scrolls sideways by ${over} px at 390 px wide`);
					}
				}
				// Back to us-east-2: the controls, and a live tail from the pack.
				await from.first().click();
				// The drawers opened above asked the data API for what the pack leaves out: not the race's.
				api = 0;
				// Live tail takes each lane's own Series file for its histogram, which the pack leaves out.
				if (full && pack && (await chart.count()) > 0) seen.problems.push(...(await raceProblems(page, chart, `/regions, Race, TCP RTT from us-east-2, at ${size.name} size`, true, () => api, true)));
				// The percentile changed while a lane's drawer is open: when P99 still draws lanes, the lane keeps its element, and Close still gives the focus back to it.
				if ((await chart.locator("svg").count()) > 0) {
					const where = `/regions, Race, TCP RTT from us-east-2, at ${size.name} size`;
					const lane = chart.locator("svg .rc-lane[data-open]").first();
					const el = await lane.elementHandle();
					await lane.focus();
					await page.keyboard.press("Enter");
					await page.locator(".rg-detail .inspector").waitFor({ timeout: 10000 });
					await pill("rg-pct", "P99").click();
					const hasP99 = (await chart.locator("svg").count()) > 0;
					if (hasP99 && !(await el!.evaluate((e) => e.isConnected))) seen.problems.push(`${where}: P99, with a lane's drawer open, replaced the lane's element`);
					await page.locator(".rg-detail-head button.rg-close").click();
					if (hasP99 && !(await el!.evaluate((e) => e === document.activeElement))) seen.problems.push(`${where}: Close, after P99 was chosen with a lane's drawer open, did not give the focus back to the lane`);
					await pill("rg-pct", "P50").click();
				}
				// One slow-motion factor for P50, P99 and P99.9 of each latency matrix, so that a higher percentile is always slower on screen.
				for (const m of MEASURES.filter((m) => m.id !== "throughput")) {
					await pill("rg-measure", m.pill).click();
					const factors: string[] = [];
					for (const p of PCTS) {
						await pill("rg-pct", p.pill).click();
						if ((await chart.locator("svg").count()) === 0) continue;
						const said = /([\d,.]+)× slow motion/.exec(((await chart.locator(".rc-scale").textContent()) ?? "").trim())?.[1];
						if (said) factors.push(`${p.pill} ${said}×`);
					}
					if (new Set(factors.map((f) => f.split(" ")[1])).size > 1) seen.problems.push(`/regions, Race, ${m.pill} from us-east-2, at ${size.name} size: the slow motion changes with the percentile (${factors.join(", ")})`);
				}
				await pill("rg-pct", "P50").click();
				// A throughput race keeps the live tail's place, unseen, and runs in real time.
				await pill("rg-measure", MEASURES.find((m) => m.id === "throughput")!.pill).click();
				if ((await chart.count()) > 0) {
					if (await chart.locator(".rc-live").isVisible()) seen.problems.push("/regions, Race, S3 Throughput: Live tail is offered on a throughput race");
					if (!/ per crossing · real time$/.test(((await chart.locator(".rc-scale").textContent()) ?? "").trim())) seen.problems.push("/regions, Race, S3 Throughput: the caption does not say a chunk a crossing, in real time");
				}
			} catch (error) {
				seen.problems.push(`/regions, Race failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `/regions, Race: from each Region, a lane a destination opening its drawer, Close back to the lane, Live tail from the pack, at ${size.name} size`, problems: seen.problems });
			await context.close();
		});
		// With motion allowed: a race still starts paused, running no frames on screen until Play is
		// pressed; then its frames run on screen, stop while it is off screen, and run again once back.
		if (existsSync(join(root, "compare", "s3", "index.html"))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "no-preference" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			try {
				await page.goto(`${origin}/compare/s3`);
				await hydrated(page);
				const chart = page.locator("section#small .rc");
				const button = (name: string) => chart.locator(".rc-bar").getByRole("button", { name, exact: true });
				const said = async () => `${await chart.getAttribute("data-state")}, frames ${(await chart.getAttribute("data-running")) ?? "unsaid"}, Play pressed ${await button("Play").getAttribute("aria-pressed")}, Pause pressed ${await button("Pause").getAttribute("aria-pressed")}`;
				await chart.scrollIntoViewIfNeeded();
				await page.waitForTimeout(300);
				const still = JSON.stringify(await raceBalls(chart));
				if ((await said()) !== "paused, frames false, Play pressed false, Pause pressed true") seen.problems.push(`/compare/s3#small, on screen with motion allowed, before Play: ${await said()}; it starts paused`);
				await page.waitForTimeout(300);
				if (JSON.stringify(await raceBalls(chart)) !== still) seen.problems.push("/compare/s3#small: a ball moved before Play was pressed");
				await button("Play").click();
				await page.waitForTimeout(300);
				if ((await said()) !== "playing, frames true, Play pressed true, Pause pressed false") seen.problems.push(`/compare/s3#small, on screen with motion allowed, once Play is pressed: ${await said()}`);
				await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
				await page.waitForTimeout(300);
				if ((await chart.getAttribute("data-running")) !== "false") seen.problems.push("/compare/s3#small: its frames run while it is off screen");
				if ((await chart.getAttribute("data-state")) !== "playing") seen.problems.push(`/compare/s3#small: off screen it is ${await chart.getAttribute("data-state")}; it is still playing, its frames held`);
				await chart.scrollIntoViewIfNeeded();
				await page.waitForTimeout(300);
				if ((await chart.getAttribute("data-running")) !== "true") seen.problems.push("/compare/s3#small: its frames do not run again once it is back on screen");
				await button("Pause").click();
				await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
				await page.waitForTimeout(200);
				await chart.scrollIntoViewIfNeeded();
				await page.waitForTimeout(300);
				if ((await said()) !== "paused, frames false, Play pressed false, Pause pressed true") seen.problems.push(`/compare/s3#small, paused, scrolled off and back: ${await said()}; scrolling starts nothing`);
			} catch (error) {
				seen.problems.push(`the race with motion failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/compare/s3#small with motion allowed: starts paused, plays on Play, stops its frames off screen and runs them again on screen, and paused, scrolling starts nothing", problems: seen.problems });
			await context.close();
		}, true);
		// The speed slider changes how fast the balls run, where they are: at 10× a race counts many
		// times the crossings it counts at 0.1× in the same time, no counter going back as the speed
		// changes, at P50 and in a live tail alike.
		const speedAt = [...RACE_OPS, ...RACE_COMPARE].find((p) => existsSync(join(root, p.slice(1), "index.html")));
		if (speedAt) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			await page.route(`${API}/**`, (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: RACE_FILE }));
			try {
				await page.goto(origin + speedAt);
				await hydrated(page);
				const chart = page.locator(".rc").first();
				await chart.scrollIntoViewIfNeeded();
				const button = (name: string) => chart.locator(".rc-bar").getByRole("button", { name, exact: true });
				const { slider } = speedOf(chart);
				const counts = async () => (await raceBalls(chart)).map((b) => Number(/^×(\d+)$/.exec(b.count)?.[1] ?? Number.NaN));
				const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
				const to = async (key: "Home" | "End") => {
					await slider.focus();
					await page.keyboard.press(key);
				};
				for (const mode of ["P50", "Live tail"] as const) {
					const where = `${speedAt}, ${mode}`;
					if (mode === "Live tail") {
						await button("Live tail").click();
						await chart.locator(".rc-note").waitFor({ state: "detached", timeout: 5000 }).catch(() => seen.problems.push(`${where}: not every lane had its histogram within 5 s`));
					}
					await to("Home");
					await button("Play").click();
					await page.waitForTimeout(300);
					const c0 = await counts();
					await page.waitForTimeout(1500);
					const c1 = await counts();
					await to("End");
					const c2 = await counts();
					await page.waitForTimeout(1500);
					const c3 = await counts();
					await button("Pause").click();
					const slow = sum(c1) - sum(c0);
					const fast = sum(c3) - sum(c2);
					if (c2.some((c, i) => !(c >= c1[i]!))) seen.problems.push(`${where}: a counter went back as the speed went from 0.1× to 10× (${c1.join(", ")} → ${c2.join(", ")})`);
					if (c3.some((c, i) => !(c >= c2[i]!))) seen.problems.push(`${where}: a counter went back at 10× (${c2.join(", ")} → ${c3.join(", ")})`);
					if (!(fast >= Math.max(10, 5 * slow))) seen.problems.push(`${where}: in 1.5 s the lanes counted ${slow} crossings at 0.1× and ${fast} at 10×; 10× should count many times more`);
					// Paused: a change of speed moves no ball and touches no counter.
					const held = JSON.stringify(await raceBalls(chart));
					await to("Home");
					await to("End");
					if (JSON.stringify(await raceBalls(chart)) !== held) seen.problems.push(`${where}: a change of speed while paused moved a ball or changed a counter`);
					await chart.locator(".rc-speed output").dblclick();
				}
			} catch (error) {
				seen.problems.push(`the speed slider failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `${speedAt ?? "an operation page"}: the speed slider, at P50 and in a live tail, makes 10× count many times the crossings of 0.1×, no counter going back`, problems: seen.problems });
			await context.close();
		}, true);
		// The race's controls at 1280 and 390 px, dark and light: within the chart, the speed control's parts side by side, nothing scrolling sideways, axe-core content.
		for (const width of [1280, 390])
			for (const scheme of ["dark", "light"] as const) add(async (results) => {
				const phone = width === 390;
				const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, reducedMotion: "reduce", colorScheme: scheme });
				const page = await context.newPage();
				const seen = await watch(page, origin, pack ? undefined : API);
				try {
					for (const path of [RACE_COMPARE[1]!, RACE_OPS[0]!, "/regions"].filter((p) => existsSync(join(root, p.slice(1), "index.html")))) {
						await page.goto(origin + path);
						await hydrated(page);
						if (path === "/regions") await page.locator('.pills[aria-labelledby="rg-view"]').getByRole("button", { name: "Race", exact: true }).click();
						const charts = page.locator(".rc");
						for (let i = 0; i < (await charts.count()); i++) {
							const chart = charts.nth(i);
							await chart.scrollIntoViewIfNeeded();
							const where = `${path} race ${i + 1} at ${width} px, ${scheme}`;
							for (const p of await raceBarProblems(chart)) seen.problems.push(`${where}: ${p}`);
							for (const p of await raceAxe(page, chart)) seen.problems.push(`${where}: ${p}`);
						}
					}
				} catch (error) {
					seen.problems.push(`the race controls at ${width} px, ${scheme}, failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `the race controls at ${width} px, ${scheme}: within the chart, the speed control's parts side by side, no sideways scroll, axe-core`, problems: seen.problems });
				await context.close();
			});
		// Selected text in a chart's SVG turns over as the page's does: its glyphs painted in the background colour on the selection, so they show, in both schemes (Chromium ignores a ::selection fill of plain black).
		if (existsSync(join(root, "compare", "s3", "index.html")))
			for (const scheme of ["dark", "light"] as const) add(async (results) => {
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce", colorScheme: scheme });
				const page = await context.newPage();
				const seen = await watch(page, origin, API);
				try {
					await page.goto(`${origin}/compare/s3`);
					await hydrated(page);
					await page.evaluate(() => document.fonts.ready);
					for (const sel of [".rc .rc-name", ".rc .rc-fig"]) {
						const text = page.locator(sel).first();
						await text.scrollIntoViewIfNeeded();
						await text.evaluate((t) => {
							const s = getSelection()!;
							s.removeAllRanges();
							const r = document.createRange();
							r.selectNodeContents(t);
							s.addRange(r);
						});
						await page.waitForTimeout(100);
						const box = (await text.boundingBox())!;
						const png = await page.screenshot({ clip: { x: box.x, y: box.y, width: Math.max(1, Math.min(box.width, 200)), height: Math.max(1, box.height) } });
						// Each pixel's lightness, near black or near white: a selection whose glyphs show has a fair share of each.
						const { dark, light, n } = await page.evaluate(async (b64) => {
							const img = new Image();
							img.src = `data:image/png;base64,${b64}`;
							await img.decode();
							const c = document.createElement("canvas");
							[c.width, c.height] = [img.width, img.height];
							const x = c.getContext("2d")!;
							x.drawImage(img, 0, 0);
							const d = x.getImageData(0, 0, c.width, c.height).data;
							let [dark, light] = [0, 0];
							for (let i = 0; i < d.length; i += 4) {
								const l = (d[i]! + d[i + 1]! + d[i + 2]!) / 3;
								if (l < 80) dark++;
								else if (l > 176) light++;
							}
							return { dark, light, n: d.length / 4 };
						}, png.toString("base64"));
						// The selection is the foreground's colour, the glyphs on it the background's.
						const [glyphs, selection] = scheme === "dark" ? [dark, light] : [light, dark];
						if (selection < 0.4 * n) seen.problems.push(`${sel}, selected, in the ${scheme} scheme: ${selection} of ${n} pixels in the selection's colour; it does not look selected`);
						if (glyphs < 0.03 * n) seen.problems.push(`${sel}, selected, in the ${scheme} scheme: ${glyphs} of ${n} pixels in the background's colour; its glyphs do not show on the selection`);
					}
				} catch (error) {
					seen.problems.push(`selected SVG text in the ${scheme} scheme failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `/compare/s3, ${scheme}: selected SVG text shows on its selection`, problems: seen.problems });
				await context.close();
			});
		// Live tail with histograms that arrive late and one at a time: each lane takes its own up where it stands, and no counter goes back.
		const lateAt = [...RACE_OPS, ...RACE_COMPARE].find((p) => existsSync(join(root, p.slice(1), "index.html")));
		if (lateAt) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			let n = 0;
			await page.route(`${API}/**`, async (route) => {
				await new Promise((r) => setTimeout(r, 1500 + 1000 * (n++ % 2)));
				await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: RACE_FILE }).catch(() => {});
			});
			try {
				await page.goto(origin + lateAt);
				await hydrated(page);
				const chart = page.locator(".rc").first();
				await chart.scrollIntoViewIfNeeded();
				const button = (name: string) => chart.locator(".rc-bar").getByRole("button", { name, exact: true });
				await button("Play").click();
				await button("Live tail").click();
				const counts = async () => (await raceBalls(chart)).map((b) => Number(/^×(\d+)$/.exec(b.count)?.[1] ?? Number.NaN));
				let last = await counts();
				let before = 0;
				let arrived = false;
				for (let t = 0; t < 6000; t += 250) {
					await page.waitForTimeout(250);
					const now = await counts();
					const back = now.findIndex((c, i) => !(c >= last[i]!));
					if (back >= 0) {
						seen.problems.push(`${lateAt}: lane ${back + 1}'s counter went from ×${last[back]} to ×${now[back]} as the histograms arrived`);
						break;
					}
					last = now;
					if ((await chart.locator(".rc-note").count()) > 0) before = Math.max(before, ...now);
					else if (!arrived) {
						arrived = true;
						t = 5000;
					}
				}
				if (!arrived) seen.problems.push(`${lateAt}: the histograms never arrived`);
				if (before === 0) seen.problems.push(`${lateAt}: no crossing was counted before the histograms arrived, so their arrival proved nothing`);
				if ((await chart.getAttribute("data-mode")) !== "live") seen.problems.push(`${lateAt}: the race left the live tail as the histograms arrived`);
			} catch (error) {
				seen.problems.push(`the live tail with late histograms failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: `${lateAt ?? "an operation page"}: Live tail, its histograms arriving late and one at a time, keeps every ball's place and count`, problems: seen.problems });
			await context.close();
		});

		// In-app navigation, through the showdowns.
		if (existsSync(join(root, "compare", "index.html"))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			let api = 0;
			page.on("request", (r) => r.url().startsWith(`${API}/`) && api++);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Compare", exact: true }).click();
				await page.waitForURL(/\/compare$/, { timeout: 10000 });
				const open = page.locator("a.cmp-open").first();
				const href = await open.getAttribute("href", { timeout: 10000 });
				if (!href || !/^\/compare\/[a-z0-9-]+$/.test(href)) throw new Error(`the first card leads to ${href}, not a showdown`);
				await open.click();
				await page.waitForURL((url) => url.pathname === href, { timeout: 10000 });
				await page.locator("main.cmp-page h1").waitFor({ timeout: 10000 });
				const entry = page.locator("table.cmptbl th.lead a").first();
				const to = await entry.getAttribute("href", { timeout: 10000 });
				if (!to || !/^\/op\/[a-z0-9_]+$/.test(to)) throw new Error(`the first entry leads to ${to}, not an operation page`);
				if (api > 0) seen.problems.push(`${api} requests to the data API before any was asked for`);
				await entry.click();
				await page.waitForURL((url) => url.pathname === to, { timeout: 10000 });
				await page.locator("main.op-page h1").waitFor({ timeout: 10000 });
				const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
				if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/ → /compare → a showdown → an operation page in place", problems: seen.problems });
			await context.close();
		});

		// The Run inspector, against a data API played here.
		if (existsSync(join(root, "runs", "index.html"))) add(async (results) => {
			for (const size of SIZES) {
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
				const page = await context.newPage();
				const api = playApi(page);
				const problems = watchRuns(page, origin);
				const quiet = settled(page);
				try {
					await page.goto(`${origin}/runs/${FIXTURE_ID}`);
					await hydrated(page);
					if ((await page.evaluate(() => document.documentElement.dataset.run)) !== "") problems.push("a Run's address did not set data-run on <html> before the page was taken over");
					await page.locator("article.rn-run").waitFor({ timeout: 10000 });
					const asked = api.asked.filter((u) => u.includes("/runs/"));
					if (asked.join(" ") !== FIXTURE_FILES.join(" ")) problems.push(`the Run file was asked for at ${asked.join(", ")}, not its ID's day and then the day after`);
					// The boot summary is looked for on three days, each a request the played API answers 403.
					await page.locator(".rn-boot").filter({ hasText: /Boot summary|no boot summary/ }).waitFor({ timeout: 10000 });
					const text = (await page.locator("article.rn-run").textContent()) ?? "";
					for (const want of ["hash on c8i.2xlarge", "exited 0", FIXTURE_RUN.binary.compiler, "size_bytes", "= 4096", "cc -O3 -march=native", "use1-az4", "no boot summary held"]) if (!text.includes(want)) problems.push(`/runs/<id> does not show ${JSON.stringify(want)}`);
					if ((await page.locator('a[href="/op/hash"]').count()) === 0 && existsSync(join(root, "op", "hash", "index.html"))) problems.push("the benchmark is not a link to /op/hash");
					await page.getByRole("button", { name: "Show events" }).click();
					await page.locator(".rn-lines li").first().waitFor({ timeout: 10000 });
					const events = (await page.locator(".rn-events").textContent()) ?? "";
					if (!/flagged\s*1/.test(events) || !events.includes("request_failed: connect, refused")) problems.push("the events do not flag the stream's request_failed");
					if (!/samples\s*2 of 2 asked, and 1 warmup/.test(events)) problems.push(`the events' summary does not count 2 samples of 2 and 1 warmup: ${events.slice(0, 200)}`);
					if ((await page.locator(".rn-lines li").count()) !== FIXTURE_LINES.length) problems.push(`the events show ${await page.locator(".rn-lines li").count()} lines, not ${FIXTURE_LINES.length}`);
					await page.getByRole("button", { name: "Show environment dump" }).click();
					await page.locator(".rn-section").first().waitFor({ timeout: 10000 });
					const names = await page.locator(".rn-section").evaluateAll((els) => els.map((el) => el.getAttribute("data-section")));
					if (names.join(",") !== "lscpu,kernel") problems.push(`the dump lists ${names.join(",")}, not lscpu,kernel`);
					await page.getByRole("button", { name: "Expand all" }).click();
					await page.locator('.rn-section[data-section="kernel"] .rn-src').first().waitFor({ timeout: 10000 });
					const kernel = (await page.locator('.rn-section[data-section="kernel"]').textContent()) ?? "";
					if (!kernel.includes("$ uname -a") || !kernel.includes("Linux fixture")) problems.push("the kernel section does not show its source and what it printed");
					if ((await page.locator('.rn-section[data-section="kernel"] .rn-tag.code').count()) !== 1) problems.push("the kernel section, whose bytes differ after, is not marked changed");
					await page.getByLabel("Filter sections").fill("uname");
					if ((await page.locator(".rn-section").count()) !== 1) problems.push(`filtering for "uname" leaves ${await page.locator(".rn-section").count()} sections, not 1`);
					await page.getByLabel("Filter sections").fill("");
					await page.getByRole("button", { name: "Collapse all" }).click();
					if ((await page.locator(".rn-section[open]").count()) !== 0) problems.push("Collapse all leaves sections open");
					if (size.name === "phone") {
						await page.getByRole("button", { name: "Expand all" }).click();
						const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
						if (over > 0) problems.push(`/runs/<id> with its events and dump open scrolls sideways by ${over} px at 390 px wide`);
					}
					if ((await page.title()) !== "hash Run 01a23888: LedgerMath") problems.push(`the tab's title is ${JSON.stringify(await page.title())}`);

					// A Run the API has on no day, then has; and a network failure. (Each page left once the
					// chunks its links load ahead are in, so that none is cut off on its way.)
					api.missing.add(MISSING_ID);
					await quiet();
					await page.goto(`${origin}/runs/${MISSING_ID}`);
					await page.locator(".rn-error").waitFor({ timeout: 10000 });
					if (!((await page.locator(".rn-error").textContent()) ?? "").includes("No Run file of this ID")) problems.push("a Run the API lacks does not say there is no Run file of its ID");
					api.missing.delete(MISSING_ID);
					await page.getByRole("button", { name: "Retry" }).click();
					await page.locator("article.rn-run").waitFor({ timeout: 10000 });
					api.down = true;
					await quiet();
					await page.goto(`${origin}/runs/${MISSING_ID}`);
					await page.locator(".rn-error").waitFor({ timeout: 10000 });
					if (!((await page.locator(".rn-error").textContent()) ?? "").includes("could not be loaded")) problems.push("a network failure does not say the Run could not be loaded");
					api.down = false;
					await page.getByRole("button", { name: "Retry" }).click();
					await page.locator("article.rn-run").waitFor({ timeout: 10000 });
				} catch (error) {
					problems.push(`the Run inspector failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `/runs/<id>: facts, events, dump sections, not found and network failure with Retry, at ${size.name} size`, problems });
				await context.close();
			}

			// From /runs: the lookup, and a recent Run's link, in place.
			{
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
				const page = await context.newPage();
				const api = playApi(page);
				const problems = watchRuns(page, origin);
				let documents = 0;
				page.on("request", (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && documents++);
				try {
					await page.goto(`${origin}/runs`);
					await hydrated(page);
					if (api.asked.length > 0) problems.push(`/runs asked the data API for ${api.asked.join(", ")} before anything was asked of it`);
					await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
					await page.getByLabel("Paste a Run ID or Run JSON URL").fill(`https://api.ledgermath.com/runs/${FIXTURE_FILES[1]!.split("/runs/")[1]}`);
					await page.getByRole("button", { name: "Inspect" }).click();
					await page.waitForURL((url) => url.pathname === `/runs/${FIXTURE_ID}`, { timeout: 10000 });
					await page.locator("article.rn-run").waitFor({ timeout: 10000 });
					if (!page.url().includes("date=")) problems.push("a pasted Run file's address did not carry its day to the Run's page (?date=)");
					await page.locator(".rn-kicker a").click();
					await page.waitForURL((url) => url.pathname === "/runs", { timeout: 10000 });
					const first = page.locator(".rn-recent-list a").first();
					if ((await first.count()) > 0) {
						const href = (await first.getAttribute("href")) ?? "";
						const id = href.slice("/runs/".length);
						if (!/^\/runs\/[0-9a-f-]{36}$/.test(href)) throw new Error(`the first recent Run leads to ${href}`);
						api.alias.set(id, FIXTURE_ID);
						await first.click();
						await page.waitForURL((url) => url.pathname === href, { timeout: 10000 });
						await page.locator("article.rn-run").waitFor({ timeout: 10000 });
					}
					const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
					if (!kept) problems.push(`${page.url()} was loaded as a new document, not changed in place`);
					if (documents !== 1) problems.push(`${documents} documents were loaded; only the first should be`);
				} catch (error) {
					problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: "/runs → the lookup → a Run → /runs → a recent Run, in place", problems });
				await context.close();
			}

			// Leaving a Run gives up what it was still loading: its stream, held by the played API.
			{
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
				const page = await context.newPage();
				const api = playApi(page);
				const problems = watchRuns(page, origin);
				const stdout = `${API}/blobs/sha256/${FIXTURE_RUN.stdout.slice("sha256:".length)}`;
				api.held.add(FIXTURE_RUN.stdout.slice("sha256:".length));
				const failed: string[] = [];
				page.on("requestfailed", (r) => r.url() === stdout && failed.push(r.failure()?.errorText ?? "failed"));
				try {
					await page.goto(`${origin}/runs/${FIXTURE_ID}`);
					await hydrated(page);
					await page.locator("article.rn-run").waitFor({ timeout: 10000 });
					await page.getByRole("button", { name: "Show events" }).click();
					await page.waitForRequest(stdout, { timeout: 10000 }).catch(() => null);
					if (!api.asked.includes(stdout)) throw new Error("Show events did not ask for the stream");
					await page.locator(".rn-kicker a").click();
					await page.waitForURL((url) => url.pathname === "/runs", { timeout: 10000 });
					for (let i = 0; i < 50 && failed.length === 0; i++) await page.waitForTimeout(100);
					if (failed.length === 0) problems.push("leaving the Run left its stream's request running");
				} catch (error) {
					problems.push(`leaving a Run failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: "/runs/<id> → /runs gives up the Run's stream, still loading", problems });
				await context.close();
			}

			// /runs/index.html, the page's own file: the lookup, not a Run named "index.html".
			{
				const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
				const page = await context.newPage();
				const api = playApi(page);
				const problems = watchRuns(page, origin);
				try {
					await page.goto(`${origin}/runs/index.html`);
					if ((await page.evaluate(() => document.documentElement.dataset.run)) !== undefined) problems.push("/runs/index.html set data-run on <html>, as for a Run's address");
					await hydrated(page);
					await page.getByLabel("Paste a Run ID or Run JSON URL").waitFor({ timeout: 10000 });
					if ((await page.locator(".rn-error").count()) > 0) problems.push(`/runs/index.html shows an error: ${await page.locator(".rn-error").first().textContent()}`);
					if (api.asked.length > 0) problems.push(`/runs/index.html asked the data API for ${api.asked.join(", ")}`);
				} catch (error) {
					problems.push(`/runs/index.html failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: "/runs/index.html is the lookup, asking the data API nothing", problems });
				await context.close();
			}
		});

		// In-app navigation, through the machine pages.
		if (existsSync(join(root, "machines", "c8i.2xlarge", "index.html"))) add(async (results) => {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			let api = 0;
			page.on("request", (r) => r.url().startsWith(`${API}/`) && api++);
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Machines", exact: true }).click();
				await page.waitForURL(/\/machines$/, { timeout: 10000 });
				// The row itself, away from its link: its Arch cell.
				await page.locator('tr[data-machine="c8i.2xlarge"] td').first().click();
				await page.waitForURL((url) => url.pathname === "/machines/c8i.2xlarge", { timeout: 10000 });
				await page.locator("main.mc-page h1").waitFor({ timeout: 10000 });
				const entry = page.locator("table.mcprof th.lead a").first();
				const to = await entry.getAttribute("href", { timeout: 10000 });
				if (!to || !/^\/op\/[a-z0-9_]+$/.test(to)) throw new Error(`the profile's first operation leads to ${to}, not an operation page`);
				if (api > 0) seen.problems.push(`${api} requests to the data API before any was asked for`);
				await entry.click();
				await page.waitForURL((url) => url.pathname === to, { timeout: 10000 });
				await page.locator("main.op-page h1").waitFor({ timeout: 10000 });
				const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
				if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/ → /machines → c8i.2xlarge's row → its profile → an operation page in place", problems: seen.problems });
			await context.close();
		});

		// /machines: every column's head sorts, and a second click at the same point flips it, with nothing moving.
		if (existsSync(join(root, "machines", "index.html"))) {
			for (const size of SIZES) add(async (results) => {
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
				const page = await context.newPage();
				const seen = await watch(page, origin, API);
				try {
					await page.goto(`${origin}/machines`);
					await hydrated(page);
					const said = (what: string) => seen.problems.push(`/machines at ${size.name}: ${what}`);
					const sorted = () => page.locator("table.mctbl thead th[aria-sort]").evaluateAll((ths) => ths.map((th) => `${th.getAttribute("data-sort")} ${th.getAttribute("aria-sort")}`));
					const loaded = await sorted();
					if (loaded.join() !== "price ascending") said(`it loads with ${JSON.stringify(loaded)} sorted; expected $/hr, ascending, alone`);
					/** Every head's button and label, where they are on the page. */
					const boxes = () =>
						page.locator("table.mctbl thead .sorter, table.mctbl thead .sorter-label").evaluateAll((els) =>
							els.map((el) => {
								const r = el.getBoundingClientRect();
								return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 100) / 100).join(",");
							}),
						);
					/** The column's cells, row by row: each row's text, and whether it is a dash (or, under Local disk, no instance store). */
					const column = (key: string) =>
						page.evaluate((key) => {
							const ths = [...document.querySelectorAll("table.mctbl thead th")];
							const at = ths.findIndex((th) => th.getAttribute("data-sort") === key);
							return [...document.querySelectorAll("table.mctbl tbody tr[data-machine]")].map((tr) => {
								const cell = tr.children[at]!;
								return { text: (cell.textContent ?? "").trim(), last: !!cell.querySelector(".dash, .muted") };
							});
						}, key);
					for (const sort of DIRECTORY_SORTS) {
						const button = page.locator(`table.mctbl thead th[data-sort="${sort.key}"] > button.sorter`);
						await button.scrollIntoViewIfNeeded();
						const before = await boxes();
						const box = await button.boundingBox();
						if (!box) throw new Error(`the ${sort.head} head's button is not on the page`);
						const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
						const flip = sort.first === "ascending" ? "descending" : "ascending";
						const runs: { text: string; last: boolean }[][] = [];
						for (const want of [sort.first, flip]) {
							await page.mouse.click(x, y);
							const now = await sorted();
							if (now.join() !== `${sort.key} ${want}`) said(`a click on ${sort.head} at (${x}, ${y}) left ${JSON.stringify(now)} sorted; expected ${sort.key} ${want}, alone`);
							const arrow = await button.locator(".sorter-arrow").evaluate((el) => ({ text: el.textContent, opacity: getComputedStyle(el).opacity }));
							if (arrow.text !== (want === "ascending" ? "↑" : "↓") || arrow.opacity !== "1") said(`${sort.head}, ${want}, shows the arrow ${JSON.stringify(arrow.text)} at opacity ${arrow.opacity}`);
							const after = await boxes();
							const moved = after.map((b, i) => (b === before[i] ? null : `${before[i]} → ${b}`)).filter(Boolean);
							if (moved.length) said(`a click on ${sort.head} (${want}) moved ${moved.length} head buttons or labels: ${moved.slice(0, 3).join("; ")}`);
							const cells = await column(sort.key);
							const firstLast = cells.findIndex((c) => c.last);
							if (firstLast >= 0 && cells.slice(firstLast).some((c) => !c.last)) said(`${sort.head}, ${want}: a dash sorts above a figure (${cells.map((c) => c.text).join(", ")})`);
							runs.push(cells);
						}
						// Turned round: the same rows, and (where they differ at all) another first. Ties keep the price file's order both ways, and
						// tied values may read differently ("1 x 1875 SSD", "1 x 1875 NVMe SSD"), so the exact order is src/machines/machines.test.ts's to hold.
						const figures = (cells: { text: string; last: boolean }[]) => cells.filter((c) => !c.last).map((c) => c.text);
						const [up, down] = [figures(runs[0]!), figures(runs[1]!)];
						if ([...up].sort().join(" | ") !== [...down].sort().join(" | ")) said(`${sort.head}: the second click changed which rows have figures (${up.join(", ")} then ${down.join(", ")})`);
						else if (new Set(up).size > 1 && up[0] === down[0]) said(`${sort.head}: the second click did not turn the order round (${up.join(", ")} then ${down.join(", ")})`);
						if (runs[0]!.filter((c) => c.last).map((c) => c.text).join() !== runs[1]!.filter((c) => c.last).map((c) => c.text).join()) said(`${sort.head}: the dashes moved when the order turned round`);
					}
					if (size.name === "phone") {
						const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
						if (over > 0) said(`scrolls sideways by ${over} px at 390 px wide`);
					}
				} catch (error) {
					seen.problems.push(`/machines at ${size.name}: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `/machines: each head sorts, a second click at the same point turns it round, nothing moves, dashes last, at ${size.name} size`, problems: seen.problems });
				await context.close();
			});
		}

		// The other sortable tables, at both sizes and at 1100 px: each head sorts the rows into the order their cells say, a second click turns it round, nothing moves, the keyboard works, P99/P50 is each row's own, and no page scrolls sideways.
		{
			const op = opPaths(root).includes("/op/http_get") ? "/op/http_get" : opPaths(root)[0];
			const profile = existsSync(join(root, "machines", "c8i.2xlarge", "index.html")) ? "/machines/c8i.2xlarge" : undefined;
			const built = (path: string) => existsSync(join(root, path.slice(1), "index.html"));
			const targets = [
				...(built("/compare/nvme-vs-ebs") ? [{ path: "/compare/nvme-vs-ebs", tables: "table.cmptbl" }] : []),
				...(op ? [{ path: op, tables: "table.optbl" }] : []),
				...(profile ? [{ path: profile, tables: "table.mcprof" }] : []),
				...(built("/regions") ? [{ path: "/regions", tables: "" }] : []),
				...(built(MATH_PATH) ? [{ path: MATH_PATH, tables: "table.nm-cat" }] : []),
				// Every documentation page with a table that compares things (src/docs/tables.ts), as the build wrote them.
				...docsSorted(root).map((path) => ({ path, tables: "article.prose table:has(th[data-sort])" })),
			];
			for (const size of [...SIZES, MID]) {
				for (const target of targets) add(async (results) => {
					const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
					const page = await context.newPage();
					const seen = await watch(page, origin, API);
					const at = `${target.path} at ${size.name}`;
					try {
						await page.goto(origin + target.path);
						await hydrated(page);
						if (target.path === "/regions") {
							for (const view of [
								{ id: "reciprocity", loaded: "apart descending" },
								{ id: "given", loaded: "" },
							]) {
								const pill = VIEWS.find((v) => v.id === view.id)!.pill;
								await page.locator('.pills[aria-labelledby="rg-view"]').getByRole("button", { name: pill, exact: true }).click();
								const table = page.locator(`.rg-chart[data-view="${view.id}"] table`);
								await table.first().waitFor({ timeout: 5000 });
								seen.problems.push(...(await sortableTableProblems(page, table.first(), `/regions, ${pill}, at ${size.name}`, view.loaded)));
							}
						} else {
							const tables = page.locator(target.tables);
							const n = await tables.count();
							if (n === 0) seen.problems.push(`${at}: no ${target.tables}`);
							// P99/P50 beside every P50 and P99, each row's computed here from its own P50 and P99 cells, before any click.
							let both = 0;
							for (let i = 0; i < n; i++) {
								const where = `${at}, ${target.tables} ${i + 1} of ${n}`;
								const heads = await tables.nth(i).locator("thead th").evaluateAll((ths) => ths.map((th) => (th.querySelector(".sorter-label") ?? th).textContent?.trim()));
								if (heads.includes("P50") && heads.includes("P99")) both++;
								seen.problems.push(...(await ratioProblems(tables.nth(i), where)));
							}
							if (target.path === "/compare/nvme-vs-ebs" && both === 0) seen.problems.push(`${at}: no table shows both a P50 and a P99`);
							for (let i = 0; i < n; i++) seen.problems.push(...(await sortableTableProblems(page, tables.nth(i), `${at}, ${target.tables} ${i + 1} of ${n}`)));
						}
						// At every width the page itself never scrolls sideways: a table wider than the page scrolls inside its own box.
						const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
						if (over > 0) seen.problems.push(`${at}: the page scrolls sideways by ${over} px at ${size.viewport.width} px wide`);
					} catch (error) {
						seen.problems.push(`${at}: ${error instanceof Error ? error.message : String(error)}`);
					}
					results.push({ name: `${target.path}: each table's heads sort its rows into the order their cells say, a second click at the same point turns it round, nothing moves, the keyboard sorts, every P99/P50 its row's own, the page never sideways, at ${size.name} size`, problems: seen.problems });
					await context.close();
				});
			}
		}

		// "Copy page" on a documentation page, at both sizes: its states, nothing moving, and each page's its own.
		// Both sizes run in one task so they never contend for Chromium's process-wide clipboard.
		add(async (results) => {
		for (const size of SIZES) {
			const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
			await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			const said = (what: string) => seen.problems.push(`"Copy page" at ${size.name}: ${what}`);
			try {
				// The Markdown's fetch, held until released, so that "Copying" can be seen; and counted.
				let fetched = 0;
				let release = () => {};
				let held = Promise.resolve();
				const hold = () => (held = new Promise<void>((resolve) => (release = resolve)));
				await page.route(
					(url) => url.origin === origin && url.pathname.endsWith(".md"),
					async (route) => {
						fetched++;
						await held;
						// A fetch the page has aborted meanwhile (a copy dropped) cannot be continued.
						await route.fallback().catch(() => {});
					},
				);
				const first = existsSync(join(root, "docs", "glossary", "index.html")) ? "/docs/glossary" : "/docs/";
				await page.goto(origin + first);
				await hydrated(page);
				const button = page.locator("main.doc button.copy");
				/** Where the button, "View as Markdown" and the breadcrumb are, to 1/100 px. */
				const boxes = () =>
					page.locator("main.doc .doc-actions > a, main.doc button.copy, main.doc nav.crumbs").evaluateAll((els) =>
						els.map((el) => {
							const r = el.getBoundingClientRect();
							return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 100) / 100).join(",");
						}),
					);
				/** Each page's boxes when first seen, offered: nothing on a page moves from where it first stood (pages differ, by their breadcrumbs). */
				const starts = new Map<string, string[]>([[new URL(page.url()).pathname, await boxes()]]);
				/** The button as it stands: the words seen in it (innerText leaves out the hidden ones), its accessible name, whether it is offered, and every other piece of text shown beside it. */
				const look = () =>
					button.evaluate((el) => ({
						seen: (el as HTMLElement).innerText.trim(),
						disabled: el.getAttribute("aria-disabled"),
						beside: [...el.parentElement!.children].filter((child) => child !== el && child.tagName !== "A" && child.getBoundingClientRect().width > 1 && (child as HTMLElement).innerText.trim() !== "").map((child) => (child as HTMLElement).innerText.trim()),
					}));
				const expect = async (where: string, label: string, offered: boolean) => {
					const now = await look();
					if (now.seen !== label) said(`${where}: it shows ${JSON.stringify(now.seen)}, not ${JSON.stringify(label)}`);
					if ((now.disabled === null) !== offered) said(`${where}: aria-disabled is ${JSON.stringify(now.disabled)}; it should ${offered ? "be offered" : "be disabled"}`);
					if (now.beside.length) said(`${where}: text shown beside the button: ${JSON.stringify(now.beside)}`);
					if ((await page.getByRole("button", { name: label, exact: true }).count()) !== 1) said(`${where}: no button is named ${JSON.stringify(label)}`);
					const here = new URL(page.url()).pathname;
					const stood = await boxes();
					const start = starts.get(here) ?? (starts.set(here, stood), stood);
					const moved = stood.map((b, i) => (b === start[i] ? null : `${start[i]} → ${b}`)).filter(Boolean);
					if (moved.length) said(`${where}: the button, "View as Markdown" or the breadcrumb moved: ${moved.join("; ")}`);
				};
				const showing = (label: string) => page.waitForFunction((label) => (document.querySelector("main.doc button.copy") as HTMLElement | null)?.innerText.trim() === label, label, { timeout: 5000 });
				await expect("loaded", COPY_LABELS.offered, true);

				// Copied: "Copying" while the Markdown comes, clicks then and after doing nothing, the Markdown on the clipboard, and offered again after COPY_SHOWN_FOR.
				hold();
				await button.click();
				await expect("copying", COPY_LABELS.copying, false);
				// Forced: Playwright waits for a button it reads as disabled (aria-disabled) to be enabled.
				await button.click({ force: true });
				release();
				await showing(COPY_LABELS.copied);
				const copiedAt = Date.now();
				await expect("copied", COPY_LABELS.copied, false);
				await button.click({ force: true });
				if (fetched !== 1) said(`clicks while copying and once copied fetched the Markdown ${fetched} times; only the first click should`);
				/** Whether the clipboard holds this page's Markdown. */
				const holdsMarkdown = () =>
					page.evaluate(async () => {
						const address = document.querySelector("main.doc .doc-actions > a")!.getAttribute("href")!;
						const [copied, served] = await Promise.all([navigator.clipboard.readText(), fetch(address).then((r) => r.text())]);
						return copied === served;
					});
				if (!(await holdsMarkdown())) said("the clipboard does not hold the page's Markdown");
				await page.waitForTimeout(Math.max(0, COPY_SHOWN_FOR - 300 - (Date.now() - copiedAt)));
				await expect(`${COPY_SHOWN_FOR - 300} ms after copied`, COPY_LABELS.copied, false);
				await showing(COPY_LABELS.offered);
				const back = Date.now() - copiedAt;
				if (back > COPY_SHOWN_FOR + 1000) said(`it offered itself again ${back} ms after copied, not ${COPY_SHOWN_FOR}`);
				await expect("offered again", COPY_LABELS.offered, true);

				// Failed: the clipboard refuses, and the button offers itself again after COPY_SHOWN_FOR.
				fetched = 0;
				await page.evaluate(() => {
					const refuse = () => Promise.reject(new DOMException("refused", "NotAllowedError"));
					Object.defineProperty(navigator.clipboard, "write", { value: refuse, configurable: true });
					Object.defineProperty(navigator.clipboard, "writeText", { value: refuse, configurable: true });
				});
				await button.click();
				await showing(COPY_LABELS.failed);
				const failedAt = Date.now();
				await expect("failed", COPY_LABELS.failed, false);
				await button.click({ force: true });
				await page.waitForTimeout(Math.max(0, COPY_SHOWN_FOR - 300 - (Date.now() - failedAt)));
				await expect(`${COPY_SHOWN_FOR - 300} ms after failed`, COPY_LABELS.failed, false);
				await showing(COPY_LABELS.offered);
				await expect("offered after failing", COPY_LABELS.offered, true);
				await page.evaluate(() => {
					delete (navigator.clipboard as unknown as Record<string, unknown>).write;
					delete (navigator.clipboard as unknown as Record<string, unknown>).writeText;
				});

				// Each page its own: copied, then another page in place offers the button at once, and the
				// first page's timer, when it falls due, leaves the next page's copy under way alone.
				await button.click();
				await showing(COPY_LABELS.copied);
				const due = Date.now() + COPY_SHOWN_FOR;
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				const next = await page.locator("nav.pages a").evaluateAll((as, here) => as.map((a) => a.getAttribute("href")!).find((href) => href !== here)!, first);
				const firstMarkdown = await page.locator("main.doc .doc-actions > a").getAttribute("href");
				await page.locator(`nav.pages a[href="${next}"]`).click();
				await page.waitForURL((url) => url.pathname === next, { timeout: 10000 });
				await page.waitForFunction((was) => document.querySelector("main.doc .doc-actions > a")?.getAttribute("href") !== was, firstMarkdown, { timeout: 10000 });
				if (!(await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1))) said(`${next} was loaded as a new document`);
				await expect(`on ${next}, reached in place`, COPY_LABELS.offered, true);
				hold();
				await button.click();
				await page.waitForTimeout(Math.max(0, due - Date.now()) + 500);
				await expect(`on ${next}, copying when ${first}'s timer fell due`, COPY_LABELS.copying, false);
				release();
				await showing(COPY_LABELS.copied);
				await showing(COPY_LABELS.offered);

				// A copy dropped writes nothing: copying on one page, its Markdown held, the reader goes to
				// the other page in place and copies it; the first page's Markdown, let go then, does not
				// overwrite the second's on the clipboard. Both ways of writing: a ClipboardItem holding
				// the fetch, and (no clipboard.write) the text written once it has come.
				const dropped = async (way: string, from: string, to: string) => {
					hold();
					const releaseDropped = release;
					const before = fetched;
					await button.click();
					await expect(`${way}, on ${from}, copying before going to ${to}`, COPY_LABELS.copying, false);
					// Held once its request has come (the route reads held then); the next page's is not.
					for (let waited = 0; fetched === before && waited < 5000; waited += 20) await page.waitForTimeout(20);
					if (fetched === before) said(`${way}, on ${from}: copying fetched no Markdown`);
					held = Promise.resolve();
					const fromMarkdown = await page.locator("main.doc .doc-actions > a").getAttribute("href");
					await page.locator(`nav.pages a[href="${to}"]`).click();
					await page.waitForURL((url) => url.pathname === to, { timeout: 10000 });
					await page.waitForFunction((was) => document.querySelector("main.doc .doc-actions > a")?.getAttribute("href") !== was, fromMarkdown, { timeout: 10000 });
					await expect(`${way}, on ${to}, ${from}'s copy dropped`, COPY_LABELS.offered, true);
					await button.click();
					await showing(COPY_LABELS.copied);
					if (!(await holdsMarkdown())) said(`${way}, on ${to}, the clipboard does not hold its Markdown once copied`);
					releaseDropped();
					await page.waitForTimeout(500);
					if (!(await holdsMarkdown())) said(`${way}: ${from}'s copy, dropped when the reader went to ${to}, overwrote ${to}'s Markdown on the clipboard when its fetch came`);
					// Its fetch aborted, as it should be: the one failed request expected, taken from the problems.
					const aborted = seen.problems.indexOf(`request failed: ${origin}${fromMarkdown} (net::ERR_ABORTED)`);
					if (aborted === -1) said(`${way}: ${from}'s copy, dropped when the reader went to ${to}, did not abort its fetch`);
					else seen.problems.splice(aborted, 1);
					await showing(COPY_LABELS.offered);
				};
				await dropped("with a ClipboardItem", next, first);
				await page.evaluate(() => Object.defineProperty(navigator.clipboard, "write", { value: undefined, configurable: true }));
				await dropped("with writeText", first, next);
				await page.evaluate(() => delete (navigator.clipboard as unknown as Record<string, unknown>).write);
				if (size.name === "phone") {
					const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
					if (over > 0) said(`scrolls sideways by ${over} px at 390 px wide`);
				}
			} catch (error) {
				said(error instanceof Error ? error.message : String(error));
			}
			results.push({ name: `/docs: "Copy page" copies, says Copying, Copied or Copy failed for ${COPY_SHOWN_FOR} ms, then offers itself again, moving nothing, each page its own, at ${size.name} size`, problems: seen.problems });
			await context.close();
		}
		});

		// /findings: every kind and severity filter, at both sizes, nothing fetched.
		if (hasFindings) add(async (results) => {
			for (const size of SIZES) {
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce" });
				const page = await context.newPage();
				const seen = await watch(page, origin);
				try {
					await page.goto(origin + FINDINGS_PATH);
					await hydrated(page);
					const look = async (attribute: "data-kind" | "data-severity", value: string) => {
						const pill = page.locator(`button.pill[${attribute}="${value}"]`);
						await pill.click();
						if ((await pill.getAttribute("aria-pressed")) !== "true") seen.problems.push(`/findings: the filter ${value} is not pressed once clicked`);
						const said = Number((await pill.locator(".n").textContent())?.trim());
						const cards = page.locator("li.fd-card");
						const shown = await cards.count();
						if (shown !== said) seen.problems.push(`/findings, ${attribute.slice(5)} ${value}: ${shown} cards, though its filter says ${said}`);
						if (value !== "all") {
							const others = await cards.evaluateAll((els, [a, v]) => els.filter((el) => el.getAttribute(a!) !== v).length, [attribute, value]);
							if (others > 0) seen.problems.push(`/findings, ${attribute.slice(5)} ${value}: ${others} cards of another ${attribute.slice(5)}`);
						}
						if (shown === 0 && (await page.locator(".fd-empty").count()) !== 1) seen.problems.push(`/findings, ${attribute.slice(5)} ${value}: no card and no empty state`);
						if (size.name === "phone") {
							const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
							if (over > 0) seen.problems.push(`/findings, ${attribute.slice(5)} ${value}, scrolls sideways by ${over} px at 390 px wide`);
						}
					};
					for (const kind of FINDING_KINDS) await look("data-kind", kind);
					await look("data-kind", "all");
					for (const severity of SEVERITIES) await look("data-severity", severity);
					await look("data-severity", "all");
					// The benchmark filter, when there is one: its last benchmark narrows the cards to that benchmark's, then All shows every card again.
					const select = page.locator("select#fd-benchmark");
					if ((await select.count()) > 0) {
						const cards = page.locator("li.fd-card");
						const every = await cards.count();
						const values = await select.locator("option").evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
						const benchmark = values[values.length - 1]!;
						await select.selectOption(benchmark);
						const shown = await cards.count();
						const theirs = await page.locator("li.fd-card .fd-bench").evaluateAll((els, b) => els.filter((el) => el.textContent?.trim() === b).length, benchmark);
						if (!(shown > 0 && shown < every)) seen.problems.push(`/findings, benchmark ${benchmark}: ${shown} cards of ${every}; the filter does not narrow them`);
						if (theirs !== shown) seen.problems.push(`/findings, benchmark ${benchmark}: ${shown} cards, ${theirs} of them of ${benchmark}`);
						await select.selectOption("all");
						if ((await cards.count()) !== every) seen.problems.push(`/findings, benchmark all: ${await cards.count()} cards, not the ${every} before`);
					}
				} catch (error) {
					seen.problems.push(`/findings filters failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `/findings: every kind and severity filter, nothing fetched, at ${size.name} size`, problems: seen.problems });
				await context.close();
			}

			// In-app navigation, through the findings, when a card links an operation page.
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			let api = 0;
			page.on("request", (r) => r.url().startsWith(`${API}/`) && api++);
			try {
				await page.goto(`${origin}/findings`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.locator("main.fd-page h1").waitFor({ timeout: 10000 });
				const op = page.locator('li.fd-card .fd-links a[href^="/op/"]').first();
				if ((await op.count()) > 0) {
					const to = await op.getAttribute("href");
					if (api > 0) seen.problems.push(`${api} requests to the data API before any was asked for`);
					await op.click();
					await page.waitForURL((url) => url.pathname === to, { timeout: 10000 });
					await page.locator("main.op-page h1").waitFor({ timeout: 10000 });
				}
				const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
				if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/findings → a card's operation page in place", problems: seen.problems });
			await context.close();
		});

		// /math: presets, adding and removing a row, a quantity changed, a shared address and a hostile one, at both sizes (one dark, one light), nothing fetched but the pack.
		if (hasMath) add(async (results) => {
			for (const size of SIZES) {
				const colorScheme = size.name === "desktop" ? "dark" : "light";
				const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor, isMobile: size.isMobile, reducedMotion: "reduce", colorScheme });
				const page = await context.newPage();
				const seen = await watch(page, origin);
				let dialogs = 0;
				page.on("dialog", (d) => {
					dialogs++;
					void d.dismiss();
				});
				const sideways = async (what: string) => {
					if (size.name !== "phone") return;
					const over = await page.evaluate(() => document.documentElement.scrollWidth - 390);
					if (over > 0) seen.problems.push(`/math, ${what}, scrolls sideways by ${over} px at 390 px wide`);
				};
				const rows = page.locator("li.nm-row");
				const est = (name: string) => page.locator(`[data-est="${name}"]`).textContent().then((t) => t?.trim() ?? "");
				const hash = () => page.evaluate(() => window.location.hash);
				try {
					await page.goto(origin + MATH_PATH);
					await hydrated(page);
					if (pack) await packIn(page, seen);
					if (!(await page.locator(".nm-frame").isVisible())) seen.problems.push("/math: the scratchpad's framing is not shown");
					if ((await hash()) !== "") seen.problems.push(`/math: the address says ${await hash()} before the reader changed anything`);
					// With the pack in, the first preset's fan-out of S3 GETs reads its histogram.
					if (pack) {
						await page.waitForFunction(() => /^F\(t\)\^16/.test(document.querySelector('[data-est="r0-how"]')?.textContent ?? ""), undefined, { timeout: 5000 }).catch(async () => seen.problems.push(`/math: the fan-out did not read its histogram from the drawers pack: ${JSON.stringify(await est("r0-how"))}`));
					}
					await sideways("on load");
					for (const id of PRESET_IDS) {
						const button = page.locator(`button[data-preset="${id}"]`);
						await button.click();
						if ((await button.getAttribute("aria-pressed")) !== "true") seen.problems.push(`/math: the preset ${id} is not pressed once clicked`);
						const want = PRESET_ROWS[id]!;
						if ((await rows.count()) !== want) seen.problems.push(`/math, preset ${id}: ${await rows.count()} rows, not ${want}`);
						if (!(await hash()).startsWith("#rows=")) seen.problems.push(`/math, preset ${id}: the address does not say the workload (${await hash()})`);
						const p50 = await est("p50");
						if (!/\d/.test(p50)) seen.problems.push(`/math, preset ${id}: its sum of P50s says ${JSON.stringify(p50)}`);
						await sideways(`preset ${id}`);
					}
					await page.locator(`button[data-preset="${PRESET_IDS[0]}"]`).click();
					const before = await rows.count();
					await page.locator("button.nm-add").click();
					if ((await rows.count()) !== before + 1) seen.problems.push(`/math: adding a row left ${await rows.count()} rows, not ${before + 1}`);
					if ((await page.locator("button[data-preset][aria-pressed=true]").count()) !== 0) seen.problems.push("/math: a preset is still pressed after the workload changed");
					await sideways("a row added");
					await rows.last().locator("button.nm-remove").click();
					await rows.first().locator("button.nm-remove").click();
					if ((await rows.count()) !== before - 1) seen.problems.push(`/math: removing two rows left ${await rows.count()} rows, not ${before - 1}`);
					// A quantity changed: the row's figures and the address follow it.
					const first = rows.first();
					const was = await est("r0-p50");
					await first.locator("input").fill("40");
					await page.waitForFunction((w) => document.querySelector('[data-est="r0-p50"]')?.textContent?.trim() !== w, was, { timeout: 5000 }).catch(() => seen.problems.push(`/math: the first row's P50 stayed ${JSON.stringify(was)} when its quantity changed`));
					if (!(await hash()).includes(".40")) seen.problems.push(`/math: the address does not say the changed quantity (${await hash()})`);
					// A shared address opens its workload; a hostile one opens the default, and runs nothing.
					// (Each reload once the chunks loaded ahead are in, so that none is cut off on its way.)
					await page.waitForLoadState("networkidle");
					await page.goto(`${origin}${MATH_PATH}#rows=s.s3-get.3~p.ebs-read.8&rate=10&per=month`);
					await page.reload();
					await hydrated(page);
					await page.waitForFunction(() => document.querySelectorAll("li.nm-row").length === 2, undefined, { timeout: 5000 }).catch(() => {});
					const shared = await rows.evaluateAll((els) => els.map((el) => `${el.getAttribute("data-row")}|${el.getAttribute("data-mode")}|${(el.querySelector("input") as HTMLInputElement).value}`));
					if (shared.join() !== "s3-get|serial|3,ebs-read|parallel|8") seen.problems.push(`/math: a shared address opened ${JSON.stringify(shared)}, not its workload`);
					await page.waitForLoadState("networkidle");
					await page.goto(`${origin}${MATH_PATH}#rows=s.%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E.1~s.__proto__.1&rate=1e999&per=x`);
					await page.reload();
					await hydrated(page);
					await page.waitForTimeout(300);
					const hostile = await rows.evaluateAll((els) => els.map((el) => el.getAttribute("data-row")));
					if (hostile.join() !== PRESET_FIRST) seen.problems.push(`/math: a hostile address opened ${JSON.stringify(hostile)}, not the default workload`);
					if ((await page.locator("main img").count()) > 0 || dialogs > 0) seen.problems.push("/math: a hostile address put markup on the page or ran a script");
					await sideways("after a shared address");
				} catch (error) {
					seen.problems.push(`/math failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				results.push({ name: `/math: presets, a row added and removed, a quantity, shared and hostile addresses, at ${size.name} size (${colorScheme})`, problems: seen.problems });
				await context.close();
			}

			// In-app navigation, from the footer.
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin);
			try {
				await page.goto(`${origin}/docs/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.locator("footer").getByRole("link", { name: "Math", exact: true }).click();
				await page.waitForURL(/\/math$/, { timeout: 10000 });
				await page.locator("main.nm-page h1").waitFor({ timeout: 10000 });
				const kept = await page.evaluate(() => (window as unknown as { __smoke?: number }).__smoke === 1);
				if (!kept) seen.problems.push(`${page.url()} was loaded as a new document, not changed in place`);
				if (seen.documents !== 1) seen.problems.push(`${seen.documents} documents were loaded; only the first should be`);
			} catch (error) {
				seen.problems.push(`navigation failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			results.push({ name: "/docs/ → the footer's Math → /math in place", problems: seen.problems });
			await context.close();
		});

		const concurrency = Math.max(1, Math.min(Number(process.env.LM_BROWSER_JOBS || 0) || Math.min(6, Math.max(4, availableParallelism() * 2)), 8));
		let next = 0;
		const worker = async () => {
			while (next < tasks.length) {
				const i = next++;
				await tasks[i]!();
			}
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
		for (const task of quietTasks) await task();
	} finally {
		await browser.close();
		stop();
	}
	return slots.flat();
}

if (import.meta.main) {
	const dir = process.argv[2] ?? join(import.meta.dir, "..", "dist", "client");
	const started = performance.now();
	const results = await checkBrowser(dir);
	for (const r of results) {
		console.log(`${r.problems.length ? "FAIL" : "PASS"}  ${r.name}`);
		for (const line of r.problems) console.log(`      ${line}`);
	}
	const failed = results.filter((r) => r.problems.length > 0).length;
	console.log(`${failed ? `${failed} check${failed === 1 ? "" : "s"} failed` : "every check passed"} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
	process.exit(failed ? 1 : 0);
}
