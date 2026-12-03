/**
 * The website's hosting resources, built for each kind, state and DNS mode by
 * the stack's own code (hostingDeclarations in infra/site/site-stack.ts)
 * under Pulumi's mocks: deterministic, and no request to AWS. As
 * tests/public-api-graph.test.ts does for the data API: what each state
 * declares, and with what arguments, is read from the resources Pulumi was
 * asked to make, not from the source text.
 *
 * Pulumi and its AWS provider are SST's, in .sst/platform (`bunx sst
 * install`). Without them these tests are skipped, unless LM_STACK_REQUIRED=1,
 * as CI sets it. SST's CronV2 is stood in for; the rest are the provider's
 * own resource classes.
 */

import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { watchPermissions } from "../infra/runs/plan-watch";
import { NO_ROUTE_FUNCTION_CODE, PREVIEW_REQUEST_FUNCTION_CODE, PREVIEW_RESPONSE_FUNCTION_CODE, SITE_REQUEST_FUNCTION_CODE, SITE_RESPONSE_FUNCTION_CODE } from "../infra/site/site-functions";
import {
	declaredHostingResources,
	deployPolicy,
	deployTrustPolicy,
	type DnsMode,
	type HostingKindSpec,
	hostingPlan,
	NOT_FOUND_KEY,
	PREVIEW_PAGE_CACHE_CONTROL,
	PREVIEWS,
	SITE_GRANT_SID,
	siteNames,
	siteWebAclRules,
	WEBSITE,
} from "../infra/site/site-hosting";
import { NOT_FOUND_PAGE } from "../infra/site/not-found-page";
import { freePlanMessage, freePlanRefusals } from "./free-plan-waf";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const PLATFORM = join(ROOT, ".sst", "platform", "node_modules");
const AVAILABLE = existsSync(join(PLATFORM, "@pulumi", "pulumi", "index.js")) && existsSync(join(PLATFORM, "@pulumi", "aws", "index.js"));
const REQUIRED = process.env.LM_STACK_REQUIRED === "1";
const DISTRIBUTION_DOMAIN = "d222222abcdef8.cloudfront.net";
const CLOUDFRONT_ZONE = "Z2FDTNDATAQYW2";
const OIDC = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com";

if (!AVAILABLE && !REQUIRED) console.log("skipping the website's resource graph: SST's platform is not installed (bunx sst install)");

test("SST's platform is installed where CI requires it", () => {
	if (REQUIRED) expect(AVAILABLE).toBe(true);
});

interface Registered {
	type: string;
	name: string;
	inputs: Record<string, unknown>;
}

// biome-ignore lint: Pulumi's modules are loaded at run time, from SST's platform.
type Any = any;
let pulumi: Any;
let aws: Any;

function outputsOf(type: string, name: string, inputs: Record<string, unknown>): Record<string, unknown> {
	const arn = `arn:mock:${type}:${name}`;
	switch (type) {
		case "aws:s3/bucket:Bucket":
			return { bucket: name, arn: `arn:aws:s3:::${name}`, bucketRegionalDomainName: `${name}.s3.us-east-2.amazonaws.com` };
		case "aws:cloudfront/distribution:Distribution":
			return { arn, domainName: DISTRIBUTION_DOMAIN, hostedZoneId: CLOUDFRONT_ZONE };
		case "aws:acm/certificate:Certificate": {
			const names = [inputs.domainName, ...((inputs.subjectAlternativeNames as string[] | undefined) ?? [])] as string[];
			return {
				arn,
				domainValidationOptions: names.map((domain, index) => ({
					domainName: domain,
					resourceRecordName: `_x${index}.${domain.replace(/^\*\./, "")}.`,
					resourceRecordType: "CNAME",
					resourceRecordValue: `_y${index}.acm-validations.aws.`,
				})),
			};
		}
		case "aws:acm/certificateValidation:CertificateValidation":
			return { certificateArn: inputs.certificateArn };
		case "aws:route53/record:Record":
			return { fqdn: String(inputs.name).replace(/\.$/, "") };
		default:
			return { arn };
	}
}

interface Built {
	registered: Registered[];
	crons: Array<{ name: string; args: Any }>;
	byName(name: string): Registered;
	has(name: string): boolean;
	policy(): { Statement: Array<{ Sid?: string; Effect: string } & Record<string, unknown>> };
	resourceNames: string[];
	outputs: Any;
}

