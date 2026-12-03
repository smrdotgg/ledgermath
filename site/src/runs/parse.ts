// Reading a Run's evidence for the inspector (src/runs/Page.tsx): how its binary ended, how long it
// ran, its stdout as events, and its dumps. Nothing here judges the Run (a Method does that, in its
// Series' month file); it says what the records say. Plain TypeScript, so the tests import it.

// ---------------------------------------------------------------- how it ended

/** A Run's exit, as schemas/run.schema.json gives it. */
export type Exit = { code?: number; signal?: number; timeout_seconds?: number; runner_signal?: number };

/** ok: exited 0; code: another exit code, which only its benchmark gives a meaning; stopped: a signal ended it, or the runner was told to stop. */
export type ExitTone = "ok" | "code" | "stopped";

const SIGNALS: Record<number, string> = { 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 4: "SIGILL", 6: "SIGABRT", 7: "SIGBUS", 8: "SIGFPE", 9: "SIGKILL", 11: "SIGSEGV", 13: "SIGPIPE", 14: "SIGALRM", 15: "SIGTERM" };
export const signalName = (n: number): string => (SIGNALS[n] ? `${n} (${SIGNALS[n]})` : String(n));

/** How the binary ended, in a few words, and its tone. */
export function exitSaid(exit: unknown): { tone: ExitTone; label: string; detail: string | null } {
	const e = (exit && typeof exit === "object" ? exit : {}) as Exit;
	const stop = typeof e.runner_signal === "number" ? `The runner was told to stop (signal ${signalName(e.runner_signal)}) before it collected the exit.` : null;
	if (typeof e.signal === "number") {
		if (typeof e.timeout_seconds === "number") return { tone: "stopped", label: `timed out after ${e.timeout_seconds} s`, detail: [`The runner killed the binary (signal ${signalName(e.signal)}) for running ${e.timeout_seconds} s.`, stop].filter(Boolean).join(" ") };
		return { tone: "stopped", label: `killed by signal ${signalName(e.signal)}`, detail: stop };
	}
	if (typeof e.code === "number") {
		if (e.code === 0) return { tone: stop ? "stopped" : "ok", label: "exited 0", detail: stop ?? "The binary completed." };
		return { tone: stop ? "stopped" : "code", label: `exited ${e.code}`, detail: [`What exit code ${e.code} means is the benchmark's to say; it does not by itself mean the binary stopped short.`, stop].filter(Boolean).join(" ") };
	}
	return { tone: "stopped", label: "no exit recorded", detail: null };
}

// ---------------------------------------------------------------- time

