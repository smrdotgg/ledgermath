/**
 * Method requests, version 2: Runs whose requests end in http_op_ended or
 * http_op_failed in, latency distributions out.
 *
 *     const gathered = await gather(files, fetchBlob, { records });   // the only I/O
 *     const derivations = derive(files, gathered);                     // pure
 *     writeFileSync(out, serialize(derivations));
 *
 * Which Runs: a Series (LedgerMath's own, methods/series.ts) is this
 * version's when any of its Runs' streams holds an http_op_ended or
 * http_op_failed carrying `request` (requests.ts): http_head, http_put, and
 * any later benchmark that ends its requests so. It does not claim a Series
 * whose requests end in response_ended or request_failed (http_get's):
 * version 1 goes on deriving those, beside this one, and no Series is in
 * both, so no Series' figures are written twice. No list of benchmark names
 * is kept.
 *
 * Per request: each phase from the event timestamps (requests.ts), the body
 * only where the response gives its body's bytes (a HEAD response has
 * none). Per Run: each phase's count, least, greatest and supported
 * percentiles over its succeeded counted requests, exactly; each counted
 * complete response by status, 2xx and not (a conditional write's 412
 * among them); the bytes its succeeded requests sent; how many distinct
 * targets they went to. Pooled, across the counted Runs of the Series and of
 * each group (runs v1's split facts): the same statistics read from the sum
 * of the Runs' tallies, within 0.78%, each phase's histogram, breakdowns by
 * what each request recorded, failures by phase and kind, statuses summed.
 *
 * Its arithmetic is version 1's (requests/v1/numbers.ts), unchanged: the
 * same bins, the same support rule, the same percentiles.
 *
 * Same Run files and blobs in, same bytes out, records kept or not.
 */

import { eachAtMost, type RecordStore, type ReduceCounts, reduceStreams, type StreamReducer } from "../../records";
import { canonicalJson, compareText, type FetchBlob, parseDumpIndex, type Run, type RunExit, type RunFile } from "../../run";
import { type CitedRun, compareSeries, readRuns, type SeriesIdentity, seriesIdentity, seriesKey, seriesKeyText, type UnreadableRun } from "../../series";
import { type BlobMap, type Facts, failureText, LEFT_OUT, type LeftOut, SPLIT_FACTS, type SplitFact, splitFacts } from "../../runs/v1/facts";
import { groupLetter } from "../../runs/v1/index";
import { countProblem } from "../../runs/v1/stream";
import { leastCount, type PercentileName, PERCENTILES, SUB_BINS, type Stats, TALLY_PRECISION, type Tally, TallySum, tallyStats } from "../v1/numbers";
import { type FailureCount, REQUESTS_V2_RECORD, type RequestsV2Record, type StatusCount } from "./record";
import { ENDED, FAILED, type Failure, PHASE_WORDS, PHASES, type Phase, REQUEST_FACT_WORDS, REQUEST_FACTS, type RequestFact } from "./requests";

export type { FailureCount, Stats, StatusCount };

export interface MethodName {
	name: "requests";
	version: 2;
}

export const METHOD: MethodName = { name: "requests", version: 2 };

