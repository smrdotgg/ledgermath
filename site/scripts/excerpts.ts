/**
 * The code excerpts' syntax colours, worked out at build time with Shiki (a devDependency: none
 * of it reaches the browser). For each excerpt of src/home/excerpts.ts, each line's tokens as
 * [text] (the theme's own foreground: the page's text colour) or [text, light, dark] (GitHub's
 * light and dark themes), so the stylesheet switches them with the colour scheme. A gap is null.
 * The application imports them as virtual:ledgermath-excerpts (src/docs/content.d.ts).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHighlighter } from "shiki";
import { EXCERPTS } from "../src/home/excerpts";

export type Token = readonly [text: string] | readonly [text: string, light: string, dark: string];

const THEMES = { light: "github-light", dark: "github-dark" } as const;

export async function highlightExcerpts(): Promise<Record<string, (Token[] | null)[]>> {
	const highlighter = await createHighlighter({ themes: [THEMES.light, THEMES.dark], langs: ["c"] });
	try {
		const fg = { light: highlighter.getTheme(THEMES.light).fg.toUpperCase(), dark: highlighter.getTheme(THEMES.dark).fg.toUpperCase() };
		const out: Record<string, (Token[] | null)[]> = {};
		for (const [benchmark, excerpt] of Object.entries(EXCERPTS)) {
			// The excerpt as one block, a gap as a comment line, so each line is read in its context.
			const code = excerpt.lines.map((l) => ("gap" in l ? "// …" : l.text)).join("\n");
			const lines = highlighter.codeToTokensWithThemes(code, { lang: "c", themes: THEMES });
			out[benchmark] = excerpt.lines.map((l, i) => {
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
				return tokens;
			});
		}
		return out;
	} finally {
		highlighter.dispose();
	}
}

/** Writes the module virtual:ledgermath-excerpts resolves to, in DIR; returns its path. */
export async function writeExcerptsModule(dir: string): Promise<string> {
	const file = join(dir, "excerpts.ts");
	writeFileSync(file, `export const HIGHLIGHTED = ${JSON.stringify(await highlightExcerpts())} as const;\n`);
	return file;
}
