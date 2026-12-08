/**
 * The showdowns' names (/compare/<slug>): their addresses, titles and ledes, which the site's list
 * of pages (src/pages.text.ts, in the application's own script) needs. What each compares, and
 * which Series, is src/data/compare.ts, in the showdowns' own chunks.
 */
export type ShowdownMeta = { slug: string; title: string; lede: string };

export const SHOWDOWN_META: readonly ShowdownMeta[] = [
	{
		slug: "nvme-vs-ebs",
		title: "Local NVMe against EBS",
		lede: "The instance store against EBS gp3 and io2 volumes on the same box: idle latency, the tail, saturation and what an IOPS costs.",
	},
	{
		slug: "s3",
		title: "S3 requests, side by side",
		lede: "S3 Standard HEAD, repeated-key GET, aged read-once GET and conditional PUT against S3 Express One Zone (same AZ and cross AZ), over reused and new connections; GET and PUT throughput from 1 to 256 connections, 1 GiB and 10 GiB Range GETs against Multipart Uploads, one hot key against prefix pools, HTTPS against HTTP, 4 KiB objects, and a 6-minute read soak.",
	},
	{
		slug: "network",
		title: "Loopback, AZ, Region",
		lede: "A TCP round trip over loopback, within an Availability Zone, across Availability Zones and across Regions, and what AWS charges per GB moved within a Region.",
	},
	{
		slug: "x86-vs-arm",
		title: "x86 against Graviton",
		lede: "Intel, AMD and AWS Graviton machines of one size, 2xlarge, on the same operations: raw speed and what it costs.",
	},
	{
		slug: "flagship-96-vcpu",
		title: "Intel, AMD and Graviton at 96 vCPU",
		lede: "c8i.24xlarge (Intel Granite Rapids), c8a.24xlarge (AMD EPYC 9R45) and c8gn.24xlarge (AWS Graviton4), each 96 vCPU and 192 GiB, on the same operations: one core, every core, the disk, S3, and what each costs.",
	},
	{
		slug: "local-nvme",
		title: "Local NVMe, machine against machine",
		lede: "The instance store of i8g.4xlarge (AWS Graviton4) against i7i.4xlarge (Intel Emerald Rapids), with i4g.2xlarge and i4i.2xlarge before them: idle latency, durable writes, saturation, sequential reads and what an IOPS costs.",
	},
	{
		slug: "network-optimized",
		title: "200 and 300 Gigabit",
		lede: "The network-optimized c8gn.16xlarge (200 Gigabit) and c8gn.24xlarge (300 Gigabit) against c8g.2xlarge (up to 15 Gigabit): TCP between two machines from 1 to 32 streams, 16 MiB S3 Standard and S3 Express GETs from 1 to 256 connections, and 64-connection S3 Standard GETs to every Region.",
	},
];

/** The address of the showdowns' index, and of a showdown. */
export const COMPARE_PATH = "/compare";
export const comparePath = (slug: string) => `${COMPARE_PATH}/${slug}`;
