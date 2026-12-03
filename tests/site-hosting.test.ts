/**
 * The website's hosting on AWS (infra/site/site-hosting.ts, infra/site/stages.ts):
 * the committed switches, what each state and DNS mode declares, the
 * distribution's arguments, the web ACL against what the Free plan was seen
 * to accept, the deploy roles, and the guard and watch of the data API
 * judging the website's two distributions. No AWS.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { watchedDistribution } from "../infra/runs/plan-watch-handler";
import { type WatchClients, watchOnce } from "../infra/runs/plan-watch";
import { CACHING_OPTIMIZED, distributionComment, type PlanAttachment, STATES, WEB_ACL_DESCRIPTION_PATTERN } from "../infra/runs/public-blobs";
import {
	type Deployed,
	findDeployed,
	guardedComment,
	isStageComment,
	judgeTransition,
	managedDistribution,
	PUBLIC_API_DISTRIBUTION,
	parseComment,
	stageRefusals,
} from "../infra/runs/public-blobs-guard";
import { PROFILES } from "../infra/runs/stages";
import { NOT_FOUND_PAGE } from "../infra/site/not-found-page";
import { NO_ROUTE_FUNCTION_CODE, PREVIEW_REQUEST_FUNCTION_CODE, SITE_REQUEST_FUNCTION_CODE, SITE_RESPONSE_FUNCTION_CODE } from "../infra/site/site-functions";
import {
	checkHostingSetting,
	declaredHostingResources,
	deployPolicy,
	deployTrustPolicy,
	type DnsMode,
	ERROR_CACHING_MIN_TTL,
	hostingPlan,
	hostingReminder,
	IMMUTABLE_CACHE_CONTROL,
	PAGE_CACHE_CONTROL,
	PREVIEW_ASSET_CACHE_CONTROL,
	PREVIEW_PAGE_CACHE_CONTROL,
	judgeOriginProbe,
	judgeSiteDns,
	originProbeArgs,
	probeOrigin,
	readSitePointing,
	recordsPointingAt,
	PREVIEW_HOSTING,
	PREVIEW_LIFECYCLE_RULES,
	PREVIEWS,
	PREVIEWS_DISTRIBUTION,
	SECURITY_HEADERS_POLICY,
	SITE_GRANT_SID,
	SITE_HOSTING,
	SITE_RATE_LIMIT,
	SITE_TOTAL_RATE_LIMIT,
	SITE_WEB_ACL_DESCRIPTION,
	siteAliasRecordArgs,
	siteBucketArgs,
	siteCertificateArgs,
	siteDistributionArgs,
	siteNames,
	siteWebAclRules,
	WEBSITE,
	WEBSITE_DISTRIBUTION,
	withSiteGrant,
	wwwAliasRecordArgs,
} from "../infra/site/site-hosting";
import { isSiteStage, PREVIEW_SITE_STAGE, PRODUCTION_SITE_STAGE, SITE_REGION, siteStageAccount, siteStageApp, siteStageProfile } from "../infra/site/stages";
import { freePlanMessage, freePlanRefusals } from "./free-plan-waf";

const ROOT = join(import.meta.dir, "..");
const STACK = readFileSync(join(ROOT, "infra", "site", "site-stack.ts"), "utf8");

/**
 * RELEASE GATE: the states the switches are committed at. Each commit that
 * changes SITE_HOSTING or PREVIEW_HOSTING changes these with it, on purpose.
 */
const RELEASED_SITE = { stage: "production-site", state: "on", plan: "code", dns: "live", errorPage: true };
const RELEASED_PREVIEWS = { stage: "preview-site", state: "on", plan: "code", errorPage: true };

describe("the -site stages", () => {
	test("production-site: the production account, protected and retained; every other -site stage the development account, removed", () => {
		expect(siteStageApp(PRODUCTION_SITE_STAGE)).toEqual({ name: "ledgermath", removal: "retain", protect: true, home: "aws", providers: { aws: { profile: "tabot-production", region: "us-east-2" } } });
		for (const stage of [PREVIEW_SITE_STAGE, "smr-site", "production-site-site", "-site"]) {
			expect(siteStageApp(stage)).toEqual({ name: "ledgermath", removal: "remove", protect: false, home: "aws", providers: { aws: { profile: "tabot-dev", region: "us-east-2" } } });
			expect(siteStageAccount(stage)).toBe("development");
		}
		expect(siteStageProfile(PRODUCTION_SITE_STAGE)).toBe(PROFILES.production);
		expect(SITE_REGION).toBe("us-east-2");
		expect(() => siteStageApp("production-runs")).toThrow("is not a -site stage");
		expect(isSiteStage("production-runs")).toBe(false);
	});
});

