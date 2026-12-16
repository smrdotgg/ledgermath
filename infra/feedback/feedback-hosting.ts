/**
 * The feedback endpoint (ADR-0041): a Cloudflare Worker backed by a D1
 * database at https://feedback.ledgermath.com, attached through Cloudflare for
 * SaaS custom hostnames on the carrier zone tabot.tech.
 *
 * Plain data: no SST global and no Node-only import, so both tests and the
 * Worker itself can import the limits and binding names from one place.
 * infra/feedback/feedback-stack.ts builds the resources from these helpers.
 */

import { PRODUCTION_FEEDBACK_STAGE } from "./stages";

/** Public hostname where agents and people POST feedback. */
export const FEEDBACK_HOST = "feedback.ledgermath.com";

/** Cloudflare Free zone that hosts the Cloudflare for SaaS custom hostname. */
export const CARRIER_ZONE = "tabot.tech";

/** Subdomain label of the carrier target inside CARRIER_ZONE. */
export const CARRIER_RECORD_LABEL = "ledgermath-feedback";

/** Proxied originless fallback origin in CARRIER_ZONE and Route 53 CNAME target. */
export const CARRIER_TARGET = `${CARRIER_RECORD_LABEL}.${CARRIER_ZONE}`;

/** RFC 6666 discard-only IPv6 prefix for originless Cloudflare Worker records. */
export const CARRIER_ORIGIN_ADDRESS = "100::";

/**
 * Specific Worker route on CARRIER_ZONE. Never wildcard the zone (*\/*):
 * nothing else on tabot.tech may be routed to this Worker.
 */
export const FEEDBACK_WORKER_ROUTE = `${FEEDBACK_HOST}/*`;

/** ledgermath.com's Route 53 hosted zone in the production AWS account. */
export const FEEDBACK_ROUTE53_ZONE_ID = "Z0500689ZI6XOTQED0HL";

/** TTL in seconds for the Route 53 CNAME record. */
export const FEEDBACK_CNAME_TTL = 300;

/** Public documentation page linked from GET /. */
export const FEEDBACK_DOCS_URL = "https://ledgermath.com/docs/feedback.md";

/** Hard streaming limit on request bodies (bytes), never taken from Content-Length. */
export const FEEDBACK_MAX_BODY_BYTES = 65_536;

/** Maximum JavaScript string length of a feedback message. */
export const FEEDBACK_MAX_MESSAGE_LENGTH = 10_000;

/** Per-address limit enforced by Cloudflare's Workers Rate Limiting binding. */
export const FEEDBACK_RATE_LIMIT = {
	requests: 5,
	periodSeconds: 60,
	period: "1 minute",
} as const;

/** Hard cap on stored messages per UTC day, tracked in a per-day counter row. */
export const FEEDBACK_DAILY_CAP = 500;

/** Admin listing defaults and bounds. */
export const FEEDBACK_ADMIN_DEFAULT_LIMIT = 50;
export const FEEDBACK_ADMIN_MAX_LIMIT = 200;
export const FEEDBACK_ADMIN_MAX_IDS = 200;

/** SST component names: also the Worker binding names SST injects into env. */
export const FEEDBACK_DB_NAME = "FeedbackDb";
export const FEEDBACK_RATE_LIMIT_NAME = "FeedbackRateLimit";
export const FEEDBACK_ADMIN_SECRET_NAME = "FeedbackAdminSecret";
export const FEEDBACK_WORKER_NAME = "FeedbackWorker";
export const FEEDBACK_WORKER_HANDLER = "feedback/src/worker.ts";

/**
 * Explicit no-logging settings passed to the underlying cloudflare.WorkersScript
 * via sst.cloudflare.Worker's transform.worker, so the privacy guarantee (no
 * address, User-Agent, or request header retained) never depends on platform defaults.
 */
export const FEEDBACK_WORKER_TRANSFORM = {
	logpush: false,
	observability: {
		enabled: false,
		logs: {
			enabled: false,
			invocationLogs: false,
		},
	},
} as const;

/** Production rate-limit namespace ID (positive integer unique within the Cloudflare account). */
export const PRODUCTION_RATE_LIMIT_NAMESPACE_ID = 1001;

/**
 * Positive integer namespace ID for Cloudflare's Rate Limiting binding.
 * Bindings sharing a namespace_id on the same account share counters, so dev
 * stages get a distinct deterministic ID derived from the stage name.
 */
