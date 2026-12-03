/**
 * The code excerpts as the pages show them, worked out at build time with Shiki (a devDependency:
 * none of it reaches the browser). For each excerpt of src/home/excerpts.ts, by its id: its file,
 * its range on GitHub, and each line as [line number, tokens], or null for a gap, where a token
 * is [text] (the theme's own foreground: the page's text colour) or [text, light, dark] (GitHub's
 * light and dark themes), so the stylesheet switches them with the colour scheme. The pages
 * import this, never the excerpts' text, as virtual:ledgermath-excerpts (src/docs/content.d.ts).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BundledLanguage, createHighlighter } from "shiki";
import { EXCERPTS, githubUrl } from "../src/home/excerpts";

export type Token = readonly [text: string] | readonly [text: string, light: string, dark: string];

export type HighlightedExcerpt = { path: string; from: number; to: number; href: string; lines: ([line: number, tokens: Token[]] | null)[] };

const THEMES = { light: "github-light", dark: "github-dark" } as const;

export async function highlightExcerpts(): Promise<Record<string, HighlightedExcerpt>> {
	const lang = (e: (typeof EXCERPTS)[string]) => (e.lang ?? "c") as BundledLanguage;
	const langs = [...new Set(Object.values(EXCERPTS).map(lang))];
	const highlighter = await createHighlighter({ themes: [THEMES.light, THEMES.dark], langs });
	try {
		const fg = { light: highlighter.getTheme(THEMES.light).fg.toUpperCase(), dark: highlighter.getTheme(THEMES.dark).fg.toUpperCase() };
		const out: Record<string, HighlightedExcerpt> = {};
		for (const [id, excerpt] of Object.entries(EXCERPTS)) {
			// The excerpt as one block, a gap as a comment line, so each line is read in its context.
			const code = excerpt.lines.map((l) => ("gap" in l ? "// …" : l.text)).join("\n");
			const lines = highlighter.codeToTokensWithThemes(code, { lang: lang(excerpt), themes: THEMES });
			out[id] = {
				path: excerpt.path,
				from: excerpt.from,
				to: excerpt.to,
				href: githubUrl(excerpt),
				lines: excerpt.lines.map((l, i) => {
					if ("gap" in l) return null;
					const tokens: Token[] = [];
					for (const t of lines[i] ?? []) {
						const light = (t.variants.light?.color ?? fg.light).toUpperCase();
						const dark = (t.variants.dark?.color ?? fg.dark).toUpperCase();
						const plain = (light === fg.light && dark === fg.dark) || !t.content.trim();
						const last = tokens[tokens.length - 1];
						// Neighbours of one colour are one token.
						if (last && (plain ? last.length === 1 : last[1] === light && last[2] === dark)) tokens[tokens.length - 1] = (plain ? [last[0] + t.content] : [last[0] + t.content, light, dark]) as Token;
						else tokens.push(plain ? [t.content] : [t.content, light, dark]);
					}
					if (tokens.map((t) => t[0]).join("") !== l.text) throw new Error(`${excerpt.path}:${l.line}: the highlighted tokens are not the line`);
					return [l.line, tokens];
				}),
			};
		}
		return out;
	} finally {
		highlighter.dispose();
	}
}

/** Writes the module virtual:ledgermath-excerpts resolves to, in DIR; returns its path. */
export async function writeExcerptsModule(dir: string): Promise<string> {
	const file = join(dir, "excerpts.ts");
	writeFileSync(file, `export const CODE = ${JSON.stringify(await highlightExcerpts())} as const;\n`);
	return file;
}
