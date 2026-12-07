/**
 * Method probes, version 1: a stream's ec2_probe events, read and held to
 * their contract, and the summaries of Spot prices and launch latencies.
 * Pure: no clock, no I/O.
 *
 * Each counted sample of an ec2_launch_probe Run (in spot_price or
 * launch_ready mode, or any later benchmark that writes ec2_probe events)
 * emits one ec2_probe event:
 *
 *     {"event":"ec2_probe","t":…,"sample":1,"mode":"spot_price",
 *      "target_instance_type":"c8g.2xlarge","target_zone":"us-east-2c",
 *      "api_latency_ns":…,"spot_price_usd":"0.131500",
 *      "offering_available":true,"launch_to_running_ns":null,
 *      "capacity_error":false,"status":"ok"}
 *
 * Nothing here is keyed on a benchmark's name: a stream holds probes when it
 * holds an ec2_probe event carrying a string status, whoever wrote it.
 */

import type { RunEvent } from "../../run";
import { percentile } from "../../runs/v1/numbers";

export const EC2_PROBE = "ec2_probe";

/** Strict non-negative decimal string: digits, with an optional fractional part. */
const DECIMAL = /^[0-9]+(?:\.[0-9]+)?$/;

/** Statuses an ec2_probe event may carry; ended_before_running and interrupted count under error. */
const VALID_STATUSES: ReadonlySet<string> = new Set(["ok", "capacity_error", "timeout", "error", "ended_before_running", "interrupted"]);

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Counts of counted ec2_probe events, by status and offering availability. */
export interface ProbeCounts {
	total: number;
	ok: number;
	capacity_error: number;
	timeout: number;
	error: number;
	offering_available_true: number;
	offering_available_false: number;
}

export const emptyCounts = (): ProbeCounts => ({
	total: 0,
	ok: 0,
	capacity_error: 0,
	timeout: 0,
	error: 0,
	offering_available_true: 0,
	offering_available_false: 0,
});

export function addCounts(target: ProbeCounts, add: ProbeCounts): void {
	target.total += add.total;
	target.ok += add.ok;
	target.capacity_error += add.capacity_error;
	target.timeout += add.timeout;
	target.error += add.error;
	target.offering_available_true += add.offering_available_true;
	target.offering_available_false += add.offering_available_false;
}

/** Spot price summary for one counted Run; null when the Run observed none. */
export interface RunSpotPrice {
	count: number;
	latest_usd: number;
	min_usd: number;
	p50_usd: number;
	max_usd: number;
}

/** Spot price summary pooled across counted Runs; null when none observed a Spot price. */
export interface PooledSpotPrice {
	runs: number;
	count: number;
	latest_usd: number;
	latest_at: string;
	min_usd: number;
	p50_usd: number;
	max_usd: number;
}

/** Launch-to-running latency summary for one counted Run; null when the Run observed none. */
export interface RunLaunchLatency {
	count: number;
	min_ns: number;
	p50_ns: number;
	p95_ns: number;
	max_ns: number;
}

/** Launch-to-running latency summary pooled across counted Runs; null when none observed one. */
export interface PooledLaunchLatency {
	runs: number;
	count: number;
	min_ns: number;
	p50_ns: number;
	p95_ns: number;
	max_ns: number;
}

/** Whether a stream holds probes: an ec2_probe event carrying a string status. */
export function holdsProbes(events: readonly RunEvent[]): boolean {
	return events.some((event) => event.event === EC2_PROBE && typeof event.status === "string");
}

