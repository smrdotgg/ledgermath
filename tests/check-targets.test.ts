import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSchedule } from "../infra/runs/schedule";
import { type AwsFacts, awsArguments, compareWithAws } from "../scripts/check-targets";

// scripts/check-targets.ts compares schedule.json with what AWS answers. AWS
// is not reached here (CI has no access): these are made-up answers.

const SCHEDULE = parseSchedule(JSON.parse(readFileSync(join(import.meta.dir, "..", "schedule.json"), "utf8")));
const TYPES = [
	"c6i.8xlarge",
	"m5.large",
	"c8i.2xlarge",
	"c8a.2xlarge",
	"i4i.2xlarge",
	"c8g.2xlarge",
	"i4g.2xlarge",
	"m6id.2xlarge",
	"c8gn.24xlarge",
	"i8g.4xlarge",
	"i7i.4xlarge",
	"c8i.24xlarge",
	"c8a.24xlarge",
	"c8gn.16xlarge",
	"c8gn.8xlarge",
];
const TRUE: AwsFacts = {
	vcpus: {
		"c6i.8xlarge": 32,
		"m5.large": 2,
		"c8i.2xlarge": 8,
		"c8a.2xlarge": 8,
		"i4i.2xlarge": 8,
		"c8g.2xlarge": 8,
		"i4g.2xlarge": 8,
		"m6id.2xlarge": 8,
		"c8gn.24xlarge": 96,
		"i8g.4xlarge": 16,
		"i7i.4xlarge": 16,
		"c8i.24xlarge": 96,
		"c8a.24xlarge": 96,
		"c8gn.16xlarge": 64,
		"c8gn.8xlarge": 32,
	},
	arches: {
		"c6i.8xlarge": ["x86_64"],
		"m5.large": ["x86_64"],
		"c8i.2xlarge": ["x86_64"],
		"c8a.2xlarge": ["x86_64"],
		"i4i.2xlarge": ["x86_64"],
		"c8g.2xlarge": ["arm64"],
		"i4g.2xlarge": ["arm64"],
		"m6id.2xlarge": ["x86_64"],
		"c8gn.24xlarge": ["arm64"],
		"i8g.4xlarge": ["arm64"],
		"i7i.4xlarge": ["x86_64"],
		"c8i.24xlarge": ["x86_64"],
		"c8a.24xlarge": ["x86_64"],
		"c8gn.16xlarge": ["arm64"],
		"c8gn.8xlarge": ["arm64"],
	},
	offered: TYPES,
	peerOffered: ["c8g.2xlarge", "c8gn.16xlarge"],
	quota: 256,
};

describe("comparing schedule.json with AWS", () => {
	test("finds nothing wrong when AWS agrees, and shows each comparison", () => {
		const { lines, problems } = compareWithAws(SCHEDULE, TRUE);
		expect(problems).toEqual([]);
		expect(lines[0]).toContain("c6i.8xlarge");
		expect(lines[0]).toContain("vcpus 32 = AWS 32");
		expect(lines[0]).toContain("x86_64 in AWS's");
		expect(lines.find((line) => line.startsWith("c8g.2xlarge"))).toContain("offered in us-east-2b for its peer");
		expect(lines.find((line) => line.startsWith("c8gn.16xlarge"))).toContain("offered in us-east-2b for its peer");
		expect(lines.at(-1)).toBe("at most 192 up at once (from THU 04:30 UTC) + reserved 0 = 192 of 256");
	});

	test("reports a target whose vcpus differ from AWS's DefaultVCpus, or which AWS does not know", () => {
		const vcpus = { ...TRUE.vcpus, "m5.large": 4 } as Record<string, number>;
		delete vcpus["i4i.2xlarge"];
		expect(compareWithAws(SCHEDULE, { ...TRUE, vcpus }).problems).toEqual([
			"m5.large: schedule.json says vcpus 2; AWS's DefaultVCpus is 4",
			"i4i.2xlarge: schedule.json says vcpus 8; AWS's DefaultVCpus is not given",
		]);
	});

	test("reports a target whose arch is not one AWS lists for its type, which would boot the wrong image", () => {
		const arches = { ...TRUE.arches, "c8g.2xlarge": ["x86_64"] } as Record<string, string[]>;
		expect(compareWithAws(SCHEDULE, { ...TRUE, arches }).problems).toEqual(['c8g.2xlarge: schedule.json says arch arm64; AWS\'s SupportedArchitectures are ["x86_64"]']);
	});

	test("reports a type not offered in its zone, or not in peer_zone when it has a cross-AZ peer, and a quota that is not the declared limit", () => {
		expect(compareWithAws(SCHEDULE, { ...TRUE, offered: TYPES.filter((type) => type !== "c8a.2xlarge"), peerOffered: [], quota: 32 }).problems).toEqual([
			"c8a.2xlarge: not offered in us-east-2c",
			"c8g.2xlarge: not offered in us-east-2b, where its cross-AZ peer is launched",
			"c8gn.16xlarge: not offered in us-east-2b, where its cross-AZ peer is launched",
			"vcpu_quota.limit is 256; the applied quota L-1216C47A is 32",
		]);
	});

	test("counts what could not be read as a problem, so a partial check never passes", () => {
		expect(compareWithAws(SCHEDULE, { vcpus: undefined, arches: undefined, offered: undefined, peerOffered: undefined, quota: undefined }).problems).toEqual([
			"could not read the instance types' vCPUs",
			"could not read the instance types' architectures",
			"could not read the zone's offerings",
			"could not read the peer zone's offerings",
			"could not read the quota L-1216C47A",
		]);
	});
});

