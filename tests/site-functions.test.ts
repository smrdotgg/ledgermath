/**
 * The website's CloudFront Functions (infra/site/site-functions.ts), run here
 * as CloudFront runs them: each function's code, as given to CloudFront, is
 * evaluated and its handler called with viewer-request and viewer-response
 * events. Every form of address the site answers, every Accept header the
 * reference expression ACCEPTS_MARKDOWN is held to (and a seeded fuzz against
 * it), every host and method.
 */

import { describe, expect, test } from "bun:test";

import {
	ACCEPT_LIMIT,
	HSTS,
	NO_ROUTE_FUNCTION_CODE,
	PREVIEW_HOST,
	PREVIEW_REQUEST_FUNCTION_CODE,
	PREVIEW_RESPONSE_FUNCTION_CODE,
	RUN_PAGE,
	RUN_PAGE_ADDRESS,
	SITE_REQUEST_FUNCTION_CODE,
	SITE_RESPONSE_FUNCTION_CODE,
	STATIC_EXTENSIONS,
} from "../infra/site/site-functions";
import { FUNCTION_CODE_LIMIT_BYTES } from "../infra/runs/public-blobs";

/**
 * The reference for acceptsMarkdown: an Accept header that asks for Markdown at full weight, as
 * ADR-0037 (decision 5) has it, written as one regular expression. One of its media ranges,
 * wherever it stands in the list, is text/markdown (in any case) with any parameters but a weight
 * below 1: no q, or q=1, 1., 1.0, 1.00 or 1.000. Parameters as RFC 9110 writes them (sections
 * 5.6.6 and 12.5.1): white space allowed around each ";" and none around a parameter's "=", and a
 * ";" with no parameter after it allowed; a value is a quoted string or any run of other characters
 * up to the next ";", "," or space. A media range starts after a comma outside a quoted string.
 *
 * The Vercel deploy served the site with it until the move to AWS (ADR-0040). CloudFront Functions
 * cannot run it on a long header (infra/site/site-functions.ts), so the functions scan the header
 * instead, and this is what that scan is held to. No text can be matched by it in two ways, so it
 * answers at once here too (the test "the reference expression...").
 */
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]";
const TOKEN_NOT_Q = "[!#$%&'*+.^_`|~0-9A-PR-Za-pr-z-]";
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
const PARAMETER_NOT_Q = `(?:${TOKEN}{2,}|${TOKEN_NOT_Q})=(?:${QUOTED}|[^;,"\\s]*)`;
const FULL_WEIGHT = "[qQ]=1(?:\\.0{0,3})?";
const ACCEPTS_MARKDOWN = `^(?:(?:[^",]|${QUOTED})*,)*\\s*[tT][eE][xX][tT]/[mM][aA][rR][kK][dD][oO][wW][nN]\\s*(?:;\\s*(?:(?:${FULL_WEIGHT}|${PARAMETER_NOT_Q})\\s*)?)*(?:,|$)`;

type Header = { value: string; multiValue?: Array<{ value: string }> };
type Headers = Record<string, Header>;
interface Request {
	method: string;
	uri: string;
	querystring: Record<string, Header>;
	headers: Headers;
	cookies: Record<string, unknown>;
}
interface Answer {
	statusCode: number;
	statusDescription?: string;
	headers: Headers;
	body?: { encoding: string; data: string };
}

/** A function's handler, from its code as CloudFront is given it. */
function handlerOf(code: string): (event: unknown) => unknown {
	return new Function(`${code}\nreturn handler;`)() as (event: unknown) => unknown;
}
/** A named function of a function's code (acceptsMarkdown, route). */
function partOf<T>(code: string, name: string): T {
	return new Function(`${code}\nreturn ${name};`)() as T;
}

const siteRequest = handlerOf(SITE_REQUEST_FUNCTION_CODE);
const previewRequest = handlerOf(PREVIEW_REQUEST_FUNCTION_CODE);
const siteResponse = handlerOf(SITE_RESPONSE_FUNCTION_CODE);
const previewResponse = handlerOf(PREVIEW_RESPONSE_FUNCTION_CODE);
const noRoute = handlerOf(NO_ROUTE_FUNCTION_CODE);
const acceptsMarkdown = partOf<(value: unknown) => boolean>(SITE_REQUEST_FUNCTION_CODE, "acceptsMarkdown");