const pct = (perMille: number): string => `${perMille / 10}th`;

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		`The Series, as LedgerMath defines it (not this Method), any of whose Runs' streams holds a request that ends in an ${ENDED} ` +
		`or ${FAILED} event carrying an integer \`request\`; every Run of such a Series is then shown, counted or not. A Series ` +
		"whose requests end in response_ended or request_failed is Method requests version 1's, which goes on deriving it: " +
		"this version does not replace version 1, and no Series is derived by both.",
	request:
		"One counted sample of the stream (warmup false): the events from its sample_started to its sample_ended. Its " +
		"phases are differences of event timestamps, in nanoseconds of the Run's clock (see phases). A request over a " +
		`reused connection has no dns, connect or tls; a request whose ${ENDED} gives no bytes (the response body's ` +
		"length; a HEAD response has no body) has no body phase.",
	succeeded: `A counted request whose response is complete and whose status (${ENDED}.status) is 2xx. Only succeeded requests are in a time.`,
	failed:
		`A counted request that holds an ${FAILED} (counted by its phase and error) or whose status is not 2xx (phase ` +
		"response, kind status_<code>: a conditional write refused with 412 Precondition Failed is phase response, kind " +
		"status_412), or one of whose lines the binary withheld (phase record, its kind from the first withheld line of the " +
		"request, in stream order, that is not a certificate's: line_withheld_<event> when that line names the event it " +
		"replaced as a word of a-z, 0-9 and _ starting with a letter, and line_withheld when it does not). A withheld " +
		"certificate line is aside, like a certificate event. Counted per Run and pooled; never in a time. The warmup " +
		"request's failure and failed reused-connection setups (connection_failed, outside any sample) are counted apart.",
	statuses:
		"Each counted request whose response is complete, by its status, 2xx and not, with how many: per Run and summed " +
		"across a pool. The 2xx ones are the succeeded requests; each other one is a failure in phase response.",
	bytes_sent: `The sum of ${ENDED}.bytes_sent over the succeeded counted requests that give it, per Run and summed across a pool; null when none does.`,
	targets:
		"How many distinct targets (request_sent.target) the succeeded counted requests of a Run went to: one when every " +
		"request names one key, as many as the requests when each writes a key of its own. Not a breakdown: the pooled " +
		"figures are never broken down by target.",
	per_run:
		"For each phase of a counted Run: the count of its succeeded requests, the least and greatest time, and each " +
		"percentile the count supports, exactly, by linear interpolation between closest ranks (R type 7): with n times " +
		"sorted and h = (n − 1) × q / 1000 for the q-th per mille, x[⌊h⌋] + (h − ⌊h⌋) × (x[⌊h⌋+1] − x[⌊h⌋]).",
	support:
		"The q-th per-mille percentile of n requests is reported only when n × (1000 − q) ≥ 1000: at least one request is " +
		`expected above it. So the ${PERCENTILES.map(({ perMille }) => `${pct(perMille)} needs ${leastCount(perMille)}`).join(", ")} ` +
		"requests. Beside each percentile reported, at_or_above is how many requests are ranked at or above it: n − ⌈h⌉ " +
		"(ties counted by rank).",
	histogram:
		`Each phase's times are tallied in fixed bins, the same for every Run and the same as version 1's, so tallies add: below ${2 * SUB_BINS} ns every ` +
		`nanosecond is a bin of its own; from ${2 * SUB_BINS} ns each doubling [2^e, 2^(e+1)) is cut into ${SUB_BINS} bins of ` +
		`width 2^(e−6): bin = ${SUB_BINS} × (e − 5) + ⌊ns / 2^(e−6)⌋ − ${SUB_BINS}, with e = ⌊log2 ns⌋. A bin is at most 1/${SUB_BINS} ` +
		"as wide as the least time in it.",
	pooled:
		"Across the counted Runs of a Series, and of each group: the Runs' tallies summed. The count, least and greatest " +
		"time are exact; each percentile is read from the sum by the same rule as per Run, with each ranked time taken as " +
		"the middle of its bin (the time itself in a bin of width 1), held between the least and greatest, so it is within " +
		`${(TALLY_PRECISION * 100).toFixed(2)}% of the exact percentile of the same requests.`,
	through:
		"On each Run of a Series, the pooled figures (without histograms) of the counted Runs that started at or before it, " +
		"in the Series' time order; and of its group's, when the Series has more than one group.",
	breakdown:
		"The pooled figures again for the requests that had each value of a fact each request records of its connection " +
		"or of itself (see request_facts), for every fact that took more than one value among the pool's succeeded requests.",
	recorded:
		"What a Series' Runs record beside their requests, for a reader: the box's Region (provider.region), the Service " +
		"each Run names and its inputs that are not secret, as delivered (Run.service), and in each pool every value each " +
		"request fact took. Words, not figures.",
	groups:
		"Method runs v1's groups: within a Series, the Runs whose split facts are all equal, lettered in the order each " +
		"first appears; the same letters runs v1 gives the same Runs.",
	counted:
		"A Run counts when its binary exited 0 or 4 (the Method reads nothing into a 4 that it does not read into a 0, " +
		"but for the last rule here), every stdout line is an event that matches the events schema (which the data API " +
		"serves at v1/schemas/events.schema.json), the stream obeys every order rule Method runs v1's definition counted " +
		"lists, the stream has as many counted samples as the Run asked for (fewer: the Run was cut short), every " +
		`timestamp is a whole number a JavaScript number holds exactly (at most 2^53 − 1), the stream holds an ${ENDED} or ` +
		`${FAILED} carrying an integer request, every sample in it, the warmup's included, reads as one request, the ` +
		"counted requests that succeeded all have the same phases (all over a new connection or all over a reused one, " +
		"and all with a body or all without), the succeeded requests' bytes sent add to a whole number a JavaScript number " +
		"holds exactly, every connection_failed outside a sample has a phase and an error that are words of a-z, 0-9 and _ " +
		"starting with a letter, and an exit 0 has no failed request, no failed warmup request and no failed setup of a " +
		"kept connection. A sample reads as one request when every event in it that names a request names the sample's " +
		"number and, its certificate events and a withheld certificate line aside, either it holds a line_withheld (the " +
		`request then failed in phase record); or it ends with an ${FAILED} at sample_ended's t, whose phase is dns, ` +
		"connect, tls, send, first_byte, headers or body, whose phase and error are such words, before which come the first " +
		"events of a new connection's order or a reused one's (below), up to where that phase got (dns after none or " +
		"name_resolved, connect and tls after connection_opened, send after connection_secured or, over a reused " +
		"connection, after none, first_byte after request_sent, headers after first_byte or response_headers, body after " +
		"response_headers), and whose connection holds; or its events are exactly a new connection's order, " +
		`name_resolved, connection_opened, connection_secured, request_sent, first_byte, response_headers, ${ENDED}, or a ` +
		`reused one's, its last four, its connection holds, every phase is at least 0, ${ENDED} is at or after response_headers (with a body or without one), sample_ended is at ${ENDED}'s t, ` +
		`${ENDED}.bytes, when given, is a whole number of at least 0, and ${ENDED}.status is a three-digit whole number ` +
		"that response_headers.status, when given, equals. Its connection holds when, over a new connection, its " +
		"connection_secured and request_sent name the connection its connection_opened names, and when its request_sent, " +
		"if present, names an integer connection whose latest connection_opened gave a non-empty address, whose latest " +
		"connection_secured gave a non-empty TLS version, cipher and group, and which no connection_closed has closed " +
		"since. Any other Run is failed: shown, with its reasons (the first 10, each cut to its first 500 characters, " +
		"then how many more there are), and in no figure. A counted Run's failed requests are counted; its succeeded " +
		"requests are in the figures.",
};

