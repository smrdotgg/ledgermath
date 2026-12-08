// scripts/check-live.ts against stand-in answers, no network. Run with
// `bun test` inside site/.

import { describe, expect, test } from "bun:test";
import { HEADER_AND_FOOTER, HOME } from "../src/pages.text";
import { awsChecks, checkLive, checkLiveOnce, docsChecks, docsMarkdownUrl, HSTS_MIN_AGE, hashedAssetOf, homeCheck, hstsProblem, type LiveCheck, markdownOnlyChecks, seoChecks, servingChecks } from "./check-live";

describe("what is checked", () => {
	test("the home page, with its own fixed words, under any base", () => {
		expect(homeCheck("https://ledgermath.com/")).toEqual({ url: "https://ledgermath.com/", type: "text/html", text: HOME.text, hsts: true });
		expect(homeCheck("https://ledgermath.com").url).toBe("https://ledgermath.com/");
		// A local server, over plain HTTP, sends no Strict-Transport-Security.
		expect(homeCheck("http://localhost:4173/")).toEqual({ url: "http://localhost:4173/", type: "text/html", text: HOME.text });
		expect(docsMarkdownUrl("https://preview.example.test")).toBe("https://preview.example.test/docs/index.md");
	});

	test("/docs/, from its Markdown as served: the Markdown, the page holding its title and description, the page as Markdown, and llms.txt", () => {
		const checks = docsChecks("https://ledgermath.com/", "# Documentation\n\nEvery page, by section.\n\n## API reference\n");
		expect(checks).toEqual([
			{ url: "https://ledgermath.com/docs/index.md", type: "text/markdown", text: ["# Documentation\n"] },
			{ url: "https://ledgermath.com/docs/", type: "text/html", text: [...HEADER_AND_FOOTER, "Documentation", "Every page, by section."] },
			{ url: "https://ledgermath.com/docs/", type: "text/markdown", text: ["# Documentation\n"], markdown: true },
			{ url: "https://ledgermath.com/llms.txt", type: "text/plain", text: ["# LedgerMath\n", "https://ledgermath.com/docs/index.md"] },
		]);
	});

	test("the addresses a host most easily gets wrong: the glossary, a dotted machine, a Run, and an address with no page", () => {
		expect(servingChecks("https://ledgermath.com")).toEqual([
			{ url: "https://ledgermath.com/docs/glossary", type: "text/html", text: [...HEADER_AND_FOOTER, "Glossary"] },
			{ url: "https://ledgermath.com/machines/c6i.8xlarge", type: "text/html", text: [...HEADER_AND_FOOTER, "c6i.8xlarge"] },
			{ url: "https://ledgermath.com/runs/01a23888-9a92-7b99-89f3-1daeb662c2e5", type: "text/html", text: [...HEADER_AND_FOOTER] },
			{ url: "https://ledgermath.com/this-page-does-not-exist-ledgermath-check", type: null, text: [], status: 404 },
		]);
	});

	test("robots.txt naming the sitemap, the sitemap listing the home page on ledgermath.com, and each icon of its media type, under any base (requiring X-Robots-Tag on previews)", () => {
		const preview = { headers: { "x-robots-tag": ["noindex", "nofollow"] } };
		expect(seoChecks("https://pr-1.preview.ledgermath.com")).toEqual([
			{ url: "https://pr-1.preview.ledgermath.com/robots.txt", type: "text/plain", text: ["User-agent: *", "Sitemap: https://ledgermath.com/sitemap.xml"], ...preview },
			{ url: "https://pr-1.preview.ledgermath.com/sitemap.xml", type: "application/xml", text: ['<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', "<loc>https://ledgermath.com/</loc>"], ...preview },
			{ url: "https://pr-1.preview.ledgermath.com/favicon.png", type: "image/png", text: [], ...preview },
			{ url: "https://pr-1.preview.ledgermath.com/favicon.svg", type: "image/svg+xml", text: ["<svg"], ...preview },
			{ url: "https://pr-1.preview.ledgermath.com/apple-touch-icon.png", type: "image/png", text: [], ...preview },
			{ url: "https://pr-1.preview.ledgermath.com/favicon.ico", type: "image/x-icon", text: [], ...preview },
		]);
		expect(seoChecks("https://ledgermath.com").every((c) => c.headers === undefined)).toBe(true);
	});

	test("an icon or the sitemap served as another media type fails; with charset after it, it passes", async () => {
		const [, sitemap, , svg] = seoChecks("https://ledgermath.com/") as [LiveCheck, LiveCheck, LiveCheck, LiveCheck];
		const served = (body: string, type: string) => async () => new Response(body, { status: 200, headers: { "content-type": type } });
		const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url><loc>https://ledgermath.com/</loc></url>\n</urlset>\n';
		expect(await checkLiveOnce(sitemap, served(xml, "application/xml; charset=utf-8"))).toEqual([]);
		expect(await checkLiveOnce(sitemap, served(xml, "text/html"))).toEqual(['https://ledgermath.com/sitemap.xml answered with Content-Type "text/html", not application/xml']);
		expect(await checkLiveOnce(svg, served("<svg/>", "image/svg+xml; charset=utf-8"))).toEqual([]);
		expect(await checkLiveOnce(svg, served("<svg/>", "application/octet-stream"))).toEqual(['https://ledgermath.com/favicon.svg answered with Content-Type "application/octet-stream", not image/svg+xml']);
	});

	test("each page for agents alone that llms.txt lists: its Markdown, and its address without .md, as Markdown under any base", () => {
		const llms = "# LedgerMath\n\n## Start here\n\n- [Documentation](https://ledgermath.com/docs/index.md): Every page.\n- [From a question](https://ledgermath.com/docs/from-a-question.md): (Markdown only) How to answer.\n";
		expect(markdownOnlyChecks("https://preview.example.test", llms)).toEqual([
			{ url: "https://preview.example.test/docs/from-a-question.md", type: "text/markdown", text: ["# From a question\n"] },
			{ url: "https://preview.example.test/docs/from-a-question", type: "text/markdown", text: ["# From a question\n"] },
		]);
		expect(markdownOnlyChecks("https://ledgermath.com/", "# LedgerMath\n")).toEqual([]);
	});
});