describe("the switches", () => {
	test("are committed at the released states (RELEASE GATE), and typed as their interfaces, not their literals", () => {
		expect(SITE_HOSTING).toEqual(RELEASED_SITE as typeof SITE_HOSTING);
		expect(PREVIEW_HOSTING).toEqual(RELEASED_PREVIEWS as typeof PREVIEW_HOSTING);
		const source = readFileSync(join(ROOT, "infra", "site", "site-hosting.ts"), "utf8");
		expect(source).toContain("export const SITE_HOSTING: SiteHostingSetting = {");
		expect(source).toContain("export const PREVIEW_HOSTING: PreviewHostingSetting = {");
	});

	test("a setting the code does not know, or naming another stage, is refused, in every state", () => {
		const site = (change: Record<string, unknown>) => ({ ...RELEASED_SITE, ...change });
		expect(() => checkHostingSetting(WEBSITE, site({ stage: "production-runs" }))).toThrow('SITE_HOSTING may name production-site alone, and names "production-runs"');
		expect(() => checkHostingSetting(WEBSITE, site({ stage: "preview-site", state: "off", dns: "hold" }))).toThrow("may name production-site alone");
		expect(() => checkHostingSetting(WEBSITE, site({ state: "up" }))).toThrow('SITE_HOSTING.state is "up"');
		expect(() => checkHostingSetting(WEBSITE, site({ plan: "pro" }))).toThrow('SITE_HOSTING.plan is "pro"');
		expect(() => checkHostingSetting(WEBSITE, site({ dns: "vercel" }))).toThrow('SITE_HOSTING.dns is "vercel"');
		expect(() => checkHostingSetting(WEBSITE, site({ errorPage: "yes" }))).toThrow("SITE_HOSTING.errorPage");
		expect(() => checkHostingSetting(WEBSITE, null)).toThrow("is not an object");
		expect(() => checkHostingSetting(PREVIEWS, { ...RELEASED_PREVIEWS, stage: "production-site" })).toThrow("PREVIEW_HOSTING may name preview-site alone");
		expect(() => checkHostingSetting(PREVIEWS, { ...RELEASED_PREVIEWS, dns: "live" })).toThrow("the previews' zone is theirs alone");
	});

	test('dns "live" only with "on": the records would otherwise point at a distribution that serves nothing', () => {
		for (const state of ["off", "dark", "closed"]) {
			expect(() => checkHostingSetting(WEBSITE, { ...RELEASED_SITE, state, dns: "live" })).toThrow(`SITE_HOSTING.dns is "live" with the state "${state}"`);
		}
		expect(() => checkHostingSetting(WEBSITE, { ...RELEASED_SITE, state: "on", dns: "live" })).not.toThrow();
		for (const state of STATES) expect(() => checkHostingSetting(WEBSITE, { ...RELEASED_SITE, state, dns: "hold" })).not.toThrow();
	});
});

describe("what each state declares", () => {
	const plan = (state: string, dns: DnsMode = "hold", attachment: PlanAttachment = "code", errorPage = true) =>
		hostingPlan(WEBSITE, { stage: "production-site", state, plan: attachment, dns, errorPage }, "production-site");

	test("off: nothing but the bucket's deploy role (and, for the previews, the expiry and the 404 page); on another stage nothing at all", () => {
		expect(plan("off")).toBeNull();
		expect(declaredHostingResources(WEBSITE, null, "production-site")).toEqual(["SiteDeployRole", "SiteDeployPolicy"]);
		expect(declaredHostingResources(PREVIEWS, null, "preview-site")).toEqual(["PreviewSiteDeployRole", "PreviewSiteDeployPolicy", "PreviewSiteExpiry", "PreviewSiteNotFoundPage"]);
		for (const stage of ["production-runs", "preview-site", "smr-site"]) {
			expect(hostingPlan(WEBSITE, { ...RELEASED_SITE, state: "on" }, stage)).toBeNull();
			expect(declaredHostingResources(WEBSITE, null, stage)).toEqual([]);
		}
		expect(declaredHostingResources(PREVIEWS, null, "production-site")).toEqual([]);
	});

	test("dark, closed and on, with dns hold and live: the distribution enabled from closed, serving in on, the records only with live", () => {
		const expected = {
			dark: { distributionEnabled: false, serve: false, protect: false },
			closed: { distributionEnabled: true, serve: false, protect: true },
			on: { distributionEnabled: true, serve: true, protect: true },
		} as const;
		for (const state of ["dark", "closed", "on"] as const) {
			const held = plan(state, "hold");
			expect(held).toMatchObject({ kind: "website", state, ...expected[state], aliasRecords: false, subscribeInCode: true, errorPage: true });
			// The comment records dns too, which the guard reads back (judgeSiteDns); under CloudFront's 128 characters.
			expect(held?.comment).toBe(`LedgerMath production-site website (ledgermath.com): state=${state} plan=code dns=hold`);
			expect(held?.comment.length).toBeLessThanOrEqual(128);
			expect(declaredHostingResources(WEBSITE, held, "production-site")).not.toContain("SiteAliasA");
			expect(declaredHostingResources(WEBSITE, held, "production-site")).toContain("SiteCertificateRecord1");
		}
		const live = plan("on", "live");
		expect(live?.aliasRecords).toBe(true);
		expect(live?.comment).toBe("LedgerMath production-site website (ledgermath.com): state=on plan=code dns=live");
		expect(declaredHostingResources(WEBSITE, live, "production-site")).toEqual([
			"SiteDeployRole",
			"SiteDeployPolicy",
			"SiteWebAcl",
			"SiteOac",
			"SiteRequestFunction",
			"SiteResponseFunction",
			"SiteNoRouteFunction",
			"SiteCertificate",
			"SiteCertificateRecord0",
			"SiteCertificateRecord1",
			"SiteCertificateValidation",
			"SiteDistribution",
			"SiteAliasA",
			"SiteAliasAAAA",
			"SiteWwwAliasA",
			"SiteWwwAliasAAAA",
			"SiteFreePlan",
			"SiteWatch",
		]);
		expect(declaredHostingResources(WEBSITE, plan("on", "hold", "console"), "production-site")).not.toContain("SiteFreePlan");
		const preview = hostingPlan(PREVIEWS, { ...RELEASED_PREVIEWS, state: "dark" }, "preview-site");
		expect(preview).toMatchObject({ kind: "previews", state: "dark", aliasRecords: true, distributionEnabled: false });
		expect(preview?.comment).toBe("LedgerMath preview-site previews (*.preview.ledgermath.com): state=dark plan=code");
		expect(hostingPlan(PREVIEWS, RELEASED_PREVIEWS, "preview-site")).toMatchObject({ kind: "previews", state: "on", aliasRecords: true, distributionEnabled: true, serve: true });
		expect(declaredHostingResources(PREVIEWS, preview, "preview-site")).toContain("PreviewSiteAliasAAAA");
		expect(declaredHostingResources(PREVIEWS, preview, "preview-site")).not.toContain("PreviewSiteWwwAliasA");
	});

	test("every comment fits CloudFront's 128 characters, and is read back by the guard as the stage's, of its kind alone", () => {
		for (const [distribution, stage] of [
			[WEBSITE_DISTRIBUTION, "production-site"],
			[PREVIEWS_DISTRIBUTION, "preview-site"],
		] as const) {
			for (const state of ["dark", "closed", "on"] as const) {
				for (const attachment of ["code", "console"] as const) {
					const comment = guardedComment(distribution, stage, state, attachment);
					expect(comment.length).toBeLessThanOrEqual(128);
					expect(parseComment(comment, stage, distribution)).toEqual({ state, plan: attachment });
					expect(parseComment(comment, stage)).toBeNull();
					expect(isStageComment(comment, stage, distribution)).toBe(true);
					expect(isStageComment(comment, stage, distribution === WEBSITE_DISTRIBUTION ? PREVIEWS_DISTRIBUTION : WEBSITE_DISTRIBUTION)).toBe(false);
				}
			}
		}
		// The public API's comment is what it was.
		expect(guardedComment(PUBLIC_API_DISTRIBUTION, "production-runs", "on", "code")).toBe(distributionComment("production-runs", "on", "code"));
	});
});

