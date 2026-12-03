/**
 * The website on AWS (issue #119): the pages built from site/, in a private
 * S3 bucket, behind an Amazon CloudFront distribution on the Free flat-rate
 * pricing plan, the host the data API has (ADR-0031, infra/runs/public-blobs.ts),
 * so that the bill never depends on what strangers download. Two of them,
 * each in a -site stage of its own (infra/site/stages.ts), which deploying
 * can never touch a -runs stage:
 *
 *   website   production-site, in the production account: https://ledgermath.com
 *             and www.ledgermath.com (which redirects to it). SITE_HOSTING.
 *   previews  preview-site, in the development account: each pull request's
 *             build at https://pr-<number>.preview.ledgermath.com, under the
 *             bucket's prefix pr-<number>/, gone 30 days after it was last
 *             uploaded. PREVIEW_HOSTING.
 *
 * Each has the API's switch, with the same states, judged by the same guard
 * (infra/runs/public-blobs-guard.ts, given the GuardedDistribution below) and
 * watched by the same watch (infra/runs/plan-watch.ts), so that an enabled
 * distribution never serves off an ACTIVE plan:
 *
 *   off     no distribution, certificate, web ACL, function or watch. The
 *           bucket and the deploy role are there in every state, so a build
 *           can be uploaded before anything serves it.
 *   dark    everything made, the distribution disabled, and the bucket
 *           granting it nothing; the deploy subscribes it to the Free plan
 *           (plan "code").
 *   closed  only if AWS will not subscribe a disabled distribution: enabled,
 *           and 404 to every request from a function.
 *   on      it serves: the request and response functions (site-functions.ts),
 *           and the bucket's policy lets this one distribution GetObject.
 *
 * The website has a second switch, SITE_HOSTING.dns, for the move from
 * Vercel with no moment without an answer:
 *
 *   hold    the certificate for ledgermath.com and www.ledgermath.com is
 *           made and validated in the zone, and the distribution carries both
 *           names, but the zone's records for them are left as they are:
 *           Vercel's. The distribution can be tried at its own addresses
 *           (curl --resolve ledgermath.com:443:<an address of it>).
 *   live    the deploy writes the zone's records for both names, over what is
 *           there (allowOverwrite): ledgermath.com and www.ledgermath.com,
 *           each A and AAAA, an alias of the distribution, over Vercel's A
 *           records. www is A records, not Vercel's CNAME, since that CNAME's
 *           target's CAA record kept ACM from validating the certificate
 *           (#119); were it a CNAME again, the A alias could not be put
 *           beside it.
 *           Only with the state "on" (checkSiteSetting). The records are kept
 *           when taken out of the stack (retainOnDelete): going back to "hold"
 *           leaves them pointing at the distribution, never at nothing, and
 *           moving back to Vercel is writing Vercel's records again, by hand.
 *
 * What the Free plan allows, and so what this uses: one cache behaviour (of
 * the plan's 5), AWS managed cache and response-headers policies only
 * (CachingOptimized, SecurityHeadersPolicy), CloudFront Functions, Origin
 * Access Control, invalidations, HTTP/3, a certificate, and a web ACL of the
 * two managed groups and two rate rules the plan was seen to accept
 * (tests/free-plan-waf.ts). Whether the plan takes a custom error response
 * (an address with no file answered with /404.html, as 404) and a wildcard
 * name (the previews') AWS's page does not say (#119, step 1): errorPage
 * turns the first off in the setting; a refusal of the second stops the
 * previews' deploy, and the choice is made again.
 *
 * Plain data: no SST global is used, so tests can import it.
 * infra/site/site-stack.ts makes the resources from it.
 */

import type { PolicyDocument, PolicyStatement } from "../runs/github-role";
import { GITHUB_OIDC_AUDIENCE, GITHUB_REF, GITHUB_REPOSITORY } from "../runs/github-role";
import {
	CACHING_OPTIMIZED,
	type DeployedState,
	GLOBAL_REGION,
	type ManagedPolicy,
	PLAN_ATTACHMENTS,
	type PlanAttachment,
	type PublicApiState,
	STATES,
	TLS_POLICY,
	type WebAclRule,
	webAclRules,
} from "../runs/public-blobs";
import { type AwsCli, type Deployed, type GuardedDistribution, guardedComment } from "../runs/public-blobs-guard";
import {
	PREVIEW_REQUEST_FUNCTION_CODE,
	PREVIEW_RESPONSE_FUNCTION_CODE,
	PREVIEW_ZONE,
	SITE_HOST,
	SITE_REQUEST_FUNCTION_CODE,
	SITE_RESPONSE_FUNCTION_CODE,
	WWW_HOST,
} from "./site-functions";
import { PREVIEW_SITE_STAGE, PRODUCTION_SITE_STAGE } from "./stages";

export type HostingState = PublicApiState;

/** Whether the zone's records for ledgermath.com and www.ledgermath.com are the stack's (live) or left as they are (hold). */
export type DnsMode = "hold" | "live";
export const DNS_MODES: readonly DnsMode[] = ["hold", "live"];

