import { describe, expect, test } from "bun:test";
import { ago, basisCostSaid, basisCostText, roundCounts } from "./format";

describe("ago", () => {
	const now = Date.parse("2026-12-03T12:00:00Z");
	const at = (iso: string) => ago(Date.parse(iso), now);
	test("under a minute, or in the future, is just now", () => {
		expect(at("2026-12-03T11:59:01Z")).toBe("just now");
		expect(at("2026-12-03T12:05:00Z")).toBe("just now");
	});
	test("minutes up to an hour", () => {
		expect(at("2026-12-03T11:59:00Z")).toBe("a minute ago");
		expect(at("2026-12-03T11:50:00Z")).toBe("10 minutes ago");
		expect(at("2026-12-03T11:00:01Z")).toBe("59 minutes ago");
	});
	test("hours up to a day", () => {
		expect(at("2026-12-03T11:00:00Z")).toBe("an hour ago");
		expect(at("2026-12-03T07:59:00Z")).toBe("4 hours ago");
		expect(at("2026-12-02T12:00:01Z")).toBe("23 hours ago");
	});
	test("days past a day, then months and years", () => {
		expect(at("2026-12-02T12:00:00Z")).toBe("a day ago");
		expect(at("2026-11-30T10:00:00Z")).toBe("3 days ago");
		expect(at("2026-10-20T12:00:00Z")).toBe("44 days ago");
		expect(at("2026-09-03T12:00:00Z")).toBe("3 months ago");
		expect(at("2025-12-03T12:00:00Z")).toBe("a year ago");
	});
	test("a date that is not one says nothing, never NaN", () => {
		expect(at("2026-13-03T12:00:00Z")).toBe("");
		expect(ago(Date.parse("2026-12-03T11:00:00Z"), Number.NaN)).toBe("");
		expect(ago(Number.POSITIVE_INFINITY, now)).toBe("");
	});
});

describe("roundCounts", () => {
	test("machines and Runs; the title gives passed and failed counts exactly", () => {
		expect(roundCounts({ boots: 5, runs: 187, failedRuns: 3 })).toEqual({ text: "5 machines · 187 Runs", title: "184 of 187 Runs passed; 3 failed" });
		expect(roundCounts({ boots: 12, runs: 1_234, failedRuns: 0 })).toEqual({ text: "12 machines · 1,234 Runs", title: "1,234 of 1,234 Runs passed; 0 failed" });
	});
	test("a round of no Runs says 0 Runs", () => {
		expect(roundCounts({ boots: 2, runs: 0, failedRuns: 0 })).toEqual({ text: "2 machines · 0 Runs", title: "0 of 0 Runs passed; 0 failed" });
	});
	test("one machine and one Run are said in the singular", () => {
		expect(roundCounts({ boots: 1, runs: 1, failedRuns: 0 })).toEqual({ text: "1 machine · 1 Run", title: "1 of 1 Run passed; 0 failed" });
		expect(roundCounts({ boots: 1, runs: 1, failedRuns: 1 })).toEqual({ text: "1 machine · 1 Run", title: "0 of 1 Run passed; 1 failed" });
		expect(roundCounts({ boots: 1, runs: 2, failedRuns: 1 })).toEqual({ text: "1 machine · 2 Runs", title: "1 of 2 Runs passed; 1 failed" });
	});
});

describe("basisCostSaid: what a drawer's Groups strip and Cost panel show in sight", () => {
	test("a single-threaded CPU Series' whole-box cost (a Group's, a window of mixed topologies) says whole box in sight, not only in its title", () => {
		const c = basisCostSaid("compute_usd_per_1m_ops", 0.00000751, "box", true);
		expect(c.note).toBe("whole box");
		expect(basisCostText(c)).toBe("$0.00000751 /1M ops whole box");
		expect(c.title).toStartWith("$0.00000751 whole box: ");
	});
	test("a per-core cost says ·core in its unit, and no note", () => {
		const c = basisCostSaid("compute_usd_per_1m_ops", 0.00000188, "core", true);
		expect(c.note).toBeNull();
		expect(basisCostText(c)).toBe("$0.00000188 /1M ops·core");
	});
	test("any other Series' cost (I/O, S3, multi-threaded) as it always was, with no note", () => {
		const c = basisCostSaid("usd_per_10k_iops", 1.435, "box", false);
		expect(c.note).toBeNull();
		expect(basisCostText(c)).not.toContain("whole box");
	});
});
