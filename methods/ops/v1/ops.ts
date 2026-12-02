/**
 * Method ops, version 1: a stream's op_histogram events, read and held to
 * their contract, and the statistics of a histogram. Pure: no clock, no I/O.
 *
 * An op_histogram is one benchmark's tally of the times of one kind of
 * operation (a read, a write, a round trip, a request), in the bins Method
 * requests v1 defines (numbers.ts there: binOf, binLower, binWidth), as the C
 * harness writes it (benchmarks/harness/c/lm_hist.h) and as any other
 * harness may:
 *
 *     {"event":"op_histogram","t":…,"metric":"read_latency","unit":"ns",
 *      ["interval":"counted_samples",]"sub_bins":64,"count":…,"min_ns":…,
 *      "max_ns":…,"sum_ns":…,"overflow":…,["overflow_from_ns":2^48,]
 *      "bins":[[lower_ns,upper_ns,count],…]}
 *
 * Nothing here is keyed on a benchmark's name: a stream holds operations
 * when it holds an op_histogram carrying a metric, whoever wrote it.
 */

import type { RunEvent } from "../../run";
import { binLower, binOf, binValue, binWidth, PERCENTILES, SUB_BINS, supports, type Tally, TallySum, tallyStats } from "../../requests/v1/numbers";

export const OP_HISTOGRAM = "op_histogram";

/** A metric's name: a word of a-z, 0-9 and _ starting with a letter. */
export const METRIC = /^[a-z][a-z0-9_]*$/;

/**
 * One op_histogram as kept: its metric, what its times cover (interval, or
 * null when it does not say), its count (overflow included), the times past
 * its last bin (overflow, from overflow_from_ns when it names that, else
 * null), the least, greatest and sum of every time exactly, and its bins as
 * [bin, count] pairs in bin order, no empty bin: [bin, count] as Method
 * requests v1 tallies them, never [lower, upper, count] as the event writes
 * them, so that the kept form is half the size and adds like a tally.
 */
export interface OpHistogram {
	metric: string;
	interval: string | null;
	count: number;
	overflow: number;
	overflow_from_ns: number | null;
	min_ns: number;
	max_ns: number;
	sum_ns: number;
	bins: Array<[number, number]>;
}

/** Whether a stream holds operations: an op_histogram event carrying a string metric. */
export function holdsOps(events: readonly RunEvent[]): boolean {
	return events.some((event) => event.event === OP_HISTOGRAM && typeof event.metric === "string");
}

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Why a histogram (in its kept form) does not hold together, or null when it
 * does: whole counts in strictly rising bins below its overflow threshold;
 * the bins' counts and the overflow adding to its count; an empty histogram
 * all zeros; otherwise least ≤ greatest, the least in the first bin when any
 * time is binned, the greatest in the last bin when none overflowed and past
 * the bins when some did, and the sum of the times between count × least and
 * count × greatest.
 */
export function histogramProblem(h: OpHistogram): string | null {
	if (!METRIC.test(h.metric)) return `metric ${JSON.stringify(h.metric)} is not a word of a-z, 0-9 and _ starting with a letter`;
	for (const key of ["count", "overflow", "min_ns", "max_ns", "sum_ns"] as const) {
		if (!isWhole(h[key])) return `${key} is ${JSON.stringify(h[key])}, not a whole number of at least 0 that a JavaScript number holds exactly`;
	}
	if (h.overflow_from_ns !== null && (!isWhole(h.overflow_from_ns) || h.overflow_from_ns < 1)) return `overflow_from_ns is ${JSON.stringify(h.overflow_from_ns)}, not a whole number of at least 1`;
	let binned = 0;
	let previous = -1;
	for (const [bin, n] of h.bins) {
		if (!isWhole(bin) || !isWhole(n) || n < 1) return `bin [${bin}, ${n}] is not a bin and a count of at least 1`;
		if (bin <= previous) return "its bins are not in strictly rising order";
		if (h.overflow_from_ns !== null && binLower(bin) + binWidth(bin) > h.overflow_from_ns) return `a bin reaches past overflow_from_ns (${h.overflow_from_ns} ns)`;
		previous = bin;
		binned += n;
	}
	if (binned + h.overflow !== h.count) return `its bins hold ${binned} times and its overflow ${h.overflow}, which is not its count ${h.count}`;
	if (h.count === 0) return h.min_ns === 0 && h.max_ns === 0 && h.sum_ns === 0 ? null : "an empty histogram whose min_ns, max_ns or sum_ns is not 0";
	if (h.min_ns > h.max_ns) return `min_ns ${h.min_ns} is greater than max_ns ${h.max_ns}`;
	const first = h.bins[0];
	const last = h.bins[h.bins.length - 1];
	if (first !== undefined && binOf(h.min_ns) !== first[0]) return `min_ns ${h.min_ns} is not in its first bin`;
	if (h.overflow === 0 && last !== undefined && binOf(h.max_ns) !== last[0]) return `max_ns ${h.max_ns} is not in its last bin`;
	if (h.overflow > 0) {
		const floor = h.overflow_from_ns ?? (last === undefined ? 0 : binLower(last[0]) + binWidth(last[0]));
		if (h.max_ns < floor) return `max_ns ${h.max_ns} is below the overflow it counts (${h.overflow} from ${floor} ns)`;
		if (first === undefined && h.min_ns < floor) return `min_ns ${h.min_ns} is below the overflow that holds every time (from ${floor} ns)`;
	}
	if (h.sum_ns < h.min_ns * h.count || h.sum_ns > h.max_ns * h.count) return `sum_ns ${h.sum_ns} is not between count × min_ns and count × max_ns`;
	return null;
}