// ---------------------------------------------------------------- what it writes

export interface PoolSummary {
	runs: number;
	requests: number;
	failed: number;
	phases: Partial<Record<Phase, Stats>>;
	failures: FailureCount[];
	statuses: StatusCount[];
	bytes_sent: number | null;
}

export interface PooledPhase extends Stats {
	/** [bin, count] in bin order, no empty bin. */
	histogram: Array<[number, number]>;
}

export interface BreakdownValue {
	value: string;
	runs: number;
	requests: number;
	phases: Partial<Record<Phase, Stats>>;
}

export interface Breakdown {
	fact: RequestFact;
	values: BreakdownValue[];
}

export interface FactValues {
	fact: RequestFact;
	values: Array<{ value: string; requests: number }>;
}

export interface Pool {
	runs: number;
	requests: number;
	failed: number;
	phases: Partial<Record<Phase, PooledPhase>>;
	failures: FailureCount[];
	statuses: StatusCount[];
	bytes_sent: number | null;
	setups_failed: FailureCount[];
	by: Breakdown[];
	facts: FactValues[];
}

export interface Recorded {
	regions: Array<{ value: string | null; runs: number }>;
	services: Array<{ name: string; inputs: Record<string, string>; runs: number }>;
	without_service: number;
}

export interface Point {
	run: string;
	path: string;
	started_at: string;
	boot: string;
	group: string;
	counted: boolean;
	failure: string | null;
	exit_code: number | null;
	counted_requests: number | null;
	succeeded: number;
	failed: number;
	phases: Partial<Record<Phase, Stats>>;
	failures: FailureCount[];
	statuses: StatusCount[];
	bytes_sent: number | null;
	targets: number;
	setups_failed: FailureCount[];
	warmup_failure: Failure | null;
	through: PoolSummary | null;
	group_through: PoolSummary | null;
}

