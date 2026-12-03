/// <reference path="../../.sst/platform/config.d.ts" />

/**
 * Makes the website's hosting (infra/site/site-hosting.ts) on a -site stage:
 * on production-site the website's (SITE_HOSTING), on preview-site the
 * previews' (PREVIEW_HOSTING), and nothing on any other -site stage.
 *
 * As infra/runs/public-blobs-stack.ts does for the data API, and with the
 * same guard: before anything is declared, the provider's account must be
 * the stage's (infra/runs/deploy-account.ts); then a state other than "off"
 * is refused in dev mode, and on an unprotected stage where the kind needs a
 * protected one (the website's); then what is deployed is read back (the
 * stage's state, then, read-only, with the AWS CLI and the stage's profile,
 * `aws cloudfront list-distributions` and, when a distribution exists,
 * `aws pricing-plan-manager list-subscriptions`), and the transition judged
 * (infra/runs/public-blobs-guard.ts). A deploy that is not allowed stops
 * there, before any resource is touched; `sst diff` and `sst refresh` only
 * warn.
 *
 * The bucket and the deploy role are made in every state, "off" included, so
 * that a build can be uploaded before anything serves it. In "on" the
 * bucket's one policy, SST's, also holds the grant to the distribution,
 * through its transform.policy, with the distribution's ARN as a deferred
 * output that create() resolves once the distribution exists.
 *
 * GitHub's OIDC provider is the account's own, made by production-runs in
 * the production account and by hand in the development account (one per
 * account, and per URL): it is looked up by its URL, never made here.
 *
 * In us-east-1, by each resource's `region` argument: the web ACL, the
 * certificate and its validation, and the plan subscription. Route 53 is
 * global; the bucket and the watch are in the stage's Region.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { confirmDeployAccount } from "../runs/deploy-account";
import { GITHUB_OIDC_URL } from "../runs/github-role";
import { watchPermissions } from "../runs/plan-watch";
import { GLOBAL_REGION, SUBSCRIPTION_TYPE, subscriptionState, VALIDATION_RECORD_TTL, WATCH_SCHEDULE } from "../runs/public-blobs";
import { type AwsCli, coverage, judgeTransition, type PlanVerdict, readDeployed, readManaged, readSubscriptions, stageRefusals } from "../runs/public-blobs-guard";
import { NOT_FOUND_PAGE } from "./not-found-page";
import { NO_ROUTE_FUNCTION_CODE } from "./site-functions";
import {
	checkHostingSetting,
	deployPolicy,
	deployTrustPolicy,
	type HostingKindSpec,
	type HostingPlan,
	hostingPlan,
	hostingReminder,
	holdsBucket,
	judgeSiteDns,
	probeOrigin,
	NOT_FOUND_KEY,
	PREVIEW_HOSTING,
	PREVIEW_PAGE_CACHE_CONTROL,
	PREVIEW_LIFECYCLE_RULES,
	PREVIEWS,
	SITE_HOSTING,
	SITE_WEB_ACL_DESCRIPTION,
	siteAliasRecordArgs,
	siteBucketArgs,
	siteCertificateArgs,
	siteDistributionArgs,
	type SiteNames,
	siteNames,
	type SiteHostingSetting,
	siteWebAclRules,
	readSitePointing,
	WEBSITE,
	withSiteGrant,
	wwwAliasRecordArgs,
} from "./site-hosting";

type PolicyTransform = (args: aws.s3.BucketPolicyArgs) => undefined;

/** What create() needs of the bucket: sst.aws.Bucket gives it, and a test's stand-in can. */
export interface SiteBucket {
	name: $util.Input<string>;
	arn: $util.Input<string>;
	nodes: { bucket: { bucketRegionalDomainName: $util.Input<string> } };
}

export interface HostingOutputs {
	bucket: $util.Input<string>;
	deployRole: $util.Output<string>;
	/** Absent while "off". */
	distribution?: {
		state: string;
		enabled: boolean;
		dns: "hold" | "live" | "the zone is the previews' own";
		distributionId: $util.Output<string>;
		distributionArn: $util.Output<string>;
		/** The distribution's own *.cloudfront.net name. */
		domainName: $util.Output<string>;
		webAclArn: $util.Output<string>;
		certificateArn: $util.Output<string>;
		plan: $util.Output<string> | string;
		watchFunction: $util.Output<string>;
	};
}