function request(uri: string, options: { host?: string | null; accept?: string; method?: string; querystring?: Record<string, Header>; headers?: Headers } = {}): { request: Request } {
	const headers: Headers = { ...(options.headers ?? {}) };
	if (options.host !== null) headers.host = { value: options.host ?? "ledgermath.com" };
	if (options.accept !== undefined) headers.accept = { value: options.accept };
	return { request: { method: options.method ?? "GET", uri, querystring: options.querystring ?? {}, headers, cookies: {} } };
}

function event(uri: string, options: Parameters<typeof request>[1] = {}) {
	return { version: "1.0", context: { eventType: "viewer-request" }, viewer: { ip: "192.0.2.1" }, ...request(uri, options) };
}

/** The key a request is answered from, or the answer the function made itself. */
function siteKey(uri: string, accept?: string): string {
	const out = siteRequest(event(uri, accept === undefined ? {} : { accept })) as Request | Answer;
	if ("statusCode" in out) throw new Error(`${uri} was answered ${out.statusCode}`);
	return out.uri;
}

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const AGENT = "text/markdown";
const RUN = "01a23888-9a92-7b99-89f3-1daeb662c2e5";

/** The cases ACCEPTS_MARKDOWN is held to, every one. */
const POSITIVE = [
	"text/markdown",
	"text/markdown;q=1",
	"text/markdown; q=1.0",
	"text/markdown;q=1.000",
	"text/markdown; charset=utf-8",
	"text/markdown;charset=UTF-8;q=1",
	'text/markdown; variant="GFM, CommonMark"',
	"text/markdown; qs=0.5",
	"text/markdown, text/html;q=0.9",
	"text/markdown;q=1.0, text/html;q=0.5",
	"text/markdown, text/html, */*",
	"text/html, text/markdown",
	"text/html;q=0.9, text/markdown; charset=utf-8",
	'application/json; note="a, b", text/markdown',
	"TEXT/MARKDOWN",
	"Text/Markdown; Charset=utf-8",
	" text/markdown ",
	"text/markdown;",
	"text/markdown; charset=utf-8;",
	"text/markdown ;",
	"text/markdown;;q=1",
	"text/markdown; ; charset=utf-8",
	"text/markdown;\t",
	"text/markdown;, text/html;q=0.9",
	"text/html;q=0.9, text/markdown; charset=utf-8; ",
];
const NEGATIVE = [
	"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"*/*",
	"text/*",
	"",
	"text/html, text/markdown;q=0.5",
	"text/markdown;q=0.9, text/html;q=0.8",
	"text/markdown; charset=utf-8; q=0.5",
	"text/markdown;q=0",
	"text/markdown;Q=0.99",
	"text/markdownx",
	"text/markdown-x; charset=utf-8",
	"xtext/markdown",
	'application/json; note="text/markdown, plain"',
	'application/json; note="a, text/markdown", text/html',
	'application/json; note="text/markdown"',
	"text/markdown; q=0.5;",
	"text/markdown;; q=0",
	"text/markdown; charset = utf-8",
	"text/markdown; q = 1",
];
const ADVERSARIAL = [
	`text/markdown${"; a=   ".repeat(400)};q=0`,
	`text/markdown${";  ".repeat(2000)};q=0.5`,
	`text/markdown${" ; a=b ".repeat(1000)}; q=0`,
	`${"text/markdown;q=0, ".repeat(500)}text/markdown;q=0`,
	`${'a="b, '.repeat(1001)}text/markdown`,
	`${"text/markdown ;".repeat(1000)}`,
];

describe("acceptsMarkdown: the Accept header read by a scan, with no regular expression", () => {
	test("the reference expression gives each case its answer, and answers at once each header written to send a backtracking engine down many ways", () => {
		const accepts = new RegExp(ACCEPTS_MARKDOWN);
		for (const accept of POSITIVE) expect([accept, accepts.test(accept)]).toEqual([accept, true]);
		for (const accept of NEGATIVE) expect([accept, accepts.test(accept)]).toEqual([accept, false]);
		for (const accept of ADVERSARIAL) {
			const started = performance.now();
			const found = accepts.test(accept);
			const took = performance.now() - started;
			expect([accept.slice(0, 40), found, took < 100]).toEqual([accept.slice(0, 40), false, true]);
		}
	});

	test("every request for Markdown the cases list", () => {
		for (const accept of POSITIVE) expect([accept, acceptsMarkdown(accept)]).toEqual([accept, true]);
	});

	test("every header that is no request for Markdown it lists, and no header at all", () => {
		for (const accept of NEGATIVE) expect([accept, acceptsMarkdown(accept)]).toEqual([accept, false]);
		expect(acceptsMarkdown(undefined)).toBe(false);
		expect(acceptsMarkdown(null)).toBe(false);
	});

	test("answers at once each header written to send a backtracking engine down many ways, cut to ACCEPT_LIMIT, and a header of 64 KB", () => {
		const long = [...ADVERSARIAL, `${"text/markdown;q=0.5,".repeat(3300)}x`, `${'"'.repeat(65_536)}`, `text/markdown${";".repeat(65_536)}`];
		for (const accept of [...long, ...long.map((each) => each.slice(0, ACCEPT_LIMIT)), `text/markdown${";".repeat(ACCEPT_LIMIT - 13)}`]) {
			const started = performance.now();
			const found = acceptsMarkdown(accept);
			const took = performance.now() - started;
			const wanted = accept.length <= ACCEPT_LIMIT && new RegExp(ACCEPTS_MARKDOWN).test(accept);
			expect([accept.slice(0, 40), accept.length, found, took < 50]).toEqual([accept.slice(0, 40), accept.length, wanted, true]);
		}
	});

	test("a header of ACCEPT_LIMIT characters is read, a longer one is not: CloudFront stops a function after a fixed number of instructions", () => {
		const at = `text/markdown,${"x".repeat(ACCEPT_LIMIT - 14)}`;
		expect(at.length).toBe(ACCEPT_LIMIT);
		expect(acceptsMarkdown(at)).toBe(true);
		expect(acceptsMarkdown(`${at}x`)).toBe(false);
		expect(ACCEPT_LIMIT).toBeGreaterThanOrEqual(200);
		// A longer header is the page, HTML.
		expect((siteRequest(event("/docs/glossary", { headers: { accept: { value: `${at}x` } } })) as Request).uri).toBe("/docs/glossary/index.html");
	});

	test("gives ACCEPTS_MARKDOWN's answer on 200,000 headers made of its pieces (a seeded fuzz)", () => {
		const expression = new RegExp(ACCEPTS_MARKDOWN);
		const pieces = ["text/markdown", "TEXT/Markdown", "text/html", ";", ",", " ", "\t", "q=1", "q=1.", "q=1.0", "q=1.000", "q=1.0000", "Q=1", "q=0.5", "q", "=", "charset=utf-8", "a", '"', "\\", '"x, y"', "qs=0.5", "*/*", "x", "1", "0", ".", "-"];
		let seed = 0x9e3779b9;
		const random = (): number => {
			// xorshift32: the same headers on every run.
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			return (seed >>> 0) / 0x1_0000_0000;
		};
		const differing: string[] = [];
		for (let n = 0; n < 200_000; n++) {
			let accept = "";
			const length = 1 + Math.floor(random() * 8);
			for (let k = 0; k < length; k++) accept += pieces[Math.floor(random() * pieces.length)];
			if (acceptsMarkdown(accept) !== expression.test(accept)) differing.push(accept);
		}
		expect(differing).toEqual([]);
	});

	test("reads the Accept header for a documentation page's address alone", () => {
		const watched = (uri: string) => {
			const e = event(uri);
			let reads = 0;
			Object.defineProperty(e.request.headers, "accept", {
				get: () => {
					reads++;
					return { value: AGENT };
				},
				enumerable: true,
			});
			siteRequest(e);
			return reads;
		};
		for (const uri of ["/", "/machines/c6i.8xlarge", "/assets/app-4JiGCf6e.js", "/docs/glossary.md", `/runs/${RUN}`, "/llms.txt"]) expect([uri, watched(uri)]).toEqual([uri, 0]);
		for (const uri of ["/docs", "/docs/", "/docs/glossary", "/docs/api/series/"]) expect([uri, watched(uri)]).toEqual([uri, 1]);
	});

	test("a header sent thousands of times is joined only up to ACCEPT_LIMIT: the HTML, read in a bounded number of steps", () => {
		const reads = { count: 0 };
		const fields = Array.from({ length: 100_000 }, () => ({ value: "text/markdown" }));
		const multiValue = new Proxy(fields, {
			get(target, property, receiver) {
				if (typeof property === "string" && /^\d+$/.test(property)) reads.count++;
				return Reflect.get(target, property, receiver);
			},
		});
		const out = siteRequest(event("/docs/glossary", { headers: { accept: { value: "text/markdown", multiValue } as unknown as Header } })) as Request;
		expect(out.uri).toBe("/docs/glossary/index.html");
		// Each field is 13 characters and a comma: at most ACCEPT_LIMIT / 14 + 1 of them are read.
		expect(reads.count).toBeLessThanOrEqual(Math.floor(ACCEPT_LIMIT / 14) + 1);
		// Within the limit, every field counts: the last asks for Markdown.
		const few = { accept: { value: "text/html", multiValue: [...Array.from({ length: 10 }, () => ({ value: "text/html" })), { value: "text/markdown" }] } } as unknown as Headers;
		expect((siteRequest(event("/docs/glossary", { headers: few })) as Request).uri).toBe("/docs/glossary/index.md");
		// One field past the limit, the HTML.
		const over = { accept: { value: "x", multiValue: [{ value: "x".repeat(ACCEPT_LIMIT - 14) }, { value: "text/markdown" }] } } as unknown as Headers;
		expect((siteRequest(event("/docs/glossary", { headers: over })) as Request).uri).toBe("/docs/glossary/index.md");
		const past = { accept: { value: "x", multiValue: [{ value: "x".repeat(ACCEPT_LIMIT - 13) }, { value: "text/markdown" }] } } as unknown as Headers;
		expect((siteRequest(event("/docs/glossary", { headers: past })) as Request).uri).toBe("/docs/glossary/index.html");
	});

	test("reads a header sent more than once as one list", () => {
		const both = { accept: { value: "text/html", multiValue: [{ value: "text/html" }, { value: "text/markdown" }] } };
		const out = siteRequest(event("/docs/", { headers: both })) as Request;
		expect(out.uri).toBe("/docs/index.md");
	});
});