export interface Group {
	id: string;
	facts: Facts;
	runs: string[];
	pool: Pool;
}

export interface SeriesDerivation {
	method: MethodName;
	series: SeriesIdentity;
	runs: CitedRun[];
	recorded: Recorded;
	points: Point[];
	pool: Pool;
	groups: Group[];
}

export interface DerivationsFile {
	schema: "ledgermath.derivations/1";
	method: MethodName;
	definitions: Record<string, string>;
	phases: Array<{ phase: Phase; name: string; interval: string }>;
	percentiles: Array<{ name: PercentileName; per_mille: number; least_requests: number }>;
	histogram: { bins_per_doubling: number; exact_below_ns: number; precision: number; definition: string };
	request_facts: Array<{ fact: RequestFact; what: string }>;
	split_on: readonly SplitFact[];
	left_out: readonly LeftOut[];
	runs_read: number;
	unreadable: UnreadableRun[];
	derivations: SeriesDerivation[];
}

// ---------------------------------------------------------------- gather

export interface Gathered {
	blobs: BlobMap;
	records: ReadonlyMap<string, RequestsV2Record>;
	counts: ReduceCounts;
}

export interface GatherOptions {
	/** Where each stream's record is kept between runs (methods/records.ts), keyed by REQUESTS_V2_RECORD_KEY. */
	records?: RecordStore | null;
	fetchStream?: FetchBlob;
	concurrency?: number;
}

const READ_SECTIONS: ReadonlySet<string> = new Set(LEFT_OUT.map(({ section }) => section));

function requestSeriesKeys(runs: readonly Run[], records: ReadonlyMap<string, RequestsV2Record>): Set<string> {
	const keys = new Set<string>();
	for (const run of runs) if (records.get(run.stdout)?.holds_requests === true) keys.add(seriesKeyText(seriesKey(run)));
	return keys;
}

/**
 * Reads every Run's stream into its record (or reads the kept record), then
 * fetches, for the Runs of this version's Series only, the before-dump index
 * and the sections whose contents a split fact reads.
 */
export async function gather(files: readonly RunFile[], fetchBlob: FetchBlob, options: GatherOptions = {}): Promise<Gathered> {
	const concurrency = options.concurrency ?? 16;
	const { runs } = readRuns(files);
	const counts: ReduceCounts = { fetched: 0, kept: 0 };
	const [found] = await reduceStreams(
		runs.map(({ run }) => run.stdout),
		[REQUESTS_V2_RECORD as StreamReducer<unknown>],
		options.fetchStream ?? fetchBlob,
		options.records ?? null,
		concurrency,
		counts,
	);
	const records = found as Map<string, RequestsV2Record>;
	const ours = requestSeriesKeys(
		runs.map(({ run }) => run),
		records,
	);
	const mine = runs.filter(({ run }) => ours.has(seriesKeyText(seriesKey(run))));
	const blobs = new Map<string, Uint8Array>();
	const fetchAll = async (hashes: Iterable<string>): Promise<void> => {
		const wanted = [...new Set(hashes)].filter((hash) => !blobs.has(hash)).sort(compareText);
		await eachAtMost(wanted, concurrency, async (hash) => {
			const bytes = await fetchBlob(hash);
			if (bytes === null) throw new Error(`blob ${hash} cannot be fetched`);
			blobs.set(hash, bytes);
		});
	};
	await fetchAll(mine.map(({ run }) => run.environment.before));
	const sections: string[] = [];
	for (const { run } of mine) {
		const index = parseDumpIndex(run.environment.before, blobs.get(run.environment.before) as Uint8Array);
		for (const [name, hash] of Object.entries(index.sections)) if (READ_SECTIONS.has(name)) sections.push(hash);
	}
	await fetchAll(sections);
	return { blobs, records, counts };
}