function valueOf<T>(output: Any): Promise<T> {
	return new Promise((resolve) => output.apply((value: T) => resolve(value)));
}

const SST_POLICY = (arn: string): string =>
	JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "s3:*", Resource: [arn, `${arn}/*`], Principal: "*", Condition: { Bool: { "aws:SecureTransport": "false" } } }] });

let builds = 0;

async function build(kind: HostingKindSpec, state: "off" | "dark" | "closed" | "on", dns: DnsMode): Promise<Built> {
	const stage = kind.kind === "website" ? "production-site" : "preview-site";
	const registered: Registered[] = [];
	const crons: Array<{ name: string; args: Any }> = [];
	await pulumi.runtime.setMocks(
		{
			newResource: (args: { type: string; name: string; inputs: Record<string, unknown> }) => {
				registered.push({ type: args.type, name: args.name, inputs: args.inputs });
				return { id: `${args.name}-id`, state: { ...args.inputs, ...outputsOf(args.type, args.name, args.inputs) } };
			},
			call: () => ({}),
		},
		"ledgermath",
		`${stage}-${state}-${dns}-${builds++}`,
		false,
	);
	class CronV2 extends pulumi.ComponentResource {
		nodes: { function: { name: Any } };
		constructor(name: string, args: Any) {
			super("sst:aws:CronV2", name, {}, {});
			crons.push({ name, args });
			this.nodes = { function: { name: pulumi.output(`${name}-function`) } };
			this.registerOutputs({});
		}
	}
	Object.assign(globalThis, { $util: pulumi, $resolve: pulumi.all, $output: pulumi.output, $interpolate: pulumi.interpolate, aws, sst: { aws: { CronV2 } } });
	// By a computed path, so that tsconfig.json's program does not take in the stack module.
	const { hostingDeclarations } = (await import(join(ROOT, "infra", "site", "site-stack.ts"))) as Any;
	const setting =
		kind.kind === "website" ? { stage, state, plan: "code", dns, errorPage: true } : { stage, state, plan: "code", errorPage: true };
	const plan = hostingPlan(kind, setting, stage);
	const declared = hostingDeclarations(kind, plan, siteNames("ledgermath", stage));
	const made = new aws.s3.Bucket(`${kind.resourcePrefix}BucketBucket`, {});
	const args = { bucket: made.bucket, policy: made.arn.apply((arn: string) => SST_POLICY(arn)) };
	if (declared.bucketPolicy !== null) declared.bucketPolicy(args);
	const bucketPolicy = new aws.s3.BucketPolicy(`${kind.resourcePrefix}BucketPolicy`, args);
	const created = declared.create({ name: made.bucket, arn: made.arn, nodes: { bucket: made } }, OIDC);
	for (const resource of [...Object.values(created.resources), bucketPolicy]) await valueOf((resource as Any).urn);
	await valueOf(created.outputs.deployRole);
	const byName = (name: string): Registered => {
		const found = registered.find((entry) => entry.name === name);
		if (found === undefined) throw new Error(`no resource ${name} was made`);
		return found;
	};
	return {
		registered,
		crons,
		byName,
		has: (name) => registered.some((entry) => entry.name === name),
		policy: () => JSON.parse(String(byName(`${kind.resourcePrefix}BucketPolicy`).inputs.policy)),
		resourceNames: Object.keys(created.resources),
		outputs: created.outputs,
	};
}

const run = AVAILABLE ? describe : describe.skip;