describe("ledgermath.com's request function: each address to its key", () => {
	test("every page, with or without its last slash, to its index.html, a dot in its address or not", () => {
		const pages: Array<[string, string]> = [
			["/", "/index.html"],
			["/index.html", "/index.html"],
			["/machines", "/machines/index.html"],
			["/machines/", "/machines/index.html"],
			["/machines/c6i.8xlarge", "/machines/c6i.8xlarge/index.html"],
			["/machines/c6i.8xlarge/", "/machines/c6i.8xlarge/index.html"],
			["/machines/c6i.8xlarge/index.html", "/machines/c6i.8xlarge/index.html"],
			["/machines/c7g.2xlarge", "/machines/c7g.2xlarge/index.html"],
			["/machines/m6id.2xlarge", "/machines/m6id.2xlarge/index.html"],
			["/machines/m5.large", "/machines/m5.large/index.html"],
			["/op/memory_read", "/op/memory_read/index.html"],
			["/op/memory_read/", "/op/memory_read/index.html"],
			["/compare/x86-vs-arm", "/compare/x86-vs-arm/index.html"],
			["/findings", "/findings/index.html"],
			["/a.b/c", "/a.b/c/index.html"],
			["/runs", "/runs/index.html"],
			["/runs/", "/runs/index.html"],
			["/this-page-does-not-exist-ledgermath-check", "/this-page-does-not-exist-ledgermath-check/index.html"],
		];
		for (const [uri, key] of pages) expect([uri, siteKey(uri, BROWSER)]).toEqual([uri, key]);
	});

	test("every file under its own name: an address ending in a static file's extension, and only those", () => {
		for (const uri of [
			"/llms.txt",
			"/third-party-notices.txt",
			"/404.html",
			"/assets/app-0yfeiuFi.js",
			"/assets/style-DQ7kIj7h.css",
			"/assets/GeistMono-Variable-BoRIzn25.woff2",
			"/assets/drawers-f52d8cc8eb15.json",
			"/favicon.ico",
			"/favicon.svg",
			"/favicon.png",
			"/apple-touch-icon.png",
			"/icon.svg",
			"/og.png",
			"/robots.txt",
			"/sitemap.xml",
			"/site.webmanifest",
			"/docs/glossary.md",
			"/docs/api/index.md",
		]) {
			expect([uri, siteKey(uri, AGENT)]).toEqual([uri, uri]);
			expect([uri, siteKey(uri, BROWSER)]).toEqual([uri, uri]);
		}
		expect([...STATIC_EXTENSIONS].sort()).toEqual(["css", "html", "ico", "js", "json", "md", "png", "svg", "txt", "webmanifest", "woff2", "xml"]);
	});

	test("every Run's address to the inspector's one page, and nothing else under /runs/", () => {
		expect(RUN_PAGE).toBe("/runs/index.html");
		const address = new RegExp(RUN_PAGE_ADDRESS);
		for (const path of [`/runs/${RUN}`, `/runs/${RUN}/`]) expect([path, address.test(path)]).toEqual([path, true]);
		for (const path of ["/runs", "/runs/", "/runs/index.html", `/runs/${RUN.toUpperCase()}`, `/runs/${RUN.replace("-7b99", "-4b99")}`, `/runs/${RUN}/x`, `/runs/${RUN}.json`, `/x/runs/${RUN}`, "/runs/2026/12/02/x.json", "/machines/c8i.2xlarge", "/"]) {
			expect([path, address.test(path)]).toEqual([path, false]);
		}
		for (const uri of [`/runs/${RUN}`, `/runs/${RUN}/`]) expect([uri, siteKey(uri)]).toEqual([uri, "/runs/index.html"]);
		for (const [uri, key] of [
			[`/runs/${RUN.replace("-7b99", "-4b99")}`, `/runs/${RUN.replace("-7b99", "-4b99")}/index.html`],
			[`/runs/${RUN.toUpperCase()}`, `/runs/${RUN.toUpperCase()}/index.html`],
			[`/runs/${RUN}/x`, `/runs/${RUN}/x/index.html`],
			[`/runs/${RUN}.json`, `/runs/${RUN}.json`],
		]) {
			expect([uri, siteKey(uri as string)]).toEqual([uri, key]);
		}
	});

	test("a documentation page: its HTML to a browser, its Markdown to a request for Markdown, at every form of its address", () => {
		for (const [forms, bare] of [
			[["/docs", "/docs/", "/docs/index.html"], "/docs"],
			[["/docs/glossary", "/docs/glossary/", "/docs/glossary/index.html"], "/docs/glossary"],
			[["/docs/api", "/docs/api/", "/docs/api/index.html"], "/docs/api"],
			[["/docs/benchmarks/memory_read", "/docs/benchmarks/memory_read/"], "/docs/benchmarks/memory_read"],
			[["/docs/from-a-question-to-a-number", "/docs/from-a-question-to-a-number/"], "/docs/from-a-question-to-a-number"],
		] as const) {
			for (const uri of forms) {
				expect([uri, siteKey(uri, BROWSER)]).toEqual([uri, `${bare}/index.html`]);
				expect([uri, siteKey(uri)]).toEqual([uri, `${bare}/index.html`]);
				for (const accept of POSITIVE) expect([uri, accept, siteKey(uri, accept)]).toEqual([uri, accept, `${bare}/index.md`]);
				for (const accept of [...NEGATIVE, ...ADVERSARIAL]) expect([uri, accept.slice(0, 40), siteKey(uri, accept)]).toEqual([uri, accept.slice(0, 40), `${bare}/index.html`]);
			}
		}
	});

	test("a request is passed on with nothing but its address changed", () => {
		const given = event("/docs/glossary", { accept: AGENT, querystring: { a: { value: "1" } } });
		const out = siteRequest(given) as Request;
		expect(out).toEqual({ ...given.request, uri: "/docs/glossary/index.md" });
	});

	test("HEAD as GET; any other method 405, with Allow", () => {
		expect((siteRequest(event("/docs/", { method: "HEAD" })) as Request).uri).toBe("/docs/index.html");
		for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
			const out = siteRequest(event("/", { method })) as Answer;
			expect([method, out.statusCode, out.headers.allow?.value]).toEqual([method, 405, "GET, HEAD"]);
			expect(out.headers["strict-transport-security"]?.value).toBe(HSTS);
		}
	});

	test("www.ledgermath.com: 308 to the same path and query string at https://ledgermath.com", () => {
		const plain = siteRequest(event("/machines/c6i.8xlarge", { host: "www.ledgermath.com" })) as Answer;
		expect(plain.statusCode).toBe(308);
		expect(plain.headers.location?.value).toBe("https://ledgermath.com/machines/c6i.8xlarge");
		expect(plain.headers["strict-transport-security"]?.value).toBe(HSTS);
		const query = {
			a: { value: "1" },
			flag: { value: "" },
			c: { value: "x", multiValue: [{ value: "x" }, { value: "y%20z" }] },
		};
		const withQuery = siteRequest(event("/docs/", { host: "WWW.LedgerMath.com", querystring: query })) as Answer;
		expect(withQuery.headers.location?.value).toBe("https://ledgermath.com/docs/?a=1&flag&c=x&c=y%20z");
		// The redirect comes before the method's check: a POST is redirected too, as 308 keeps its method.
		expect((siteRequest(event("/", { host: "www.ledgermath.com", method: "POST" })) as Answer).statusCode).toBe(308);
	});

	test("any other host: 404, text/plain, whatever the address", () => {
		for (const host of ["d111111abcdef8.cloudfront.net", "api.ledgermath.com", "pr-1.preview.ledgermath.com", "ledgermath.com.evil.test", "xledgermath.com", ""]) {
			const out = siteRequest(event("/", { host })) as Answer;
			expect([host, out.statusCode, out.headers["content-type"]?.value]).toEqual([host, 404, "text/plain; charset=utf-8"]);
		}
		expect((siteRequest(event("/", { host: null })) as Answer).statusCode).toBe(404);
		expect((siteRequest(event("/", { host: "LEDGERMATH.COM" })) as Request).uri).toBe("/index.html");
	});
});