const URL = "https://example.test/";
const TEXT = ["LedgerMath", "The site is on its way."];
const CHECK: LiveCheck = { url: URL, type: "text/html", text: TEXT };
const PAGE = `<!DOCTYPE html><html><head><title>LedgerMath</title></head><body><main><h1>LedgerMath</h1><p>The site is on its way.</p></main></body></html>`;
const HTML = { "content-type": "text/html; charset=utf-8" };

const answer = (body: string, init: ResponseInit = { headers: HTML }) => async () => new Response(body, init);
/** A 200 HTML answer whose body fails partway through. */
const brokenBody = async () =>
	new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("<!DOCTYPE html><html><body>"));
			},
			pull(controller) {
				controller.error(new Error("connection reset"));
			},
		}),
		{ headers: HTML },
	);

describe("checkLiveOnce", () => {
	test("passes a 200 HTML page holding every line", async () => {
		expect(await checkLiveOnce(CHECK, answer(PAGE))).toEqual([]);
	});

	test("asks without following redirects or using a cache", async () => {
		let seen: RequestInit | undefined;
		await checkLiveOnce(CHECK, async (_, init) => {
			seen = init;
			return new Response(PAGE, { headers: HTML });
		});
		expect(seen?.redirect).toBe("manual");
		expect(seen?.cache).toBe("no-store");
	});

	test("fails a line missing from the page", async () => {
		expect(await checkLiveOnce(CHECK, answer(PAGE.replace("The site is on its way.", "")))).toEqual([`${URL} does not hold, in its body outside any script: "The site is on its way."`]);
	});

	test("fails a line that only a script holds", async () => {
		const page = PAGE.replace("<p>The site is on its way.</p>", '<script>document.write("The site is on its way.")</script>');
		expect(await checkLiveOnce(CHECK, answer(page))).toHaveLength(1);
	});

	test("fails a status other than 200, naming a redirect's target", async () => {
		expect(await checkLiveOnce(CHECK, answer("", { status: 307, headers: { location: "https://www.example.test/" } }))).toEqual([`${URL} answered 307 (Location: https://www.example.test/), not 200`]);
		expect(await checkLiveOnce(CHECK, answer(PAGE, { status: 500, headers: HTML }))).toEqual([`${URL} answered 500, not 200`]);
	});

	test("fails a body that is not HTML", async () => {
		expect(await checkLiveOnce(CHECK, answer(PAGE, { headers: { "content-type": "text/plain" } }))).toEqual([`${URL} answered with Content-Type "text/plain", not text/html`]);
	});

	test("takes the media type before any parameter, in any case", async () => {
		expect(await checkLiveOnce(CHECK, answer(PAGE, { headers: { "content-type": "TEXT/HTML ; charset=utf-8" } }))).toEqual([]);
		expect(await checkLiveOnce(CHECK, answer(PAGE, { headers: { "content-type": "text/html" } }))).toEqual([]);
	});

	test("fails a media type that only starts with text/html", async () => {
		expect(await checkLiveOnce(CHECK, answer(PAGE, { headers: { "content-type": "text/htmlish" } }))).toEqual([`${URL} answered with Content-Type "text/htmlish", not text/html`]);
	});

	test("fails, rather than throws, when the body breaks off while being read", async () => {
		expect(await checkLiveOnce(CHECK, brokenBody)).toEqual([`${URL}: reading the body: connection reset`]);
	});

	test("fails when the request fails", async () => {
		const problems = await checkLiveOnce(CHECK, async () => {
			throw new Error("connection refused");
		});
		expect(problems).toEqual([`${URL}: connection refused`]);
	});
});