describe("the distribution", () => {
	const refs = {
		bucketDomain: "bucket.s3.us-east-2.amazonaws.com",
		originAccessControlId: "oac",
		webAclArn: "acl",
		requestFunctionArn: "request",
		responseFunctionArn: "response",
		noRouteFunctionArn: "no-route",
		certificateArn: "certificate",
	};
	const plan = (state: string, errorPage = true) => hostingPlan(WEBSITE, { ...RELEASED_SITE, state, dns: "hold", errorPage }, "production-site");

	test("one origin through Origin Access Control, one behaviour: GET and HEAD, plain HTTP redirected, managed policies only, compressed", () => {
		const on = siteDistributionArgs(WEBSITE, refs, plan("on") as NonNullable<ReturnType<typeof plan>>);
		expect(on).toMatchObject({
			enabled: true,
			isIpv6Enabled: true,
			httpVersion: "http2and3",
			priceClass: "PriceClass_All",
			webAclId: "acl",
			aliases: ["ledgermath.com", "www.ledgermath.com"],
			origins: [{ originId: "site-bucket", domainName: "bucket.s3.us-east-2.amazonaws.com", originAccessControlId: "oac" }],
			restrictions: { geoRestriction: { restrictionType: "none" } },
			viewerCertificate: { acmCertificateArn: "certificate", sslSupportMethod: "sni-only", minimumProtocolVersion: "TLSv1.2_2025" },
		});
		expect(on.defaultCacheBehavior).toEqual({
			targetOriginId: "site-bucket",
			viewerProtocolPolicy: "redirect-to-https",
			allowedMethods: ["GET", "HEAD"],
			cachedMethods: ["GET", "HEAD"],
			cachePolicyId: CACHING_OPTIMIZED.id,
			responseHeadersPolicyId: SECURITY_HEADERS_POLICY.id,
			compress: true,
			functionAssociations: [
				{ eventType: "viewer-request", functionArn: "request" },
				{ eventType: "viewer-response", functionArn: "response" },
			],
		});
		expect(Object.keys(on)).not.toContain("orderedCacheBehaviors");
	});

	test("dark and closed: the no-route function alone; on: the request and response functions", () => {
		for (const state of ["dark", "closed"]) {
			const spec = siteDistributionArgs(WEBSITE, refs, plan(state) as NonNullable<ReturnType<typeof plan>>);
			expect(spec.defaultCacheBehavior.functionAssociations).toEqual([{ eventType: "viewer-request", functionArn: "no-route" }]);
			expect(spec.enabled).toBe(state === "closed");
		}
	});

	test("the 404 page for a key that is not there (S3's 403), unless errorPage is false", () => {
		expect(siteDistributionArgs(WEBSITE, refs, plan("on") as NonNullable<ReturnType<typeof plan>>).customErrorResponses).toEqual([
			{ errorCode: 403, responseCode: 404, responsePagePath: "/404.html", errorCachingMinTtl: ERROR_CACHING_MIN_TTL },
		]);
		expect(siteDistributionArgs(WEBSITE, refs, plan("on", false) as NonNullable<ReturnType<typeof plan>>).customErrorResponses).toEqual([]);
		expect(NOT_FOUND_PAGE).toContain("<title>Not found · LedgerMath</title>");
		expect(NOT_FOUND_PAGE).not.toMatch(/<script|<link|src=/);
	});

	test("the certificate covers every name, in us-east-1; the records point the names at the distribution, over what the zone holds", () => {
		expect(siteCertificateArgs(WEBSITE)).toEqual({ region: "us-east-1", domainName: "ledgermath.com", subjectAlternativeNames: ["www.ledgermath.com"], validationMethod: "DNS", keyAlgorithm: "RSA_2048" });
		expect(siteCertificateArgs(PREVIEWS)).toEqual({ region: "us-east-1", domainName: "*.preview.ledgermath.com", validationMethod: "DNS", keyAlgorithm: "RSA_2048" });
		expect(siteAliasRecordArgs(WEBSITE, "AAAA", "d1.cloudfront.net", "Z2FDTNDATAQYW2")).toEqual({
			zoneId: "Z0500689ZI6XOTQED0HL",
			name: "ledgermath.com",
			type: "AAAA",
			aliases: [{ name: "d1.cloudfront.net", zoneId: "Z2FDTNDATAQYW2", evaluateTargetHealth: false }],
			allowOverwrite: true,
		});
		expect(siteAliasRecordArgs(PREVIEWS, "A", "d2.cloudfront.net", "Z2FDTNDATAQYW2")).toMatchObject({ zoneId: "Z0805817163FXJ14Y3OYG", name: "*.preview.ledgermath.com" });
		// www is an alias as the apex is, A and AAAA, over Vercel's A records (www is not a CNAME, which an A record could not be put beside).
		for (const type of ["A", "AAAA"] as const) {
			expect(wwwAliasRecordArgs(type, "d1.cloudfront.net", "Z2FDTNDATAQYW2")).toEqual({
				zoneId: "Z0500689ZI6XOTQED0HL",
				name: "www.ledgermath.com",
				type,
				aliases: [{ name: "d1.cloudfront.net", zoneId: "Z2FDTNDATAQYW2", evaluateTargetHealth: false }],
				allowOverwrite: true,
			});
		}
		// The website's records outlive the stack: back to "hold" leaves them, never nothing.
		expect(STACK).toContain('const keep = { retainOnDelete: kind.kind === "website", dependsOn: [made, ...(bucket instanceof $util.Resource ? [bucket] : [])] };');
	});

	test("the functions given to it are the site's: the request functions route, the response functions add the headers", () => {
		expect(WEBSITE.requestFunctionCode).toBe(SITE_REQUEST_FUNCTION_CODE);
		expect(WEBSITE.responseFunctionCode).toBe(SITE_RESPONSE_FUNCTION_CODE);
		expect(PREVIEWS.requestFunctionCode).toBe(PREVIEW_REQUEST_FUNCTION_CODE);
		expect(STACK).toContain("code: NO_ROUTE_FUNCTION_CODE,");
		expect(NO_ROUTE_FUNCTION_CODE).toContain("return notFound();");
	});
});