describe("the previews' request function", () => {
	const key = (host: string, uri: string, accept?: string): string | number => {
		const out = previewRequest(event(uri, { host, ...(accept === undefined ? {} : { accept }) })) as Request | Answer;
		return "statusCode" in out ? out.statusCode : out.uri;
	};

	test("pr-<number>.preview.ledgermath.com: the same rules, under the pull request's prefix", () => {
		const host = "pr-157.preview.ledgermath.com";
		expect(key(host, "/")).toBe("/pr-157/index.html");
		expect(key(host, "/machines/c6i.8xlarge")).toBe("/pr-157/machines/c6i.8xlarge/index.html");
		expect(key(host, `/runs/${RUN}`)).toBe("/pr-157/runs/index.html");
		expect(key(host, "/docs/glossary", BROWSER)).toBe("/pr-157/docs/glossary/index.html");
		expect(key(host, "/docs/glossary", AGENT)).toBe("/pr-157/docs/glossary/index.md");
		expect(key(host, "/docs/glossary.md")).toBe("/pr-157/docs/glossary.md");
		expect(key(host, "/assets/app-0yfeiuFi.js")).toBe("/pr-157/assets/app-0yfeiuFi.js");
		// Another preview's prefix in the address is only an address under this one's.
		expect(key(host, "/pr-158/index.html")).toBe("/pr-157/pr-158/index.html");
		expect(key("PR-9.Preview.LedgerMath.com", "/")).toBe("/pr-9/index.html");
	});

	test("every other host 404, with X-Robots-Tag; a method other than GET and HEAD 405", () => {
		for (const host of ["pr-0.preview.ledgermath.com", "pr-012.preview.ledgermath.com", "pr-.preview.ledgermath.com", "pr-1x.preview.ledgermath.com", "preview.ledgermath.com", "pr-1.preview.ledgermath.com.evil.test", "a.pr-1.preview.ledgermath.com", "ledgermath.com", "www.ledgermath.com", ""]) {
			const out = previewRequest(event("/", { host })) as Answer;
			expect([host, out.statusCode]).toEqual([host, 404]);
			expect(out.headers["x-robots-tag"]?.value).toBe("noindex, nofollow");
		}
		expect(PREVIEW_HOST.test("pr-1.preview.ledgermath.com")).toBe(true);
		expect((previewRequest(event("/", { host: "pr-1.preview.ledgermath.com", method: "POST" })) as Answer).statusCode).toBe(405);
	});
});

