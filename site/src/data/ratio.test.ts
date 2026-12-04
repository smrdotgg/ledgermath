import { describe, expect, test } from "bun:test";
import { tail as timetableTail } from "../home/format";
import { tail } from "./ratio";

describe("P99 ÷ P50", () => {
	test("of two finite percentiles above zero, to one decimal and every digit", () => {
		expect(tail(2, 5)).toEqual({ ratio: 2.5, text: "×2.5" });
		expect(tail(1, 1)).toEqual({ ratio: 1, text: "×1.0" });
	});
	test("none for a missing, zero, negative or not finite percentile", () => {
		for (const [p50, p99] of [
			[null, 5],
			[2, undefined],
			[0, 5],
			[2, 0],
			[-1, 5],
			[Number.NaN, 5],
			[2, Number.POSITIVE_INFINITY],
		] as const)
			expect(tail(p50, p99)).toBeNull();
	});
	test("none when two finite percentiles overflow their quotient, or underflow it to zero", () => {
		expect(Number.MAX_VALUE / Number.MIN_VALUE).toBe(Number.POSITIVE_INFINITY);
		expect(tail(Number.MIN_VALUE, Number.MAX_VALUE)).toBeNull();
		expect(Number.MIN_VALUE / Number.MAX_VALUE).toBe(0);
		expect(tail(Number.MAX_VALUE, Number.MIN_VALUE)).toBeNull();
	});
	test("one helper: the timetable's badge is this one", () => {
		expect(timetableTail).toBe(tail);
	});
});