describe("the bucket", () => {
	test("no CORS configuration; in on, SST's policy with a grant of GetObject to this one distribution alone", () => {
		expect(siteBucketArgs(null)).toEqual({ cors: false });
		const transform = () => undefined;
		expect(siteBucketArgs(transform)).toEqual({ cors: false, transform: { policy: transform } });
		const sst = JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "s3:*", Principal: "*", Resource: ["arn:aws:s3:::b", "arn:aws:s3:::b/*"], Condition: { Bool: { "aws:SecureTransport": "false" } } }] });
		const granted = JSON.parse(withSiteGrant(sst, "arn:aws:s3:::b", "arn:aws:cloudfront::1:distribution/E1")) as { Statement: Array<Record<string, unknown>> };
		expect(granted.Statement).toHaveLength(2);
		expect(granted.Statement[1]).toEqual({
			Sid: SITE_GRANT_SID,
			Effect: "Allow",
			Principal: { Service: "cloudfront.amazonaws.com" },
			Action: ["s3:GetObject"],
			Resource: ["arn:aws:s3:::b/*"],
			Condition: { StringEquals: { "AWS:SourceArn": "arn:aws:cloudfront::1:distribution/E1" } },
		});
		// Applied twice, one grant.
		expect((JSON.parse(withSiteGrant(JSON.stringify(granted), "arn:aws:s3:::b", "x")) as { Statement: unknown[] }).Statement).toHaveLength(2);
	});

	test("each preview goes 30 days after its last upload; the root, where the 404 page is, is kept", () => {
		expect(PREVIEW_LIFECYCLE_RULES).toEqual([{ id: "previews-after-30-days", status: "Enabled", filter: { prefix: "pr-" }, expiration: { days: 30 } }]);
	});

	test("the cache times the upload gives each object", () => {
		expect(IMMUTABLE_CACHE_CONTROL).toBe("public, max-age=31536000, immutable");
		expect(PAGE_CACHE_CONTROL).toBe("public, max-age=0, s-maxage=31536000, must-revalidate");
		// A preview's: no edge keeps one past a fraction of the bucket's 30 days.
		expect(PREVIEW_PAGE_CACHE_CONTROL).toBe("public, max-age=0, s-maxage=300, must-revalidate");
		expect(PREVIEW_ASSET_CACHE_CONTROL).toBe("public, max-age=86400, immutable");
	});
});