export interface SiteHostingSetting {
	/** The one stage that may serve ledgermath.com. */
	stage: typeof PRODUCTION_SITE_STAGE;
	state: HostingState;
	plan: PlanAttachment;
	dns: DnsMode;
	/** An address with no file is answered with /404.html, as 404 (a custom error response). False if the Free plan refuses it. */
	errorPage: boolean;
}

export interface PreviewHostingSetting {
	/** The one stage that may serve the previews. */
	stage: typeof PREVIEW_SITE_STAGE;
	state: HostingState;
	plan: PlanAttachment;
	errorPage: boolean;
}

/**
 * The website's switch. Committed, not an environment variable, as
 * PUBLIC_API is, so that a deploy that forgot a variable cannot take the site
 * down; its type is the interface, not the literal, so the type check sees
 * every branch. Each commit that changes it also changes the test that pins
 * it (tests/site-hosting.test.ts, RELEASED_SITE).
 *
 * "on" with dns "live": the distribution, deployed "on" with dns "hold", its
 * Free plan ACTIVE and the build uploaded and checked through its own
 * cloudfront.net name (judgeSiteDns), now answers for ledgermath.com and
 * www.ledgermath.com: the zone's records for both are its aliases, over
 * Vercel's.
 */
export const SITE_HOSTING: SiteHostingSetting = {
	stage: "production-site",
	state: "on",
	plan: "code",
	dns: "live",
	errorPage: true,
};

/** The previews' switch, as SITE_HOSTING (RELEASED_PREVIEWS in the same test). */
export const PREVIEW_HOSTING: PreviewHostingSetting = {
	stage: "preview-site",
	state: "on",
	plan: "code",
	errorPage: true,
};

/** ledgermath.com's hosted zone, in the production account (#119, step 2). */
export const SITE_ZONE_ID = "Z0500689ZI6XOTQED0HL";
/** preview.ledgermath.com's hosted zone, in the development account, delegated from SITE_ZONE_ID. */
export const PREVIEW_ZONE_ID = "Z0805817163FXJ14Y3OYG";
/** The previews' one name on the distribution and the certificate. */
export const PREVIEW_WILDCARD = `*.${PREVIEW_ZONE}`;

/** The two kinds of distribution, by the name LEDGERMATH_WATCHED gives the watch (infra/runs/plan-watch-handler.ts). */
export type HostingKind = "website" | "previews";

export const WEBSITE_DISTRIBUTION: GuardedDistribution = {
	label: "website",
	domain: SITE_HOST,
	resourceName: "SiteDistribution",
	setting: "SITE_HOSTING",
	settingFile: "infra/site/site-hosting.ts",
	needsProtectedStage: true,
};

export const PREVIEWS_DISTRIBUTION: GuardedDistribution = {
	label: "previews",
	domain: PREVIEW_WILDCARD,
	resourceName: "PreviewSiteDistribution",
	setting: "PREVIEW_HOSTING",
	settingFile: "infra/site/site-hosting.ts",
	// In the development account, removed with its stage: `sst remove` may take it down.
	needsProtectedStage: false,
};

export const WATCHED_SITE_DISTRIBUTIONS: Readonly<Record<HostingKind, GuardedDistribution>> = { website: WEBSITE_DISTRIBUTION, previews: PREVIEWS_DISTRIBUTION };

/**
 * The per-address rate limit: 2,000 requests in any 5 minutes. A visit to the
 * home page is about 20 requests and to a documentation page about 35, each
 * loading the other pages' chunks ahead (ADR-0037), and a browser then holds
 * the hashed files for a year; so one reader, or an office behind one
 * address, is far from it. A runaway loop passes it within a minute.
 */
export const SITE_RATE_LIMIT = { requests: 2_000, windowSeconds: 300 } as const;

/**
 * The limit on all requests together: 50,000 in any 5 minutes, about 166 a
 * second, some 1,400 first visits in 5 minutes. The API's 6,000 would turn
 * readers away on a busy day (#119, "Needs the maintainer", 3). It guards S3's
 * bill against a flood the per-address rule does not see; the plan's own
 * allowance (1,000,000 requests a month) is never billed past.
 */
export const SITE_TOTAL_RATE_LIMIT = { requests: 50_000, windowSeconds: 300 } as const;

/** The managed response-headers policy: X-Content-Type-Options, Referrer-Policy, HSTS, X-Frame-Options, X-XSS-Protection on every answer, errors included, which the response function does not see. */
export const SECURITY_HEADERS_POLICY: ManagedPolicy = { name: "SecurityHeadersPolicy", id: "67f7725c-6f97-4210-82d7-5512b31e9d03" };

/**
 * Each object's Cache-Control, set by the upload (site/deploy/upload-aws.ts):
 * a file named for its content (assets/<name>-<hash>.<ext>) is kept a year
 * and never asked for again; everything else (pages, Markdown, llms.txt, the
 * 404 page) is asked for again by a browser every time, and kept at the edge
 * until the deploy's invalidation (s-maxage, which CachingOptimized honours
 * up to its maximum of a year).
 */
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const PAGE_CACHE_CONTROL = "public, max-age=0, s-maxage=31536000, must-revalidate";
/**
 * A preview's files: the bucket deletes each PREVIEW_EXPIRY_DAYS after it was
 * last written, so no edge may keep one for a year as the website's are kept.
 * A page (and every file not named for its content) five minutes at the
 * edge, revalidated by browsers; a hashed file of assets/ a day.
 */
