// The dark scheme's text colours, tuned by the reader (DarkColorTuner.tsx): what a setting makes of
// the page's tokens, how it is kept, and how it is put on the page.
//
// A setting is written as a <style> of its own, inside @media (prefers-color-scheme: dark), after
// site.css: so it changes the dark scheme only (an inline style on <html> would beat the light
// scheme's tokens too), and it reaches .regions, which sets its own --mx-u (site.css).

/** A greyscale channel: 128 (#808080) to 255 (#ffffff). */
export const MIN = 128;
export const MAX = 255;

/** What the reader chose. */
export type Tuning = {
	/** Soft text (the slider's grey) or plain white, to compare the two. */
	soft: boolean;
	/** The text's grey: --fg. */
	fg: number;
	/** Whether the hero headline and its dot art have a grey of their own (hero) or follow the text's. */
	heroOwn: boolean;
	/** The hero's own grey: --hero-fg. */
	hero: number;
	/** Whether the panel is open, or folded to a chip. */
	open: boolean;
};

/** site.css's own dark scheme: --fg #d4d4d4, --hero-fg #fff. */
export const DEFAULTS: Tuning = { soft: true, fg: 212, heroOwn: true, hero: 255, open: true };

export const STORAGE_KEY = "ledgermath:dark-tuning";
export const STYLE_ID = "dark-tuning";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const channel = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? clamp(Math.round(v), MIN, MAX) : fallback);

/** A grey as #rrggbb. */
export const hex = (v: number) => `#${clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0").repeat(3)}`;

/** The step down from the text to the hero's subtitle and a heatmap cell's unit: #d4d4d4 to #bdbdbd, kept in proportion. */
export const dimmer = (v: number) => clamp(Math.round((v * 0xbd) / 0xd4), MIN, v);

/** WCAG 2 contrast of the grey V against black. */
export function contrastOnBlack(v: number): number {
	const s = v / 255;
	const lin = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	return (lin + 0.05) / 0.05;
}

/** The tokens a setting gives the dark scheme. */
export function tokens(t: Tuning): Record<"--fg" | "--hero-fg" | "--hero-sub" | "--credit-underline" | "--mx-u", string> {
	if (!t.soft) return { "--fg": "#ffffff", "--hero-fg": "#ffffff", "--hero-sub": "#e5e5e5", "--credit-underline": "rgba(255, 255, 255, .35)", "--mx-u": "#c4c4c4" };
	const step = dimmer(t.fg);
	return {
		"--fg": hex(t.fg),
		"--hero-fg": hex(t.heroOwn ? t.hero : t.fg),
		"--hero-sub": hex(step),
		"--credit-underline": `rgba(${t.fg}, ${t.fg}, ${t.fg}, .35)`,
		"--mx-u": hex(step),
	};
}

/** The stylesheet a setting is written as. */
export function css(t: Tuning): string {
	const { "--mx-u": unit, ...root } = tokens(t);
	const decls = Object.entries(root)
		.map(([k, v]) => `${k}: ${v};`)
		.join(" ");
	return `@media (prefers-color-scheme: dark) { :root { ${decls} } .regions { --mx-u: ${unit}; } }`;
}

/** A kept setting, read back: anything missing or malformed is the default. */
export function parse(raw: string | null): Tuning {
	if (!raw) return { ...DEFAULTS };
	try {
		const o = JSON.parse(raw) as Partial<Record<keyof Tuning, unknown>>;
		if (!o || typeof o !== "object") return { ...DEFAULTS };
		return {
			soft: typeof o.soft === "boolean" ? o.soft : DEFAULTS.soft,
			fg: channel(o.fg, DEFAULTS.fg),
			heroOwn: typeof o.heroOwn === "boolean" ? o.heroOwn : DEFAULTS.heroOwn,
			hero: channel(o.hero, DEFAULTS.hero),
			open: typeof o.open === "boolean" ? o.open : DEFAULTS.open,
		};
	} catch {
		return { ...DEFAULTS };
	}
}

/** The kept setting, or null when there is none or storage cannot be read (a private window, blocked site data). */
export function load(): Tuning | null {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		return raw ? parse(raw) : null;
	} catch {
		return null;
	}
}

export function save(t: Tuning): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(t));
	} catch {
		// Not kept: the page still shows it.
	}
}

export function forget(): void {
	try {
		localStorage.removeItem(STORAGE_KEY);
	} catch {
		// Nothing kept to forget.
	}
}

/** Puts T on the page, or takes any tuning off it (null). */
export function apply(t: Tuning | null): void {
	let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
	if (!t) return void style?.remove();
	if (!style) {
		style = document.createElement("style");
		style.id = STYLE_ID;
		document.head.append(style);
	}
	style.textContent = css(t);
}
