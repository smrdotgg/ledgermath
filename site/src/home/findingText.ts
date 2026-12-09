// Concise, scannable formatting of Method findings v2 entries for the details drawer strip.
// Works on both trimmed findings from the drawers pack (src/data/drawers.ts) and full findings
// from the API Series JSON. Plain TypeScript, so tests and UI share one formatter.
import { COST_UNITS, type CostKey, formatCount, formatDuration, formatMoment, plain, roundSignificant, type TimetableRow, trim } from "../data";
import { duration, exactly, said, usd } from "./format";

type Loose = Record<string, any>;

/** A finding's kind as the drawer names it. */
export const KIND_WORDS: Record<string, string> = {
	cloud_step: "Step",
	transient_spike: "Spike",
	code_or_kernel_shift: "Shift",
	cloud_drift: "Drift",
	multimodal_levels: "Levels",
	best_value: "Best value",
};

/** CSS flag modifier for `.flag-<flagClass>`. */
export function flagClassOf(kind: string): string {
	if (kind === "multimodal_levels") return "modes";
	if (kind === "best_value") return "groups";
	return (KIND_WORDS[kind] ?? "").toLowerCase() || "step";
}

export type FindingSegment = { text: string; strong?: boolean; title?: string };

export type FormattedFinding = {
	id: string;
	/** Badge label: "Step" | "Spike" | "Shift" | "Drift" | "Levels" | "Best value" | fallback kind */
	label: string;
	/** CSS flag modifier for `.flag-<flagClass>`: "modes" | "step" | "spike" | "shift" | "drift" | "groups" */
	flagClass: string;
	/** Short human date or span, e.g. "Dec 5–7", "Dec 5", "Nov 28 – Dec 5", "Dec 28, 2026 – Jan 3, 2027", or "" */
	dates: string;
	/** Exact UTC moment or range for tooltip, or null */
	datesTitle: string | null;
	/** Group id to filter the drawer to when clicked (f.group ?? f.after?.group ?? null) */
	group: string | null;
	/** Concise one-line segments with `strong: true` on the key figures */
	segments: FindingSegment[];
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const CAUSE_WORDS: Record<string, string> = {
	binary: "binary change",
	kernel: "kernel change",
	binary_and_kernel: "binary & kernel change",
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDir = (v: unknown): v is "faster" | "slower" => v === "faster" || v === "slower";
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

type ParsedDate = { year: number; month: number; day: number; full: string };

function validCalendarDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const d = new Date(Date.UTC(year, month - 1, day));
	return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseUtcDate(value: unknown): ParsedDate | null {
	if (typeof value !== "string" || value.length === 0) return null;
	try {
		const m = formatMoment(value);
		const year = Number(m.date.slice(0, 4));
		const month = Number(m.date.slice(5, 7));
		const day = Number(m.date.slice(8, 10));
		return validCalendarDate(year, month, day) ? { year, month, day, full: m.full } : null;
	} catch {
		const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
		if (!match) return null;
		const year = Number(match[1]);
		const month = Number(match[2]);
		const day = Number(match[3]);
		return validCalendarDate(year, month, day) ? { year, month, day, full: value } : null;
	}
}

const monthDay = (d: ParsedDate): string => `${SHORT_MONTHS[d.month - 1]} ${d.day}`;

/** Short human date or span ("Dec 5", "Dec 5–7", "Nov 28 – Dec 5", "Dec 28, 2026 – Jan 3, 2027"), with exact UTC tooltip. */
export function shortDateSpan(startedAt: unknown, endedAt: unknown): { text: string; title: string | null } {
	const s = parseUtcDate(startedAt);
	const e = parseUtcDate(endedAt);
	if (!s && !e) return { text: "", title: null };
	if (!s) return { text: monthDay(e!), title: e!.full };
	if (!e) return { text: monthDay(s), title: s.full };

	const title = s.full === e.full ? s.full : `${s.full} – ${e.full}`;
	if (s.year === e.year && s.month === e.month) {
		return {
			text: s.day === e.day ? monthDay(s) : `${SHORT_MONTHS[s.month - 1]} ${s.day}–${e.day}`,
			title,
		};
	}
	if (s.year === e.year) {
		return { text: `${monthDay(s)} – ${monthDay(e)}`, title };
	}
	return { text: `${monthDay(s)}, ${s.year} – ${monthDay(e)}, ${e.year}`, title };
}

const runsWord = (n: number): string => `${formatCount(n).full} ${n === 1 ? "run" : "runs"}`;

function durSeg(ns: number, row: Pick<TimetableRow, "perCount"> | undefined, strong: boolean): FindingSegment {
	const d = row?.perCount ? duration(ns, row) : formatDuration(ns);
	return strong ? { text: said(d), strong: true, title: exactly(d) } : { text: said(d), title: exactly(d) };
}

function pctSeg(pct: number, suffix: string): FindingSegment {
	const sign = pct > 0 ? "+" : pct < 0 ? "\u2212" : "";
	const abs = Math.abs(pct);
	const shortAbs = abs.toFixed(1);
	const fullAbs = plain(abs);
	const rounded = trim(shortAbs) !== fullAbs;
	return rounded ? { text: `${sign}${shortAbs}% ${suffix}`, strong: true, title: `${sign}${fullAbs}% ${suffix}` } : { text: `${sign}${shortAbs}% ${suffix}`, strong: true };
}

function usdSeg(value: number, strong: boolean): FindingSegment {
	const u = usd(value);
	const seg: FindingSegment = { text: `$${u.short}` };
	if (strong) seg.strong = true;
	if (u.short !== u.full) seg.title = `$${u.full}`;
	return seg;
}

function advSeg(advantage: number): FindingSegment {
	const full = plain(advantage);
	const short = trim(roundSignificant(full, 3));
	return short !== full ? { text: `${short}× cheaper`, strong: true, title: `${full}× cheaper` } : { text: `${short}× cheaper`, strong: true };
}

function formatSegments(f: Loose, kind: string, row?: Pick<TimetableRow, "perCount">): FindingSegment[] | null {
	switch (kind) {
		case "multimodal_levels": {
			const levels = Array.isArray(f.levels)
				? f.levels.filter((l: unknown): l is { median_ns: number; runs: number } => !!l && typeof l === "object" && isNum((l as Loose).median_ns) && isNum((l as Loose).runs))
				: [];
			if (levels.length < 2) return null;
			const out: FindingSegment[] = [{ text: `${formatCount(levels.length).full} alternating levels: ` }];
			for (let i = 0; i < levels.length; i++) {
				const l = levels[i]!;
				out.push(durSeg(l.median_ns, row, true));
				const sep = i < levels.length - 1 ? (i === levels.length - 2 ? " & " : ", ") : "";
				out.push({ text: ` (${runsWord(l.runs)})${sep}` });
			}
			return out;
		}
		case "cloud_step": {
			if (!isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.before?.median_ns) || !isNum(f.after?.median_ns)) return null;
			return [pctSeg(f.pct_change, f.direction), { text: ": " }, durSeg(f.before.median_ns, row, true), { text: " → " }, durSeg(f.after.median_ns, row, true), { text: " (no config change)" }];
		}
		case "cloud_drift": {
			if (!isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.baseline?.median_ns) || !isNum(f.recent?.median_ns)) return null;
			const newest = f.window === "newest_run" || f.recent?.runs === 1;
			if (!newest && !isNum(f.recent?.runs)) return null;
			const scope = newest ? " on newest run: " : ` over last ${runsWord(f.recent.runs)}: `;
			return [pctSeg(f.pct_change, f.direction), { text: scope }, durSeg(f.baseline.median_ns, row, true), { text: " → " }, durSeg(f.recent.median_ns, row, true)];
		}
		case "transient_spike": {
			if (!isNum(f.pct_change) || !isNum(f.spike?.median_ns) || !isNum(f.spike?.runs) || !isNum(f.baseline?.median_ns)) return null;
			return [
				pctSeg(f.pct_change, "burst"),
				{ text: ` (${runsWord(f.spike.runs)}, recovered): ` },
				durSeg(f.spike.median_ns, row, true),
				{ text: " vs " },
				durSeg(f.baseline.median_ns, row, false),
				{ text: " baseline" },
			];
		}
		case "code_or_kernel_shift": {
			const cause = isStr(f.cause) ? CAUSE_WORDS[f.cause] : undefined;
			if (!cause || !isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.before?.median_ns) || !isNum(f.after?.median_ns)) return null;
			const transition = isStr(f.before?.group) && isStr(f.after?.group) ? ` (${f.before.group} → ${f.after.group})` : "";
			return [pctSeg(f.pct_change, f.direction), { text: ` after ${cause}${transition}: ` }, durSeg(f.before.median_ns, row, true), { text: " → " }, durSeg(f.after.median_ns, row, true)];
		}
		case "best_value": {
			if (!isNum(f.advantage) || !isNum(f.leader?.value) || !isNum(f.runner_up?.value) || !isStr(f.leader?.instance_type) || !isStr(f.runner_up?.instance_type)) return null;
			const unit = isStr(f.metric) && f.metric in COST_UNITS ? COST_UNITS[f.metric as CostKey].short : isStr(f.unit) ? f.unit : "";
			const unitSuffix = unit ? ` ${unit})` : ")";
			return [{ text: f.leader.instance_type, strong: true }, { text: " is " }, advSeg(f.advantage), { text: ` than ${f.runner_up.instance_type} (` }, usdSeg(f.leader.value, true), { text: " vs " }, usdSeg(f.runner_up.value, false), { text: unitSuffix }];
		}
		default:
			return null;
	}
}

/** Format a findings v2 entry (trimmed or full) into concise structured segments for the drawer strip. */
export function formatFinding(finding: Record<string, any>, row?: Pick<TimetableRow, "perCount">): FormattedFinding {
	const f = (finding ?? {}) as Loose;
	const kind = typeof f.kind === "string" ? f.kind : String(f.kind ?? "");
	const span = shortDateSpan(f.started_at, f.ended_at);
	const segments = formatSegments(f, kind, row) ?? [{ text: typeof f.summary === "string" && f.summary ? f.summary : kind }];
	return {
		id: typeof f.id === "string" ? f.id : String(f.id ?? ""),
		label: KIND_WORDS[kind] ?? kind,
		flagClass: flagClassOf(kind),
		dates: span.text,
		datesTitle: span.title,
		group: isStr(f.group) ? f.group : isStr(f.after?.group) ? f.after.group : null,
		segments,
	};
}