export const PREVIEW_PAGE_CACHE_CONTROL = "public, max-age=0, s-maxage=300, must-revalidate";
export const PREVIEW_ASSET_CACHE_CONTROL = "public, max-age=86400, immutable";

/** The page an address with no file is answered with, as 404, and how long CloudFront keeps that answer. */
export const NOT_FOUND_KEY = "404.html";
export const ERROR_CACHING_MIN_TTL = 60;

/** How long a preview is kept after it was last uploaded: a lifecycle rule on the bucket's pr- prefix. */
export const PREVIEW_EXPIRY_DAYS = 30;
/** The prefix every preview's keys are under: pr-<number>/. */
export const PREVIEW_PREFIX = "pr-";

/** What each kind of hosting is, beyond its setting. */
export interface HostingKindSpec {
	kind: HostingKind;
	distribution: GuardedDistribution;
	/** The names the distribution carries, and its certificate covers (the first is the certificate's domain). */
	aliases: readonly string[];
	zoneId: string;
	/** Resource names in the stage. */
	resourcePrefix: "Site" | "PreviewSite";
	/** The GitHub OIDC token's `sub` the deploy role trusts. */
	deploySubject: string;
	/** What the deploy role may write and delete, under the bucket. */
	writableKeys: string;
	/** What an invalidation of a deploy names. */
	invalidationPaths: string;
	requestFunctionCode: string;
	responseFunctionCode: string;
}

export const WEBSITE: HostingKindSpec = {
	kind: "website",
	distribution: WEBSITE_DISTRIBUTION,
	aliases: [SITE_HOST, WWW_HOST],
	zoneId: SITE_ZONE_ID,
	resourcePrefix: "Site",
	deploySubject: `repo:${GITHUB_REPOSITORY}:ref:${GITHUB_REF}`,
	writableKeys: "*",
	invalidationPaths: "/*",
	requestFunctionCode: SITE_REQUEST_FUNCTION_CODE,
	responseFunctionCode: SITE_RESPONSE_FUNCTION_CODE,
};

export const PREVIEWS: HostingKindSpec = {
	kind: "previews",
	distribution: PREVIEWS_DISTRIBUTION,
	aliases: [PREVIEW_WILDCARD],
	zoneId: PREVIEW_ZONE_ID,
	resourcePrefix: "PreviewSite",
	// A pull_request run of a branch of this repository. GitHub gives a fork's pull request no OIDC token at all.
	deploySubject: `repo:${GITHUB_REPOSITORY}:pull_request`,
	writableKeys: `${PREVIEW_PREFIX}*/*`,
	invalidationPaths: `/${PREVIEW_PREFIX}<number>/*`,
	requestFunctionCode: PREVIEW_REQUEST_FUNCTION_CODE,
	responseFunctionCode: PREVIEW_RESPONSE_FUNCTION_CODE,
};

/** The setting of either kind, as checkHostingSetting reads it. */
export interface HostingSetting {
	stage: string;
	state: HostingState;
	plan: PlanAttachment;
	errorPage: boolean;
	/** The website's alone. */
	dns?: DnsMode;
}

/**
 * Throws unless the setting is one the code knows (an object; a state of
 * STATES; a plan of PLAN_ATTACHMENTS; errorPage a boolean; for the website, dns
 * one of DNS_MODES, and "live" only while "on", since the records would
 * otherwise send readers to a distribution that serves nothing) and names its
 * kind's one stage, in every state.
 */
export function checkHostingSetting(kind: HostingKindSpec, setting: unknown): asserts setting is HostingSetting {
	const name = kind.distribution.setting;
	const stage = kind.kind === "website" ? PRODUCTION_SITE_STAGE : PREVIEW_SITE_STAGE;
	if (typeof setting !== "object" || setting === null) throw new Error(`${name} is not an object: ${JSON.stringify(setting)}`);
	const s = setting as Record<string, unknown>;
	if (!STATES.some((known) => known === s.state)) throw new Error(`${name}.state is ${JSON.stringify(s.state)}, which is none of ${STATES.map((known) => `"${known}"`).join(", ")} (infra/site/site-hosting.ts)`);
	if (!PLAN_ATTACHMENTS.some((known) => known === s.plan)) {
		throw new Error(`${name}.plan is ${JSON.stringify(s.plan)}, which is none of ${PLAN_ATTACHMENTS.map((known) => `"${known}"`).join(", ")} (infra/site/site-hosting.ts)`);
	}
	if (typeof s.errorPage !== "boolean") throw new Error(`${name}.errorPage is ${JSON.stringify(s.errorPage)}, not true or false (infra/site/site-hosting.ts)`);
	if (kind.kind === "website") {
		if (!DNS_MODES.some((known) => known === s.dns)) throw new Error(`${name}.dns is ${JSON.stringify(s.dns)}, which is none of ${DNS_MODES.map((known) => `"${known}"`).join(", ")} (infra/site/site-hosting.ts)`);
		if (s.dns === "live" && s.state !== "on") {
			throw new Error(
				`${name}.dns is "live" with the state "${String(s.state)}": the records of ${SITE_HOST} and ${WWW_HOST} would point at a distribution that serves nothing. ` +
					`"live" goes with "on" alone; deploy "on" with dns "hold" first, check it, then "live" (infra/site/site-hosting.ts).`,
			);
		}
	} else if (s.dns !== undefined) {
		throw new Error(`${name} has dns ${JSON.stringify(s.dns)}: the previews' zone is theirs alone, and its records are always the stack's (infra/site/site-hosting.ts)`);
	}
	if (s.stage !== stage) {
		throw new Error(`${name} may name ${stage} alone, and names ${JSON.stringify(s.stage)} (with the state "${String(s.state)}"). Set ${name}.stage to "${stage}" (infra/site/site-hosting.ts), in every state, "off" included.`);
	}
}

