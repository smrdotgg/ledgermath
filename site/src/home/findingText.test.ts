// src/home/findingText.ts: concise structured formatting of findings v2 entries for the drawer strip.
// Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { trimSeries } from "../data/drawers";
import { type FindingSegment, flagClassOf, formatFinding, KIND_WORDS, shortDateSpan } from "./findingText";

const textOf = (segments: readonly FindingSegment[]) => segments.map((s) => s.text).join("");
const strongTexts = (segments: readonly FindingSegment[]) => segments.filter((s) => s.strong).map((s) => s.text);

describe("KIND_WORDS and flagClassOf", () => {
	test("maps all 6 known kinds and falls back cleanly for unknown kinds", () => {
		expect(KIND_WORDS).toEqual({
			cloud_step: "Step",
			transient_spike: "Spike",
			code_or_kernel_shift: "Shift",
			cloud_drift: "Drift",
			multimodal_levels: "Levels",
			best_value: "Best value",
		});
		expect(flagClassOf("multimodal_levels")).toBe("modes");
		expect(flagClassOf("best_value")).toBe("groups");
		expect(flagClassOf("cloud_step")).toBe("step");
		expect(flagClassOf("transient_spike")).toBe("spike");
		expect(flagClassOf("code_or_kernel_shift")).toBe("shift");
		expect(flagClassOf("cloud_drift")).toBe("drift");
		expect(flagClassOf("unknown_kind")).toBe("step");
	});
});

describe("shortDateSpan", () => {
	test("same day with identical timestamps", () => {
		expect(shortDateSpan("2026-12-05T14:30:00Z", "2026-12-05T14:30:00Z")).toEqual({
			text: "Dec 5",
			title: "2026-12-05 14:30:00 UTC",
		});
	});

	test("same day with distinct timestamps keeps full UTC range in title", () => {
		expect(shortDateSpan("2026-12-05T01:00:00.123Z", "2026-12-05T19:45:12Z")).toEqual({
			text: "Dec 5",
			title: "2026-12-05 01:00:00.123 UTC – 2026-12-05 19:45:12 UTC",
		});
	});

	test("same month, different days", () => {
		expect(shortDateSpan("2026-12-05T00:00:00Z", "2026-12-07T12:00:00Z")).toEqual({
			text: "Dec 5–7",
			title: "2026-12-05 00:00:00 UTC – 2026-12-07 12:00:00 UTC",
		});
	});

	test("different month, same year", () => {
		expect(shortDateSpan("2026-11-28T00:00:00Z", "2026-12-05T00:00:00Z")).toEqual({
			text: "Nov 28 – Dec 5",
			title: "2026-11-28 00:00:00 UTC – 2026-12-05 00:00:00 UTC",
		});
	});

	test("different year", () => {
		expect(shortDateSpan("2026-12-28T00:00:00Z", "2027-01-03T00:00:00Z")).toEqual({
			text: "Dec 28, 2026 – Jan 3, 2027",
			title: "2026-12-28 00:00:00 UTC – 2027-01-03 00:00:00 UTC",
		});
	});

	test("invalid or missing dates", () => {
		expect(shortDateSpan("not-a-date", "also-bad")).toEqual({ text: "", title: null });
		expect(shortDateSpan(null, undefined)).toEqual({ text: "", title: null });
		expect(shortDateSpan("2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z")).toEqual({ text: "", title: null });
		expect(shortDateSpan("2026-12-05T00:00:00Z", "invalid")).toEqual({
			text: "Dec 5",
			title: "2026-12-05 00:00:00 UTC",
		});
	});
});