/** Strict finite decimal parse of spot_price_usd from a string; null when not a valid non-negative decimal. */
export function parseSpotPrice(value: unknown): number | null {
	if (typeof value !== "string" || !DECIMAL.test(value)) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads every counted sample's ec2_probe event from a stream. Warmup samples'
 * ec2_probe events are left out. Reports every contract problem by line.
 */
export function readProbes(events: readonly RunEvent[]): {
	counts: ProbeCounts;
	spot_prices_usd: number[];
	launch_to_running_ns: number[];
	problems: string[];
} {
	const counts = emptyCounts();
	const spotPrices: number[] = [];
	const launchTimes: number[] = [];
	const problems: string[] = [];

	const warmupSamples = new Set<number>();
	const countedSamples = new Set<number>();
	for (const event of events) {
		if (event.event !== "sample_started") continue;
		const sample = (event as Record<string, unknown>).sample;
		if (!isWhole(sample)) continue;
		if (event.warmup === true) warmupSamples.add(sample);
		else if (event.warmup === false) countedSamples.add(sample);
	}

	const seen = new Map<number, number>();
	events.forEach((event, index) => {
		if (event.event !== EC2_PROBE) return;
		const line = index + 1;
		const fields = event as Record<string, unknown>;
		const sample = fields.sample;
		if (!isWhole(sample)) {
			problems.push(`line ${line}: ec2_probe: sample is ${JSON.stringify(sample)}, not a whole number of at least 0`);
			return;
		}
		if (warmupSamples.has(sample)) return;
		if (!countedSamples.has(sample)) {
			problems.push(`line ${line}: ec2_probe: sample ${sample} is not a counted sample of this stream`);
			return;
		}
		const before = seen.get(sample);
		if (before !== undefined) {
			problems.push(`line ${line}: ec2_probe: sample ${sample} was already given on line ${before}; each counted sample has one ec2_probe event`);
			return;
		}
		seen.set(sample, line);

		const status = fields.status;
		if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
			problems.push(`line ${line}: ec2_probe: status is ${JSON.stringify(status)}, not one of ok, capacity_error, timeout, error, ended_before_running or interrupted`);
			return;
		}
		const capacityError = fields.capacity_error;
		if (typeof capacityError !== "boolean") {
			problems.push(`line ${line}: ec2_probe: capacity_error is ${JSON.stringify(capacityError)}, not a boolean`);
			return;
		}
		if (capacityError !== (status === "capacity_error")) {
			problems.push(`line ${line}: ec2_probe: capacity_error is ${String(capacityError)}, which disagrees with status ${JSON.stringify(status)}`);
			return;
		}
		const offering = fields.offering_available;
		if (offering !== null && typeof offering !== "boolean") {
			problems.push(`line ${line}: ec2_probe: offering_available is ${JSON.stringify(offering)}, not a boolean or null`);
			return;
		}
		const rawSpot = fields.spot_price_usd;
		let spot: number | null = null;
		if (rawSpot !== null) {
			spot = parseSpotPrice(rawSpot);
			if (spot === null) {
				problems.push(`line ${line}: ec2_probe: spot_price_usd is ${JSON.stringify(rawSpot)}, not null or a non-negative finite decimal string`);
				return;
			}
		}
		const launch = fields.launch_to_running_ns;
		if (launch !== null && !isWhole(launch)) {
			problems.push(`line ${line}: ec2_probe: launch_to_running_ns is ${JSON.stringify(launch)}, not null or a whole number of nanoseconds of at least 0`);
			return;
		}

		counts.total++;
		if (status === "ok") counts.ok++;
		else if (status === "capacity_error") counts.capacity_error++;
		else if (status === "timeout") counts.timeout++;
		else counts.error++;

		if (offering === true) counts.offering_available_true++;
		else if (offering === false) counts.offering_available_false++;

		if (status === "ok") {
			if (spot !== null) spotPrices.push(spot);
			if (launch !== null) launchTimes.push(launch);
		}
	});

	for (const sample of [...countedSamples].sort((a, b) => a - b)) {
		if (!seen.has(sample)) problems.push(`counted sample ${sample} has no ec2_probe event`);
	}

	return { counts, spot_prices_usd: spotPrices, launch_to_running_ns: launchTimes, problems };
}

/** Summarises one Run's Spot price observations; null when there are none. */
export function summarizeRunSpotPrice(prices: readonly number[]): RunSpotPrice | null {
	if (prices.length === 0) return null;
	const sorted = [...prices].sort((a, b) => a - b);
	return {
		count: prices.length,
		latest_usd: prices[prices.length - 1] as number,
		min_usd: sorted[0] as number,
		p50_usd: percentile(sorted, 50),
		max_usd: sorted[sorted.length - 1] as number,
	};
}

/** Summarises Spot price observations pooled across counted Runs in time order; null when there are none. */
export function summarizePooledSpotPrice(runs: ReadonlyArray<{ started_at: string; prices: readonly number[] }>): PooledSpotPrice | null {
	const withPrices = runs.filter((run) => run.prices.length > 0);
	if (withPrices.length === 0) return null;
	const all: number[] = [];
	for (const run of withPrices) for (const price of run.prices) all.push(price);
	all.sort((a, b) => a - b);
	const newest = withPrices[withPrices.length - 1] as { started_at: string; prices: readonly number[] };
	return {
		runs: withPrices.length,
		count: all.length,
		latest_usd: newest.prices[newest.prices.length - 1] as number,
		latest_at: newest.started_at,
		min_usd: all[0] as number,
		p50_usd: percentile(all, 50),
		max_usd: all[all.length - 1] as number,
	};
}

/** Summarises one Run's launch-to-running latency observations; null when there are none. */
export function summarizeRunLaunchLatency(times: readonly number[]): RunLaunchLatency | null {
	if (times.length === 0) return null;
	const sorted = [...times].sort((a, b) => a - b);
	return {
		count: times.length,
		min_ns: sorted[0] as number,
		p50_ns: percentile(sorted, 50),
		p95_ns: percentile(sorted, 95),
		max_ns: sorted[sorted.length - 1] as number,
	};
}

/** Summarises launch-to-running latency observations pooled across counted Runs; null when there are none. */
export function summarizePooledLaunchLatency(runs: ReadonlyArray<{ times: readonly number[] }>): PooledLaunchLatency | null {
	const withTimes = runs.filter((run) => run.times.length > 0);
	if (withTimes.length === 0) return null;
	const all: number[] = [];
	for (const run of withTimes) for (const ns of run.times) all.push(ns);
	all.sort((a, b) => a - b);
	return {
		runs: withTimes.length,
		count: all.length,
		min_ns: all[0] as number,
		p50_ns: percentile(all, 50),
		p95_ns: percentile(all, 95),
		max_ns: all[all.length - 1] as number,
	};
}