export interface HostingPlan {
	kind: HostingKind;
	stage: string;
	state: DeployedState;
	plan: PlanAttachment;
	/** closed and on. */
	distributionEnabled: boolean;
	/** on: the request and response functions, and the bucket's grant. */
	serve: boolean;
	subscribeInCode: boolean;
	/** Pulumi refuses to delete or replace the distribution and the subscription while it is enabled. */
	protect: boolean;
	/** The previews: always. The website: dns "live". */
	aliasRecords: boolean;
	errorPage: boolean;
	comment: string;
}

/** What a deploy of `stage` makes of a kind's setting: nothing for "off", or for any stage but the setting's. Throws for a setting checkHostingSetting refuses. */
export function hostingPlan(kind: HostingKindSpec, setting: unknown, stage: string): HostingPlan | null {
	checkHostingSetting(kind, setting);
	if (stage !== setting.stage || setting.state === "off") return null;
	const enabled = setting.state === "closed" || setting.state === "on";
	return {
		kind: kind.kind,
		stage,
		state: setting.state,
		plan: setting.plan,
		distributionEnabled: enabled,
		serve: setting.state === "on",
		subscribeInCode: setting.plan === "code",
		protect: enabled,
		aliasRecords: kind.kind === "previews" || setting.dns === "live",
		errorPage: setting.errorPage,
		comment: guardedComment(kind.distribution, stage, setting.state, setting.plan, kind.kind === "website" ? (setting as SiteHostingSetting).dns : undefined),
	};
}

/**
 * The records in the website's zone that send readers to a distribution:
 * an A or AAAA alias, or a CNAME, named ledgermath.com or www.ledgermath.com
 * whose target is `domain` (its d123.cloudfront.net name). From the pages of
 * `aws route53 list-resource-record-sets`. Throws on output it cannot read.
 */
export function recordsPointingAt(pages: readonly unknown[], domain: string): string[] {
	const want = `${domain.toLowerCase().replace(/\.$/, "")}.`;
	const names = new Set([`${SITE_HOST}.`, `${WWW_HOST}.`]);
	const found: string[] = [];
	for (const page of pages) {
		const sets = (page as { ResourceRecordSets?: unknown }).ResourceRecordSets;
		if (!Array.isArray(sets)) throw new Error("aws route53 list-resource-record-sets: no ResourceRecordSets in its output");
		for (const entry of sets) {
			const set = entry as { Name?: unknown; Type?: unknown; AliasTarget?: { DNSName?: unknown }; ResourceRecords?: Array<{ Value?: unknown }> };
			if (typeof set.Name !== "string" || typeof set.Type !== "string") throw new Error("aws route53 list-resource-record-sets: a record without Name or Type");
			const name = set.Name.toLowerCase();
			if (!names.has(name)) continue;
			const targets = [
				...(typeof set.AliasTarget?.DNSName === "string" ? [set.AliasTarget.DNSName] : []),
				...(set.Type === "CNAME" ? (set.ResourceRecords ?? []).map((record) => record.Value).filter((value): value is string => typeof value === "string") : []),
			];
			if (targets.some((target) => `${target.toLowerCase().replace(/\.$/, "")}.` === want)) found.push(`${name.slice(0, -1)} ${set.Type}`);
		}
	}
	return found.sort();
}

/**
 * Which records of the website's zone send readers to the distribution named
 * `domain`, read with `aws route53 list-resource-record-sets`, a page at a
 * time; "unknown" when a call fails or its answer cannot be read.
 */
export function readSitePointing(cli: AwsCli, domain: string | undefined): DnsPointing {
	if (domain === undefined) return { kind: "unknown", reason: "the distribution's cloudfront.net name was not listed" };
	try {
		const pages: unknown[] = [];
		let next: [string, string] | null = null;
		for (let page = 0; page < 100; page++) {
			const output = cli(["route53", "list-resource-record-sets", "--hosted-zone-id", SITE_ZONE_ID, "--no-paginate", ...(next === null ? [] : ["--start-record-name", next[0], "--start-record-type", next[1]])]) as {
				IsTruncated?: unknown;
				NextRecordName?: unknown;
				NextRecordType?: unknown;
			};
			pages.push(output);
			if (output.IsTruncated !== true) return { kind: "read", records: recordsPointingAt(pages, domain) };
			if (typeof output.NextRecordName !== "string" || typeof output.NextRecordType !== "string") throw new Error("aws route53 list-resource-record-sets: truncated, with no NextRecordName and NextRecordType");
			next = [output.NextRecordName, output.NextRecordType];
		}
		return { kind: "unknown", reason: "aws route53 list-resource-record-sets: more than 100 pages" };
	} catch (error) {
		return { kind: "unknown", reason: (error instanceof Error ? error.message : String(error)).split("\n")[0] as string };
	}
}