/**
 * Reads one op_histogram event into its kept form, or says why it is not
 * one: a metric that is a word; unit "ns"; sub_bins 64, the bins of Method
 * requests v1; interval absent or a string; count, min_ns, max_ns, sum_ns
 * and overflow whole numbers a JavaScript number holds exactly;
 * overflow_from_ns absent or such a number of at least 1; and bins, each
 * [lower_ns, upper_ns, count] where lower_ns is the least time of a bin,
 * upper_ns that plus the bin's width, and count at least 1; then everything
 * histogramProblem checks. Other members are not read.
 */
export function readOpHistogram(event: RunEvent): OpHistogram | string {
	const { metric, unit, interval, sub_bins: subBins, bins } = event as Record<string, unknown>;
	if (typeof metric !== "string" || !METRIC.test(metric)) return `metric ${JSON.stringify(metric)} is not a word of a-z, 0-9 and _ starting with a letter`;
	if (unit !== "ns") return `unit is ${JSON.stringify(unit)}, not "ns"`;
	if (subBins !== SUB_BINS) return `sub_bins is ${JSON.stringify(subBins)}, not ${SUB_BINS}, the bins this Method reads`;
	if (interval !== undefined && typeof interval !== "string") return `interval is ${JSON.stringify(interval)}, not a string`;
	const whole: Record<string, number> = {};
	for (const key of ["count", "min_ns", "max_ns", "sum_ns", "overflow"]) {
		const value = (event as Record<string, unknown>)[key];
		if (!isWhole(value)) return `${key} is ${JSON.stringify(value)}, not a whole number of at least 0 that a JavaScript number holds exactly`;
		whole[key] = value;
	}
	const from = (event as Record<string, unknown>).overflow_from_ns;
	if (from !== undefined && (!isWhole(from) || from < 1)) return `overflow_from_ns is ${JSON.stringify(from)}, not a whole number of at least 1`;
	if (!Array.isArray(bins)) return "bins is not an array";
	const kept: Array<[number, number]> = [];
	for (const item of bins as unknown[]) {
		if (!Array.isArray(item) || item.length !== 3 || !item.every(isWhole)) return `bin ${JSON.stringify(item)} is not [lower_ns, upper_ns, count] of whole numbers`;
		const [lower, upper, n] = item as [number, number, number];
		const bin = binOf(lower);
		if (binLower(bin) !== lower) return `bin ${JSON.stringify(item)}: ${lower} ns is not the least time of a bin`;
		if (upper !== lower + binWidth(bin)) return `bin ${JSON.stringify(item)}: its upper bound is not ${lower + binWidth(bin)} ns, the end of the bin from ${lower} ns`;
		kept.push([bin, n]);
	}
	const histogram: OpHistogram = {
		metric,
		interval: interval ?? null,
		count: whole.count as number,
		overflow: whole.overflow as number,
		overflow_from_ns: from ?? null,
		min_ns: whole.min_ns as number,
		max_ns: whole.max_ns as number,
		sum_ns: whole.sum_ns as number,
		bins: kept,
	};
	return histogramProblem(histogram) ?? histogram;
}

/**
 * Every op_histogram of a stream, in its kept form, sorted by metric, and
 * every problem with them by line: an event that is not one (readOpHistogram),
 * and a metric that two events of one stream name.
 */
