/**
 * What a box's instance role may do. infra/runs/stack.ts makes the role from
 * this document; tests/runs-stage.test.ts checks it; scripts/box-in-container/aws
 * allows the same and refuses the rest.
 *
 * In the stage's bucket, a box reads its source archive and AWS-LC's source
 * archive (a blob, for http_get's build; infra/runs/tls-archive.ts), lists
 * blobs/ (so it uploads only the blobs the bucket lacks), and writes runs/,
 * blobs/, boots/ and logs/. Of EC2 it may call six read-only actions, once per
 * boot: runner/provision.py reads the instance type's catalog record (how
 * many instance-store disks it has), and runner/run.py dumps the catalog
 * record, the volumes attached to the box and their status, the instance's
 * own record, and the path to S3: the route tables that decide the subnet's
 * routes and the VPC's endpoints. None of the six supports resource-level
 * permissions, so their resource is "*".
 *
 * For the Services it may assume each Service's role (infra/runs/fixtures.ts)
 * and do nothing else with what the Service is: the fixtures reader role
 * (s3_fixtures), the scratch role (s3_scratch), the S3 Express role, whose
 * keys open sessions on the directory bucket (s3_express), and the EC2 probe
 * role (ec2_api). The keys runner/run.py gets from a role go to the
 * executions of that Service's entries alone. A peer box (net_peer_*) gets
 * the same role and uses none of them.
 *
 * Plain data: no SST global is used.
 */

import type { PolicyDocument } from "./github-role";

/** The prefixes a box writes under, in the stage's bucket. */
export const BOX_WRITES = ["runs/", "blobs/", "boots/", "logs/"] as const;

/** The EC2 actions a box calls, all read-only. */
export const BOX_EC2_READS = [
	"ec2:DescribeInstanceTypes",
	"ec2:DescribeVolumes",
	"ec2:DescribeVolumeStatus",
	"ec2:DescribeInstances",
	"ec2:DescribeRouteTables",
	"ec2:DescribeVpcEndpoints",
] as const;

export interface BoxServices {
	/** AWS-LC's source archive in the stage's bucket: blobs/sha256/<hash>. */
	tlsArchiveKey: string;
	/** The role whose keys read the Fixtures (s3_fixtures). */
	fixturesRoleArn: string;
	/** The role whose keys write, read and delete under the fixtures bucket's scratch/ (s3_scratch). */
	fixturesScratchRoleArn: string;
	/** The role whose keys open sessions on the directory bucket (s3_express). */
	s3ExpressRoleArn: string;
	/** The role whose keys read spot prices and instance type offerings (ec2_api). */
	ec2ProbeRoleArn: string;
}

/** The Service roles a box may assume, in a fixed order. */
export function serviceRoleArns(services: BoxServices): string[] {
	return [services.fixturesRoleArn, services.fixturesScratchRoleArn, services.s3ExpressRoleArn, services.ec2ProbeRoleArn];
}

export function boxPolicy(bucketArn: string, sourceKey: string, services: BoxServices): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{ Effect: "Allow", Action: ["s3:GetObject"], Resource: [`${bucketArn}/${sourceKey}`, `${bucketArn}/${services.tlsArchiveKey}`] },
			{
				Effect: "Allow",
				Action: ["s3:ListBucket"],
				Resource: [bucketArn],
				Condition: { StringLike: { "s3:prefix": ["blobs/", "blobs/*"] } },
			},
			{ Effect: "Allow", Action: ["s3:PutObject"], Resource: BOX_WRITES.map((prefix) => `${bucketArn}/${prefix}*`) },
			{ Effect: "Allow", Action: [...BOX_EC2_READS], Resource: ["*"] },
			{ Effect: "Allow", Action: ["sts:AssumeRole"], Resource: serviceRoleArns(services) },
		],
	};
}
