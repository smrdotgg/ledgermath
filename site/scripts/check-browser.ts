/**
 * A quick browser smoke test of the built site, by the `site` workflow and by hand:
 *
 *     bun run check:browser [DIR]     (DIR defaults to dist/client)
 *
 * It serves DIR as a static host would, on 127.0.0.1 at a free port, and loads /, /regions,
 * /docs/, up to three operation pages (/op/<benchmark>, those OP_PATHS names that DIR has, else
 * the first it has) and the showdowns' index with two showdowns (COMPARE_PATHS, those DIR has) in
 * Playwright's Chromium (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, when set, names the
 * browser) at desktop size (1440×900) and phone size (390×844):
 *
 *  1. No console error, no uncaught error, no request that fails or answers 400 or more, and no
 *     request to another origin, the data API's included (each is refused, and counted): a page
 *     fetches a Series file only when the reader points at or opens a row.
 *  2. The application takes the page over: the performance mark "hydrated" (src/app.tsx).
 *  3. At 390 px wide, no horizontal scroll of the page (a wide table may scroll in its own box).
 *  4. At desktop size, the header's links change the page in place: / → /regions → /docs/ → /,
 *     with no new document.
 *  5. At desktop size, a row's drawer on / leads to the row's operation page in place: open the
 *     first row with a figure, follow "Explore all variants →", and land on /op/<benchmark> with
 *     no new document. Opening a row fetches its Series file from the data API; here that request
 *     is refused without counting, and so is the console's word that it failed.
 *  6. At desktop size, the showdowns change the page in place: / → the header's "Compare" →
 *     the first card's showdown → its first entry's operation page, with no new document, and no
 *     request to the data API before the operation page (where the pointer, resting on a row after
 *     the click, may prefetch its Series file: refused without counting, as in 5).
 *
 * Exit 0 when every check passes, 1 when one fails (each failure listed).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";

const PATHS = ["/", "/regions", "/docs/"];
/** The operation pages loaded when DIR has them: one of each kind (sweep, Service, machine). */
const OP_PATHS = ["/op/disk_read_io_uring", "/op/http_get", "/op/hash"];
/** The showdowns loaded when DIR has them: the index, one with a ladder and one with the most tables. */
const COMPARE_PATHS = ["/compare", "/compare/network", "/compare/x86-vs-arm"];
const API = "https://api.ledgermath.com";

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
	const seen = { problems: [] as string[], documents: 0 };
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
	return seen;
}

const hydrated = (page: Page) => page.waitForFunction(() => performance.getEntriesByName("hydrated", "mark").length > 0, undefined, { timeout: 15000 });

export async function checkBrowser(dir: string): Promise<{ name: string; problems: string[] }[]> {
	const root = resolve(dir);
	const { origin, stop } = serve(root);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const browser = await chromium.launch(executablePath ? { executablePath } : undefined);
	const results: { name: string; problems: string[] }[] = [];
	try {
		const paths = [...PATHS, ...opPaths(root), ...COMPARE_PATHS.filter((path) => existsSync(join(root, path.slice(1), "index.html")))];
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
					}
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
			try {
				await page.goto(`${origin}/`);
				await hydrated(page);
				await page.evaluate(() => ((window as unknown as { __smoke: number }).__smoke = 1));
				await page.locator("button.op:not([disabled])").first().click();
				const explore = page.getByRole("link", { name: "Explore all variants →" }).first();
				const href = await explore.getAttribute("href", { timeout: 10000 });
				if (!href || !/^\/op\/[a-z0-9_]+$/.test(href)) throw new Error(`"Explore all variants →" leads to ${href}, not an operation page`);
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