describe("the web ACL", () => {
	test("the API's rules with the site's limits, all of it what the Free plan was seen to accept", () => {
		const rules = siteWebAclRules(siteNames("ledgermath", "production-site").webAcl);
		const refusals = freePlanRefusals(rules);
		if (refusals.length > 0) throw new Error(freePlanMessage(refusals));
		const limits = rules.flatMap((rule) => ("rateBasedStatement" in rule.statement ? [rule.statement.rateBasedStatement] : []));
		expect(limits.map((limit) => [limit.aggregateKeyType, limit.limit, limit.evaluationWindowSec])).toEqual([
			["IP", 2_000, 300],
			["CONSTANT", 50_000, 300],
		]);
		expect(SITE_RATE_LIMIT).toEqual({ requests: 2_000, windowSeconds: 300 });
		expect(SITE_TOTAL_RATE_LIMIT).toEqual({ requests: 50_000, windowSeconds: 300 });
		expect(WEB_ACL_DESCRIPTION_PATTERN.test(SITE_WEB_ACL_DESCRIPTION)).toBe(true);
		expect(siteNames("ledgermath", "production-site")).toEqual({
			webAcl: "ledgermath-production-site-site",
			originAccessControl: "ledgermath-production-site-site",
			requestFunction: "ledgermath-production-site-site-request",
			responseFunction: "ledgermath-production-site-site-response",
			noRouteFunction: "ledgermath-production-site-site-no-route",
		});
	});
});

describe("the deploy roles", () => {
	const provider = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com";

	test("the website's: a job of this repository on main alone", () => {
		expect(deployTrustPolicy(WEBSITE, provider)).toEqual({
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Principal: { Federated: provider },
					Action: ["sts:AssumeRoleWithWebIdentity"],
					Condition: { StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com", "token.actions.githubusercontent.com:sub": "repo:smrdotgg/ledgermath:ref:refs/heads/main" } },
				},
			],
		});
	});

	test("the previews': a pull request's job of this repository alone (GitHub gives a fork's none)", () => {
		expect(deployTrustPolicy(PREVIEWS, provider).Statement[0]?.Condition?.StringEquals?.["token.actions.githubusercontent.com:sub"]).toBe("repo:smrdotgg/ledgermath:pull_request");
	});

	test("may list the bucket, read, write and delete its keys (the previews' under pr-*/ alone), and invalidate this one distribution", () => {
		expect(deployPolicy(WEBSITE, "arn:aws:s3:::site", "arn:aws:cloudfront::1:distribution/E1")).toEqual({
			Version: "2012-10-17",
			Statement: [
				{ Effect: "Allow", Action: ["s3:ListBucket"], Resource: ["arn:aws:s3:::site"] },
				{ Effect: "Allow", Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource: ["arn:aws:s3:::site/*"] },
				{ Effect: "Allow", Action: ["cloudfront:CreateInvalidation"], Resource: ["arn:aws:cloudfront::1:distribution/E1"] },
			],
		});
		expect(deployPolicy(PREVIEWS, "arn:aws:s3:::previews", null)).toEqual({
			Version: "2012-10-17",
			Statement: [
				{ Effect: "Allow", Action: ["s3:ListBucket"], Resource: ["arn:aws:s3:::previews"] },
				{ Effect: "Allow", Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource: ["arn:aws:s3:::previews/pr-*/*"] },
			],
		});
	});

	test("the stack looks up the account's GitHub OIDC provider and never makes one", () => {
		expect(STACK).toContain("aws.iam.getOpenIdConnectProviderOutput({ url: GITHUB_OIDC_URL })");
		expect(STACK).not.toContain("new aws.iam.OpenIdConnectProvider");
	});
});

