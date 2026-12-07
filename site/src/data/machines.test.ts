// The machine pages' data (./machines.ts), from the fixture tree: every figure a timetable cell,
// every fact AWS's words, and Spot prices read from Method probes v1 (falling back to a dash when absent).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { siteData } from "./index";
import { archOf, DIRECTORY_FIGURES, isMachineCell, machineChunk, machinesData, primarySpotProbe, spotOf } from "./machines";
import { readTree, type SeriesRow } from "./tree";
import { directoryCell, isFig, priceFig, profileCells, sortValue, spotCell, spotWhy } from "../machines/said";

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const data = siteData(tree);
const { entries, profiles } = machinesData(data);

describe("machinesData", () => {
	test("one entry and one profile per priced machine type, in the site's order (cheapest first)", () => {
		expect(entries.map((e) => e.facts.instanceType)).toEqual(data.machines.map((m) => m.instanceType));
		expect(profiles.map((p) => p.facts.instanceType)).toEqual(data.machines.map((m) => m.instanceType));
	});

	test("the architecture is read off AWS's processor name", () => {
		expect(archOf("AWS Graviton4 Processor")).toBe("arm64");
		expect(archOf("AWS Graviton2 Processor")).toBe("arm64");
		expect(archOf("Intel Xeon 8375C (Ice Lake)")).toBe("x86_64");
		expect(archOf("AMD EPYC 9R45 Processor")).toBe("x86_64");
		expect(archOf("Something else")).toBeNull();
		for (const e of entries) expect(e.facts.arch).toBe("x86_64");
	});

	test("the facts are the price file's words; only a type with an instance store has local disk", () => {
		const i4i = entries.find((e) => e.facts.instanceType === "i4i.2xlarge")!.facts;
		expect(i4i).toMatchObject({ vcpu: "8", memory: "64 GiB", storage: "1 x 1875 NVMe SSD", localDisk: true });
		const m5 = entries.find((e) => e.facts.instanceType === "m5.large")!.facts;
		expect(m5).toMatchObject({ vcpu: "2", memory: "8 GiB", storage: "EBS only", localDisk: false });
		expect(m5.price.usdPerHour).toBe(data.machines.find((m) => m.instanceType === "m5.large")!.price.usdPerHour);
		expect(priceFig(m5).short).toBe(`$${Number(m5.price.usdPerHour)}`);
	});

	test("every profile row is the home timetable's cell for that machine, Series for Series", () => {
		data.machines.forEach((m, index) => {
			const profile = profiles[index]!;
			for (const group of profile.groups) {
				for (const row of group.rows) {
					const cell = data.timetable.find((r) => r.key === row.key)!.cells[index];
					expect(row.cell).toEqual(cell!);
				}
			}
			// A row is shown when its Series ran on the type or the type is one of its usual hosts; the rest are named.
			const shown = profile.groups.flatMap((g) => g.rows.map((r) => r.key));
			const named = profile.groups.flatMap((g) => g.elsewhere);
			expect(shown.length + named.length).toBe(data.timetable.length);
			for (const row of profile.groups.flatMap((g) => g.rows)) if (isMachineCell(row.cell)) expect(tree.seriesList.series.find((s) => s.id === (row.cell as { id: string }).id)!.target.instance_type).toBe(m.instanceType);
		});
	});

	test("the directory's figures: memory's rate, NVMe's and S3's P50, a dash with AWS's words where there is no instance store", () => {
		for (const e of entries) {
			const memory = directoryCell(e, "memory");
			const cell = e.figures.memory.cell;
			if (isMachineCell(cell) && cell.rate !== null) expect(isFig(memory)).toBe(true);
			const nvme = directoryCell(e, "nvme");
			if (!e.facts.localDisk) {
				expect(nvme).toEqual({ why: `${e.facts.instanceType} has no instance store: AWS's price list says "EBS only"` });
				expect(sortValue(e, "nvme")).toBeNull();
			}
		}
		expect(DIRECTORY_FIGURES.map((f) => f.row)).toEqual(["memory-read-all", "nvme-read", "s3-get"]);
	});

	test("a P99 says its multiple of the P50, and marks it wide from 2", () => {
		const rows = profiles.flatMap((p) => p.groups.flatMap((g) => g.rows));
		const withTail = rows.map((r) => profileCells(r).p99).filter(isFig);
		for (const p99 of withTail) if (p99.mult) expect(p99.wide).toBe(Number(p99.mult.slice(1)) >= 2);
	});

	test("the counts of each benchmark's Series on a type are the tree's", () => {
		for (const p of profiles) {
			const total = p.benchmarks.reduce((n, b) => n + b.series, 0);
			expect(total).toBe(tree.seriesList.series.filter((s) => s.target.instance_type === p.facts.instanceType).length);
			expect(p.facts.series).toBe(total);
		}
	});

	test("a chunk's name has no dot", () => {
		expect(machineChunk("c8i.2xlarge")).toBe("machine-c8i-2xlarge");
	});

	test("a multi-Region price file keeps primary-Region On-Demand prices and does not duplicate /machines entries", () => {
		const multi = structuredClone(tree);
		const primaryEc2 = multi.prices.sources.find((s) => s.offer_code === "AmazonEC2")!;
		const primaryC8i = Object.values(primaryEc2.products).find((p) => p.attributes.instanceType === "c8i.2xlarge")!;
		const primaryC8iPrice = data.machines.find((m) => m.instanceType === "c8i.2xlarge")!.price.usdPerHour;

		const remoteSku = "EUW1C8I2XLARGE01";
		const remoteRateCode = `${remoteSku}.JRTCKXETXF.6YS6EN2CT7`;
		const remoteSource = {
			offer_code: "AmazonEC2",
			selections: [{ rule: "ec2-instance-on-demand-linux", skus: [remoteSku] }],
			products: {
				[remoteSku]: {
					sku: remoteSku,
					attributes: {
						...primaryC8i.attributes,
						regionCode: "eu-west-1",
						location: "EU (Ireland)",
					},
				},
			},
			terms: {
				OnDemand: {
					[remoteSku]: {
						[`${remoteSku}.JRTCKXETXF`]: {
							effectiveDate: "2026-11-01T00:00:00Z",
							priceDimensions: {
								[remoteRateCode]: {
									rateCode: remoteRateCode,
									description: "$0.391 per On Demand Linux c8i.2xlarge Instance Hour",
									unit: "Hrs",
									pricePerUnit: { USD: "0.3910000000" },
								},
							},
						},
					},
				},
			},
		};
		multi.prices.measured.remote_regions = [{ region: "eu-west-1", instance_types: ["c8i.2xlarge"] }];
		// Put the remote source BEFORE the primary source to prove primary Region selection never depends on array order.
		multi.prices.sources = [remoteSource, ...multi.prices.sources];

		const multiData = siteData(multi);
		const multiMachines = machinesData(multiData);
		expect(multiMachines.entries.map((e) => e.facts.instanceType)).toEqual(entries.map((e) => e.facts.instanceType));
		expect(multiMachines.profiles.map((p) => p.facts.instanceType)).toEqual(profiles.map((p) => p.facts.instanceType));
		expect(multiData.machines.find((m) => m.instanceType === "c8i.2xlarge")!.price.usdPerHour).toBe(primaryC8iPrice);
		expect(multiMachines.entries.find((e) => e.facts.instanceType === "c8i.2xlarge")!.facts.price.usdPerHour).toBe(primaryC8iPrice);
	});
});

