#!/usr/bin/env bun
/**
 * Seeds (or verifies idempotently) the large s3_throughput fixtures (64 MiB,
 * 1 GiB, 10 GiB) and 256-key single-prefix / spread-prefix pools in AWS.
 *
 * Preferred after `sst deploy`: invoke the deployed us-east-2 Lambda directly
 * so 10 GiB is generated and copied entirely inside AWS (zero laptop upload):
 *
 *     aws lambda invoke --region us-east-2 --function-name <seedS3ThroughputFixturesFunction> \
 *       --payload '{}' /dev/stdout
 *
 * Or run this script directly from an AWS-connected machine (e.g. EC2 in us-east-2):
 *
 *     bun scripts/seed-s3-throughput-fixtures.ts \
 *       --fixtures-bucket <bucket> [--express-bucket <dir-bucket> --express-zone-id use2-az2] \
 *       [--region us-east-2] [--force]
 */

import { parseArgs } from "node:util";

import { seedS3ThroughputFixtures } from "../infra/runs/seed-s3-throughput-fixtures";

const { values } = parseArgs({
	args: Bun.argv.slice(2),
	options: {
		"fixtures-bucket": { type: "string" },
		"express-bucket": { type: "string" },
		"express-zone-id": { type: "string" },
		region: { type: "string", default: "us-east-2" },
		force: { type: "boolean", default: false },
	},
});

const fixturesBucket = values["fixtures-bucket"];
if (!fixturesBucket) {
	console.error("usage: bun scripts/seed-s3-throughput-fixtures.ts --fixtures-bucket <bucket> [--express-bucket <bucket> --express-zone-id <zone-id>] [--region us-east-2] [--force]");
	process.exit(2);
}

const expressBucket = values["express-bucket"];
const expressZoneId = values["express-zone-id"];
if ((expressBucket && !expressZoneId) || (!expressBucket && expressZoneId)) {
	console.error("--express-bucket and --express-zone-id must be given together");
	process.exit(2);
}

const result = await seedS3ThroughputFixtures(
	{
		region: values.region ?? "us-east-2",
		fixturesBucket,
		express: expressBucket && expressZoneId ? { bucket: expressBucket, zoneId: expressZoneId, region: values.region ?? "us-east-2" } : null,
	},
	{ force: values.force ?? false },
);

console.log(
	JSON.stringify(
		{
			fixtures: { bucket: result.fixtures.bucket, created: result.fixtures.created.length, skipped: result.fixtures.skipped },
			express: result.express ? { bucket: result.express.bucket, created: result.express.created.length, skipped: result.express.skipped } : null,
		},
		null,
		2,
	),
);