run("the website's resources, built for each kind, state and DNS mode under Pulumi's mocks", () => {
	const built = new Map<string, Built>();
	const CASES: Array<[HostingKindSpec, "off" | "dark" | "closed" | "on", DnsMode]> = [
		[WEBSITE, "off", "hold"],
		[WEBSITE, "dark", "hold"],
		[WEBSITE, "closed", "hold"],
		[WEBSITE, "on", "hold"],
		[WEBSITE, "on", "live"],
		[PREVIEWS, "off", "hold"],
		[PREVIEWS, "dark", "hold"],
		[PREVIEWS, "closed", "hold"],
		[PREVIEWS, "on", "hold"],
	];
	const key = (kind: HostingKindSpec, state: string, dns: DnsMode) => `${kind.kind} ${state} ${dns}`;
	beforeAll(async () => {
		pulumi = await import(join(PLATFORM, "@pulumi", "pulumi", "index.js"));
		aws = await import(join(PLATFORM, "@pulumi", "aws", "index.js"));
		for (const [kind, state, dns] of CASES) built.set(key(kind, state, dns), await build(kind, state, dns));
	});
	const get = (kind: HostingKindSpec, state: string, dns: DnsMode = "hold"): Built => built.get(key(kind, state, dns)) as Built;
	const distribution = (kind: HostingKindSpec, b: Built) => b.byName(kind.distribution.resourceName).inputs as Any;
	const fn = (name: string) => `arn:mock:aws:cloudfront/function:Function:${name}`;

	test("each case makes exactly what declaredHostingResources lists, beside the bucket and its policy", () => {
		for (const [kind, state, dns] of CASES) {
			const stage = kind.kind === "website" ? "production-site" : "preview-site";
			const setting = kind.kind === "website" ? { stage, state, plan: "code", dns, errorPage: true } : { stage, state, plan: "code", errorPage: true };
			const expected = declaredHostingResources(kind, hostingPlan(kind, setting, stage), stage);
			const b = get(kind, state, dns);
			const made = b.registered.map((entry) => entry.name).filter((name) => !name.startsWith(`${kind.resourcePrefix}Bucket`));
			expect([kind.kind, state, dns, made.sort()]).toEqual([kind.kind, state, dns, [...expected].sort()]);
			expect([...b.resourceNames].sort()).toEqual([...expected].sort());
		}
	});

	test("off: no distribution, and a deploy role that may not invalidate anything", () => {
		for (const kind of [WEBSITE, PREVIEWS]) {
			const b = get(kind, "off");
			expect(b.has(kind.distribution.resourceName)).toBe(false);
			expect(JSON.parse(String(b.byName(`${kind.resourcePrefix}DeployPolicy`).inputs.policy))).toEqual(deployPolicy(kind, `arn:aws:s3:::${kind.resourcePrefix}BucketBucket`, null));
			expect(b.outputs.distribution).toBeUndefined();
		}
	});

	test("dark: disabled, every request to the no-route function; closed: enabled, still; on: the request and response functions", () => {
		for (const kind of [WEBSITE, PREVIEWS]) {
			const p = kind.resourcePrefix;
			const dark = distribution(kind, get(kind, "dark"));
			expect(dark.enabled).toBe(false);
			expect(dark.defaultCacheBehavior.functionAssociations).toEqual([{ eventType: "viewer-request", functionArn: fn(`${p}NoRouteFunction`) }]);
			const closed = distribution(kind, get(kind, "closed"));
			expect(closed.enabled).toBe(true);
			expect(closed.defaultCacheBehavior.functionAssociations).toEqual([{ eventType: "viewer-request", functionArn: fn(`${p}NoRouteFunction`) }]);
			const on = distribution(kind, get(kind, "on"));
			expect(on.enabled).toBe(true);
			expect(on.defaultCacheBehavior.functionAssociations).toEqual([
				{ eventType: "viewer-request", functionArn: fn(`${p}RequestFunction`) },
				{ eventType: "viewer-response", functionArn: fn(`${p}ResponseFunction`) },
			]);
		}
		const site = get(WEBSITE, "on");
		expect(site.byName("SiteRequestFunction").inputs).toMatchObject({ code: SITE_REQUEST_FUNCTION_CODE, runtime: "cloudfront-js-2.0", publish: true, name: "ledgermath-production-site-site-request" });
		expect(site.byName("SiteResponseFunction").inputs).toMatchObject({ code: SITE_RESPONSE_FUNCTION_CODE, runtime: "cloudfront-js-2.0" });
		expect(site.byName("SiteNoRouteFunction").inputs).toMatchObject({ code: NO_ROUTE_FUNCTION_CODE });
		const previews = get(PREVIEWS, "on");
		expect(previews.byName("PreviewSiteRequestFunction").inputs).toMatchObject({ code: PREVIEW_REQUEST_FUNCTION_CODE, name: "ledgermath-preview-site-site-request" });
		expect(previews.byName("PreviewSiteResponseFunction").inputs).toMatchObject({ code: PREVIEW_RESPONSE_FUNCTION_CODE });
	});

	test("in every state: one private origin, the kind's names, TLS 1.2 (2025) by SNI, HTTP/2 and 3, plain HTTP redirected, the 404 page", () => {
		for (const [kind, state, dns] of CASES) {
			if (state === "off") continue;
			const d = distribution(kind, get(kind, state, dns));
			expect(d.origins).toEqual([{ originId: "site-bucket", domainName: `${kind.resourcePrefix}BucketBucket.s3.us-east-2.amazonaws.com`, originAccessControlId: `${kind.resourcePrefix}Oac-id` }]);
			expect(d.aliases).toEqual([...kind.aliases]);
			expect(d.viewerCertificate).toEqual({ acmCertificateArn: `arn:mock:aws:acm/certificate:Certificate:${kind.resourcePrefix}Certificate`, sslSupportMethod: "sni-only", minimumProtocolVersion: "TLSv1.2_2025" });
			expect(d.httpVersion).toBe("http2and3");
			expect(d.defaultCacheBehavior.viewerProtocolPolicy).toBe("redirect-to-https");
			expect(d.customErrorResponses).toEqual([{ errorCode: 403, responseCode: 404, responsePagePath: "/404.html", errorCachingMinTtl: 60 }]);
			expect(d.webAclId).toBe(`arn:mock:aws:wafv2/webAcl:WebAcl:${kind.resourcePrefix}WebAcl`);
		}
	});

	test("the certificate and its validation records in us-east-1 and the kind's zone, one record per name", () => {
		const site = get(WEBSITE, "dark");
		expect(site.byName("SiteCertificate").inputs).toMatchObject({ region: "us-east-1", domainName: "ledgermath.com", subjectAlternativeNames: ["www.ledgermath.com"], validationMethod: "DNS" });
		expect(site.byName("SiteCertificateRecord0").inputs).toMatchObject({ zoneId: "Z0500689ZI6XOTQED0HL", name: "_x0.ledgermath.com.", type: "CNAME", records: ["_y0.acm-validations.aws."] });
		expect(site.byName("SiteCertificateRecord1").inputs).toMatchObject({ zoneId: "Z0500689ZI6XOTQED0HL", name: "_x1.www.ledgermath.com.", type: "CNAME" });
		expect(site.byName("SiteCertificateValidation").inputs).toMatchObject({ region: "us-east-1", validationRecordFqdns: ["_x0.ledgermath.com", "_x1.www.ledgermath.com"] });
		const previews = get(PREVIEWS, "dark");
		expect(previews.byName("PreviewSiteCertificate").inputs).toMatchObject({ region: "us-east-1", domainName: "*.preview.ledgermath.com" });
		expect(previews.byName("PreviewSiteCertificateRecord0").inputs).toMatchObject({ zoneId: "Z0805817163FXJ14Y3OYG", name: "_x0.preview.ledgermath.com." });
	});

	test('dns "hold" touches no record of ledgermath.com or www; "live" writes them over what is there; the previews\' wildcard always', () => {
		for (const state of ["dark", "closed", "on"]) {
			const records = get(WEBSITE, state).registered.filter((entry) => entry.type === "aws:route53/record:Record").map((entry) => String(entry.inputs.name));
			expect(records.every((name) => name.startsWith("_x"))).toBe(true);
		}
		const live = get(WEBSITE, "on", "live");
		for (const type of ["A", "AAAA"]) {
			expect(live.byName(`SiteAlias${type}`).inputs).toMatchObject({
				zoneId: "Z0500689ZI6XOTQED0HL",
				name: "ledgermath.com",
				type,
				aliases: [{ name: DISTRIBUTION_DOMAIN, zoneId: CLOUDFRONT_ZONE, evaluateTargetHealth: false }],
				allowOverwrite: true,
			});
		}
		for (const type of ["A", "AAAA"]) {
			expect(live.byName(`SiteWwwAlias${type}`).inputs).toMatchObject({
				zoneId: "Z0500689ZI6XOTQED0HL",
				name: "www.ledgermath.com",
				type,
				aliases: [{ name: DISTRIBUTION_DOMAIN, zoneId: CLOUDFRONT_ZONE, evaluateTargetHealth: false }],
				allowOverwrite: true,
			});
		}
		for (const state of ["dark", "closed", "on"]) {
			expect(get(PREVIEWS, state).byName("PreviewSiteAliasAAAA").inputs).toMatchObject({ zoneId: "Z0805817163FXJ14Y3OYG", name: "*.preview.ledgermath.com", type: "AAAA" });
		}
	});

	test("the web ACL is the site's rules, in us-east-1, all of it what the Free plan was seen to accept", () => {
		for (const [kind, state, dns] of CASES) {
			if (state === "off") continue;
			const acl = get(kind, state, dns).byName(`${kind.resourcePrefix}WebAcl`).inputs as Any;
			expect(acl).toMatchObject({ region: "us-east-1", scope: "CLOUDFRONT" });
			expect(acl.rules).toEqual(siteWebAclRules(acl.name));
			const refusals = freePlanRefusals(acl.rules);
			if (refusals.length > 0) throw new Error(freePlanMessage(refusals));
		}
	});

	test("the Free plan subscription names the distribution and the web ACL; the watch is told its kind, with the distribution's permissions alone", async () => {
		for (const kind of [WEBSITE, PREVIEWS]) {
			const b = get(kind, "dark");
			const p = kind.resourcePrefix;
			const subscription = b.byName(`${p}FreePlan`).inputs as Any;
			expect(subscription.region).toBe("us-east-1");
			expect(JSON.parse(subscription.desiredState)).toEqual({
				PlanFamily: "CloudFront",
				PlanTier: "FREE",
				UsageLevel: "DEFAULT",
				ResourceArns: [`arn:mock:aws:cloudfront/distribution:Distribution:${kind.distribution.resourceName}`, `arn:mock:aws:wafv2/webAcl:WebAcl:${p}WebAcl`],
			});
			const watch = b.crons.find((cron) => cron.name === `${p}Watch`);
			expect(watch?.args.function.dev).toBe(false);
			expect(watch?.args.function.handler).toBe("infra/runs/plan-watch-handler.handler");
			expect(watch?.args.function.environment.LEDGERMATH_WATCHED).toBe(kind.kind);
			const arn = `arn:mock:aws:cloudfront/distribution:Distribution:${kind.distribution.resourceName}`;
			expect(await valueOf<unknown>(watch?.args.function.permissions)).toEqual(watchPermissions(arn));
		}
	});

	test("the bucket grants CloudFront nothing but in on, and then GetObject to this distribution alone", () => {
		for (const [kind, state, dns] of CASES) {
			const statements = get(kind, state, dns).policy().Statement.filter((statement) => statement.Effect === "Allow");
			if (state !== "on") {
				expect([kind.kind, state, statements]).toEqual([kind.kind, state, []]);
				continue;
			}
			expect(statements).toEqual([
				{
					Sid: SITE_GRANT_SID,
					Effect: "Allow",
					Principal: { Service: "cloudfront.amazonaws.com" },
					Action: ["s3:GetObject"],
					Resource: [`arn:aws:s3:::${kind.resourcePrefix}BucketBucket/*`],
					Condition: { StringEquals: { "AWS:SourceArn": `arn:mock:aws:cloudfront/distribution:Distribution:${kind.distribution.resourceName}` } },
				},
			]);
		}
	});

	test("the deploy role: the account's OIDC provider, the kind's subject, the bucket and this distribution alone", () => {
		for (const kind of [WEBSITE, PREVIEWS]) {
			const b = get(kind, "on");
			const p = kind.resourcePrefix;
			expect(JSON.parse(String(b.byName(`${p}DeployRole`).inputs.assumeRolePolicy))).toEqual(deployTrustPolicy(kind, OIDC));
			expect(JSON.parse(String(b.byName(`${p}DeployPolicy`).inputs.policy))).toEqual(
				deployPolicy(kind, `arn:aws:s3:::${p}BucketBucket`, `arn:mock:aws:cloudfront/distribution:Distribution:${kind.distribution.resourceName}`),
			);
		}
	});

	test("the previews' bucket: each preview expires after 30 days, and the 404 page every preview's error response finds is at its root", () => {
		for (const state of ["off", "dark", "on"]) {
			const b = get(PREVIEWS, state);
			expect(b.byName("PreviewSiteExpiry").inputs).toMatchObject({ rules: [{ id: "previews-after-30-days", status: "Enabled", filter: { prefix: "pr-" }, expiration: { days: 30 } }] });
			expect(b.byName("PreviewSiteNotFoundPage").inputs).toMatchObject({ key: NOT_FOUND_KEY, content: NOT_FOUND_PAGE, contentType: "text/html; charset=utf-8", cacheControl: PREVIEW_PAGE_CACHE_CONTROL });
		}
		expect(get(WEBSITE, "on").has("SiteExpiry")).toBe(false);
	});
});