describe("which account it reads", () => {
	test("the account of the stage it is run for, by that account's profile", () => {
		expect(awsArguments("production-runs")).toEqual(["--profile", "tabot-production", "--output", "json"]);
		expect(awsArguments("smr-runs")).toEqual(["--profile", "tabot-dev", "--output", "json"]);
		expect(awsArguments("alice-runs")).toEqual(["--profile", "tabot-dev", "--output", "json"]);
		expect(() => awsArguments("production")).toThrow("is not a -runs stage");
	});

	test("every call names the stage's profile, whatever AWS_PROFILE says; no --stage is a usage error", () => {
		// A stand-in aws that records its arguments and answers as the production account would before its quota is raised.
		const directory = mkdtempSync(join(tmpdir(), "check-targets-"));
		try {
			const calls = join(directory, "calls");
			writeFileSync(
				join(directory, "aws"),
				[
					"#!/bin/sh",
					`echo "$*" >> '${calls}'`,
					'case "$*" in',
					`  *describe-instance-types*) echo '${JSON.stringify(TYPES.map((type) => [type, TRUE.vcpus?.[type], TRUE.arches?.[type]]))}' ;;`,
					`  *describe-instance-type-offerings*) echo '${JSON.stringify(TYPES)}' ;;`,
					"  *get-service-quota*) echo 5.0 ;;",
					"esac",
					"",
				].join("\n"),
			);
			chmodSync(join(directory, "aws"), 0o755);
			const script = join(import.meta.dir, "..", "scripts", "check-targets.ts");
			const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, AWS_PROFILE: "tabot-dev" };
			const done = spawnSync("bun", [script, "--stage", "production-runs"], { encoding: "utf8", env, timeout: 30_000 });
			expect(done.status).toBe(1);
			expect(done.stdout).toContain("in the account of production-runs (profile tabot-production)");
			expect(done.stderr).toContain("MISMATCH: vcpu_quota.limit is 256; the applied quota L-1216C47A is 5");
			const lines = readFileSync(calls, "utf8").trim().split("\n");
			// The types, their offerings in the targets' zone and in peer_zone, and the quota.
			expect(lines.length).toBe(4);
			expect(lines[2]).toContain("Name=location,Values=us-east-2b Name=instance-type,Values=c8g.2xlarge,c8gn.16xlarge");
			for (const line of lines) expect(line).toEndWith("--profile tabot-production --output json");

			const usage = spawnSync("bun", [script], { encoding: "utf8", env, timeout: 30_000 });
			expect(usage.status).toBe(2);
			expect(usage.stderr).toContain("--stage STAGE");
			expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(4);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}, 60_000);
});