// ---------------------------------------------------------------- derive

function describeExit(exit: RunExit): string | null {
	if ("code" in exit) return exit.code === 0 || exit.code === 4 ? null : `exit code ${exit.code}`;
	const timeout = exit.timeout_seconds === undefined ? "" : ` (the runner's ${exit.timeout_seconds} s timeout)`;
	return `killed by signal ${exit.signal}${timeout}`;
}

/** Why a Run is in no figure; empty when it counts. */
export function failures(run: Run, record: RequestsV2Record): string[] {
	const reasons: string[] = [];
	const exit = describeExit(run.exit);
	if (exit !== null) reasons.push(exit);
	if (run.exit.runner_signal !== undefined && exit !== null) reasons.push(`the runner was told to stop by signal ${run.exit.runner_signal}`);
	for (const problem of record.problems) reasons.push(problem);
	if (record.problems.length === 0 && !record.holds_requests) reasons.push(`its stream holds no request (no ${ENDED} or ${FAILED} carrying request)`);
	const count = countProblem(record.counted, run.samples);
	if (count.length > 0) reasons.push(record.counted !== null && record.counted < run.samples ? `${count[0]}: the Run was cut short` : (count[0] as string));
	if ("code" in run.exit && run.exit.code === 0) {
		const setups = record.setups_failed.reduce((sum, f) => sum + f.count, 0);
		const contrary = [
			...(record.failed > 0 ? [`${record.failed} counted request${record.failed === 1 ? "" : "s"} failed`] : []),
			...(record.warmup_failure !== null ? [`the warmup request failed (${record.warmup_failure.phase} ${record.warmup_failure.kind})`] : []),
			...(setups > 0 ? [`${setups} setup${setups === 1 ? "" : "s"} of a kept connection failed`] : []),
		];
		if (contrary.length > 0) reasons.push(`exit code 0, which says every request succeeded, but ${contrary.join(", and ")}`);
	}
	return reasons;
}

interface Analysed {
	file: RunFile;
	run: Run;
	record: RequestsV2Record;
	facts: Facts;
	factsText: string;
	reasons: string[];
}

function sumFailures(lists: ReadonlyArray<readonly FailureCount[]>): FailureCount[] {
	const counts = new Map<string, FailureCount>();
	for (const list of lists) {
		for (const { phase, kind, count } of list) {
			const key = `${phase}\u0000${kind}`;
			const found = counts.get(key);
			if (found === undefined) counts.set(key, { phase, kind, count });
			else found.count += count;
		}
	}
	return [...counts.values()].sort((a, b) => compareText(a.phase, b.phase) || compareText(a.kind, b.kind));
}

function sumStatuses(lists: ReadonlyArray<readonly StatusCount[]>): StatusCount[] {
	const counts = new Map<number, number>();
	for (const list of lists) for (const { status, count } of list) counts.set(status, (counts.get(status) ?? 0) + count);
	return [...counts].sort(([a], [b]) => a - b).map(([status, count]) => ({ status, count }));
}

/** The tallies of each phase of the counted Runs given, added as they come. */
class PhaseSums {
	private readonly sums = new Map<Phase, TallySum>();
	runs = 0;
	requests = 0;
	failed = 0;
	bytesSent: number | null = null;
	private readonly failureLists: FailureCount[][] = [];
	private readonly setupLists: FailureCount[][] = [];
	private readonly statusLists: StatusCount[][] = [];

