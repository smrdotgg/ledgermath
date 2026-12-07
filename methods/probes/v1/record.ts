/**
 * Method probes, version 1: the reduced record of one stream
 * (methods/records.ts). Everything the Method takes from a stream: whether the
 * stream holds ec2_probe events, the problems that keep its Run out of every
 * figure, its number of counted samples, the counts of its counted ec2_probe
 * events, the Spot prices read on ok events, and the launch-to-running
 * latencies recorded on ok events. Pooled figures are made from these records
 * alone.
 */

import { reducerKey, type StreamReducer } from "../../records";
import { readStream } from "../../run";
import { summarizeStream } from "../../runs/v1/facts";
import { emptyCounts, holdsProbes, type ProbeCounts, readProbes } from "./probes";

/** probes-v1-<digest of this module's code and what it imports> (methods/records.ts). */
export const PROBES_RECORD_KEY = reducerKey("probes", 1, import.meta.path);

export interface ProbesRecord {
	/** Whether the stream holds an ec2_probe event carrying a string status (probes.ts, holdsProbes). */
	holds_probes: boolean;
	/** Why the Run is in no figure, as far as its stream alone says; empty when nothing does. */
	problems: string[];
	/** Counted samples in the stream; null when it had no event to count. */
	counted: number | null;
	/** Counts of its counted ec2_probe events; all zeros when the stream has a problem or holds no probes. */
	counts: ProbeCounts;
	/** Spot prices in USD from counted ok ec2_probe events, in stream order; empty when none or when the stream has a problem. */
	spot_prices_usd: number[];
	/** Launch-to-running times in nanoseconds from counted ok ec2_probe events, in stream order; empty when none or when the stream has a problem. */
	launch_to_running_ns: number[];
}

/** The record of one stdout blob. */
export function reduceProbes(stdout: Uint8Array): ProbesRecord {
	const stream = readStream(stdout);
	const summary = summarizeStream(stream);
	const record: ProbesRecord = {
		holds_probes: holdsProbes(stream.events),
		problems: [...summary.problems],
		counted: summary.counted,
		counts: emptyCounts(),
		spot_prices_usd: [],
		launch_to_running_ns: [],
	};
	// A t past 2^53 − 1 has been rounded by the parser already.
	const unsafe = stream.events.findIndex((event) => typeof event.t === "number" && !Number.isSafeInteger(event.t));
	if (unsafe >= 0) {
		record.problems.push(
			`line ${unsafe + 1}: t is ${String((stream.events[unsafe] as { t: number }).t)} ns, past 2^53 − 1 (about 104 days on the clock), which a JavaScript number does not hold exactly: no probe is read from this stream`,
		);
	}
	if (!record.holds_probes || record.problems.length > 0) return record;
	if (summary.counted === null || summary.counted < 1) {
		record.problems.push("its stream has no counted sample");
		return record;
	}
	const read = readProbes(stream.events);
	if (read.problems.length > 0) {
		for (const problem of read.problems) record.problems.push(problem);
		return record;
	}
	record.counts = read.counts;
	record.spot_prices_usd = read.spot_prices_usd;
	record.launch_to_running_ns = read.launch_to_running_ns;
	return record;
}

// ---------------------------------------------------------------- the kept form

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isNonNegativeFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

const COUNT_KEYS = ["total", "ok", "capacity_error", "timeout", "error", "offering_available_true", "offering_available_false"] as const;

function isCounts(value: unknown): value is ProbeCounts {
	if (!isObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.length !== COUNT_KEYS.length) return false;
	return COUNT_KEYS.every((key) => Object.hasOwn(value, key) && isWhole(value[key]));
}

/** Whether a record that has the form also holds together, as only a record made by reduceProbes can. */
function holds(record: ProbesRecord): boolean {
	const { counted, counts, spot_prices_usd: spotPrices, launch_to_running_ns: launchTimes } = record;
	if (counted !== null && !isWhole(counted)) return false;
	if (record.problems.length === 0 && (counted === null || counted < 1)) return false;
	if (record.problems.length > 0 || !record.holds_probes) {
		return COUNT_KEYS.every((key) => counts[key] === 0) && spotPrices.length === 0 && launchTimes.length === 0;
	}
	if (counted === null || counted < 1) return false;
	if (counts.total !== counted) return false;
	if (counts.ok + counts.capacity_error + counts.timeout + counts.error !== counts.total) return false;
	if (counts.offering_available_true + counts.offering_available_false > counts.total) return false;
	if (spotPrices.length > counts.total || launchTimes.length > counts.ok) return false;
	return true;
}

function fromJson(value: unknown): ProbesRecord | null {
	if (!isObject(value)) return null;
	const v = value;
	if (typeof v.holds_probes !== "boolean") return null;
	if (!Array.isArray(v.problems) || !v.problems.every((problem) => typeof problem === "string")) return null;
	if (v.counted !== null && !isWhole(v.counted)) return null;
	if (!isCounts(v.counts)) return null;
	if (!Array.isArray(v.spot_prices_usd) || !v.spot_prices_usd.every(isNonNegativeFinite)) return null;
	if (!Array.isArray(v.launch_to_running_ns) || !v.launch_to_running_ns.every(isWhole)) return null;
	const record: ProbesRecord = {
		holds_probes: v.holds_probes,
		problems: v.problems as string[],
		counted: v.counted as number | null,
		counts: v.counts,
		spot_prices_usd: v.spot_prices_usd as number[],
		launch_to_running_ns: v.launch_to_running_ns as number[],
	};
	return holds(record) ? record : null;
}

export const PROBES_RECORD: StreamReducer<ProbesRecord> = {
	key: PROBES_RECORD_KEY,
	reduce: reduceProbes,
	toJson: (record) => record,
	fromJson,
};
