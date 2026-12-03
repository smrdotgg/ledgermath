/**
 * A quick browser smoke test of the built site, by the `site` workflow and by hand:
 *
 *     bun run check:browser [DIR]     (DIR defaults to dist/client)
 *
 * It serves DIR as a static host would, on 127.0.0.1 at a free port, and loads /, /regions,
 * /docs/, up to three operation pages (/op/<benchmark>, those OP_PATHS names that DIR has, else
 * the first it has), the showdowns (COMPARE_PATHS) and the machine pages (MACHINE_PATHS), those DIR has, and
 * /findings and /math (when DIR has them) in
 * Playwright's Chromium (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, when set, names the
 * browser) at desktop size (1440×900) and phone size (390×844):
 *
 *  1. No console error, no uncaught error, no request that fails or answers 400 or more, and no
 *     request to another origin, the data API's included (each is refused, and counted): a page
 *     fetches a Series file only when the reader points at or opens a row. When DIR has a drawers
 *     pack (assets/drawers-<hash>.json, scripts/drawers-pack.ts), /, /regions and /math fetch it
 *     once, same-origin, after they load, and no other page does.
 *  2. The application takes the page over: the performance mark "hydrated" (src/app.tsx).
 *  3. At 390 px wide, no horizontal scroll of the page (a wide table may scroll in its own box),
 *     and no two tick labels of a chart's x axis overlapping.
 *  4. At desktop size, the header's links change the page in place: / → /regions → /docs/ → /,
 *     with no new document.
 *  5. At desktop size, a row's drawer on / leads to the row's operation page in place: open the
 *     first row with a figure, follow "Explore all variants →", and land on /op/<benchmark> with
 *     no new document. Opening a row fetches its Series file from the data API; here that request
 *     is refused without counting, and so is the console's word that it failed; with a drawers
 *     pack, the drawer has its file from it, and a request to the data API before the operation
 *     page counts (the operation page may fetch a variant the pack does not hold).
 *  6. With a drawers pack, at both sizes: drawers open from it at once, asking the data API for
 *     nothing. On /, every row's drawer opens with its figures (no "Loading…"), on another machine
 *     too, and a cross-region row's drawer on each destination; then /regions, in place, without
 *     fetching the pack again, its first cells' drawers likewise; and at 390 px no sideways scroll.
 *  7. At both sizes, on /regions: each measure (src/regions/said.ts's MEASURES) and each of its
 *     options and percentiles shows the 7×7 matrix with its own caption, the first cell with a
 *     figure opens its drawer (from the pack, when DIR has one: nothing asked of the data API;
 *     else its file's request is refused without counting), the Same AZ vs cross AZ card is
 *     there, and at 390 px nothing scrolls sideways.
 *  8. At desktop size, the showdowns change the page in place: / → the header's "Compare" →
 *     the first card's showdown → its first entry's operation page, with no new document, and no
 *     request to the data API before the operation page (where the pointer, resting on a row after
 *     the click, may prefetch its Series file: refused without counting, as in 5).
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
 *
 * Exit 0 when every check passes, 1 when one fails (each failure listed).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { MATH_PATH, PRESETS } from "../src/math/math";
import { MEASURES, PCTS } from "../src/regions/said";

const PATHS = ["/", "/regions", "/docs/"];
/** The operation pages loaded when DIR has them: one of each kind (sweep, Service, machine). */
const OP_PATHS = ["/op/disk_read_io_uring", "/op/http_get", "/op/hash"];
/** The showdowns loaded when DIR has them: the index, and every showdown (sweeps, a ladder, the most tables). */
const COMPARE_PATHS = ["/compare", "/compare/nvme-vs-ebs", "/compare/s3", "/compare/network", "/compare/x86-vs-arm"];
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
const API = "https://api.ledgermath.com";
/** The drawers pack's address, and the pages that fetch it once they have loaded (the scratchpad for its fan-outs' histograms). */
const PACK = /^\/assets\/drawers-[0-9a-f]{12}\.json$/;
const PACK_PAGES = ["/", "/regions", MATH_PATH];

