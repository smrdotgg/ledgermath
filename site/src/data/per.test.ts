// What a P50 is per where a Series' params change it (./per.ts), and the per-TB line beneath a
// throughput row's machine-time cost (../home/format.ts perTbSaid).
import { describe, expect, test } from "bun:test";
import { perTbSaid } from "../home/format";
import { perOfParams } from "./per";

describe("perOfParams", () => {
	test("a memory pass, a sort and a hash say their size", () => {
		expect(perOfParams("memory_read", { size_bytes: 17179869184 })).toBe("16 GiB pass");
		expect(perOfParams("memory_read", { size_bytes: 8589934592 })).toBe("8 GiB pass");
		expect(perOfParams("memory_write", { size_bytes: 1073741824 })).toBe("1 GiB pass");
		expect(perOfParams("memory_read_random", {})).toBe("pass");
		expect(perOfParams("sort", { size_bytes: 1048576 })).toBe("1 MiB sort");
		expect(perOfParams("sort", { size_bytes: 67108864 })).toBe("64 MiB sort");
		expect(perOfParams("sort", { size_bytes: 536870912 })).toBe("512 MiB sort");
		expect(perOfParams("sort", {})).toBe("sort");
		expect(perOfParams("hash", { size_bytes: 64 })).toBe("64 B hash");
		expect(perOfParams("hash", { size_bytes: 104857600 })).toBe("100 MiB hash");
		expect(perOfParams("hash", {})).toBe("hash");
	});

	test("a timed net_throughput sample is timed per byte, never per sample", () => {
		expect(perOfParams("net_throughput", { duration_ms: 5000, streams: 4 })).toBe("byte");
		expect(perOfParams("net_throughput", { duration_ms: 360000 })).toBe("byte");
		expect(perOfParams("net_throughput", { bytes_per_sample: 268435456 })).toBe("256 MiB sample");
		expect(perOfParams("net_throughput", { duration_ms: 0 })).toBe("sample");
	});

	test("a benchmark whose repetition its params do not change has none", () => {
		expect(perOfParams("syscall", { call: "getpid" })).toBeNull();
		expect(perOfParams("mutex", { threads: 1 })).toBeNull();
	});
});

describe("perTbSaid", () => {
	// c8gn.24xlarge, 16 MiB GETs: $0.252/TB of machine time on S3 Standard, $0.165/TB on S3 Express, whose $0.00056/GiB fee ($0.522/TB) makes it $0.687/TB.
	test("S3 Standard says EC2 time alone; S3 Express adds its fee, in the same unit", () => {
		const standard = perTbSaid("s3_throughput", "s3_fixtures", "usd_per_gb_s", 0.252 * 3.6, null)!;
		expect(`${standard.short} ${standard.unit}`).toBe("$0.252 /TB EC2");
		expect(standard.title).toContain("S3 request charges are not included");
		const express = perTbSaid("s3_throughput", "s3_express", "usd_per_gb_s", 0.165 * 3.6, 0.00056)!;
		expect(`${express.short} ${express.unit}`).toBe("$0.687 /TB with Express fee");
		expect(express.title).toContain("S3 Express One Zone retrieval charge");
		expect(express.title).toContain("10^12 ÷ 2^30");
		expect(perTbSaid("s3_put_throughput", "s3_express", "usd_per_gb_s", 0.594, 0.00056)!.title).toContain("upload charge");
	});

	test("an S3 Express row with no priced fee never reads as EC2 alone", () => {
		const t = perTbSaid("s3_throughput", "s3_express", "usd_per_gb_s", 0.594, null)!;
		expect(t.unit).toBe("/TB EC2 + Express fee");
		expect(t.title).toContain("comes on top");
	});

	test("network throughput adds a cross-AZ charge and says a same-AZ one is $0", () => {
		const cross = perTbSaid("net_throughput", "net_peer_cross_az", "usd_per_gb_s", 0.36, 0.02)!;
		expect(`${cross.short} ${cross.unit}`).toBe("$18.7 /TB with transfer fee");
		const same = perTbSaid("net_throughput", "net_peer_same_az", "usd_per_gb_s", 0.36, 0)!;
		expect(`${same.short} ${same.unit}`).toBe("$0.1 /TB EC2");
		expect(same.title).toContain("data transfer charge is $0");
	});

	test("any other benchmark or cost key has no line", () => {
		expect(perTbSaid("memory_read", null, "usd_per_gb_s", 0.5, null)).toBeNull();
		expect(perTbSaid("net_throughput", "net_peer_cross_az", "transfer_usd_per_gb", 0.02, 0.02)).toBeNull();
		expect(perTbSaid("s3_throughput", "s3_express", "usd_per_gb_s", null, 0.00056)).toBeNull();
	});
});