/**
 * Whether the site answers through the distribution as a reader will reach
 * it once the records move: https://ledgermath.com/, its TLS name and Host
 * ledgermath.com, connected to the distribution's d123.cloudfront.net name.
 */
export type OriginCheck = { kind: "serving"; detail: string } | { kind: "not serving"; detail: string };

/** curl's arguments for the probe: no redirect followed, the status and Content-Type printed, nothing else. */
export function originProbeArgs(domain: string): string[] {
	return ["-sS", "-o", "/dev/null", "--max-time", "20", "-w", "%{http_code} %{content_type}", "--connect-to", `${SITE_HOST}:443:${domain}:443`, `https://${SITE_HOST}/`];
}

/** The probe's verdict from curl's output: serving only for 200 and text/html. */
export function judgeOriginProbe(output: string): OriginCheck {
	const [status = "", ...type] = output.trim().split(" ");
	const media = type.join(" ").split(";", 1)[0]?.trim().toLowerCase() ?? "";
	const said = `https://${SITE_HOST}/ through the distribution answered ${status || "nothing"}${media === "" ? "" : `, ${media}`}`;
	return status === "200" && media === "text/html" ? { kind: "serving", detail: said } : { kind: "not serving", detail: `${said}, not 200 text/html` };
}

/** The probe, with `run` running curl with the arguments given and giving its output; a failure to run it is "not serving". */
export function probeOrigin(run: (args: string[]) => string, domain: string | undefined): OriginCheck {
	if (domain === undefined) return { kind: "not serving", detail: "the distribution's cloudfront.net name was not listed, so it could not be probed" };
	try {
		return judgeOriginProbe(run(originProbeArgs(domain)));
	} catch (error) {
		// execFileSync's error carries curl's own message in stderr.
		const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
		return { kind: "not serving", detail: `curl failed: ${(stderr || (error instanceof Error ? error.message : String(error))).split("\n")[0]}` };
	}
}

/** What the zone was found to say: the records sending readers to the deployed distribution, or why it could not be read. */
export type DnsPointing = { kind: "read"; records: string[] } | { kind: "unknown"; reason: string };

export interface DnsJudgement {
	allowed: boolean;
	reason: string;
	warnings: string[];
}

/**
 * Whether a deploy of the website may make its records (dns "live") or stop
 * serving, given what is deployed and what the zone says (null: not read,
 * as nothing is deployed). Its records only ever follow a distribution that
 * already serves:
 *
 *   - dns "live" only once the distribution is deployed "on" (with "hold"),
 *     enabled and Deployed at every edge: never "dark" to "on" with "live"
 *     at once; and, going from "hold" to "live", only once the site answers
 *     through it as readers will ask for it (`origin`, probeOrigin: its
 *     bucket holds the build, its grant and functions work);
 *   - never a state but "on" while a record of ledgermath.com or www still
 *     sends readers to the distribution, as the zone says (`pointing`), not
 *     as its comment last recorded: the stack keeps those records when
 *     "hold" takes them out of it (retainOnDelete, so the apex is never left
 *     without one), so they are pointed elsewhere by hand first; and once
 *     they are, "dark" is allowed even from "live", which is the way back
 *     after the watch disables it.
 */
export function judgeSiteDns(deployed: Deployed, target: Pick<SiteHostingSetting, "state" | "dns">, pointing: DnsPointing | null, origin: OriginCheck | null = null): DnsJudgement {
	const warnings: string[] = [];
	const refuse = (reason: string): DnsJudgement => ({ allowed: false, reason, warnings });
	const both = `${SITE_HOST} and ${WWW_HOST}`;
	if (target.dns === "live") {
		if (deployed.kind !== "present" || deployed.recorded.state !== "on" || !deployed.enabled || deployed.status !== "Deployed") {
			const now =
				deployed.kind === "present"
					? `distribution ${deployed.id} was last deployed "${deployed.recorded.state}" and is ${deployed.enabled ? "enabled" : "disabled"}, ${deployed.status}`
					: deployed.kind === "absent"
						? "no distribution is deployed"
						: `what is deployed cannot be told (${deployed.reason})`;
			return refuse(
				`dns "live" would send every reader of ${both} to the distribution, and ${now}. The records follow a distribution that already serves: ` +
					`deploy "on" with dns "hold", wait until it is Deployed, check the site through its cloudfront.net name, then deploy dns "live".`,
			);
		}
		if (deployed.recorded.dns !== "live" && (origin === null || origin.kind !== "serving")) {
			return refuse(
				`dns "live" would send every reader of ${both} to distribution ${deployed.id}, which does not yet serve the site through them` +
					`${origin === null ? "" : ` (${origin.detail})`}. Upload the build (site/deploy/upload-aws.ts), check https://${SITE_HOST}/ through the distribution, then deploy dns "live".`,
			);
		}
		return {
			allowed: true,
			reason: `distribution ${deployed.id} serves ("on", enabled, Deployed${origin === null ? "" : `; ${origin.detail}`}): the records of ${both} may point at it`,
			warnings,
		};
	}
	if (deployed.kind !== "present") return { allowed: true, reason: "no distribution is deployed, so no record points at one", warnings };
	if (target.state !== "on") {
		// What the zone says decides, not what the comment last recorded: after the
		// watch disables a distribution deployed "live", its records pointed away by
		// hand, "dark" (which the guard asks for first) must be allowed.
		if (pointing === null || pointing.kind === "unknown") {
			return refuse(
				`whether ${both} still point at distribution ${deployed.id} cannot be told${pointing === null ? "" : ` (${pointing.reason})`}, and "${target.state}" would stop it serving them.`,
			);
		}
		if (pointing.records.length > 0) {
			return refuse(
				`${pointing.records.join(", ")} still send${pointing.records.length === 1 ? "s" : ""} readers to distribution ${deployed.id}, and "${target.state}" would stop it serving them. ` +
					`dns "hold" keeps those records (they are retained, so the apex is never left without one): point them elsewhere by hand, then deploy "${target.state}".`,
			);
		}
		return { allowed: true, reason: `no record of ${both} points at distribution ${deployed.id}`, warnings };
	}
	if (deployed.recorded.dns === "live" && target.dns === "hold") {
		warnings.push(`dns "hold" takes the records of ${both} out of the stack but keeps them: they still point at distribution ${deployed.id} until changed by hand`);
	}
	return { allowed: true, reason: `dns "${target.dns}"`, warnings };
}