describe("the response functions", () => {
	const respond = (handler: (event: unknown) => unknown, key: string, status = 200): Headers => {
		const out = handler({
			version: "1.0",
			context: { eventType: "viewer-response" },
			viewer: { ip: "192.0.2.1" },
			request: { method: "GET", uri: key, querystring: {}, headers: { host: { value: "ledgermath.com" } }, cookies: {} },
			response: { statusCode: status, statusDescription: "OK", headers: { "content-type": { value: "text/html; charset=utf-8" } }, cookies: {} },
		}) as Answer;
		return out.headers;
	};

	test("every answer: HSTS for two years with the subdomains, nosniff, the referrer policy; its own headers kept", () => {
		for (const key of ["/index.html", "/assets/app-0yfeiuFi.js", "/docs/index.html", "/llms.txt"]) {
			const headers = respond(siteResponse, key);
			expect(headers["strict-transport-security"]?.value).toBe("max-age=63072000; includeSubDomains");
			expect(headers["x-content-type-options"]?.value).toBe("nosniff");
			expect(headers["referrer-policy"]?.value).toBe("strict-origin-when-cross-origin");
			expect(headers["content-type"]?.value).toBe("text/html; charset=utf-8");
			expect(headers["x-robots-tag"]).toBeUndefined();
		}
	});

	test("Vary: Accept on every documentation page's answer, by the key the request function chose, and on nothing else", () => {
		for (const key of ["/docs/index.html", "/docs/index.md", "/docs/glossary/index.html", "/docs/glossary/index.md", "/docs/api/index.md", "/docs/from-a-question-to-a-number/index.html"]) {
			expect([key, respond(siteResponse, key).vary?.value]).toEqual([key, "Accept"]);
		}
		for (const key of ["/index.html", "/docs/glossary.md", "/machines/c6i.8xlarge/index.html", "/runs/index.html", "/llms.txt", "/assets/app-0yfeiuFi.js", "/docsx/index.html"]) {
			expect([key, respond(siteResponse, key).vary]).toEqual([key, undefined]);
		}
	});

	test("the previews': the same under a pull request's prefix, and X-Robots-Tag on every answer", () => {
		expect(respond(previewResponse, "/pr-12/docs/api/index.md").vary?.value).toBe("Accept");
		expect(respond(previewResponse, "/pr-12/docs/glossary.md").vary).toBeUndefined();
		expect(respond(previewResponse, "/pr-12/index.html").vary).toBeUndefined();
		for (const key of ["/pr-12/index.html", "/pr-12/docs/index.html", "/404.html"]) {
			const headers = respond(previewResponse, key);
			expect(headers["x-robots-tag"]?.value).toBe("noindex, nofollow");
			expect(headers["strict-transport-security"]?.value).toBe(HSTS);
		}
	});
});