describe("formatFinding", () => {
	test("multimodal_levels with 2 levels", () => {
		const res = formatFinding({
			id: "lvl2",
			kind: "multimodal_levels",
			severity: "high",
			started_at: "2026-12-01T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			group: "A",
			levels: [
				{ median_ns: 212_040, runs: 4 },
				{ median_ns: 242_730, runs: 6 },
			],
		});
		expect(res.id).toBe("lvl2");
		expect(res.label).toBe("Levels");
		expect(res.flagClass).toBe("modes");
		expect(res.dates).toBe("Dec 1–7");
		expect(res.group).toBe("A");
		expect(textOf(res.segments)).toBe("2 alternating levels: 212.0 µs (4 runs) & 242.7 µs (6 runs)");
		expect(strongTexts(res.segments)).toEqual(["212.0 µs", "242.7 µs"]);
		expect(res.segments[1]?.title).toBe("212.04 µs (the data: 212040 ns)");
		expect(res.segments[3]?.title).toBe("242.73 µs (the data: 242730 ns)");
	});

	test("multimodal_levels with 3 levels and singular 1 run", () => {
		const res = formatFinding({
			id: "lvl3",
			kind: "multimodal_levels",
			severity: "high",
			started_at: "2026-12-01T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			group: "A",
			levels: [
				{ median_ns: 100_000, runs: 1 },
				{ median_ns: 200_000, runs: 4 },
				{ median_ns: 300_000, runs: 5 },
			],
		});
		expect(textOf(res.segments)).toBe("3 alternating levels: 100 µs (1 run), 200 µs (4 runs) & 300 µs (5 runs)");
		expect(strongTexts(res.segments)).toEqual(["100 µs", "200 µs", "300 µs"]);
	});

	test("cloud_step slower and faster", () => {
		const slower = formatFinding({
			id: "st1",
			kind: "cloud_step",
			severity: "medium",
			started_at: "2026-12-05T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			group: "A",
			pct_change: 18.432,
			direction: "slower",
			before: { median_ns: 212_040, runs: 5 },
			after: { median_ns: 251_040, runs: 4 },
		});
		expect(slower.label).toBe("Step");
		expect(slower.flagClass).toBe("step");
		expect(textOf(slower.segments)).toBe("+18.4% slower: 212.0 µs → 251.0 µs (no config change)");
		expect(strongTexts(slower.segments)).toEqual(["+18.4% slower", "212.0 µs", "251.0 µs"]);
		expect(slower.segments[0]?.title).toBe("+18.432% slower");
		expect(slower.segments[2]?.title).toBe("212.04 µs (the data: 212040 ns)");
		expect(slower.segments[4]?.title).toBe("251.04 µs (the data: 251040 ns)");

		const faster = formatFinding({
			id: "st2",
			kind: "cloud_step",
			severity: "medium",
			started_at: "2026-12-05T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			pct_change: -12.5,
			direction: "faster",
			before: { median_ns: 250_000, runs: 5 },
			after: { group: "B", median_ns: 218_750, runs: 4 },
		});
		expect(faster.group).toBe("B");
		expect(textOf(faster.segments)).toBe("−12.5% faster: 250 µs → 218.8 µs (no config change)");
		expect(faster.segments[0]?.title).toBeUndefined();
	});

	test("cloud_drift: newest_run vs tail window", () => {
		const newest = formatFinding({
			id: "dr1",
			kind: "cloud_drift",
			severity: "info",
			started_at: "2026-12-07T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			group: "A",
			window: "newest_run",
			pct_change: 21.4,
			direction: "slower",
			baseline: { median_ns: 1_020_000, runs: 10 },
			recent: { median_ns: 1_230_000, runs: 1 },
		});
		expect(newest.label).toBe("Drift");
		expect(newest.flagClass).toBe("drift");
		expect(textOf(newest.segments)).toBe("+21.4% slower on newest run: 1.02 ms → 1.23 ms");
		expect(strongTexts(newest.segments)).toEqual(["+21.4% slower", "1.02 ms", "1.23 ms"]);

		const tail = formatFinding({
			id: "dr2",
			kind: "cloud_drift",
			severity: "medium",
			started_at: "2026-12-04T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			group: "A",
			window: "tail",
			pct_change: 21.4,
			direction: "slower",
			baseline: { median_ns: 1_020_000, runs: 10 },
			recent: { median_ns: 1_230_000, runs: 4 },
		});
		expect(textOf(tail.segments)).toBe("+21.4% slower over last 4 runs: 1.02 ms → 1.23 ms");
	});

	test("transient_spike with singular and plural runs", () => {
		const single = formatFinding({
			id: "sp1",
			kind: "transient_spike",
			severity: "high",
			started_at: "2026-12-03T00:00:00Z",
			ended_at: "2026-12-03T00:00:00Z",
			group: "A",
			pct_change: 41.5,
			direction: "slower",
			spike: { median_ns: 300_000, runs: 1 },
			baseline: { median_ns: 212_000, runs: 10 },
		});
		expect(single.label).toBe("Spike");
		expect(single.flagClass).toBe("spike");
		expect(textOf(single.segments)).toBe("+41.5% burst (1 run, recovered): 300 µs vs 212 µs baseline");
		expect(strongTexts(single.segments)).toEqual(["+41.5% burst", "300 µs"]);
		expect(single.segments[4]?.strong).toBeUndefined();
		expect(single.segments[4]?.title).toBe("212 µs (the data: 212000 ns)");

		const multi = formatFinding({
			id: "sp2",
			kind: "transient_spike",
			severity: "medium",
			started_at: "2026-12-03T00:00:00Z",
			ended_at: "2026-12-05T00:00:00Z",
			group: "A",
			pct_change: -25.0,
			direction: "faster",
			spike: { median_ns: 150_000, runs: 3 },
			baseline: { median_ns: 200_000, runs: 10 },
		});
		expect(textOf(multi.segments)).toBe("−25.0% burst (3 runs, recovered): 150 µs vs 200 µs baseline");
	});

	test("code_or_kernel_shift across all causes and optional group transition", () => {
		const kernel = formatFinding({
			id: "sh1",
			kind: "code_or_kernel_shift",
			severity: "info",
			started_at: "2026-12-02T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			cause: "kernel",
			pct_change: -9.4,
			direction: "faster",
			before: { group: "A", median_ns: 234_000, runs: 5 },
			after: { group: "B", median_ns: 212_000, runs: 6 },
		});
		expect(kernel.label).toBe("Shift");
		expect(kernel.flagClass).toBe("shift");
		expect(kernel.group).toBe("B");
		expect(textOf(kernel.segments)).toBe("−9.4% faster after kernel change (A → B): 234 µs → 212 µs");
		expect(strongTexts(kernel.segments)).toEqual(["−9.4% faster", "234 µs", "212 µs"]);

		const binary = formatFinding({
			id: "sh2",
			kind: "code_or_kernel_shift",
			severity: "medium",
			started_at: "2026-12-02T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			cause: "binary",
			pct_change: 11.2,
			direction: "slower",
			before: { median_ns: 100_000, runs: 5 },
			after: { median_ns: 111_200, runs: 6 },
		});
		expect(binary.group).toBeNull();
		expect(textOf(binary.segments)).toBe("+11.2% slower after binary change: 100 µs → 111.2 µs");

		const both = formatFinding({
			id: "sh3",
			kind: "code_or_kernel_shift",
			severity: "high",
			started_at: "2026-12-02T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			cause: "binary_and_kernel",
			pct_change: -22.1,
			direction: "faster",
			before: { group: "B", median_ns: 200_000, runs: 5 },
			after: { group: "C", median_ns: 155_800, runs: 6 },
		});
		expect(textOf(both.segments)).toBe("−22.1% faster after binary & kernel change (B → C): 200 µs → 155.8 µs");
	});

	test("best_value with rounded and exact figures and metric unit", () => {
		const res = formatFinding({
			id: "bv1",
			kind: "best_value",
			severity: "high",
			started_at: "2026-12-07T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			metric: "compute_usd_per_1m_ops",
			advantage: 2.5142,
			leader: { instance_type: "c8g.2xlarge", value: 0.001234 },
			runner_up: { instance_type: "c8i.2xlarge", value: 0.00309 },
		});
		expect(res.label).toBe("Best value");
		expect(res.flagClass).toBe("groups");
		expect(res.group).toBeNull();
		expect(textOf(res.segments)).toBe("c8g.2xlarge is 2.51× cheaper than c8i.2xlarge ($0.00123 vs $0.00309 /1M ops)");
		expect(strongTexts(res.segments)).toEqual(["c8g.2xlarge", "2.51× cheaper", "$0.00123"]);
		expect(res.segments[2]?.title).toBe("2.5142× cheaper");
		expect(res.segments[4]?.title).toBe("$0.001234");
		expect(res.segments[6]?.title).toBeUndefined();

		const iops = formatFinding({
			id: "bv2",
			kind: "best_value",
			severity: "high",
			started_at: "2026-12-07T00:00:00Z",
			ended_at: "2026-12-07T00:00:00Z",
			metric: "usd_per_10k_iops",
			advantage: 3.74,
			leader: { instance_type: "m6id.2xlarge", value: 1.19 },
			runner_up: { instance_type: "c8gn.24xlarge", value: 4.449 },
		});
		expect(textOf(iops.segments)).toBe("m6id.2xlarge is 3.74× cheaper than c8gn.24xlarge ($1.19 vs $4.45 /10k IOPS·h)");
	});

	test("scales durations using row.perCount", () => {
		const res = formatFinding(
			{
				id: "pc1",
				kind: "cloud_step",
				severity: "medium",
				started_at: "2026-12-05T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				pct_change: 25.0,
				direction: "slower",
				before: { median_ns: 200_000, runs: 5 },
				after: { median_ns: 250_000, runs: 5 },
			},
			{ perCount: { count: 10_000, of: "critical section" } },
		);
		expect(textOf(res.segments)).toBe("+25.0% slower: 20 ns → 25 ns (no config change)");
		expect(res.segments[2]?.title).toBe("20 ns (the data: 200000 ns)");
		expect(res.segments[4]?.title).toBe("25 ns (the data: 250000 ns)");
	});

	test("falls back to summary or kind when kind is unrecognized or structured fields are incomplete", () => {
		const unknown = formatFinding({
			id: "u1",
			kind: "novel_anomaly",
			started_at: "2026-12-05T00:00:00Z",
			ended_at: "2026-12-05T00:00:00Z",
			summary: "Something new happened.",
		});
		expect(unknown.label).toBe("novel_anomaly");
		expect(unknown.flagClass).toBe("step");
		expect(unknown.segments).toEqual([{ text: "Something new happened." }]);

		const incomplete = formatFinding({
			id: "i1",
			kind: "cloud_step",
			started_at: "2026-12-05T00:00:00Z",
			ended_at: "2026-12-05T00:00:00Z",
			group: "A",
			summary: "Fallback step summary.",
		});
		expect(incomplete.label).toBe("Step");
		expect(incomplete.segments).toEqual([{ text: "Fallback step summary." }]);

		const bare = formatFinding({ id: "b1", kind: "cloud_drift" });
		expect(bare.dates).toBe("");
		expect(bare.datesTitle).toBeNull();
		expect(bare.segments).toEqual([{ text: "cloud_drift" }]);
	});

	test("round-trips full findings through trimSeries with identical formatted output", () => {
		const full = {
			id: "rt1",
			kind: "code_or_kernel_shift",
			severity: "medium",
			started_at: "2026-11-28T00:00:00Z",
			ended_at: "2026-12-05T00:00:00Z",
			series_id: "s1",
			benchmark: "hash",
			params: {},
			build: "static",
			service: null,
			target: { provider: "aws", instance_type: "c8i.2xlarge" },
			summary: "Verbose summary dropped by trimSeries",
			cause: "kernel",
			pct_change: -9.4,
			direction: "faster",
			before: { group: "A", runs: 5, median_ns: 234_000, mad_ns: 400 },
			after: { group: "B", runs: 6, median_ns: 212_000, mad_ns: 350 },
		};
		const trimmed = trimSeries({ id: "s1", url: "https://api.ledgermath.com/v1/series/s1.json", derivations: { findings_v2: { findings: [full] } } }).derivations.findings_v2.findings[0];
		expect(trimmed.summary).toBeUndefined();
		expect(formatFinding(trimmed)).toEqual(formatFinding(full));
	});
});
