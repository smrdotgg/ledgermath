/**
 * Method requests, version 2: the reduced record of one stream
 * (methods/records.ts). Version 1's record, for the streams whose requests
 * end in http_op_ended or http_op_failed, with what those requests add:
 * each counted complete response by its status (2xx and not, a 412 among
 * them), the bytes the succeeded requests sent, and how many distinct
 * targets they went to. Nothing proportional to the number of requests is
 * kept beyond the histograms' bins. Pooled figures are made from these
 * records alone.
 */

import { reducerKey, type StreamReducer } from "../../records";
import { readStream } from "../../run";
import { atOrAbove, binLower, binOf, binWidth, exactStats, PERCENTILES, type Stats, supports, type Tally, tallyOf } from "../v1/numbers";
import { summarizeStream } from "../../runs/v1/facts";
import { type Failure, holdsHttpOps, PHASES, type Phase, REQUEST_FACTS, type RequestFact, readRequests, type Succeeded } from "./requests";

/** requests-v2-<digest of this module's code and what it imports> (methods/records.ts). */
export const REQUESTS_V2_RECORD_KEY = reducerKey("requests", 2, import.meta.path);

export interface FailureCount extends Failure {
	count: number;
}

export interface StatusCount {
	status: number;
	count: number;
}

export interface RunPhase {
	stats: Stats;
	tally: Tally;
}

/** One value of a request fact in a Run; null phases mean every succeeded request of the Run had it. */
export interface ByValue {
	value: string;
	requests: number;
	phases: Partial<Record<Phase, Tally>> | null;
}

