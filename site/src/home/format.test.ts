import { describe, expect, test } from "bun:test";
import { ago, passRate, roundCounts } from "./format";

describe("passRate", () => {
	test("a round with no failed Run passes 100%", () => {
		expect(passRate(187, 0)).toBe("100%");
		expect(passRate(1, 0)).toBe("100%");
	});
	test("one decimal, rounded down, so any failure is under 100%", () => {
		expect(passRate(370, 7)).toBe("98.1%");
		expect(passRate(187, 3)).toBe("98.3%");
		expect(passRate(10_000, 1)).toBe("99.9%");
		expect(passRate(4, 1)).toBe("75.0%");
		expect(passRate(3, 3)).toBe("0.0%");
	});
	test("a round of no Runs has no rate", () => {
		expect(passRate(0, 0)).toBeNull();
	});
});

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
	test("machines, Runs and the pass rate; the title gives the counts exactly", () => {
		expect(roundCounts({ boots: 5, runs: 187, failedRuns: 3 })).toEqual({ text: "5 machines · 187 Runs · 98.3% pass", title: "184 of 187 Runs passed; 3 failed" });
		expect(roundCounts({ boots: 12, runs: 1_234, failedRuns: 0 })).toEqual({ text: "12 machines · 1,234 Runs · 100% pass", title: "1,234 of 1,234 Runs passed; 0 failed" });
	});
	test("a round of no Runs says no rate", () => {
		expect(roundCounts({ boots: 2, runs: 0, failedRuns: 0 }).text).toBe("2 machines · 0 Runs");
	});
	test("one machine and one Run are said in the singular", () => {
		expect(roundCounts({ boots: 1, runs: 1, failedRuns: 0 })).toEqual({ text: "1 machine · 1 Run · 100% pass", title: "1 of 1 Run passed; 0 failed" });
		expect(roundCounts({ boots: 1, runs: 1, failedRuns: 1 })).toEqual({ text: "1 machine · 1 Run · 0.0% pass", title: "0 of 1 Run passed; 1 failed" });
		expect(roundCounts({ boots: 1, runs: 2, failedRuns: 1 })).toEqual({ text: "1 machine · 2 Runs · 50.0% pass", title: "1 of 2 Runs passed; 1 failed" });
	});
});
