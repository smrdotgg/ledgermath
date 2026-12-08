/**
 * Published Plain Technical English wording for `left_out` and `not_split_on`
 * in Derivations and the Data API.
 *
 * Kept outside `facts.ts` and every `record.ts` transitive import graph so
 * prose-only wording updates never change any production reducer key (#77).
 */

import { LEFT_OUT, type LeftOut, NOT_SPLIT_ON, type SplitFact } from "./facts";

const NOT_SPLIT_ON_OVERRIDES: Readonly<Record<string, string>> = {
	nvme_stats: "changes on every read (each Amazon NVMe disk's I/O counters and latency histograms, from `nvme amzn stats`)",
	net_counters:
		"changes on every read (the default route interface statistics from `ethtool -S`, including ENA allowance-exceeded counters, " +
		"plus `/proc/net/dev`, `/proc/net/snmp`, and `/proc/net/netstat`)",
	network:
		"routes, MTUs, TCP and socket settings, resolver files, and network driver. " +
		"Added for Service benchmarks after version 1's facts were chosen, and left to the requests Methods",
	provider:
		"holds the instance ID, private address, and launch time, which change on every launch. " +
		"Its instance type and zone ID define the Series, and its image is split on",
	provision:
		"the box script's disk-preparation record at boot. " +
		"It logs each command's start and end times, which change every boot, and output naming disks by serial",
	ec2_instance_type:
		"the EC2 API's catalog record for the instance type, taken once per boot. " +
		"The instance type already defines the Series, AWS may revise the record without hardware changing, and failed calls record errors",
	"ec2_route_tables, ec2_vpc_endpoints":
		"the EC2 API's record of the path out of the box's subnet, taken once per boot. " +
		"It holds route tables and VPC endpoints shared by every box, or an error if the call failed",
};

const LEFT_OUT_WHY_OVERRIDES: Readonly<Record<string, string>> = {
	cpuid:
		"its eax holds the boot-calibrated TSC frequency in kHz, such as 2,899,996 (0x002c401c) versus 2,899,978 (0x002c400a) across two c6i.8xlarge boots. " +
		"The other 2,208 lines of those two dumps are identical",
};

export const PUBLISHED_NOT_SPLIT_ON: readonly SplitFact[] = NOT_SPLIT_ON.map((entry) => ({
	...entry,
	what: NOT_SPLIT_ON_OVERRIDES[entry.fact] ?? entry.what,
}));

export const PUBLISHED_LEFT_OUT: readonly LeftOut[] = LEFT_OUT.map((entry) => ({
	...entry,
	why: LEFT_OUT_WHY_OVERRIDES[entry.section] ?? entry.why,
}));
