// The heatmap's colours: a cell's place between the matrix's fastest and slowest figure, on a log
// scale, oriented by speed (for throughput the higher figure is the faster; for a latency the
// lower), drawn on a diverging ramp in OKLCH: cool blue-teal for the faster end, neutral at the
// geometric midpoint, warm amber for the slower end. Never a rainbow, never red against green.
//
// Each arm keeps one hue and moves lightness and chroma linearly, so equal steps of the scale are
// equal steps of OKLab distance (perceptually uniform), and the two arms meet at chroma 0. Each
// theme has its own ramp: near-white to light tints under black text in the light scheme, near-black
// to deep tints under white text in the dark; the unit beside a figure is a grey chosen for the same
// contrast. The tests (./regions.test.ts) hold every point of both ramps to WCAG AA (4.5:1) against
// both, and to the sRGB gamut. Drawing only: no figure here is shown but the matrix's own, and the
// legend's midpoint, the geometric mean of its two ends, said as a cell would say it.
import type { TimetableRow } from "../data";
import { type Measure, shownOf } from "./said";

export type Theme = "light" | "dark";
export type Oklch = { l: number; c: number; h: number };

/** The hues of the two arms: blue-teal (faster) and amber (slower). */
export const COOL = 235;
export const WARM = 65;

/** Lightness and chroma of each theme's ramp: at the midpoint (`l0`, chroma 0) and at either end (`l1`, `c1`). */
export const RAMP: Record<Theme, { l0: number; l1: number; c1: number }> = {
	light: { l0: 0.97, l1: 0.8, c1: 0.1 },
	dark: { l0: 0.22, l1: 0.41, c1: 0.085 },
};

/** The text on a coloured cell, per theme: the figure, and its unit. */
export const TEXT: Record<Theme, { fg: string; unit: string }> = {
	light: { fg: "#000000", unit: "#3d3d3d" },
	dark: { fg: "#ffffff", unit: "#c4c4c4" },
};

/** Whether a higher figure of MEASURE is the faster one. */
export const higherIsFaster = (measure: Measure) => measure === "throughput";

/** The colour at T (0 the fastest end, 1 the slowest) of THEME's ramp. */
export function ramp(t: number, theme: Theme): Oklch {
	const s = Math.min(1, Math.max(0, t)) * 2 - 1;
	const a = Math.abs(s);
	const r = RAMP[theme];
	return { l: r.l0 + (r.l1 - r.l0) * a, c: r.c1 * a, h: s < 0 ? COOL : WARM };
}

export const css = (o: Oklch) => `oklch(${+o.l.toFixed(4)} ${+o.c.toFixed(4)} ${o.h})`;

/** The scale of a set of figures: its fastest and slowest, and each figure's place between them (0 fastest, 1 slowest). Null when none is a positive number. */
export type Scale = { fast: number; slow: number; mid: number; t: (v: number | null) => number | null };

export function speedScale(values: readonly (number | null)[], measure: Measure): Scale | null {
	const vs = values.filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
	if (!vs.length) return null;
	const lo = Math.min(...vs);
	const hi = Math.max(...vs);
	const [llo, lhi] = [Math.log(lo), Math.log(hi)];
	const up = higherIsFaster(measure);
	const t = (v: number | null) => {
		if (v === null || !Number.isFinite(v) || v <= 0) return null;
		if (lhi === llo) return 0.5;
		const share = (Math.log(v) - llo) / (lhi - llo);
		return up ? 1 - share : share;
	};
	return { fast: up ? hi : lo, slow: up ? lo : hi, mid: Math.sqrt(lo * hi), t };
}

/** The custom properties a cell (or the legend) is drawn with: its colour in each theme. */
export const cellColours = (t: number | null) => (t === null ? undefined : { "--cd": css(ramp(t, "dark")), "--cl": css(ramp(t, "light")) });

/** The legend bar's gradient in each theme: its two ends and the midpoint, interpolated in OKLab (the default for these colours), which is each arm exactly. */
export const gradient = () => {
	const g = (theme: Theme) => `linear-gradient(90deg, ${[0, 0.5, 1].map((t) => css(ramp(t, theme))).join(", ")})`;
	return { "--gd": g("dark"), "--gl": g("light") };
};

/** The legend's three figures as the page says them: the fastest, the midpoint, the slowest; ONE when every figure is the same, which has no scale to draw. */
export type Legend = { fast: string; mid: string; slow: string; one: boolean };

export function legendOf(measure: Measure, row: Pick<TimetableRow, "perCount">, values: readonly (number | null)[]): Legend | null {
	const s = speedScale(values, measure);
	if (!s) return null;
	const say = (v: number) => {
		const x = shownOf(measure, row, v);
		return `${x.short} ${x.unit}`;
	};
	return { fast: say(s.fast), mid: say(Math.round(s.mid)), slow: say(s.slow), one: s.fast === s.slow };
}

/** The legend's text, its spaces collapsed: what the build's check of the figures holds the page to. */
export const legendText = (l: Legend) => (l.one ? `Every figure ${l.fast}` : `Faster ${l.fast} ${l.mid} ${l.slow} Slower · log scale`);

// ---------------------------------------------------------------- colour science, for the tests

/** OKLCH to sRGB, each channel gamma-encoded in [0, 1] when in gamut (Björn Ottosson's matrices). */
export function toSrgb(o: Oklch): [number, number, number] {
	const a = o.c * Math.cos((o.h * Math.PI) / 180);
	const b = o.c * Math.sin((o.h * Math.PI) / 180);
	const l = (o.l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (o.l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (o.l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
	return lin.map((x) => (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.abs(x) ** (1 / 2.4) * Math.sign(x) - 0.055)) as [number, number, number];
}

const hexRgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];

/** WCAG 2 relative luminance of a gamma-encoded sRGB colour. */
export function luminance(rgb: readonly number[]): number {
	const [r, g, b] = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two colours (sRGB triples or #rrggbb). */
export function contrast(x: readonly number[] | string, y: readonly number[] | string): number {
	const [a, b] = [x, y].map((c) => luminance(typeof c === "string" ? hexRgb(c) : c)) as [number, number];
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