/** Whether ROOT has a drawers pack. */
const hasPack = (root: string) => existsSync(join(root, "assets")) && readdirSync(join(root, "assets")).some((name) => PACK.test(`/assets/${name}`));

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

/** Serves ROOT as a static host would: a directory's index.html for the directory, 404 for anything else. */
function serve(root: string) {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			let path: string;
			try {
				path = decodeURIComponent(new URL(request.url).pathname);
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

/** Records on PAGE console errors, uncaught errors, failed requests, and requests to another origin (refused), and counts documents. */
async function watch(page: Page, origin: string, quiet?: string) {
	const seen = { problems: [] as string[], documents: 0, packs: 0, packsDone: 0 };
	const isQuiet = (url: string) => !!quiet && url.startsWith(`${quiet}/`);
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(data|blob|about):/i.test(url) || new URL(url).origin === origin) return route.continue();
		if (!isQuiet(url)) seen.problems.push(`request to another origin: ${url}`);
		return route.abort("blockedbyclient");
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

const hydrated = (page: Page) => page.waitForFunction(() => performance.getEntriesByName("hydrated", "mark").length > 0, undefined, { timeout: 15000 });

export async function checkBrowser(dir: string): Promise<{ name: string; problems: string[] }[]> {
	const root = resolve(dir);
	const { origin, stop } = serve(root);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const browser = await chromium.launch(executablePath ? { executablePath } : undefined);
	const results: { name: string; problems: string[] }[] = [];
	const pack = hasPack(root);
	try {
		const hasFindings = existsSync(join(root, FINDINGS_PATH.slice(1), "index.html"));
		const hasMath = existsSync(join(root, MATH_PATH.slice(1), "index.html"));
		const paths = [...PATHS, ...opPaths(root), ...[...COMPARE_PATHS, ...MACHINE_PATHS].filter((path) => existsSync(join(root, path.slice(1), "index.html"))), ...(hasFindings ? [FINDINGS_PATH] : []), ...(hasMath ? [MATH_PATH] : [])];
		for (const size of SIZES) {
			for (const path of paths) {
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
			}
		}

		// In-app navigation, from the header's links.
		{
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
		}

		// In-app navigation, from a row's drawer to its operation page.
		if (existsSync(join(root, "op"))) {
			const context = await browser.newContext({ viewport: SIZES[0]!.viewport, reducedMotion: "reduce" });
			const page = await context.newPage();
			const seen = await watch(page, origin, API);
			// With a drawers pack the drawer's file comes from it: a request to the data API from / counts.
			const fromHome: string[] = [];
			const onHome = (r: { url(): string }) => r.url().startsWith(`${API}/`) && new URL(page.url()).pathname === "/" && fromHome.push(r.url());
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
		}

		// Drawers from the pack, at both sizes: at once, and nothing asked of the data API.
		if (pack) {
			for (const size of SIZES) {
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
					// Another machine: every open drawer shows that machine's Series.
					await page.locator(".pills").first().locator("button.pill").nth(2).click();
					seen.problems.push(...(await stillLoading(page, "/, on another machine")));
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
			}
		}

		// /regions: every measure, option and percentile, and a drawer of each.
		for (const size of SIZES) {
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
					await page.locator(".rg-detail-head button.link").click();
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
		}

		// In-app navigation, through the showdowns.
		if (existsSync(join(root, "compare", "index.html"))) {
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
		}

		// In-app navigation, through the machine pages.
		if (existsSync(join(root, "machines", "c8i.2xlarge", "index.html"))) {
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
		}

		// /findings: every kind and severity filter, at both sizes, nothing fetched.
		if (hasFindings) {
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
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Findings", exact: true }).click();
				await page.waitForURL(/\/findings$/, { timeout: 10000 });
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
			results.push({ name: "/ → /findings → a card's operation page in place", problems: seen.problems });
			await context.close();
		}

		// /math: presets, adding and removing a row, a quantity changed, a shared address and a hostile one, at both sizes (one dark, one light), nothing fetched but the pack.
		if (hasMath) {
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
						if (!/\d/.test(p50)) seen.problems.push(`/math, preset ${id}: its physics floor says ${JSON.stringify(p50)}`);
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
		}
	} finally {
		await browser.close();
		stop();
	}
	return results;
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