export function rateLimitNamespaceId(stage: string): number {
	if (stage === PRODUCTION_FEEDBACK_STAGE) return PRODUCTION_RATE_LIMIT_NAMESPACE_ID;
	// FNV-1a 32-bit hash mapped into [2000, 999_999_999] so it never collides with 1001.
	let hash = 0x811c9dc5;
	for (let i = 0; i < stage.length; i++) {
		hash ^= stage.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return 2000 + (hash % 999_998_000);
}

/** What a deploy of a -feedback stage declares. */
export interface FeedbackPlan {
	stage: string;
	production: boolean;
	/** workers.dev URL is OFF in production and ON in dev stages for testing without a custom hostname. */
	workersDevUrl: boolean;
	/** Carrier DNS, fallback origin, custom hostname, Worker route and Route 53 CNAME: production-feedback alone. */
	customHostname: boolean;
	/** Retain the D1 database on delete in production (SST's removal: "retain" does not cover D1). */
	retainDatabase: boolean;
	rateLimitNamespaceId: number;
}

export function feedbackPlan(stage: string): FeedbackPlan {
	const production = stage === PRODUCTION_FEEDBACK_STAGE;
	return {
		stage,
		production,
		workersDevUrl: !production,
		customHostname: production,
		retainDatabase: production,
		rateLimitNamespaceId: rateLimitNamespaceId(stage),
	};
}

/**
 * Every top-level resource name the stack declares for `plan`.
 * infra/feedback/feedback-stack.ts creates exactly these, and
 * tests/feedback-hosting-graph.test.ts holds the two equal.
 */
export function declaredFeedbackResources(plan: FeedbackPlan): string[] {
	const always = [FEEDBACK_DB_NAME, FEEDBACK_RATE_LIMIT_NAME, FEEDBACK_ADMIN_SECRET_NAME, FEEDBACK_WORKER_NAME];
	if (!plan.customHostname) return always;
	return [
		...always,
		"FeedbackCarrierRecord",
		"FeedbackFallbackOrigin",
		"FeedbackCustomHostname",
		"FeedbackWorkerRoute",
		"FeedbackDnsCname",
	];
}

/**
 * Proxied originless AAAA 100:: record on tabot.tech for the fallback origin.
 * Pulumi's Cloudflare v6 provider (Terraform v5) expects the full FQDN in `name`
 * so subsequent plans see no drift against the API response.
 */
export function carrierDnsRecordArgs<T>(zoneId: T) {
	return {
		zoneId,
		name: CARRIER_TARGET,
		type: "AAAA" as const,
		content: CARRIER_ORIGIN_ADDRESS,
		proxied: true as const,
		ttl: 1 as const,
		comment: "LedgerMath feedback Worker carrier origin (Cloudflare for SaaS fallback origin)",
	};
}

/** Designates CARRIER_TARGET as the fallback origin of CARRIER_ZONE. */
export function fallbackOriginArgs<T>(zoneId: T) {
	return {
		zoneId,
		origin: CARRIER_TARGET,
	};
}

/**
 * Custom hostname for feedback.ledgermath.com on CARRIER_ZONE.
 * Omits certificateAuthority (Enterprise-only) so Cloudflare picks its default
 * CA against ledgermath.com's CAA records, validated over HTTP once CNAME is live.
 */
export function customHostnameArgs<T>(zoneId: T) {
	return {
		zoneId,
		hostname: FEEDBACK_HOST,
		ssl: {
			method: "http" as const,
			type: "dv" as const,
			settings: {
				minTlsVersion: "1.2" as const,
			},
		},
	};
}

/** Routes feedback.ledgermath.com/* alone on CARRIER_ZONE to the feedback Worker. */
export function workerRouteArgs<TZone, TScript>(zoneId: TZone, script: TScript) {
	return {
		zoneId,
		pattern: FEEDBACK_WORKER_ROUTE,
		script,
	};
}

/** Route 53 CNAME pointing feedback.ledgermath.com at CARRIER_TARGET. */
export function route53CnameArgs() {
	return {
		zoneId: FEEDBACK_ROUTE53_ZONE_ID,
		name: FEEDBACK_HOST,
		type: "CNAME" as const,
		records: [CARRIER_TARGET],
		ttl: FEEDBACK_CNAME_TTL,
		allowOverwrite: true as const,
	};
}