export function readOpHistograms(events: readonly RunEvent[]): { histograms: OpHistogram[]; problems: string[] } {
	const histograms: OpHistogram[] = [];
	const problems: string[] = [];
	const lines = new Map<string, number>();
	events.forEach((event, index) => {
		if (event.event !== OP_HISTOGRAM) return;
		const line = index + 1;
		const read = readOpHistogram(event);
		if (typeof read === "string") {
			problems.push(`line ${line}: op_histogram: ${read}`);
			return;
		}
		const before = lines.get(read.metric);
		if (before !== undefined) {
			problems.push(`line ${line}: op_histogram: metric ${read.metric} was already given on line ${before}; a Run's metrics are one histogram each`);
			return;
		}
		lines.set(read.metric, line);
		histograms.push(read);
	});
	histograms.sort((a, b) => (a.metric < b.metric ? -1 : a.metric > b.metric ? 1 : 0));
	return { histograms, problems };
}

/** The event in which a benchmark says what one sample moved: its throughput_bps, bytes per second over the sample. */
export const THROUGHPUT_SAMPLE = "throughput_sample";

/**
 * When a stream holds a throughput_sample event: each counted sample's
 * (warmup false) throughput_bps, in order, 0 included. A string saying why
 * not when a counted sample holds no throughput_sample, more than one, or one
 * whose throughput_bps is not a finite number of at least 0. Null when the
 * stream holds none. Read from a stream whose samples pair (no problem of
 * its own), so each sample_started has its sample_ended.
 */
export function countedThroughputs(events: readonly RunEvent[]): number[] | string | null {
	if (!events.some((event) => event.event === THROUGHPUT_SAMPLE)) return null;
	const values: number[] = [];
	let open: RunEvent | null = null;
	let found = 0;
	for (const event of events) {
		if (event.event === "sample_started") {
			open = event;
			found = 0;
		} else if (event.event === "sample_ended") {
			if (open?.warmup === false && found !== 1) return `counted sample ${String(open.sample)} holds ${found} throughput_sample events, not one`;
			open = null;
		} else if (event.event === THROUGHPUT_SAMPLE && open?.warmup === false) {
			found++;
			const bps: unknown = event.throughput_bps;
			if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0) return `counted sample ${String(open.sample)}: throughput_bps is ${JSON.stringify(bps)}, not a finite number of at least 0`;
			values.push(bps);
		}
	}
	return values;
}

// ---------------------------------------------------------------- statistics

/** Each percentile as its figure is named: p50_ns, p90_ns, p95_ns, p99_ns, p99_9_ns. */
export const PERCENTILE_FIGURES = PERCENTILES.map(({ name, perMille }) => ({ name: `${name.replace(".", "_")}_ns` as PercentileFigure, perMille, source: name }));
export type PercentileFigure = "p50_ns" | "p90_ns" | "p95_ns" | "p99_ns" | "p99_9_ns";

/**
 * What is reported of one metric's times: their count, overflow included;
 * the overflow; the least, greatest and mean time (null when there is none);
 * and each percentile the count supports, null otherwise, or when it falls
 * among the times past the bins.
 */
export interface MetricSummary {
	count: number;
	overflow: number;
	min_ns: number | null;
	max_ns: number | null;
	mean_ns: number | null;
	p50_ns: number | null;
	p90_ns: number | null;
	p95_ns: number | null;
	p99_ns: number | null;
	p99_9_ns: number | null;
}

/** Times as a histogram holds them, for statistics: a Tally (count, overflow included), and the overflow and sum. */
export interface Histogram {
	count: number;
	overflow: number;
	/** The least time the overflow can hold, when that is known: every bin ends at or below it. */
	overflow_from_ns: number | null;
	min: number;
	max: number;
	sum: number;
	bins: Array<[number, number]>;
}

const empty = (): MetricSummary => ({ count: 0, overflow: 0, min_ns: null, max_ns: null, mean_ns: null, p50_ns: null, p90_ns: null, p95_ns: null, p99_ns: null, p99_9_ns: null });

/**
 * The statistics of a histogram's times. With no overflow, exactly Method
 * requests v1's statistics of a tally (tallyStats): each order statistic
 * read as its bin's value, held between the least and greatest, those two
 * exact, so within 1/128 of the exact percentile. With overflow, the same
 * rule, the overflowed times ranked above every binned one: the greatest of
 * them is max_ns, exactly, and a percentile that needs another of them is
 * null, its time unknown beyond its being past the bins. The mean is the sum
 * over the count.
 */
