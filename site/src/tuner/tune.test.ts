import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contrastOnBlack, css, DEFAULTS, dimmer, hex, MAX, MIN, parse, tokens } from "./tune";

describe("the dark text tuner", () => {
	test("its defaults are site.css's own dark scheme", () => {
		const sheet = readFileSync(join(import.meta.dir, "..", "site.css"), "utf8");
		const darkRoot = sheet.slice(sheet.indexOf(":root {"), sheet.indexOf("@media (prefers-color-scheme: light)"));
		const token = (name: string, text: string) => {
			const m = new RegExp(`${name}:\\s*([^;]+);`).exec(text);
			if (!m) throw new Error(`no ${name}`);
			const v = m[1]!.trim().toLowerCase();
			return /^#[0-9a-f]{3}$/.test(v) ? `#${[...v.slice(1)].map((c) => c + c).join("")}` : v;
		};
		const t = tokens(DEFAULTS);
		expect(t["--fg"]).toBe(token("--fg", darkRoot));
		expect(t["--hero-fg"]).toBe(token("--hero-fg", darkRoot));
		expect(t["--hero-sub"]).toBe(token("--hero-sub", darkRoot));
		expect(t["--credit-underline"]).toBe(token("--credit-underline", darkRoot));
		expect(t["--mx-u"]).toBe(token("--mx-u", /\.regions \{[^}]*\}/.exec(sheet)![0]));
	});

	test("white is the scheme as it was, whatever the sliders say", () => {
		expect(tokens({ ...DEFAULTS, soft: false, fg: 150, hero: 140 })).toEqual({
			"--fg": "#ffffff",
			"--hero-fg": "#ffffff",
			"--hero-sub": "#e5e5e5",
			"--credit-underline": "rgba(255, 255, 255, .35)",
			"--mx-u": "#c4c4c4",
		});
	});

	test("the hero follows the text, or has its own grey", () => {
		expect(tokens({ ...DEFAULTS, fg: 200, heroOwn: false, hero: 240 })["--hero-fg"]).toBe("#c8c8c8");
		expect(tokens({ ...DEFAULTS, fg: 200, heroOwn: true, hero: 240 })["--hero-fg"]).toBe("#f0f0f0");
	});

	test("the step down stays between the floor and the text", () => {
		for (let v = MIN; v <= MAX; v++) {
			expect(dimmer(v)).toBeGreaterThanOrEqual(MIN);
			expect(dimmer(v)).toBeLessThanOrEqual(v);
		}
		expect(hex(dimmer(212))).toBe("#bdbdbd");
	});

	test("contrast on black: white 21:1, #d4d4d4 about 14.2:1", () => {
		expect(contrastOnBlack(255)).toBeCloseTo(21, 6);
		expect(contrastOnBlack(212)).toBeCloseTo(14.17, 1);
	});

	test("the stylesheet changes the dark scheme only, and reaches .regions", () => {
		const sheet = css(DEFAULTS);
		expect(sheet.startsWith("@media (prefers-color-scheme: dark) {")).toBe(true);
		expect(sheet).toContain(".regions { --mx-u: #bdbdbd; }");
	});

	test("a kept setting that is missing, malformed or out of range reads back as the default", () => {
		expect(parse(null)).toEqual(DEFAULTS);
		expect(parse("{")).toEqual(DEFAULTS);
		expect(parse("null")).toEqual(DEFAULTS);
		expect(parse(JSON.stringify({ fg: 999, hero: "x", soft: "no" }))).toEqual({ ...DEFAULTS, fg: MAX });
		expect(parse(JSON.stringify({ soft: false, fg: 180, heroOwn: false, hero: 130, open: false }))).toEqual({ soft: false, fg: 180, heroOwn: false, hero: 130, open: false });
	});
});