export interface RequestsV2Record {
	/** Whether the stream's samples are this version's requests (requests.ts, holdsHttpOps). */
	holds_requests: boolean;
	problems: string[];
	counted: number | null;
	succeeded: number;
	failed: number;
	phases: Partial<Record<Phase, RunPhase>>;
	by: Partial<Record<RequestFact, ByValue[]>>;
	failures: FailureCount[];
	/** Each counted complete response by its status, in status order. */
	statuses: StatusCount[];
	/** The sum of http_op_ended.bytes_sent over the succeeded counted requests that give it; null when none does. */
	bytes_sent: number | null;
	/** Distinct request_sent.target among the succeeded counted requests that give one. */
	targets: number;
	warmup_failure: Failure | null;
	setups_failed: FailureCount[];
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function countFailures(failures: readonly Failure[]): FailureCount[] {
	const counts = new Map<string, FailureCount>();
	for (const { phase, kind } of failures) {
		const key = `${phase}\u0000${kind}`;
		const found = counts.get(key);
		if (found === undefined) counts.set(key, { phase, kind, count: 1 });
		else found.count++;
	}
	return [...counts.values()].sort((a, b) => compare(a.phase, b.phase) || compare(a.kind, b.kind));
}

/** The record of one stdout blob. */
export function reduceRequestsV2(stdout: Uint8Array): RequestsV2Record {
	const stream = readStream(stdout);
	const summary = summarizeStream(stream);
	const record: RequestsV2Record = {
		holds_requests: holdsHttpOps(stream.events),
		problems: [...summary.problems],
		counted: summary.counted,
		succeeded: 0,
		failed: 0,
		phases: {},
		by: {},
		failures: [],
		statuses: [],
		bytes_sent: null,
		targets: 0,
		warmup_failure: null,
		setups_failed: [],
	};
	const unsafe = stream.events.findIndex((event) => typeof event.t === "number" && !Number.isSafeInteger(event.t));
	if (unsafe >= 0) {
		record.problems.push(
			`line ${unsafe + 1}: t is ${String((stream.events[unsafe] as { t: number }).t)} ns, past 2^53 − 1 (about 104 days on the clock), which a JavaScript number does not hold exactly: no time is computed from this stream`,
		);
	}
	if (!record.holds_requests || record.problems.length > 0) return record;
	const read = readRequests(stream.events);
	if (read.problems.length > 0) {
		for (const problem of read.problems) record.problems.push(problem);
		return record;
	}
	// Every counted request that succeeded must have the same phases: each phase's tally holds one time of each.
	const phaseSets = new Map<string, number>();
	for (const request of read.succeeded) {
		const set = PHASES.filter((phase) => request.phases[phase] !== undefined).join(", ");
		phaseSets.set(set, (phaseSets.get(set) ?? 0) + 1);
	}
	if (phaseSets.size > 1) {
		record.problems.push(
			`its counted requests that succeeded do not all have the same phases (${[...phaseSets].map(([set, n]) => `${n} with ${set}`).join("; ")}): ` +
				"one over a new connection has dns, connect and tls, one over a reused connection does not, one whose response gives its body's bytes has body, " +
				"and a Run's figures are of requests that all have the same phases",
		);
		return record;
	}
	let bytesSent: number | null = null;
	for (const request of read.succeeded) if (request.bytesSent !== null) bytesSent = (bytesSent ?? 0) + request.bytesSent;
	if (bytesSent !== null && !Number.isSafeInteger(bytesSent)) {
		record.problems.push(`its succeeded requests sent ${bytesSent} bytes in all, more than a JavaScript number holds exactly`);
		return record;
	}
	record.succeeded = read.succeeded.length;
	record.failed = read.failed.length;
	record.failures = countFailures(read.failed);
	record.statuses = [...read.statuses].sort(([a], [b]) => a - b).map(([status, count]) => ({ status, count }));
	record.bytes_sent = bytesSent;
	record.targets = new Set(read.succeeded.flatMap((request) => (request.target === null ? [] : [request.target]))).size;
	record.warmup_failure = read.warmupFailure;
	record.setups_failed = countFailures(read.setupsFailed);
	const tallies = (requests: readonly Succeeded[]): Partial<Record<Phase, Tally>> => {
		const out: Partial<Record<Phase, Tally>> = {};
		for (const phase of PHASES) {
			const values = requests.flatMap((request) => (request.phases[phase] === undefined ? [] : [request.phases[phase] as number]));
			if (values.length > 0) out[phase] = tallyOf(values);
		}
		return out;
	};
	for (const phase of PHASES) {
		const values = read.succeeded.flatMap((request) => (request.phases[phase] === undefined ? [] : [request.phases[phase] as number]));
		if (values.length > 0) record.phases[phase] = { stats: exactStats(values), tally: tallyOf(values) };
	}
	if (read.succeeded.length > 0) {
		for (const fact of REQUEST_FACTS) {
			const byValue = new Map<string, Succeeded[]>();
			for (const request of read.succeeded) {
				const list = byValue.get(request.facts[fact]) ?? [];
				list.push(request);
				byValue.set(request.facts[fact], list);
			}
			record.by[fact] = [...byValue]
				.sort(([a], [b]) => compare(a, b))
				.map(([value, requests]) => ({ value, requests: requests.length, phases: byValue.size === 1 ? null : tallies(requests) }));
		}
	}
	return record;
}

// ---------------------------------------------------------------- the kept form

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isTally = (value: unknown): value is Tally =>
	isObject(value) &&
	isNumber(value.count) &&
	isNumber(value.min) &&
	isNumber(value.max) &&
	Array.isArray(value.bins) &&
	value.bins.every((bin) => Array.isArray(bin) && bin.length === 2 && isNumber(bin[0]) && isNumber(bin[1]));
const isStats = (value: unknown): value is Stats =>
	isObject(value) && isNumber(value.count) && isNumber(value.min) && isNumber(value.max) && isObject(value.at_or_above);
const isFailure = (value: unknown): value is Failure => isObject(value) && typeof value.phase === "string" && typeof value.kind === "string";
const isFailureCount = (value: unknown): value is FailureCount => isObject(value) && isFailure(value) && isNumber(value.count);
const isStatusCount = (value: unknown): value is StatusCount => isObject(value) && isNumber(value.status) && isNumber(value.count);
const phasesOf = <T>(value: unknown, item: (v: unknown) => v is T): value is Partial<Record<Phase, T>> =>
	isObject(value) && Object.entries(value).every(([phase, v]) => (PHASES as readonly string[]).includes(phase) && item(v));

/** Whether a tally holds together: whole positive counts in strictly rising bins that sum to its count, its least time in its first bin and its greatest in its last. */
function tallyHolds(tally: Tally): boolean {
	const { count, min, max, bins } = tally;
	if (!Number.isInteger(count) || count < 1 || !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || min > max || bins.length === 0) return false;
	let total = 0;
	for (const [i, [bin, n]] of bins.entries()) {
		if (!Number.isInteger(bin) || bin < 0 || !Number.isInteger(n) || n < 1) return false;
		if (i > 0 && bin <= (bins[i - 1] as [number, number])[0]) return false;
		total += n;
	}
	return total === count && binOf(min) === (bins[0] as [number, number])[0] && binOf(max) === (bins[bins.length - 1] as [number, number])[0];
}

/**
 * Whether a Run's statistics of one phase agree with its tally: the same
 * count, least and greatest; every percentile the support rule asks for there
 * with its at_or_above, and none it does not; least ≤ each percentile ≤
 * greatest, in order; and each percentile between the bins of the two ranked
 * times it lies between.
 */
function statsHold(stats: Stats, tally: Tally): boolean {
	if (stats.count !== tally.count || stats.min !== tally.min || stats.max !== tally.max) return false;
	const ends: number[] = [];
	let total = 0;
	for (const [, n] of tally.bins) ends.push((total += n));
	const binAt = (rank: number): number => (tally.bins[ends.findIndex((end) => end > rank)] as [number, number])[0];
	let previous = stats.min;
	for (const { name, perMille } of PERCENTILES) {
		const value = stats[name];
		const tail = stats.at_or_above[name];
		if (!supports(stats.count, perMille)) {
			if (value !== null || tail !== undefined) return false;
			continue;
		}
		if (typeof value !== "number" || !Number.isFinite(value) || tail !== atOrAbove(stats.count, perMille)) return false;
		if (value < previous || value > stats.max) return false;
		const scaled = (stats.count - 1) * perMille;
		const low = Math.floor(scaled / 1000);
		const high = scaled % 1000 === 0 ? low : low + 1;
		const from = binLower(binAt(low));
		const to = binLower(binAt(high)) + binWidth(binAt(high));
		if (value < from || value > to) return false;
		previous = value;
	}
	const known = new Set<string>(PERCENTILES.map(({ name }) => name));
	return Object.keys(stats.at_or_above).every((name) => known.has(name));
}

/** Whether a record that has the form also holds together, as only a record made by reduceRequestsV2 can. */
function holds(record: RequestsV2Record): boolean {
	const { counted, succeeded, failed, phases, by, failures, statuses, setups_failed } = record;
	if (!Number.isInteger(succeeded) || !Number.isInteger(failed) || succeeded < 0 || failed < 0) return false;
	if (counted !== null && (!Number.isInteger(counted) || counted < 0)) return false;
	if (![...failures, ...setups_failed].every((f) => Number.isInteger(f.count) && f.count >= 1)) return false;
	if (failures.reduce((sum, f) => sum + f.count, 0) !== failed) return false;
	if (!Number.isInteger(record.targets) || record.targets < 0 || record.targets > succeeded) return false;
	if (record.bytes_sent !== null && (!Number.isSafeInteger(record.bytes_sent) || record.bytes_sent < 0)) return false;
	const entries = Object.entries(phases) as Array<[Phase, RunPhase]>;
	if (record.problems.length > 0 || !record.holds_requests) {
		return (
			succeeded === 0 &&
			failed === 0 &&
			entries.length === 0 &&
			Object.keys(by).length === 0 &&
			statuses.length === 0 &&
			record.bytes_sent === null &&
			record.targets === 0 &&
			setups_failed.length === 0 &&
			record.warmup_failure === null
		);
	}
	if (counted !== succeeded + failed) return false;
	// Each status once, in order, three digits; the 2xx ones are the succeeded requests, each other one a failure in phase response.
	let ok = 0;
	for (const [i, { status, count }] of statuses.entries()) {
		if (!Number.isInteger(status) || status < 100 || status > 999 || !Number.isInteger(count) || count < 1) return false;
		if (i > 0 && status <= (statuses[i - 1] as StatusCount).status) return false;
		if (status >= 200 && status <= 299) ok += count;
		else if (failures.find((f) => f.phase === "response" && f.kind === `status_${status}`)?.count !== count) return false;
	}
	if (ok !== succeeded) return false;
	for (const f of failures) if (f.phase === "response" && !statuses.some(({ status }) => f.kind === `status_${status}` && (status < 200 || status > 299))) return false;
	if (succeeded === 0 && (record.bytes_sent !== null || record.targets !== 0)) return false;
	if (succeeded === 0 ? entries.length !== 0 : phases.total === undefined) return false;
	for (const [, phase] of entries) {
		if (phase.tally.count !== succeeded || !tallyHolds(phase.tally) || !statsHold(phase.stats, phase.tally)) return false;
	}
	if (succeeded === 0) return Object.keys(by).length === 0;
	for (const fact of REQUEST_FACTS) {
		const values = by[fact];
		if (values === undefined || values.length === 0) return false;
		if (values.reduce((sum, v) => sum + v.requests, 0) !== succeeded) return false;
		for (const [i, item] of values.entries()) {
			if (!Number.isInteger(item.requests) || item.requests < 1) return false;
			if (i > 0 && !(item.value > (values[i - 1] as ByValue).value)) return false;
			if ((item.phases === null) !== (values.length === 1)) return false;
			if (item.phases === null) continue;
			const own = Object.keys(item.phases).sort();
			if (own.join() !== entries.map(([phase]) => phase).sort().join()) return false;
			for (const tally of Object.values(item.phases) as Tally[]) if (tally.count !== item.requests || !tallyHolds(tally)) return false;
		}
	}
	return Object.keys(by).length === REQUEST_FACTS.length;
}

function fromJson(value: unknown): RequestsV2Record | null {
	if (!isObject(value)) return null;
	const v = value;
	if (typeof v.holds_requests !== "boolean") return null;
	if (!Array.isArray(v.problems) || !v.problems.every((problem) => typeof problem === "string")) return null;
	if (v.counted !== null && !isNumber(v.counted)) return null;
	if (!isNumber(v.succeeded) || !isNumber(v.failed)) return null;
	if (!phasesOf(v.phases, (p): p is RunPhase => isObject(p) && isStats(p.stats) && isTally(p.tally))) return null;
	if (!isObject(v.by)) return null;
	for (const [fact, values] of Object.entries(v.by)) {
		if (!(REQUEST_FACTS as readonly string[]).includes(fact) || !Array.isArray(values)) return null;
		for (const item of values) {
			if (!isObject(item) || typeof item.value !== "string" || !isNumber(item.requests)) return null;
			if (item.phases !== null && !phasesOf(item.phases, isTally)) return null;
		}
	}
	if (!Array.isArray(v.failures) || !v.failures.every(isFailureCount)) return null;
	if (!Array.isArray(v.statuses) || !v.statuses.every(isStatusCount)) return null;
	if (v.bytes_sent !== null && !isNumber(v.bytes_sent)) return null;
	if (!isNumber(v.targets)) return null;
	if (v.warmup_failure !== null && !isFailure(v.warmup_failure)) return null;
	if (!Array.isArray(v.setups_failed) || !v.setups_failed.every(isFailureCount)) return null;
	const record = value as unknown as RequestsV2Record;
	return holds(record) ? record : null;
}

export const REQUESTS_V2_RECORD: StreamReducer<RequestsV2Record> = {
	key: REQUESTS_V2_RECORD_KEY,
	reduce: reduceRequestsV2,
	toJson: (record) => record,
	fromJson,
};