	add(record: RequestsV2Record): void {
		this.runs++;
		this.requests += record.succeeded;
		this.failed += record.failed;
		if (record.bytes_sent !== null) this.bytesSent = (this.bytesSent ?? 0) + record.bytes_sent;
		this.failureLists.push(record.failures);
		this.setupLists.push(record.setups_failed);
		this.statusLists.push(record.statuses);
		for (const phase of PHASES) {
			const tally = record.phases[phase]?.tally;
			if (tally === undefined) continue;
			let sum = this.sums.get(phase);
			if (sum === undefined) {
				sum = new TallySum();
				this.sums.set(phase, sum);
			}
			sum.add(tally);
		}
	}

	tallies(): Partial<Record<Phase, Tally>> {
		const out: Partial<Record<Phase, Tally>> = {};
		for (const phase of PHASES) {
			const tally = this.sums.get(phase)?.tally() ?? null;
			if (tally !== null) out[phase] = tally;
		}
		return out;
	}

	summary(): PoolSummary {
		const phases: Partial<Record<Phase, Stats>> = {};
		for (const [phase, tally] of Object.entries(this.tallies()) as Array<[Phase, Tally]>) phases[phase] = tallyStats(tally);
		return { runs: this.runs, requests: this.requests, failed: this.failed, phases, failures: this.failures(), statuses: this.statuses(), bytes_sent: this.bytesSent };
	}

	failures(): FailureCount[] {
		return sumFailures(this.failureLists);
	}

	statuses(): StatusCount[] {
		return sumStatuses(this.statusLists);
	}

	setupsFailed(): FailureCount[] {
		return sumFailures(this.setupLists);
	}
}

function breakdowns(records: readonly RequestsV2Record[]): Breakdown[] {
	const found: Breakdown[] = [];
	for (const fact of REQUEST_FACTS) {
		const values = new Map<string, { runs: number; requests: number; sums: Map<Phase, TallySum> }>();
		for (const record of records) {
			for (const item of record.by[fact] ?? []) {
				let entry = values.get(item.value);
				if (entry === undefined) {
					entry = { runs: 0, requests: 0, sums: new Map() };
					values.set(item.value, entry);
				}
				entry.runs++;
				entry.requests += item.requests;
				const tallies: Partial<Record<Phase, Tally>> =
					item.phases ?? Object.fromEntries(Object.entries(record.phases).map(([phase, runPhase]) => [phase, runPhase.tally]));
				for (const phase of PHASES) {
					const tally = tallies[phase];
					if (tally === undefined) continue;
					let sum = entry.sums.get(phase);
					if (sum === undefined) {
						sum = new TallySum();
						entry.sums.set(phase, sum);
					}
					sum.add(tally);
				}
			}
		}
		if (values.size < 2) continue;
		found.push({
			fact,
			values: [...values]
				.sort(([a], [b]) => compareText(a, b))
				.map(([value, entry]) => {
					const phases: Partial<Record<Phase, Stats>> = {};
					for (const phase of PHASES) {
						const tally = entry.sums.get(phase)?.tally() ?? null;
						if (tally !== null) phases[phase] = tallyStats(tally);
					}
					return { value, runs: entry.runs, requests: entry.requests, phases };
				}),
		});
	}
	return found;
}

function factValues(records: readonly RequestsV2Record[]): FactValues[] {
	return REQUEST_FACTS.flatMap((fact) => {
		const counts = new Map<string, number>();
		for (const record of records) for (const item of record.by[fact] ?? []) counts.set(item.value, (counts.get(item.value) ?? 0) + item.requests);
		if (counts.size === 0) return [];
		return [{ fact, values: [...counts].sort(([a], [b]) => compareText(a, b)).map(([value, requests]) => ({ value, requests })) }];
	});
}