/** Whether a stage holds a kind's bucket and deploy role at all: its setting's stage, in every state. */
export function holdsBucket(kind: HostingKindSpec, stage: string): boolean {
	return stage === (kind.kind === "website" ? PRODUCTION_SITE_STAGE : PREVIEW_SITE_STAGE);
}

/** Resource names in AWS: unique in the account, and per stage. */
export interface SiteNames {
	webAcl: string;
	originAccessControl: string;
	requestFunction: string;
	responseFunction: string;
	noRouteFunction: string;
}

export function siteNames(app: string, stage: string): SiteNames {
	const prefix = `${app}-${stage}`;
	return {
		webAcl: `${prefix}-site`,
		originAccessControl: `${prefix}-site`,
		requestFunction: `${prefix}-site-request`,
		responseFunction: `${prefix}-site-response`,
		noRouteFunction: `${prefix}-site-no-route`,
	};
}

/**
 * Every resource the stack declares for a kind on a stage, by its name in the
 * stage (site-stack.ts makes exactly these, and tests/site-graph.test.ts holds
 * the two together), beside the bucket and its policy, which SST's Bucket
 * makes. Nothing on a stage that is not the kind's.
 */
export function declaredHostingResources(kind: HostingKindSpec, plan: HostingPlan | null, stage: string): string[] {
	if (!holdsBucket(kind, stage)) return [];
	const p = kind.resourcePrefix;
	const always = [`${p}DeployRole`, `${p}DeployPolicy`, ...(kind.kind === "previews" ? [`${p}Expiry`, `${p}NotFoundPage`] : [])];
	if (plan === null) return always;
	return [
		...always,
		`${p}WebAcl`,
		`${p}Oac`,
		`${p}RequestFunction`,
		`${p}ResponseFunction`,
		`${p}NoRouteFunction`,
		`${p}Certificate`,
		...kind.aliases.map((_, index) => `${p}CertificateRecord${index}`),
		`${p}CertificateValidation`,
		kind.distribution.resourceName,
		...(plan.aliasRecords ? aliasRecordNames(kind) : []),
		...(plan.subscribeInCode ? [`${p}FreePlan`] : []),
		`${p}Watch`,
	];
}

/** The names of the records that point the kind's names at the distribution. */
export function aliasRecordNames(kind: HostingKindSpec): string[] {
	const p = kind.resourcePrefix;
	return kind.kind === "website" ? [`${p}AliasA`, `${p}AliasAAAA`, `${p}WwwAliasA`, `${p}WwwAliasAAAA`] : [`${p}AliasA`, `${p}AliasAAAA`];
}

/** The bucket's arguments: no CORS configuration (nothing reads it from a browser but through the distribution), and in "on" the policy transform that adds the grant. */
export function siteBucketArgs<T>(policyTransform: T | null): { cors: false; transform?: { policy: T } } {
	return policyTransform === null ? { cors: false } : { cors: false, transform: { policy: policyTransform } };
}

export const SITE_GRANT_SID = "SiteThroughCloudFront";

/**
 * What the bucket policy adds, in "on" only: the CloudFront service may
 * GetObject anywhere in the bucket, only on behalf of this distribution. Not
 * ListBucket, so a key that is not there gets 403 from S3, which the custom
 * error response turns into the 404 page.
 */
export function siteBucketGrant(bucketArn: string, distributionArn: string): PolicyStatement {
	return {
		Sid: SITE_GRANT_SID,
		Effect: "Allow",
		Principal: { Service: "cloudfront.amazonaws.com" },
		Action: ["s3:GetObject"],
		Resource: [`${bucketArn}/*`],
		Condition: { StringEquals: { "AWS:SourceArn": distributionArn } },
	};
}