describe("the Spot price", () => {
	const probe = (
		type: string,
		zone: string,
		spotPrice?: { runs: number; count: number; latest_usd: number; latest_at: string; min_usd: number; p50_usd: number; max_usd: number } | null,
		id = `probe-${type}`,
	): SeriesRow =>
		({
			id,
			url: `https://api.ledgermath.com/v1/series/${id}.json`,
			benchmark: "ec2_launch_probe",
			params: { mode: "spot_price", target_instance_type: type, target_zone: zone },
			build: "static",
			target: { provider: "aws", instance_type: "m5.large", availability_zone_id: "use2-az3" },
			service: "ec2_api",
			derivations: {
				ops_v1: { counted_runs: 3, pool: { metrics: { ec2_probe_latency: { p50_ns: 64225280, count: 15 } } } },
				...(spotPrice === undefined
					? {}
					: {
							probes_v1: {
								method: { name: "probes", version: 1 },
								counted_runs: 3,
								failed_runs: 0,
								groups: 1,
								pool: { runs: 3, counts: { total: 15, ok: 15, capacity_error: 0, timeout: 0, error: 0, offering_available_true: 15, offering_available_false: 0 }, spot_price: spotPrice, launch_latency: null },
							},
						}),
			},
		}) as unknown as SeriesRow;

	test("falls back to a dash when no counted probes v1 Spot price exists yet", () => {
		const spot = spotOf("c8g.2xlarge", [probe("c8g.2xlarge", "us-east-2c"), probe("c8i.2xlarge", "us-east-2c")]);
		expect(spot.probes).toEqual([{ id: "probe-c8g.2xlarge", url: "https://api.ledgermath.com/v1/series/probe-c8g.2xlarge.json", zone: "us-east-2c", from: "m5.large", p50: 64225280, calls: 15, counted: 3, spotPrice: null }]);
		expect(primarySpotProbe(spot)).toBeNull();
		expect(spotWhy("c8g.2xlarge", spot)).toBe("ec2_launch_probe reads the Spot price of c8g.2xlarge in us-east-2c, and no counted probes v1 Spot price observation is published yet");
		expect(spotCell("c8g.2xlarge", spot)).toEqual({ why: spotWhy("c8g.2xlarge", spot) });
		expect(spotWhy("m5.large", spotOf("m5.large", []))).toBe("no ec2_launch_probe Series reads the Spot price of m5.large");
		expect(spotCell("c8g.2xlarge", spotOf("c8g.2xlarge", [probe("c8g.2xlarge", "us-east-2c", null)]))).toEqual({
			why: "ec2_launch_probe reads the Spot price of c8g.2xlarge in us-east-2c, and no counted probes v1 Spot price observation is published yet",
		});
	});

	test("surfaces real Spot prices from probes v1 formatted like On-Demand, picking the newest probe when multiple exist", () => {
		const older = probe(
			"c8g.2xlarge",
			"us-east-2a",
			{ runs: 2, count: 10, latest_usd: 0.145, latest_at: "2026-12-01T10:00:00.000000000Z", min_usd: 0.14, p50_usd: 0.1425, max_usd: 0.145 },
			"probe-a",
		);
		const newer = probe(
			"c8g.2xlarge",
			"us-east-2c",
			{ runs: 4, count: 20, latest_usd: 0.1315, latest_at: "2026-12-02T10:00:00.000000000Z", min_usd: 0.128, p50_usd: 0.13, max_usd: 0.135 },
			"probe-c",
		);
		const spot = spotOf("c8g.2xlarge", [older, newer]);
		expect(primarySpotProbe(spot)?.id).toBe("probe-c");
		// A newer remote-Region quote never replaces the page's Region alongside its On-Demand price.
		const regional = spotOf(
			"c8g.2xlarge",
			[
				probe("c8g.2xlarge", "us-east-2c", { runs: 2, count: 10, latest_usd: 0.1315, latest_at: "2026-12-07T06:00:00Z", min_usd: 0.13, p50_usd: 0.1315, max_usd: 0.132 }, "probe-ohio"),
				probe("c8g.2xlarge", "eu-west-1a", { runs: 2, count: 10, latest_usd: 0.19, latest_at: "2026-12-07T18:00:00Z", min_usd: 0.19, p50_usd: 0.19, max_usd: 0.19 }, "probe-eu"),
			],
			"us-east-2",
		);
		expect(primarySpotProbe(regional)?.id).toBe("probe-ohio");
		expect(primarySpotProbe(spotOf("c8g.2xlarge", [probe("c8g.2xlarge", "eu-west-1a", { runs: 1, count: 5, latest_usd: 0.19, latest_at: "2026-12-07T18:00:00Z", min_usd: 0.19, p50_usd: 0.19, max_usd: 0.19 }, "probe-eu")], "us-east-2"))).toBeNull();
		expect(spotCell("c8g.2xlarge", spot)).toEqual({
			short: "$0.1315",
			unit: "/h",
			title: "us-east-2c: latest $0.1315/h · P50 $0.13/h ($0.128–$0.135) over 20 observations across 4 Runs (probes v1), Series probe-c",
		});
	});
});