export interface HostingResources {
	outputs: HostingOutputs;
	resources: Record<string, $util.Resource>;
}

export interface Hosting {
	/** In "on" only: the bucket's transform.policy, SST's policy with the grant to the distribution added. */
	bucketPolicy: PolicyTransform | null;
	/** Makes the rest, once the bucket exists, with the ARN of the account's GitHub OIDC provider. */
	create(bucket: SiteBucket, oidcProviderArn: $util.Input<string>): HostingResources;
}

/** SST commands that change nothing in AWS: a refused transition only warns. */
const LOOKING_ONLY = new Set(["diff", "refresh"]);

function stageProfile(): string | undefined {
	return new $util.Config("aws").get("profile") ?? process.env.AWS_PROFILE;
}

function awsCli(profile: string | undefined): AwsCli {
	return (args) => {
		const command = [...args, "--region", GLOBAL_REGION, "--output", "json", ...(profile === undefined ? [] : ["--profile", profile])];
		return JSON.parse(execFileSync("aws", command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
	};
}

/** curl with these arguments, its output; read-only, as every call the guard makes. */
function curl(args: string[]): string {
	return execFileSync("curl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
}

function refuse(message: string, command: string): void {
	if (!LOOKING_ONLY.has(command)) throw new Error(message);
	console.warn(`${message}\n(sst ${command} goes on; a deploy would stop here.)`);
}

export async function siteStack() {
	// Before anything is declared: the provider must act in the account the
	// stage's profile reaches (infra/runs/deploy-account.ts).
	confirmDeployAccount($app.stage, (await aws.getCallerIdentity({})).accountId);
	const outputs: Record<string, HostingOutputs> = {};
	for (const [kind, setting] of [
		[WEBSITE, SITE_HOSTING],
		[PREVIEWS, PREVIEW_HOSTING],
	] as const) {
		const hosting = prepareHosting(kind, setting, $cli.command);
		if (hosting === null) continue;
		const bucket = new sst.aws.Bucket(`${kind.resourcePrefix}Bucket`, siteBucketArgs(hosting.bucketPolicy));
		const provider = aws.iam.getOpenIdConnectProviderOutput({ url: GITHUB_OIDC_URL });
		outputs[kind.kind] = hosting.create(bucket, provider.arn).outputs;
	}
	return outputs;
}

/**
 * What siteStack needs before and after it makes the kind's bucket, or null
 * on a stage that does not hold the kind. Throws when the setting is refused,
 * when the stage may not have the state, or when the transition from what is
 * deployed is not allowed.
 */
export function prepareHosting(kind: HostingKindSpec, setting: unknown, command: string): Hosting | null {
	checkHostingSetting(kind, setting);
	if (!holdsBucket(kind, $app.stage)) return null;
	const label = `The ${kind.distribution.label} on ${$app.stage}`;
	const refusals = stageRefusals(setting.state, { protect: $app.protect === true, dev: $dev === true }, kind.distribution);
	if (refusals.length > 0) refuse(`${label}: not allowed: ${refusals.join("; ")}.`, command);
	const profile = stageProfile();
	const cli = awsCli(profile);
	const managed = readManaged((path) => readFileSync(path, "utf8"), process.env.PULUMI_BACKEND_URL, $app.name, $app.stage, kind.distribution.resourceName);
	const deployed = readDeployed(cli, $app.stage, managed, kind.distribution);
	let verdict: PlanVerdict | null = null;
	if (deployed.kind === "present") {
		try {
			verdict = coverage(deployed.arn, readSubscriptions(cli));
		} catch (error) {
			console.warn(`${label}: the plan subscriptions could not be listed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
		}
	}
	const judgement = judgeTransition(deployed, { state: setting.state, plan: setting.plan }, verdict, kind.distribution);
	for (const warning of judgement.warnings) console.warn(`${label}: WARNING: ${warning}.`);
	if (!judgement.allowed) refuse(`${label}: not allowed: ${judgement.reason}`, command);
	else console.warn(`${label}: ${judgement.reason}.`);
	if (kind.kind === "website") {
		// The records of ledgermath.com and www follow a distribution that already serves (judgeSiteDns).
		const site = setting as SiteHostingSetting;
		const pointing = deployed.kind === "present" && site.state !== "on" ? readSitePointing(cli, deployed.domainName) : null;
		// From "hold" to "live" only once the site answers through the distribution as readers will reach it.
		const origin = site.dns === "live" && deployed.kind === "present" && deployed.recorded.dns !== "live" ? probeOrigin(curl, deployed.domainName) : null;
		const dns = judgeSiteDns(deployed, site, pointing, origin);
		for (const warning of dns.warnings) console.warn(`${label}: WARNING: ${warning}.`);
		if (!dns.allowed) refuse(`${label}: not allowed: ${dns.reason}`, command);
		else console.warn(`${label}: ${dns.reason}.`);
	}
	const plan = hostingPlan(kind, setting, $app.stage);
	if (plan !== null) console.warn(hostingReminder(kind, plan, profile).join("\n"));
	return hostingDeclarations(kind, plan, siteNames($app.name, $app.stage));
}

/**
 * What a kind declares for a plan (null: "off"), once the guard has allowed
 * it. Reads nothing from AWS, the stage or the environment, so
 * tests/site-graph.test.ts builds every state's resources with it, under
 * Pulumi's mocks.
 */
export function hostingDeclarations(kind: HostingKindSpec, plan: HostingPlan | null, names: SiteNames): Hosting {
	if (plan === null || !plan.serve) return { bucketPolicy: null, create: (bucket, provider) => createHosting(kind, plan, names, bucket, provider, null) };
	const [distributionArn, setDistributionArn] = $util.deferredOutput<string>();
	const bucketPolicy: PolicyTransform = (args) => {
		args.policy = $resolve({ policy: $output(args.policy), bucketName: $output(args.bucket), arn: distributionArn }).apply(({ policy, bucketName, arn }) => {
			if (typeof policy !== "string") throw new Error(`The ${kind.distribution.label}: the bucket policy SST made is not a JSON document`);
			return withSiteGrant(policy, `arn:aws:s3:::${bucketName}`, arn);
		});
		return undefined;
	};
	return { bucketPolicy, create: (bucket, provider) => createHosting(kind, plan, names, bucket, provider, setDistributionArn) };
}

function createHosting(
	kind: HostingKindSpec,
	plan: HostingPlan | null,
	names: SiteNames,
	bucket: SiteBucket,
	oidcProviderArn: $util.Input<string>,
	setDistributionArn: ((arn: $util.Output<string>) => void) | null,
): HostingResources {
	const p = kind.resourcePrefix;
	const resources: Record<string, $util.Resource> = {};
	let served: HostingOutputs["distribution"];
	let distribution: aws.cloudfront.Distribution | null = null;

	if (kind.kind === "previews") {
		// Each preview goes 30 days after its last upload; the 404 page at the
		// root, where every preview's error response finds it, never does.
		resources[`${p}Expiry`] = new aws.s3.BucketLifecycleConfiguration(`${p}Expiry`, {
			bucket: bucket.name,
			rules: PREVIEW_LIFECYCLE_RULES.map((rule) => ({ id: rule.id, status: rule.status, filter: { prefix: rule.filter.prefix }, expiration: { days: rule.expiration.days } })),
		});
		resources[`${p}NotFoundPage`] = new aws.s3.BucketObjectv2(`${p}NotFoundPage`, {
			bucket: bucket.name,
			key: NOT_FOUND_KEY,
			content: NOT_FOUND_PAGE,
			contentType: "text/html; charset=utf-8",
			cacheControl: PREVIEW_PAGE_CACHE_CONTROL,
		});
	}

	if (plan !== null) {
		const webAcl = new aws.wafv2.WebAcl(`${p}WebAcl`, {
			region: GLOBAL_REGION,
			name: names.webAcl,
			description: SITE_WEB_ACL_DESCRIPTION,
			scope: "CLOUDFRONT",
			defaultAction: { allow: {} },
			rules: siteWebAclRules(names.webAcl),
			visibilityConfig: { cloudwatchMetricsEnabled: true, metricName: names.webAcl, sampledRequestsEnabled: true },
		});
		const oac = new aws.cloudfront.OriginAccessControl(`${p}Oac`, {
			name: names.originAccessControl,
			description: `LedgerMath ${kind.distribution.label}: CloudFront signs its requests to the private bucket`,
			originAccessControlOriginType: "s3",
			signingBehavior: "always",
			signingProtocol: "sigv4",
		});
		const requestFunction = new aws.cloudfront.Function(`${p}RequestFunction`, {
			name: names.requestFunction,
			runtime: "cloudfront-js-2.0",
			comment: `LedgerMath ${kind.distribution.label}: the host, then each address to its key (infra/site/site-functions.ts)`,
			code: kind.requestFunctionCode,
			publish: true,
		});
		const responseFunction = new aws.cloudfront.Function(`${p}ResponseFunction`, {
			name: names.responseFunction,
			runtime: "cloudfront-js-2.0",
			comment: `LedgerMath ${kind.distribution.label}: security headers, and Vary: Accept on documentation pages`,
			code: kind.responseFunctionCode,
			publish: true,
		});
		const noRouteFunction = new aws.cloudfront.Function(`${p}NoRouteFunction`, {
			name: names.noRouteFunction,
			runtime: "cloudfront-js-2.0",
			comment: `LedgerMath ${kind.distribution.label}: 404 for every request, while dark or closed`,
			code: NO_ROUTE_FUNCTION_CODE,
			publish: true,
		});
		// Every name of the distribution, each validated by a record in the
		// kind's zone; the zone's CAA record lets Amazon issue it.
		const certificate = new aws.acm.Certificate(`${p}Certificate`, siteCertificateArgs(kind));
		const records = kind.aliases.map((alias, index) => {
			const option = certificate.domainValidationOptions.apply((options) => {
				const found = options.find((entry) => entry.domainName === alias);
				if (found === undefined) throw new Error(`The ${kind.distribution.label}: ACM gave no validation record for ${alias}`);
				return found;
			});
			const record = new aws.route53.Record(`${p}CertificateRecord${index}`, {
				zoneId: kind.zoneId,
				name: option.resourceRecordName,
				type: option.resourceRecordType,
				records: [option.resourceRecordValue],
				ttl: VALIDATION_RECORD_TTL,
				allowOverwrite: true,
			});
			resources[`${p}CertificateRecord${index}`] = record;
			return record;
		});
		const certificateValidation = new aws.acm.CertificateValidation(`${p}CertificateValidation`, {
			region: GLOBAL_REGION,
			certificateArn: certificate.arn,
			validationRecordFqdns: records.map((record) => record.fqdn),
		});
		// Under the kind's resourceName: the guard finds it in the stage's state by that name.
		const made = new aws.cloudfront.Distribution(
			kind.distribution.resourceName,
			siteDistributionArgs<$util.Input<string>>(
				kind,
				{
					bucketDomain: bucket.nodes.bucket.bucketRegionalDomainName,
					originAccessControlId: oac.id,
					webAclArn: webAcl.arn,
					requestFunctionArn: requestFunction.arn,
					responseFunctionArn: responseFunction.arn,
					noRouteFunctionArn: noRouteFunction.arn,
					certificateArn: certificateValidation.certificateArn,
				},
				plan,
			),
			{ protect: plan.protect },
		);
		distribution = made;
		if (setDistributionArn !== null) setDistributionArn(made.arn);
		if (plan.aliasRecords) {
			// The website's records are kept when taken out of the stack, so that
			// going back to dns "hold" never leaves ledgermath.com without one.
			// After the distribution and the bucket, whose policy grants the
			// distribution its reads in "on": readers reach a site that serves.
			const keep = { retainOnDelete: kind.kind === "website", dependsOn: [made, ...(bucket instanceof $util.Resource ? [bucket] : [])] };
			resources[`${p}AliasA`] = new aws.route53.Record(`${p}AliasA`, siteAliasRecordArgs(kind, "A", made.domainName, made.hostedZoneId), keep);
			resources[`${p}AliasAAAA`] = new aws.route53.Record(`${p}AliasAAAA`, siteAliasRecordArgs(kind, "AAAA", made.domainName, made.hostedZoneId), keep);
			if (kind.kind === "website") {
				resources[`${p}WwwAliasA`] = new aws.route53.Record(`${p}WwwAliasA`, wwwAliasRecordArgs("A", made.domainName, made.hostedZoneId), keep);
				resources[`${p}WwwAliasAAAA`] = new aws.route53.Record(`${p}WwwAliasAAAA`, wwwAliasRecordArgs("AAAA", made.domainName, made.hostedZoneId), keep);
			}
		}
		// After the distribution and the web ACL it names, so deleted before them:
		// AWS refuses to delete a distribution that is on a plan.
		const subscription = plan.subscribeInCode
			? new aws.cloudcontrol.Resource(
					`${p}FreePlan`,
					{
						region: GLOBAL_REGION,
						typeName: SUBSCRIPTION_TYPE,
						desiredState: $resolve({ distributionArn: made.arn, webAclArn: webAcl.arn }).apply(({ distributionArn, webAclArn }) => subscriptionState(distributionArn, webAclArn)),
					},
					{ protect: plan.protect },
				)
			: null;
		// Disables the distribution when no ACTIVE plan covers it, deploy or not.
		// dev: false, so that it is always the real function.
		const watch = new sst.aws.CronV2(`${p}Watch`, {
			schedule: WATCH_SCHEDULE,
			timezone: "UTC",
			function: {
				handler: "infra/runs/plan-watch-handler.handler",
				dev: false,
				timeout: "60 seconds",
				environment: {
					LEDGERMATH_STAGE: plan.stage,
					LEDGERMATH_DISTRIBUTION_ID: made.id,
					LEDGERMATH_DISTRIBUTION_ARN: made.arn,
					LEDGERMATH_WATCHED: kind.kind,
				},
				permissions: made.arn.apply((arn) => watchPermissions(arn)),
				nodejs: { install: ["@aws-sdk/client-cloudfront", "@aws-sdk/client-pricing-plan-manager"] },
			},
		});
		Object.assign(resources, {
			[`${p}WebAcl`]: webAcl,
			[`${p}Oac`]: oac,
			[`${p}RequestFunction`]: requestFunction,
			[`${p}ResponseFunction`]: responseFunction,
			[`${p}NoRouteFunction`]: noRouteFunction,
			[`${p}Certificate`]: certificate,
			[`${p}CertificateValidation`]: certificateValidation,
			[kind.distribution.resourceName]: made,
			...(subscription === null ? {} : { [`${p}FreePlan`]: subscription }),
			[`${p}Watch`]: watch,
		});
		served = {
			state: plan.state,
			enabled: plan.distributionEnabled,
			dns: kind.kind === "previews" ? "the zone is the previews' own" : plan.aliasRecords ? "live" : "hold",
			distributionId: made.id,
			distributionArn: made.arn,
			domainName: made.domainName,
			webAclArn: webAcl.arn,
			certificateArn: certificateValidation.certificateArn,
			plan: subscription === null ? `none made: ${kind.distribution.setting}.plan is "console"; subscribe in the console` : subscription.id,
			watchFunction: watch.nodes.function.name,
		};
	}

	// The deploy's way in, in every state: a role only the kind's GitHub jobs
	// can assume, through the account's GitHub OIDC provider.
	const role = new aws.iam.Role(`${p}DeployRole`, {
		description:
			kind.kind === "website"
				? "Assumed by GitHub Actions on main: uploads the built site to its bucket and invalidates its distribution"
				: "Assumed by GitHub Actions for a pull request: uploads its preview under pr-<number>/ and invalidates the previews' distribution",
		assumeRolePolicy: $output(oidcProviderArn).apply((arn) => JSON.stringify(deployTrustPolicy(kind, arn))),
		maxSessionDuration: 3600,
	});
	const made = distribution;
	const policy = new aws.iam.RolePolicy(`${p}DeployPolicy`, {
		role: role.id,
		policy:
			made === null
				? $output(bucket.arn).apply((arn) => JSON.stringify(deployPolicy(kind, arn, null)))
				: $resolve({ arn: $output(bucket.arn), distributionArn: made.arn }).apply(({ arn, distributionArn }) => JSON.stringify(deployPolicy(kind, arn, distributionArn))),
	});
	resources[`${p}DeployRole`] = role;
	resources[`${p}DeployPolicy`] = policy;
	return { outputs: { bucket: bucket.name, deployRole: role.arn, ...(served === undefined ? {} : { distribution: served }) }, resources };
}