/** SST's bucket policy (its HTTPS-only statement), with the grant added. */
export function withSiteGrant(policyJson: string, bucketArn: string, distributionArn: string): string {
	const document = JSON.parse(policyJson) as { Version?: unknown; Statement?: unknown };
	if (typeof document.Version !== "string" || !Array.isArray(document.Statement)) throw new Error(`the bucket policy is not a policy document: ${policyJson.slice(0, 200)}`);
	const others = (document.Statement as Array<{ Sid?: unknown }>).filter((statement) => statement.Sid !== SITE_GRANT_SID);
	return JSON.stringify({ Version: document.Version, Statement: [...others, siteBucketGrant(bucketArn, distributionArn)] });
}

export interface SiteDistributionRefs<T> {
	bucketDomain: T;
	originAccessControlId: T;
	webAclArn: T;
	requestFunctionArn: T;
	responseFunctionArn: T;
	noRouteFunctionArn: T;
	certificateArn: T;
}

export const ORIGIN_ID = "site-bucket";

export interface SiteDistributionSpec<T> {
	enabled: boolean;
	comment: string;
	isIpv6Enabled: true;
	httpVersion: "http2and3";
	priceClass: "PriceClass_All";
	webAclId: T;
	aliases: string[];
	origins: Array<{ originId: string; domainName: T; originAccessControlId: T }>;
	defaultCacheBehavior: {
		targetOriginId: string;
		viewerProtocolPolicy: "redirect-to-https";
		allowedMethods: string[];
		cachedMethods: string[];
		cachePolicyId: string;
		responseHeadersPolicyId: string;
		compress: true;
		functionAssociations: Array<{ eventType: "viewer-request" | "viewer-response"; functionArn: T }>;
	};
	customErrorResponses: Array<{ errorCode: number; responseCode: number; responsePagePath: string; errorCachingMinTtl: number }>;
	restrictions: { geoRestriction: { restrictionType: "none" } };
	viewerCertificate: { acmCertificateArn: T; sslSupportMethod: "sni-only"; minimumProtocolVersion: string };
}

/**
 * The distribution: one private origin, the bucket, through Origin Access
 * Control, and one cache behaviour, the default: GET and HEAD (CloudFront
 * answers any other method 403 itself, before any function), plain HTTP
 * redirected to HTTPS, HTTP/2 and HTTP/3, IPv6, every edge location, the
 * managed CachingOptimized (an object's own Cache-Control max-age or s-maxage
 * decides its time at the edge; no query string, header or cookie in the
 * key, so none reaches S3) and SecurityHeadersPolicy, compression on. In "on"
 * the request and response functions; in "dark" and "closed" the no-route
 * function, 404 to everything. With errorPage, S3's 403 for a key that is
 * not there (the distribution may not list the bucket) is answered with
 * /404.html as 404, kept ERROR_CACHING_MIN_TTL seconds at the edge.
 */
export function siteDistributionArgs<T>(kind: HostingKindSpec, refs: SiteDistributionRefs<T>, plan: HostingPlan): SiteDistributionSpec<T> {
	const associations: Array<{ eventType: "viewer-request" | "viewer-response"; functionArn: T }> = plan.serve
		? [
				{ eventType: "viewer-request", functionArn: refs.requestFunctionArn },
				{ eventType: "viewer-response", functionArn: refs.responseFunctionArn },
			]
		: [{ eventType: "viewer-request", functionArn: refs.noRouteFunctionArn }];
	return {
		enabled: plan.distributionEnabled,
		comment: plan.comment,
		isIpv6Enabled: true,
		httpVersion: "http2and3",
		priceClass: "PriceClass_All",
		webAclId: refs.webAclArn,
		aliases: [...kind.aliases],
		origins: [{ originId: ORIGIN_ID, domainName: refs.bucketDomain, originAccessControlId: refs.originAccessControlId }],
		defaultCacheBehavior: {
			targetOriginId: ORIGIN_ID,
			viewerProtocolPolicy: "redirect-to-https",
			allowedMethods: ["GET", "HEAD"],
			cachedMethods: ["GET", "HEAD"],
			cachePolicyId: CACHING_OPTIMIZED.id,
			responseHeadersPolicyId: SECURITY_HEADERS_POLICY.id,
			compress: true,
			functionAssociations: associations,
		},
		customErrorResponses: plan.errorPage ? [{ errorCode: 403, responseCode: 404, responsePagePath: `/${NOT_FOUND_KEY}`, errorCachingMinTtl: ERROR_CACHING_MIN_TTL }] : [],
		restrictions: { geoRestriction: { restrictionType: "none" } },
		viewerCertificate: { acmCertificateArn: refs.certificateArn, sslSupportMethod: "sni-only", minimumProtocolVersion: TLS_POLICY },
	};
}

/** The certificate: every name of the distribution, validated by DNS records in the kind's zone, in us-east-1, where CloudFront takes certificates from. */
export function siteCertificateArgs(kind: HostingKindSpec) {
	const [domainName, ...others] = kind.aliases;
	return {
		region: GLOBAL_REGION,
		domainName: domainName as string,
		...(others.length === 0 ? {} : { subjectAlternativeNames: others }),
		validationMethod: "DNS",
		keyAlgorithm: "RSA_2048",
	} as const;
}