describe("checkLiveOnce, for Markdown", () => {
	const MARKDOWN: LiveCheck = { url: URL, type: "text/markdown", text: ["# Documentation\n"], markdown: true };
	const md = { "content-type": "text/markdown; charset=utf-8", vary: "Accept" };

	test("asks with Accept: text/markdown, and passes the Markdown with Vary: Accept", async () => {
		let accept: string | null = null;
		const get = async (_: string, init: RequestInit) => {
			accept = new Headers(init.headers).get("accept");
			return new Response("# Documentation\n\nText.\n", { headers: md });
		};
		expect(await checkLiveOnce(MARKDOWN, get)).toEqual([]);
		expect(accept as string | null).toBe("text/markdown");
	});

	test("fails the HTML instead, an answer without Vary: Accept, or Markdown without its title", async () => {
		expect(await checkLiveOnce(MARKDOWN, answer(PAGE))).toEqual([`${URL} (Accept: text/markdown) answered with Content-Type "text/html; charset=utf-8", not text/markdown`]);
		expect(await checkLiveOnce(MARKDOWN, answer("# Documentation\n", { headers: { "content-type": "text/markdown" } }))).toEqual([
			`${URL} (Accept: text/markdown) answered without Vary: Accept, so a cache could give it to a reader who asked for HTML`,
		]);
		expect(await checkLiveOnce(MARKDOWN, answer("# Something else\n", { headers: md }))).toEqual([`${URL} (Accept: text/markdown) does not hold "# Documentation\\n"`]);
	});
});

describe("checkLive", () => {
	test("tries again after a failed attempt", async () => {
		let calls = 0;
		const get = async () => (++calls === 1 ? new Response("", { status: 503 }) : new Response(PAGE, { headers: HTML }));
		expect(await checkLive(CHECK, { attempts: 3, wait: 0, get })).toEqual([]);
		expect(calls).toBe(2);
	});

	test("tries again after a body that broke off", async () => {
		let calls = 0;
		const get = async () => (++calls === 1 ? brokenBody() : new Response(PAGE, { headers: HTML }));
		expect(await checkLive(CHECK, { attempts: 3, wait: 0, get })).toEqual([]);
		expect(calls).toBe(2);
	});

	test("gives the last attempt's problems when every attempt fails", async () => {
		let calls = 0;
		const get = async () => {
			calls++;
			return new Response("", { status: 503 });
		};
		expect(await checkLive(CHECK, { attempts: 3, wait: 0, get })).toEqual([`${URL} answered 503, not 200`]);
		expect(calls).toBe(3);
	});
});

