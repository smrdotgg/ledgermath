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
		lede: "S3 Standard HEAD, repeated-key GET, aged read-once GET and conditional PUT against S3 Express One Zone (same AZ and cross AZ), over reused and new connections, and GET throughput from 1 to 64 connections.",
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
];

/** The address of the showdowns' index, and of a showdown. */
export const COMPARE_PATH = "/compare";
export const comparePath = (slug: string) => `${COMPARE_PATH}/${slug}`;