describe("the website's records follow a distribution that already serves (judgeSiteDns)", () => {
	const DOMAIN = "d111abcdef8.cloudfront.net";
	const present = (state: "dark" | "closed" | "on", options: { enabled?: boolean; status?: string; dns?: "hold" | "live" } = {}): Deployed => {
		const dns = options.dns ?? "hold";
		const comment = guardedComment(WEBSITE_DISTRIBUTION, "production-site", state, "code", dns);
		return { kind: "present", recorded: { state, plan: "code", dns }, id: "E1", arn: "arn:aws:cloudfront::1:distribution/E1", comment, enabled: options.enabled ?? state !== "dark", status: options.status ?? "Deployed", domainName: DOMAIN };
	};
	const none = { kind: "read" as const, records: [] };

	test("dns live straight from dark, or from nothing, is refused: on with hold first", () => {
		for (const deployed of [present("dark"), present("closed"), { kind: "absent" } as Deployed]) {
			const judged = judgeSiteDns(deployed, { state: "on", dns: "live" }, null);
			expect(judged.allowed).toBe(false);
			expect(judged.reason).toContain('deploy "on" with dns "hold", wait until it is Deployed, check the site through its cloudfront.net name, then deploy dns "live"');
		}
	});

	test("dns live is refused while the distribution is disabled (the watch's doing) or still reaching its edges", () => {
		expect(judgeSiteDns(present("on", { enabled: false }), { state: "on", dns: "live" }, null, serving).allowed).toBe(false);
		expect(judgeSiteDns(present("on", { status: "InProgress" }), { state: "on", dns: "live" }, null, serving).allowed).toBe(false);
		expect(judgeSiteDns({ kind: "unknown", reason: "x" }, { state: "on", dns: "live" }, null, serving).allowed).toBe(false);
	});

	const serving = judgeOriginProbe("200 text/html; charset=utf-8");

	test("on with hold, enabled and Deployed, may go live once the site answers through it; live may stay live", () => {
		expect(judgeSiteDns(present("on"), { state: "on", dns: "live" }, null, serving)).toMatchObject({ allowed: true });
		// Already live: no probe is made, and none is needed.
		expect(judgeSiteDns(present("on", { dns: "live" }), { state: "on", dns: "live" }, null, null)).toMatchObject({ allowed: true });
	});

	test("hold to live is refused onto an empty bucket, or a site that does not answer through the distribution", () => {
		// The bucket empty: S3's 403, answered with the 404 page.
		const empty = judgeSiteDns(present("on"), { state: "on", dns: "live" }, null, judgeOriginProbe("404 text/html; charset=utf-8"));
		expect(empty.allowed).toBe(false);
		expect(empty.reason).toContain("does not yet serve the site through them (https://ledgermath.com/ through the distribution answered 404, text/html, not 200 text/html)");
		expect(empty.reason).toContain("Upload the build (site/deploy/upload-aws.ts)");
		expect(judgeSiteDns(present("on"), { state: "on", dns: "live" }, null, judgeOriginProbe("403 application/xml")).allowed).toBe(false);
		expect(judgeSiteDns(present("on"), { state: "on", dns: "live" }, null, judgeOriginProbe("200 text/plain")).allowed).toBe(false);
		expect(judgeSiteDns(present("on"), { state: "on", dns: "live" }, null, null).allowed).toBe(false);
	});

	test("the probe: https://ledgermath.com/ connected to the distribution, its status and type; a curl that fails is not serving", () => {
		expect(originProbeArgs("d111abcdef8.cloudfront.net")).toEqual([
			"-sS", "-o", "/dev/null", "--max-time", "20", "-w", "%{http_code} %{content_type}",
			"--connect-to", "ledgermath.com:443:d111abcdef8.cloudfront.net:443", "https://ledgermath.com/",
		]);
		expect(judgeOriginProbe("200 text/html; charset=utf-8")).toEqual({ kind: "serving", detail: "https://ledgermath.com/ through the distribution answered 200, text/html" });
		expect(judgeOriginProbe("000 ").kind).toBe("not serving");
		const ran: string[][] = [];
		expect(probeOrigin((args) => (ran.push(args), "200 text/html"), DOMAIN).kind).toBe("serving");
		expect(ran[0]?.at(-1)).toBe("https://ledgermath.com/");
		expect(
			probeOrigin(() => {
				throw new Error("curl: (6) Could not resolve host\nmore");
			}, DOMAIN),
		).toEqual({ kind: "not serving", detail: "curl failed: curl: (6) Could not resolve host" });
		expect(probeOrigin(() => "200 text/html", undefined).kind).toBe("not serving");
	});

	test("from on with live, dark (or closed, or off) is refused while the zone still points at it", () => {
		const still = { kind: "read" as const, records: ["ledgermath.com A", "ledgermath.com AAAA", "www.ledgermath.com CNAME"] };
		for (const state of ["dark", "closed", "off"] as const) {
			const judged = judgeSiteDns(present("on", { dns: "live" }), { state, dns: "hold" }, still);
			expect(judged.allowed).toBe(false);
			expect(judged.reason).toContain("still send readers to distribution E1");
		}
	});

	test("recovery after the watch disables a live distribution: dark is allowed once the records point elsewhere", () => {
		// The watch disabled it: the comment still says "on" and dns "live".
		const disabled = present("on", { dns: "live", enabled: false });
		expect(judgeSiteDns(disabled, { state: "dark", dns: "hold" }, none)).toMatchObject({ allowed: true });
		// The shared guard asks for "dark" first, and allows it.
		expect(judgeTransition(disabled, { state: "dark", plan: "code" }, null, WEBSITE_DISTRIBUTION).allowed).toBe(true);
		// While the records still point at it, the zone says so, and dark is refused.
		expect(judgeSiteDns(disabled, { state: "dark", dns: "hold" }, { kind: "read", records: ["ledgermath.com A"] }).allowed).toBe(false);
		// Re-enabled straight to live is refused: on with hold, Deployed, first.
		expect(judgeSiteDns(disabled, { state: "on", dns: "live" }, null, serving).allowed).toBe(false);
	});

	test("back to hold keeps the records, so dark is refused while one still sends readers to the distribution", () => {
		const back = judgeSiteDns(present("on", { dns: "live" }), { state: "on", dns: "hold" }, null);
		expect(back.allowed).toBe(true);
		expect(back.warnings).toEqual([expect.stringContaining("they still point at distribution E1 until changed by hand")]);
		const pointing = { kind: "read" as const, records: ["ledgermath.com A", "www.ledgermath.com CNAME"] };
		const dark = judgeSiteDns(present("on"), { state: "dark", dns: "hold" }, pointing);
		expect(dark.allowed).toBe(false);
		expect(dark.reason).toContain("ledgermath.com A, www.ledgermath.com CNAME still send readers to distribution E1");
		expect(judgeSiteDns(present("on"), { state: "dark", dns: "hold" }, { kind: "unknown", reason: "AccessDenied" })).toMatchObject({ allowed: false, reason: expect.stringContaining("cannot be told (AccessDenied)") });
		expect(judgeSiteDns(present("on"), { state: "dark", dns: "hold" }, none).allowed).toBe(true);
		// With nothing deployed, nothing to point at: the first dark deploy reads no zone.
		expect(judgeSiteDns({ kind: "absent" }, { state: "dark", dns: "hold" }, null).allowed).toBe(true);
	});

	test("the records found: an alias or CNAME of the apex or www to the distribution, and nothing else", () => {
		const page = {
			ResourceRecordSets: [
				{ Name: "ledgermath.com.", Type: "A", AliasTarget: { DNSName: `${DOMAIN}.`, HostedZoneId: "Z2FDTNDATAQYW2" } },
				{ Name: "ledgermath.com.", Type: "AAAA", AliasTarget: { DNSName: "D111ABCDEF8.cloudfront.net" } },
				{ Name: "ledgermath.com.", Type: "CAA", ResourceRecords: [{ Value: '0 issue "amazon.com"' }] },
				{ Name: "www.ledgermath.com.", Type: "CNAME", ResourceRecords: [{ Value: DOMAIN }] },
				{ Name: "\\052.ledgermath.com.", Type: "CNAME", ResourceRecords: [{ Value: DOMAIN }] },
				{ Name: "api.ledgermath.com.", Type: "A", AliasTarget: { DNSName: `${DOMAIN}.` } },
			],
		};
		expect(recordsPointingAt([page], DOMAIN)).toEqual(["ledgermath.com A", "ledgermath.com AAAA", "www.ledgermath.com CNAME"]);
		expect(recordsPointingAt([{ ResourceRecordSets: [{ Name: "ledgermath.com.", Type: "A", ResourceRecords: [{ Value: "216.198.79.1" }] }, { Name: "www.ledgermath.com.", Type: "CNAME", ResourceRecords: [{ Value: "cname.vercel-dns-017.com" }] }] }], DOMAIN)).toEqual([]);
		expect(() => recordsPointingAt([{}], DOMAIN)).toThrow("no ResourceRecordSets");
	});

	test("the zone read a page at a time, from the website's zone; a failure is unknown, never none", () => {
		const calls: string[][] = [];
		const pages = [
			{ ResourceRecordSets: [{ Name: "a.ledgermath.com.", Type: "A" }], IsTruncated: true, NextRecordName: "ledgermath.com.", NextRecordType: "A" },
			{ ResourceRecordSets: [{ Name: "ledgermath.com.", Type: "A", AliasTarget: { DNSName: `${DOMAIN}.` } }], IsTruncated: false },
		];
		const read = readSitePointing((args) => {
			calls.push(args);
			return pages[calls.length - 1];
		}, DOMAIN);
		expect(read).toEqual({ kind: "read", records: ["ledgermath.com A"] });
		expect(calls[0]).toEqual(["route53", "list-resource-record-sets", "--hosted-zone-id", "Z0500689ZI6XOTQED0HL", "--no-paginate"]);
		expect(calls[1]?.slice(-4)).toEqual(["--start-record-name", "ledgermath.com.", "--start-record-type", "A"]);
		expect(
			readSitePointing(() => {
				throw new Error("An error occurred (AccessDenied)\nmore");
			}, DOMAIN),
		).toEqual({ kind: "unknown", reason: "An error occurred (AccessDenied)" });
		expect(readSitePointing(() => ({ IsTruncated: true }), DOMAIN).kind).toBe("unknown");
		expect(readSitePointing(() => pages[1], undefined).kind).toBe("unknown");
	});

	test("the stack judges the website's records with what is deployed and what the zone says, and reads the zone only to stop serving", () => {
		expect(STACK).toContain('const pointing = deployed.kind === "present" && site.state !== "on" ? readSitePointing(cli, deployed.domainName) : null;');
		expect(STACK).toContain('const origin = site.dns === "live" && deployed.kind === "present" && deployed.recorded.dns !== "live" ? probeOrigin(curl, deployed.domainName) : null;');
		expect(STACK).toContain("const dns = judgeSiteDns(deployed, site, pointing, origin);");
	});
});

