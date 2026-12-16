/**
 * The agent feedback page, site/content/docs/feedback.md, a page for agents alone
 * (site/src/docs/pages.ts, FOR_AGENTS_ALONE): served as Markdown at
 * https://ledgermath.com/docs/feedback.md and https://ledgermath.com/docs/feedback,
 * listed in /llms.txt and /docs/index.md, and shown nowhere as HTML.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isDocsAddress } from "../scripts/lib/docs-addresses";
import { wordRules } from "../scripts/lib/published-words";
import { FOR_AGENTS_ALONE } from "../site/src/docs/pages";
import { FEEDBACK_URL, OUTSIDE_LINKS } from "../site/src/pages.text";

const ROOT = join(import.meta.dir, "..");
const PAGE = "site/content/docs/feedback.md";
const ADDRESS = "/docs/feedback";
const TEXT = readFileSync(join(ROOT, PAGE), "utf8");

function linesOf(text: string): Array<{ line: string; fenced: boolean }> {
	let fenced = false;
	return text.split("\n").map((line) => {
		if (line.trimStart().startsWith("```")) {
			fenced = !fenced;
			return { line, fenced: true };
		}
		return { line, fenced };
	});
}

describe("the agent feedback page", () => {
	const prose = linesOf(TEXT)
		.filter((entry) => !entry.fenced)
		.map((entry) => entry.line);
	const withoutCode = (line: string): string => line.replace(/(`+)[\s\S]*?\1/g, "");

	test("is registered for agents alone, at a known documentation address, with the endpoint in OUTSIDE_LINKS", () => {
		expect(FOR_AGENTS_ALONE).toContain(PAGE);
		expect(isDocsAddress(ADDRESS)).toBe(true);
		expect(FEEDBACK_URL).toBe("https://feedback.ledgermath.com/");
		expect(OUTSIDE_LINKS).toContain(FEEDBACK_URL);
	});

	test("keeps the plain Markdown contract: title, 1-2 sentence opening with the endpoint address, no front matter, no images, no HTML", () => {
		expect(TEXT.startsWith("# Send feedback\n")).toBe(true);
		expect(TEXT.startsWith("---")).toBe(false);
		expect(TEXT.endsWith("\n") && !TEXT.endsWith("\n\n")).toBe(true);
		const [title, blank, opening, after] = TEXT.split("\n");
		expect(title).toBe("# Send feedback");
		expect([blank, after]).toEqual(["", ""]);
		expect(opening).toContain(FEEDBACK_URL);
		expect((opening as string).split(/(?<=[.!?])\s+/).length).toBeLessThanOrEqual(2);
		expect(prose.some((line) => line.includes("!["))).toBe(false);
		const tags = prose.flatMap((line) => [...withoutCode(line).matchAll(/<\/?([A-Za-z][\w-]*)[^>]*>/g)].map((match) => match[1]));
		expect(tags).toEqual([]);
	});

	test("documents the pinned endpoint contract", () => {
		for (const required of [
			"https://feedback.ledgermath.com/",
			"POST",
			"GET",
			'{"status":"accepted"}',
			'{"_tag": "...", "message": "..."}',
			"RequestInvalid",
			"RequestTooLarge",
			"TooManyRequests",
			"FeedbackUnavailable",
			"10,000",
			"65,536",
			"5 requests in 60 seconds",
			"500",
			"User-Agent",
			"curl -sS -X POST https://feedback.ledgermath.com/ -d '{\"message\":\"...\"}'",
		]) {
			expect(TEXT).toContain(required);
		}
	});

	test("names no file, document, issue, pull request, ADR, function or option a reader of the published words cannot fetch", () => {
		const { referencesIn } = wordRules(ROOT);
		const words = TEXT.replace(/\]\([^()\s]+\)/g, "]");
		expect(referencesIn(words)).toEqual([]);
	});
});
