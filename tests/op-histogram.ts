/**
 * The one shape of an `op_histogram` event, which every C benchmark emits
 * through benchmarks/harness/c/lm_hist.c (disk, S3, network, EC2 alike), so
 * that a Method reads them all the same way. tests/disk-latency.test.ts,
 * tests/s3-benchmarks.test.ts and tests/net-and-ec2-benchmarks.test.ts hold
 * each of their streams' histograms to it.
 */

import { expect } from "bun:test";

import { binLower, binOf, binWidth, SUB_BINS } from "../methods/requests/v1/numbers";

/** Every key an op_histogram has, in the order lm_hist.c writes them; `interval` is optional. */
export const OP_HISTOGRAM_KEYS = ["event", "t", "metric", "unit", "interval", "sub_bins", "count", "min_ns", "max_ns", "sum_ns", "overflow", "overflow_from_ns", "bins"] as const;

/** Times from 2^48 ns up are counted in `overflow` (LM_HIST_MAX_LOG2 in lm_hist.h). */
export const OVERFLOW_FROM_NS = 2 ** 48;

export interface OpHistogram {
	event: "op_histogram";
	t: number;
	metric: string;
	unit: "ns";
	interval?: string;
	sub_bins: number;
	count: number;
	min_ns: number;
	max_ns: number;
	sum_ns: number;
	overflow: number;
	overflow_from_ns: number;
	bins: Array<[number, number, number]>;
}

/**
 * Holds an event to the shape: exactly these keys, in this order; the bins of
 * methods/requests v1 (binOf, binLower, binWidth), each [lower, upper
 * exclusive, count], non-empty and rising; count = the bins' counts +
 * overflow; an empty histogram has min_ns = max_ns = 0 and no bins.
 */
export function checkOpHistogram(event: Record<string, unknown>): OpHistogram {
	const keys = Object.keys(event);
	expect(keys).toEqual(OP_HISTOGRAM_KEYS.filter((key) => key !== "interval" || "interval" in event));
	const h = event as unknown as OpHistogram;
	expect(h.event).toBe("op_histogram");
	expect(typeof h.metric).toBe("string");
	expect(h.metric).toMatch(/^[a-z][a-z0-9_]*$/);
	expect(h.unit).toBe("ns");
	if (h.interval !== undefined) expect(typeof h.interval).toBe("string");
	expect(h.sub_bins).toBe(SUB_BINS);
	expect(h.overflow_from_ns).toBe(OVERFLOW_FROM_NS);
	for (const key of ["t", "count", "min_ns", "max_ns", "sum_ns", "overflow"] as const) {
		expect(Number.isInteger(h[key]) && h[key] >= 0).toBe(true);
	}
	expect(Array.isArray(h.bins)).toBe(true);
	let total = h.overflow;
	let previous = -1;
	for (const bin of h.bins) {
		expect(bin.length).toBe(3);
		const [lower, upper, n] = bin;
		const index = binOf(lower);
		expect(binLower(index)).toBe(lower);
		expect(upper).toBe(lower + binWidth(index));
		expect(upper).toBeLessThanOrEqual(OVERFLOW_FROM_NS);
		expect(index).toBeGreaterThan(previous);
		expect(Number.isInteger(n) && n > 0).toBe(true);
		previous = index;
		total += n;
	}
	expect(total).toBe(h.count);
	if (h.count === 0) {
		expect([h.min_ns, h.max_ns, h.sum_ns, h.bins.length]).toEqual([0, 0, 0, 0]);
	} else {
		expect(h.min_ns).toBeLessThanOrEqual(h.max_ns);
		if (h.overflow === 0) {
			expect(binOf(h.min_ns)).toBe(binOf((h.bins[0] as [number, number, number])[0]));
			expect(binOf(h.max_ns)).toBe(binOf((h.bins[h.bins.length - 1] as [number, number, number])[0]));
		}
	}
	return h;
}