/** A Run's moment (UTC, to the nanosecond) as whole nanoseconds since the epoch, or null. */
export function momentNs(moment: unknown): bigint | null {
	if (typeof moment !== "string") return null;
	const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(moment);
	if (!m) return null;
	const ms = Date.parse(`${m[1]}Z`);
	if (!Number.isFinite(ms)) return null;
	return BigInt(ms) * 1_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

/** The time from START to END, said (5.696 s), and exactly (5.695737810 s); null when either is unreadable. */
export function durationSaid(start: unknown, end: unknown): { short: string; exact: string } | null {
	const a = momentNs(start);
	const b = momentNs(end);
	if (a === null || b === null) return null;
	const ns = b - a;
	const negative = ns < 0n;
	const abs = negative ? -ns : ns;
	const exact = `${negative ? "-" : ""}${abs / 1_000_000_000n}.${String(abs % 1_000_000_000n).padStart(9, "0")} s`;
	const s = Number(ns) / 1e9;
	const short = Math.abs(s) >= 3600 ? `${(s / 3600).toFixed(2)} h` : Math.abs(s) >= 60 ? `${Math.floor(s / 60)} min ${(s % 60).toFixed(1)} s` : Math.abs(s) >= 1 ? `${s.toFixed(3)} s` : `${(s * 1000).toFixed(3)} ms`;
	return { short, exact };
}

/** A moment as the page shows it: 2026-12-02 20:53:26.290818584 UTC. */
export const momentSaid = (moment: unknown): string => (typeof moment === "string" ? moment.replace("T", " ").replace(/Z$/, " UTC") : "—");

/** A byte count, said: 116,714 bytes (114 KiB). */
export function bytesSaid(n: number): string {
	const whole = `${n.toLocaleString("en")} byte${n === 1 ? "" : "s"}`;
	if (n < 1024) return whole;
	const units = ["KiB", "MiB", "GiB"];
	let v = n / 1024;
	let u = 0;
	while (v >= 1024 && u < units.length - 1) {
		v /= 1024;
		u++;
	}
	return `${whole} (${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]})`;
}

// ---------------------------------------------------------------- events: the stdout blob

/** One line of the stream, read. */
export type EventLine = {
	/** Its number, counting from 1. */
	n: number;
	text: string;
	/** Its event's name, when the line is a JSON object with one. */
	event: string | null;
	/** Why the line stands out (a failure, a withheld line, a line that is not an event), or null. */
	flag: string | null;
};

export type EventsRead = {
	lines: EventLine[];
	/** How many lines were read, and whether the stream went on past what was read. */
	count: number;
	cut: boolean;
	/** Each event's name and how many lines have it, the most first. */
	kinds: [string, number][];
	/** The samples the stream closed (sample_ended), and of them how many were warmups. */
	samples: number;
	warmups: number;
	/** The lines that stand out (flag set). */
	flagged: EventLine[];
	checksum: string | null;
	clock: string | null;
	quick: boolean;
	/** What the stream lacks of the order rule: no started first, no finished last. */
	order: string[];
};

/** Whether a value an observed key holds says something went wrong: anything but 0, false, null, "" or an empty list or object. */
const nonzero = (v: unknown): boolean => {
	if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
	if (Array.isArray(v)) return v.length > 0;
	if (typeof v === "object") return Object.keys(v as object).length > 0;
	return true;
};
const FAILING_KEY = /fail|error|mismatch|withheld|ended_early|not_made/i;

/** Why one parsed event stands out, or null. */
function flagOf(value: Record<string, unknown>): string | null {
	const name = typeof value.event === "string" ? value.event : null;
	if (name === null) return "no event name";
	if (typeof value.t !== "number") return "no t";
	if (/fail|error/i.test(name)) {
		// http_get's request_failed: its phase, its error and the detail; others' failure, reason or kind.
		const why = [value.phase, value.error, value.failure, value.kind, value.reason, value.detail].filter((v): v is string => typeof v === "string" && v !== "");
		return why.length ? `${name}: ${why.join(", ")}` : name;
	}
	if (name === "line_withheld") return `line withheld${typeof value.reason === "string" ? `: ${value.reason}` : ""}`;
	if (typeof value.failure === "string" && value.failure) return `failure: ${value.failure}`;
	// An HTTP response whose status is not 2xx (http_get's response_headers, say).
	if (typeof value.status === "number" && (value.status < 200 || value.status > 299)) return `${name}: HTTP ${value.status}`;
	if (name === "observed" && value.values && typeof value.values === "object") {
		const values = value.values as Record<string, unknown>;
		const said = Object.entries(values)
			.filter(([k, v]) => FAILING_KEY.test(k) && nonzero(v))
			.map(([k, v]) => `${k} = ${typeof v === "string" ? v : JSON.stringify(v)}`);
		// A count of responses by status (http_get's statuses): any that is not 2xx.
		if (values.statuses && typeof values.statuses === "object" && !Array.isArray(values.statuses)) {
			const off = Object.entries(values.statuses as Record<string, unknown>).filter(([status]) => !/^2\d\d$/.test(status));
			if (off.length) said.push(`statuses ${off.map(([s, n]) => `${s} ×${String(n)}`).join(", ")}`);
		}
		return said.length ? `observed ${said.join(", ")}` : null;
	}
	return null;
}

/**
 * Reads a stream's text: each line as an event, as a Method reads them (one JSON object per line,
 * a last line without a newline counted too). CUT says the text is the start of a longer stream:
 * its last piece, which may be half a line, is dropped.
 */
export function readEvents(text: string, cut = false): EventsRead {
	const pieces = text.split("\n");
	if (pieces.at(-1) === "" && !cut) pieces.pop();
	if (cut) pieces.pop();
	const kinds = new Map<string, number>();
	const lines: EventLine[] = [];
	let samples = 0;
	let warmups = 0;
	let checksum: string | null = null;
	let clock: string | null = null;
	let quick = false;
	const warm = new Map<number, boolean>();
	pieces.forEach((piece, i) => {
		const n = i + 1;
		let value: unknown;
		try {
			value = JSON.parse(piece);
		} catch (error) {
			lines.push({ n, text: piece, event: null, flag: `not JSON${error instanceof Error ? `: ${error.message}` : ""}` });
			return;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			lines.push({ n, text: piece, event: null, flag: "not a JSON object" });
			return;
		}
		const v = value as Record<string, unknown>;
		const event = typeof v.event === "string" ? v.event : null;
		if (event) kinds.set(event, (kinds.get(event) ?? 0) + 1);
		if (event === "sample_started" && typeof v.sample === "number") warm.set(v.sample, v.warmup === true);
		if (event === "sample_ended") {
			samples++;
			if (typeof v.sample === "number" && warm.get(v.sample)) warmups++;
		}
		if (event === "verified" && typeof v.checksum === "string") checksum = v.checksum;
		if (event === "started") {
			if (typeof v.clock === "string") clock = v.clock;
			if (v.quick === true) quick = true;
		}
		lines.push({ n, text: piece, event, flag: flagOf(v) });
	});
	const order: string[] = [];
	if (lines.length === 0) order.push("the stream is empty");
	else {
		if (lines[0]!.event !== "started") order.push("the first line is not started");
		if (!cut && lines.at(-1)!.event !== "finished") order.push("the last line is not finished");
	}
	return {
		lines,
		count: lines.length,
		cut,
		kinds: [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
		samples,
		warmups,
		flagged: lines.filter((l) => l.flag !== null),
		checksum,
		clock,
		quick,
		order,
	};
}

// ---------------------------------------------------------------- dumps

/** A dump's index blob: when it was taken, and each section's blob by name. */
export type DumpIndex = { takenAt: string | null; sections: [string, string][] };

/** Reads a dump's index blob (schema ledgermath.dump/1), or throws saying why it is not one. */
export function readDumpIndex(json: unknown): DumpIndex {
	if (!json || typeof json !== "object") throw new Error("the dump's index is not a JSON object");
	const j = json as Record<string, unknown>;
	if (!j.sections || typeof j.sections !== "object" || Array.isArray(j.sections)) throw new Error("the dump's index has no sections");
	const sections = Object.entries(j.sections as Record<string, unknown>).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : []));
	return { takenAt: typeof j.taken_at === "string" ? j.taken_at : null, sections };
}