function recorded(runs: readonly Run[]): Recorded {
	const regions = new Map<string, { value: string | null; runs: number }>();
	const services = new Map<string, { name: string; inputs: Record<string, string>; runs: number }>();
	let withoutService = 0;
	for (const run of runs) {
		const region = run.provider.region ?? null;
		const key = JSON.stringify(region);
		regions.set(key, { value: region, runs: (regions.get(key)?.runs ?? 0) + 1 });
		if (run.service === undefined) {
			withoutService++;
			continue;
		}
		const text = canonicalJson({ name: run.service.name, inputs: run.service.inputs });
		const found = services.get(text);
		if (found === undefined) services.set(text, { name: run.service.name, inputs: run.service.inputs, runs: 1 });
		else found.runs++;
	}
	return {
		regions: [...regions].sort(([a], [b]) => compareText(a, b)).map(([, value]) => value),
		services: [...services].sort(([a], [b]) => compareText(a, b)).map(([, value]) => value),
		without_service: withoutService,
	};
}

function pool(records: readonly RequestsV2Record[]): Pool {
	const sums = new PhaseSums();
	for (const record of records) sums.add(record);
	const phases: Partial<Record<Phase, PooledPhase>> = {};
	for (const [phase, tally] of Object.entries(sums.tallies()) as Array<[Phase, Tally]>) phases[phase] = { ...tallyStats(tally), histogram: tally.bins };
	return {
		runs: sums.runs,
		requests: sums.requests,
		failed: sums.failed,
		phases,
		failures: sums.failures(),
		statuses: sums.statuses(),
		bytes_sent: sums.bytesSent,
		setups_failed: sums.setupsFailed(),
		by: breakdowns(records),
		facts: factValues(records),
	};
}

function deriveSeries(list: Analysed[]): SeriesDerivation {
	list.sort((a, b) => compareText(a.run.started_at, b.run.started_at) || compareText(a.run.id, b.run.id));
	const letters = new Map<string, string>();
	for (const one of list) if (!letters.has(one.factsText)) letters.set(one.factsText, groupLetter(letters.size));
	const split = letters.size > 1;
	const seriesSums = new PhaseSums();
	const groupSums = new Map<string, PhaseSums>();
	const points: Point[] = list.map(({ file, run, record, factsText, reasons }) => {
		const group = letters.get(factsText) as string;
		const counted = reasons.length === 0;
		if (counted) {
			seriesSums.add(record);
			let sums = groupSums.get(group);
			if (sums === undefined) {
				sums = new PhaseSums();
				groupSums.set(group, sums);
			}
			sums.add(record);
		}
		const phases: Partial<Record<Phase, Stats>> = {};
		if (counted) for (const [phase, runPhase] of Object.entries(record.phases) as Array<[Phase, { stats: Stats }]>) phases[phase] = runPhase.stats;
		return {
			run: run.id,
			path: file.path,
			started_at: run.started_at,
			boot: run.boot,
			group,
			counted,
			failure: counted ? null : failureText(reasons),
			exit_code: "code" in run.exit ? run.exit.code : null,
			counted_requests: record.counted,
			succeeded: counted ? record.succeeded : 0,
			failed: counted ? record.failed : 0,
			phases,
			failures: counted ? record.failures : [],
			statuses: counted ? record.statuses : [],
			bytes_sent: counted ? record.bytes_sent : null,
			targets: counted ? record.targets : 0,
			setups_failed: counted ? record.setups_failed : [],
			warmup_failure: counted ? record.warmup_failure : null,
			through: seriesSums.runs === 0 ? null : seriesSums.summary(),
			group_through: !split || (groupSums.get(group)?.runs ?? 0) === 0 ? null : (groupSums.get(group) as PhaseSums).summary(),
		};
	});
	const countedRecords = (members: readonly Analysed[]): RequestsV2Record[] => members.filter((one) => one.reasons.length === 0).map((one) => one.record);
	const groups: Group[] = [...letters].map(([factsText, id]) => {
		const members = list.filter((one) => one.factsText === factsText);
		return { id, facts: (members[0] as Analysed).facts, runs: members.map((one) => one.run.id), pool: pool(countedRecords(members)) };
	});
	return {
		method: METHOD,
		series: seriesIdentity(seriesKey((list[0] as Analysed).run)),
		runs: list.map(({ run, file }) => ({ id: run.id, path: file.path, sha256: file.sha256 })),
		recorded: recorded(list.map(({ run }) => run)),
		points,
		pool: pool(countedRecords(list)),
		groups,
	};
}