export function histogramSummary(h: Histogram): MetricSummary {
	if (h.count === 0) return empty();
	const summary: MetricSummary = { ...empty(), count: h.count, overflow: h.overflow, min_ns: h.min, max_ns: h.max, mean_ns: h.sum / h.count };
	if (h.overflow === 0) {
		const stats = tallyStats({ count: h.count, min: h.min, max: h.max, bins: h.bins });
		for (const { name, source } of PERCENTILE_FIGURES) summary[name] = stats[source];
		return summary;
	}
	const binned = h.count - h.overflow;
	const ends: number[] = [];
	let total = 0;
	for (const [, n] of h.bins) ends.push((total += n));
	const orderStatistic = (rank: number): number | null => {
		if (rank === 0) return h.min;
		if (rank === h.count - 1) return h.max;
		if (rank >= binned) return null;
		const index = ends.findIndex((end) => end > rank);
		return Math.min(h.max, Math.max(h.min, binValue((h.bins[index] as [number, number])[0])));
	};
	for (const { name, perMille } of PERCENTILE_FIGURES) {
		if (!supports(h.count, perMille)) continue;
		const scaled = (h.count - 1) * perMille;
		const low = Math.floor(scaled / 1000);
		const rest = scaled - low * 1000;
		const lower = orderStatistic(low);
		if (lower === null) continue;
		if (rest === 0) {
			summary[name] = lower;
			continue;
		}
		const upper = orderStatistic(low + 1);
		if (upper !== null) summary[name] = lower + (rest / 1000) * (upper - lower);
	}
	return summary;
}

/** A Run's histogram as statistics read it. */
export const histogramOf = (h: OpHistogram): Histogram => ({ count: h.count, overflow: h.overflow, overflow_from_ns: h.overflow_from_ns, min: h.min_ns, max: h.max_ns, sum: h.sum_ns, bins: h.bins });

/**
 * The least time a histogram's overflow can hold: its overflow_from_ns, else
 * the end of its last bin (0 with none), and never below its least time.
 */
export function overflowFloor(h: OpHistogram): number {
	const last = h.bins[h.bins.length - 1];
	return Math.max(h.overflow_from_ns ?? (last === undefined ? 0 : binLower(last[0]) + binWidth(last[0])), h.min_ns);
}

/**
 * One metric's histograms added as they come, from the Runs that gave it:
 * the bins summed by Method requests v1's TallySum, the least and greatest
 * exact, the overflow and sums added. A sum's overflow ranks above every
 * binned time, which holds only if no binned time may exceed an overflowed
 * one; so when the Runs' overflows start at different times, the sum is
 * coarsened at the lowest start among the Runs that overflowed
 * (overflowFloor): every time in a bin reaching past it is counted in the
 * overflow, which then starts at that start or at the least time of the
 * first bin so moved, whichever is lower.
 */
export class MetricSum {
	private readonly tallies = new TallySum();
	runs = 0;
	overflow = 0;
	sum = 0;
	/** The lowest overflowFloor of the histograms added that overflowed; Infinity when none did. */
	private floor = Number.POSITIVE_INFINITY;

	add(h: OpHistogram): void {
		this.runs++;
		if (h.count === 0) return;
		// TallySum adds counts, extremes and bins; a count here includes the overflow, which no bin holds.
		this.tallies.add({ count: h.count, min: h.min_ns, max: h.max_ns, bins: h.bins } satisfies Tally);
		this.overflow += h.overflow;
		this.sum += h.sum_ns;
		if (h.overflow > 0) this.floor = Math.min(this.floor, overflowFloor(h));
	}

	histogram(): Histogram | null {
		const tally = this.tallies.tally();
		if (tally === null) return null;
		let overflow = this.overflow;
		let from = Number.isFinite(this.floor) ? this.floor : null;
		const bins: Array<[number, number]> = [];
		for (const [bin, n] of tally.bins) {
			// The bins are in rising order: once one reaches past the floor, every later one does.
			if (from !== null && binLower(bin) + binWidth(bin) > this.floor) {
				overflow += n;
				from = Math.min(from, binLower(bin));
			} else bins.push([bin, n]);
		}
		return { count: tally.count, overflow, overflow_from_ns: from, min: tally.min, max: tally.max, sum: this.sum, bins };
	}

	summary(): MetricSummary {
		const h = this.histogram();
		return h === null ? empty() : histogramSummary(h);
	}
}