/** One source of a dump section, as the runner took it (runner/run.py): a file's text, or what a command printed. */
export type DumpEntry =
	| { source: string; kind: "text"; text: string }
	| { source: string; kind: "unread" }
	| { source: string; kind: "command"; exit: number | null; stdout: string; stderr: string }
	| { source: string; kind: "error"; error: string }
	| { source: string; kind: "json"; text: string };

/**
 * A section's sources, in its order: the runner maps each source (a path, or "$ " and a command
 * line) to the file's text, null when it could not be read, or to a command's {exit, stdout,
 * stderr}, or {error} when it could not be run. Anything else is shown as its JSON.
 */
export function readDumpSection(json: unknown): DumpEntry[] {
	if (!json || typeof json !== "object" || Array.isArray(json)) return [{ source: "(the section)", kind: "json", text: JSON.stringify(json, null, 2) }];
	return Object.entries(json as Record<string, unknown>).map(([source, v]): DumpEntry => {
		if (typeof v === "string") return { source, kind: "text", text: v };
		if (v === null) return { source, kind: "unread" };
		if (v && typeof v === "object" && !Array.isArray(v)) {
			const o = v as Record<string, unknown>;
			if (typeof o.stdout === "string" || typeof o.stderr === "string") return { source, kind: "command", exit: typeof o.exit === "number" ? o.exit : null, stdout: typeof o.stdout === "string" ? o.stdout : "", stderr: typeof o.stderr === "string" ? o.stderr : "" };
			if (typeof o.error === "string" && Object.keys(o).length === 1) return { source, kind: "error", error: o.error };
		}
		return { source, kind: "json", text: JSON.stringify(v, null, 2) };
	});
}

/** Whether a section's entries mention NEEDLE (lower case) in a source or a text. */
export function sectionMentions(entries: readonly DumpEntry[], needle: string): boolean {
	return entries.some((e) => {
		if (e.source.toLowerCase().includes(needle)) return true;
		if (e.kind === "text" || e.kind === "json") return e.text.toLowerCase().includes(needle);
		if (e.kind === "command") return e.stdout.toLowerCase().includes(needle) || e.stderr.toLowerCase().includes(needle);
		if (e.kind === "error") return e.error.toLowerCase().includes(needle);
		return false;
	});
}