describe("the data API's guard and watch, judging the website's distributions", () => {
	const summary = (id: string, comment: string, enabled: boolean, status = "Deployed") => ({ id, arn: `arn:aws:cloudfront::1:distribution/${id}`, comment, enabled, status });
	const dark = guardedComment(WEBSITE_DISTRIBUTION, "production-site", "dark", "code");

	test("finds the stage's distribution by the website's comment, and not the API's or the previews'", () => {
		const managed = { kind: "one" as const, id: "E1", arn: "arn:aws:cloudfront::1:distribution/E1", comment: dark };
		const listed = [summary("E1", dark, false), summary("E2", "LedgerMath production-runs public API (api.ledgermath.com): state=on plan=code", true)];
		expect(findDeployed(listed, "production-site", managed, WEBSITE_DISTRIBUTION)).toMatchObject({ kind: "present", recorded: { state: "dark", plan: "code" } });
		expect(findDeployed([summary("E9", dark, false)], "production-site", { kind: "none" }, WEBSITE_DISTRIBUTION)).toMatchObject({
			kind: "unknown",
			reason: expect.stringContaining("distribution E9 says it is production-site's website"),
		});
		// The stage's state records the distribution under the kind's name.
		const checkpoint = (name: string) => ({
			version: 3,
			checkpoint: { latest: { resources: [{ type: "aws:cloudfront/distribution:Distribution", urn: `urn:pulumi:production-site::ledgermath::aws:cloudfront/distribution:Distribution::${name}`, id: "E1", outputs: { arn: "a", comment: dark } }] } },
		});
		expect(managedDistribution(checkpoint("SiteDistribution"), WEBSITE_DISTRIBUTION.resourceName)).toEqual({ kind: "one", id: "E1", arn: "a", comment: dark });
		expect(managedDistribution(checkpoint("SiteDistribution"))).toEqual({ kind: "none" });
	});

	test("reads dns back from the website's comment; the API's comment, with none, reads as before", () => {
		expect(parseComment(guardedComment(WEBSITE_DISTRIBUTION, "production-site", "on", "code", "live"), "production-site", WEBSITE_DISTRIBUTION)).toEqual({ state: "on", plan: "code", dns: "live" });
		expect(parseComment(dark, "production-site", WEBSITE_DISTRIBUTION)).toEqual({ state: "dark", plan: "code" });
		expect(parseComment("LedgerMath production-site website (ledgermath.com): state=on plan=code dns=maybe", "production-site", WEBSITE_DISTRIBUTION)).toBeNull();
		expect(parseComment("LedgerMath production-runs public API (api.ledgermath.com): state=on plan=code", "production-runs")).toEqual({ state: "on", plan: "code" });
	});

	test("the same transitions, the messages naming the website's switch", () => {
		const present = (state: "dark" | "on", enabled: boolean): Deployed => ({ kind: "present", recorded: { state, plan: "code" }, ...summary("E1", guardedComment(WEBSITE_DISTRIBUTION, "production-site", state, "code"), enabled) });
		expect(judgeTransition({ kind: "absent" }, { state: "on", plan: "code" }, null, WEBSITE_DISTRIBUTION).allowed).toBe(false);
		expect(judgeTransition({ kind: "absent" }, { state: "dark", plan: "code" }, null, WEBSITE_DISTRIBUTION).allowed).toBe(true);
		const off = judgeTransition(present("on", true), { state: "off", plan: "code" }, null, WEBSITE_DISTRIBUTION);
		expect(off.allowed).toBe(false);
		expect(off.reason).toContain('Deploy with SITE_HOSTING.state "dark" (infra/site/site-hosting.ts) first');
		const verdict = { active: true, reason: "the FREE plan p is ACTIVE", subscriptionArn: "p", tier: "FREE", warnings: [] };
		expect(judgeTransition(present("dark", false), { state: "on", plan: "code" }, verdict, WEBSITE_DISTRIBUTION).allowed).toBe(true);
		expect(judgeTransition(present("dark", false), { state: "on", plan: "code" }, { ...verdict, active: false }, WEBSITE_DISTRIBUTION).allowed).toBe(false);
	});

	test("the website needs a protected stage; the previews, in the development account, do not; neither is deployed in dev mode", () => {
		expect(stageRefusals("dark", { protect: false, dev: false }, WEBSITE_DISTRIBUTION)).toEqual([expect.stringContaining("The website is made only on a stage whose app settings in sst.config.ts say protect: true")]);
		expect(stageRefusals("dark", { protect: true, dev: false }, WEBSITE_DISTRIBUTION)).toEqual([]);
		expect(stageRefusals("on", { protect: false, dev: false }, PREVIEWS_DISTRIBUTION)).toEqual([]);
		expect(stageRefusals("dark", { protect: false, dev: true }, PREVIEWS_DISTRIBUTION)).toEqual([expect.stringContaining('sst dev only with PREVIEW_HOSTING.state "off"')]);
		expect(siteStageApp("production-site").protect).toBe(true);
	});

	test("the watch is told which kind it watches; unset, the API's", async () => {
		expect(watchedDistribution(undefined)).toBe(PUBLIC_API_DISTRIBUTION);
		expect(watchedDistribution("")).toBe(PUBLIC_API_DISTRIBUTION);
		expect(watchedDistribution("website")).toBe(WEBSITE_DISTRIBUTION);
		expect(watchedDistribution("previews")).toBe(PREVIEWS_DISTRIBUTION);
		expect(() => watchedDistribution("site")).toThrow('LEDGERMATH_WATCHED is "site"');
		expect(STACK).toContain("LEDGERMATH_WATCHED: kind.kind,");
		// A closed website within its grace is read as closed (the website's comment), and left alone.
		const now = new Date("2026-12-03T12:00:00Z");
		const clients: WatchClients = {
			getDistribution: async () => ({ enabled: true, status: "Deployed", comment: guardedComment(WEBSITE_DISTRIBUTION, "production-site", "closed", "code"), lastModified: new Date(now.getTime() - 60_000) }),
			listSubscriptions: async () => [],
			disable: async () => true,
			readMarker: async () => null,
			writeMarker: async () => {},
			clearMarker: async () => {},
		};
		const config = { stage: "production-site", distributionArn: "arn:aws:cloudfront::1:distribution/E1" };
		expect((await watchOnce(clients, { ...config, distribution: WEBSITE_DISTRIBUTION }, now)).action).toBe("none");
		// Read as the API's, the same comment records nothing, and the distribution is disabled.
		expect((await watchOnce(clients, config, now)).action).toBe("disabled");
	});

	test("the deploy says what it made and what comes next", () => {
		const darkPlan = hostingPlan(WEBSITE, { ...RELEASED_SITE, state: "dark", dns: "hold" }, "production-site");
		if (darkPlan === null) throw new Error("no plan");
		expect(hostingReminder(WEBSITE, darkPlan, "tabot-production").join("\n")).toContain('then set SITE_HOSTING.state to "on", commit, and deploy');
		const onPlan = hostingPlan(WEBSITE, { ...RELEASED_SITE, state: "on", dns: "hold" }, "production-site");
		if (onPlan === null) throw new Error("no plan");
		expect(hostingReminder(WEBSITE, onPlan, undefined).join("\n")).toContain("curl --resolve ledgermath.com:443:");
	});
});