describe("checkLiveOnce, for a status other than 200 and for Strict-Transport-Security", () => {
	const MISSING: LiveCheck = { url: URL, type: null, text: [], status: 404 };

	test("an address with no page passes with 404 and any body, and fails with 200 or a redirect", async () => {
		expect(await checkLiveOnce(MISSING, answer("The page could not be found", { status: 404, headers: { "content-type": "text/plain" } }))).toEqual([]);
		expect(await checkLiveOnce(MISSING, answer("<!doctype html>Not found", { status: 404, headers: HTML }))).toEqual([]);
		expect(await checkLiveOnce(MISSING, answer(PAGE))).toEqual([`${URL} answered 200, not 404`]);
		expect(await checkLiveOnce(MISSING, answer("", { status: 308, headers: { location: "https://example.test/" } }))).toEqual([`${URL} answered 308 (Location: https://example.test/), not 404`]);
	});

	test("Strict-Transport-Security of at least a year passes; none, none with max-age, or a shorter one fails", async () => {
		const check: LiveCheck = { ...CHECK, hsts: true };
		const withHsts = (value: string) => answer(PAGE, { headers: { ...HTML, "strict-transport-security": value } });
		expect(await checkLiveOnce(check, withHsts("max-age=63072000"))).toEqual([]);
		expect(await checkLiveOnce(check, withHsts("max-age=63072000; includeSubDomains"))).toEqual([]);
		expect(await checkLiveOnce(check, withHsts(`includeSubDomains; max-age=${HSTS_MIN_AGE}`))).toEqual([]);
		expect(await checkLiveOnce(check, answer(PAGE))).toEqual([`${URL} answered without Strict-Transport-Security`]);
		expect(await checkLiveOnce(check, withHsts("max-age=300"))).toEqual([`${URL} answered with Strict-Transport-Security "max-age=300", a max-age under a year (31536000)`]);
		expect(hstsProblem("includeSubDomains")).toBe('answered with Strict-Transport-Security "includeSubDomains", which has no max-age');
		expect(hstsProblem("max-age=315360000x")).toBe('answered with Strict-Transport-Security "max-age=315360000x", which has no max-age');
	});
});

describe("--aws: that AWS serves the site", () => {
	const HOME_HTML = '<!doctype html><link rel="stylesheet" href="/assets/style-DQ7kIj7h.css"><link rel=icon href="/favicon.svg"><script type="module" src="/assets/app-4JiGCf6e.js"></script>';

	test("the checks: / through CloudFront, www redirected to the apex, a hashed file the home page names immutable for a year", () => {
		expect(hashedAssetOf(HOME_HTML)).toBe("/assets/style-DQ7kIj7h.css");
		expect(hashedAssetOf('<img src="/assets/logo.svg">')).toBeNull();
		expect(awsChecks("https://ledgermath.com", HOME_HTML)).toEqual([
			{ url: "https://ledgermath.com/", type: "text/html", text: [], headers: { "x-amz-cf-id": [] } },
			{ url: "https://www.ledgermath.com/", type: null, text: [], status: 308, location: "https://ledgermath.com/" },
			{ url: "https://ledgermath.com/assets/style-DQ7kIj7h.css", type: null, text: [], headers: { "cache-control": ["immutable", "max-age=31536000"], "x-amz-cf-id": [] } },
		]);
		expect(() => awsChecks("https://ledgermath.com", "<!doctype html>")).toThrow("names no hashed file of assets/");
	});

	test("an answer without CloudFront's header, a redirect elsewhere, or an asset cached briefly fails", async () => {
		const [cloudfront, www, asset] = awsChecks("https://ledgermath.com", HOME_HTML) as [LiveCheck, LiveCheck, LiveCheck];
		expect(await checkLiveOnce(cloudfront, answer(PAGE, { headers: { ...HTML, "x-amz-cf-id": "abc==" } }))).toEqual([]);
		expect(await checkLiveOnce(cloudfront, answer(PAGE))).toEqual(["https://ledgermath.com/ answered without x-amz-cf-id"]);
		expect(await checkLiveOnce(www, answer("", { status: 308, headers: { location: "https://ledgermath.com/" } }))).toEqual([]);
		expect(await checkLiveOnce(www, answer("", { status: 308, headers: { location: "https://elsewhere.example/" } }))).toEqual([
			"https://www.ledgermath.com/ answered 308 (Location: https://elsewhere.example/), not 308 (Location: https://ledgermath.com/)",
		]);
		expect(await checkLiveOnce(www, answer("", { status: 307, headers: { location: "https://ledgermath.com/" } }))).toHaveLength(1);
		const css = { "content-type": "text/css", "x-amz-cf-id": "abc==" };
		expect(await checkLiveOnce(asset, answer("body{}", { headers: { ...css, "cache-control": "public, max-age=31536000, immutable" } }))).toEqual([]);
		expect(await checkLiveOnce(asset, answer("body{}", { headers: { ...css, "cache-control": "public, max-age=0, must-revalidate" } }))).toEqual([
			'https://ledgermath.com/assets/style-DQ7kIj7h.css answered with cache-control "public, max-age=0, must-revalidate", without "immutable"',
			'https://ledgermath.com/assets/style-DQ7kIj7h.css answered with cache-control "public, max-age=0, must-revalidate", without "max-age=31536000"',
		]);
	});
});