/** An alias record of a name to the distribution, over IPv4 or IPv6. Over what the zone holds for the name (the website's, Vercel's, until then). */
export function siteAliasRecordArgs<T>(kind: HostingKindSpec, type: "A" | "AAAA", distributionDomain: T, distributionZoneId: T) {
	return {
		zoneId: kind.zoneId,
		name: kind.aliases[0] as string,
		type,
		aliases: [{ name: distributionDomain, zoneId: distributionZoneId, evaluateTargetHealth: false }],
		allowOverwrite: true,
	};
}

/**
 * www.ledgermath.com, an alias of the distribution over IPv4 or IPv6, as the
 * apex's: over Vercel's A records (www is not a CNAME, which an A record could
 * not be put beside).
 */
export function wwwAliasRecordArgs<T>(type: "A" | "AAAA", distributionDomain: T, distributionZoneId: T) {
	return {
		zoneId: SITE_ZONE_ID,
		name: WWW_HOST,
		type,
		aliases: [{ name: distributionDomain, zoneId: distributionZoneId, evaluateTargetHealth: false }],
		allowOverwrite: true,
	};
}

/** The web ACL: the API's rules (two AWS managed groups, a per-address limit, a limit on the total), with the site's limits. */
export function siteWebAclRules(metricPrefix: string): WebAclRule[] {
	return webAclRules(metricPrefix, SITE_RATE_LIMIT, SITE_TOTAL_RATE_LIMIT);
}

/** WAF's pattern for a description (no semicolon). */
export const SITE_WEB_ACL_DESCRIPTION = "LedgerMath website - per-address limit, limit on all requests together, AWS managed rules, required by the CloudFront Free plan";

/**
 * Who may assume the deploy role: a GitHub Actions job of this repository
 * whose OIDC token's `sub` is the kind's: main's, for the website (a push to
 * main, a scheduled or dispatched run on it); a pull request's, for the
 * previews. The token's audience is the one aws-actions/configure-aws-credentials asks for.
 */
export function deployTrustPolicy(kind: HostingKindSpec, providerArn: string): PolicyDocument {
	const host = "token.actions.githubusercontent.com";
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Principal: { Federated: providerArn },
				Action: ["sts:AssumeRoleWithWebIdentity"],
				Condition: { StringEquals: { [`${host}:aud`]: GITHUB_OIDC_AUDIENCE, [`${host}:sub`]: kind.deploySubject } },
			},
		],
	};
}

/**
 * What the deploy role may do: list the bucket; read, write and delete the
 * kind's keys (every key for the website, only under pr-*\/ for the
 * previews); and invalidate this one distribution's cache, once it exists.
 * Nothing else: no other bucket, no bucket setting, no other distribution.
 */
export function deployPolicy(kind: HostingKindSpec, bucketArn: string, distributionArn: string | null): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{ Effect: "Allow", Action: ["s3:ListBucket"], Resource: [bucketArn] },
			{ Effect: "Allow", Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource: [`${bucketArn}/${kind.writableKeys}`] },
			...(distributionArn === null ? [] : [{ Effect: "Allow" as const, Action: ["cloudfront:CreateInvalidation"], Resource: [distributionArn] }]),
		],
	};
}

/** The preview bucket's lifecycle rule: every object under pr- expires PREVIEW_EXPIRY_DAYS after it was last written. */
export const PREVIEW_LIFECYCLE_RULES = [{ id: "previews-after-30-days", status: "Enabled", filter: { prefix: PREVIEW_PREFIX }, expiration: { days: PREVIEW_EXPIRY_DAYS } }] as const;

/** What the deploy prints, for the state being deployed. */
export function hostingReminder(kind: HostingKindSpec, plan: HostingPlan, profile: string | undefined): string[] {
	const name = kind.distribution.setting;
	const check = `aws pricing-plan-manager list-subscriptions --region ${GLOBAL_REGION}${profile === undefined ? "" : ` --profile ${profile}`}`;
	const lines = [`The ${kind.distribution.label} on ${plan.stage}: ${plan.state}${kind.kind === "website" ? `, dns ${plan.aliasRecords ? "live" : "hold"}` : ""}.`];
	if (plan.state === "dark") {
		lines.push(
			"The distribution is DISABLED and serves nothing; the bucket grants it nothing.",
			plan.subscribeInCode ? "This deploy subscribes it to the Free plan (AWS::PricingPlanManager::Subscription)." : `Subscribe it to the Free plan by hand (${name}.plan is "console").`,
			`Next: check that the plan is ACTIVE and covers the distribution (${check}), then set ${name}.state to "on", commit, and deploy.`,
		);
	} else if (plan.state === "closed") {
		lines.push("The distribution is ENABLED but answers 404 to every request. Attach the plan, check it is ACTIVE, then deploy \"on\".");
	} else {
		lines.push(`The distribution serves the bucket at ${kind.aliases.map((alias) => `https://${alias}/`).join(" and ")}. The watch disables it whenever no ACTIVE plan covers it.`);
		if (kind.kind === "website" && !plan.aliasRecords) {
			lines.push(`The zone's records of ${SITE_HOST} and ${WWW_HOST} are left as they are (dns "hold"): try it with curl --resolve ${SITE_HOST}:443:<an address of the distribution>, then set dns "live".`);
		}
	}
	return lines;
}