describe("the functions as CloudFront takes them", () => {
	test("each under CloudFront Functions' 10 KB", () => {
		for (const code of [SITE_REQUEST_FUNCTION_CODE, PREVIEW_REQUEST_FUNCTION_CODE, SITE_RESPONSE_FUNCTION_CODE, PREVIEW_RESPONSE_FUNCTION_CODE, NO_ROUTE_FUNCTION_CODE]) {
			expect(new TextEncoder().encode(code).length).toBeLessThan(FUNCTION_CODE_LIMIT_BYTES);
		}
	});

	test("no regular expression reads the Accept header: the request functions hold two expressions, a Run's address and a preview's host, neither with a repetition inside a repetition", () => {
		const expressions = (code: string) => [...code.matchAll(/new RegExp\(("(?:[^"\\]|\\.)*")\)/g)].map((match) => JSON.parse(match[1] as string) as string);
		expect(expressions(SITE_REQUEST_FUNCTION_CODE)).toEqual([RUN_PAGE_ADDRESS]);
		expect(expressions(PREVIEW_REQUEST_FUNCTION_CODE)).toEqual([PREVIEW_HOST.source, RUN_PAGE_ADDRESS]);
		for (const source of [RUN_PAGE_ADDRESS, PREVIEW_HOST.source]) expect(/\([^)]*[*+}][^)]*\)[*+{]/.test(source)).toBe(false);
		// No regular expression literal anywhere: every other test is on characters.
		for (const code of [SITE_REQUEST_FUNCTION_CODE, PREVIEW_REQUEST_FUNCTION_CODE, SITE_RESPONSE_FUNCTION_CODE, PREVIEW_RESPONSE_FUNCTION_CODE]) {
			expect(code).not.toMatch(/[=(,]\s*\/[^/*]/);
			expect(code).not.toContain(".match(");
			expect(code).not.toContain(".replace(");
		}
	});

	test("the dark and closed function: 404 to every request, before the cache", () => {
		for (const host of ["ledgermath.com", "www.ledgermath.com", "pr-1.preview.ledgermath.com"]) {
			const out = noRoute(event("/", { host })) as Answer;
			expect(out.statusCode).toBe(404);
		}
	});
});