/**
 * The Derivations of Method requests v2 for these Run files, reading only
 * what gather() gathered for them. Pure: the same files and records give the
 * same result, whatever order the files come in.
 */
export function derive(files: readonly RunFile[], gathered: Gathered): DerivationsFile {
	const { runs, unreadable } = readRuns(files);
	const recordOf = (run: Run): RequestsV2Record => {
		const record = gathered.records.get(run.stdout);
		if (record === undefined) throw new Error(`stdout ${run.stdout} of run ${run.id} was not gathered`);
		return record;
	};
	const ours = requestSeriesKeys(
		runs.map(({ run }) => run),
		new Map(runs.map(({ run }) => [run.stdout, recordOf(run)])),
	);
	const bySeries = new Map<string, Analysed[]>();
	for (const { file, run } of runs) {
		const keyText = seriesKeyText(seriesKey(run));
		if (!ours.has(keyText)) continue;
		const index = gathered.blobs.get(run.environment.before);
		if (index === undefined) throw new Error(`dump index ${run.environment.before} was not fetched`);
		const facts = splitFacts(run, parseDumpIndex(run.environment.before, index).sections, gathered.blobs);
		const record = recordOf(run);
		const list = bySeries.get(keyText) ?? [];
		list.push({ file, run, record, facts, factsText: JSON.stringify(SPLIT_FACTS.map(({ fact }) => facts[fact] ?? null)), reasons: failures(run, record) });
		bySeries.set(keyText, list);
	}
	return {
		schema: "ledgermath.derivations/1",
		method: METHOD,
		definitions: DEFINITIONS,
		phases: PHASES.map((phase) => ({ phase, ...PHASE_WORDS[phase] })),
		percentiles: PERCENTILES.map(({ name, perMille }) => ({ name, per_mille: perMille, least_requests: leastCount(perMille) })),
		histogram: { bins_per_doubling: SUB_BINS, exact_below_ns: 2 * SUB_BINS, precision: TALLY_PRECISION, definition: DEFINITIONS.histogram as string },
		request_facts: REQUEST_FACTS.map((fact) => ({ fact, what: REQUEST_FACT_WORDS[fact] })),
		split_on: SPLIT_FACTS,
		left_out: LEFT_OUT,
		runs_read: files.length,
		unreadable,
		derivations: [...bySeries.values()].map(deriveSeries).sort((a, b) => compareSeries(a.series, b.series)),
	};
}

// ---------------------------------------------------------------- the file's bytes

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const LONG = 120;
const isPrimitive = (value: unknown): boolean => value === null || (typeof value !== "object" && !(typeof value === "string" && value.length > LONG));
function isFlat(value: unknown, depth = 0): boolean {
	if (typeof value === "string") return value.length <= LONG;
	if (isPrimitive(value)) return true;
	if (depth >= 2) return false;
	if (Array.isArray(value)) return value.every((item) => isPrimitive(item) || (Array.isArray(item) && item.every(isPrimitive)));
	return Object.values(value as Record<string, unknown>).every((item) => isFlat(item, depth + 1));
}

function write(value: JsonValue, indent: string): string {
	if (isFlat(value) || typeof value === "string") return JSON.stringify(value);
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		return `[\n${value.map((item) => `${inner}${write(item, inner)}`).join(",\n")}\n${indent}]`;
	}
	const entries = Object.entries(value as { [key: string]: JsonValue });
	if (entries.length === 0) return "{}";
	return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${write(item, inner)}`).join(",\n")}\n${indent}}`;
}

/** The file's bytes: version 1's layout (JSON, two-space indented, a flat value on one line). */
export function serialize(file: DerivationsFile): string {
	return `${write(JSON.parse(JSON.stringify(file)) as JsonValue, "")}\n`;
}
