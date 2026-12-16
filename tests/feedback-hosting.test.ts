/**
 * The feedback endpoint's stage routing and hosting declarations
 * (infra/feedback/stages.ts, infra/feedback/feedback-hosting.ts): account and
 * provider mapping, foreign-credential refusal, what production-feedback alone
 * declares, and the carrier DNS / custom hostname / Worker route / Route 53
 * arguments. No AWS or Cloudflare network access.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	CARRIER_ORIGIN_ADDRESS,
	CARRIER_RECORD_LABEL,
	CARRIER_TARGET,
	CARRIER_ZONE,
	carrierDnsRecordArgs,
	customHostnameArgs,
	declaredFeedbackResources,
	fallbackOriginArgs,
	FEEDBACK_ADMIN_DEFAULT_LIMIT,
	FEEDBACK_ADMIN_MAX_IDS,
	FEEDBACK_ADMIN_MAX_LIMIT,
	FEEDBACK_ADMIN_SECRET_NAME,
	FEEDBACK_CNAME_TTL,
	FEEDBACK_DAILY_CAP,
	FEEDBACK_DB_NAME,
	FEEDBACK_HOST,
	FEEDBACK_MAX_BODY_BYTES,
	FEEDBACK_MAX_MESSAGE_LENGTH,
	FEEDBACK_RATE_LIMIT,
	FEEDBACK_RATE_LIMIT_NAME,
	FEEDBACK_ROUTE53_ZONE_ID,
	FEEDBACK_WORKER_HANDLER,
	FEEDBACK_WORKER_NAME,
	FEEDBACK_WORKER_ROUTE,
	FEEDBACK_WORKER_TRANSFORM,
	feedbackPlan,
	PRODUCTION_RATE_LIMIT_NAMESPACE_ID,
	rateLimitNamespaceId,
	route53CnameArgs,
	workerRouteArgs,
} from "../infra/feedback/feedback-hosting";
import {
	FEEDBACK_REGION,
	feedbackStageAccount,
	feedbackStageApp,
	feedbackStageProfile,
	isFeedbackStage,
	PRODUCTION_FEEDBACK_STAGE,
} from "../infra/feedback/stages";
import { PROFILES } from "../infra/runs/stages";

const ROOT = join(import.meta.dir, "..");
const STACK = readFileSync(join(ROOT, "infra", "feedback", "feedback-stack.ts"), "utf8");
const CONFIG = readFileSync(join(ROOT, "sst.config.ts"), "utf8");

describe("the -feedback stages", () => {
	test("production-feedback uses tabot-production, protected and retained; other -feedback stages use tabot-dev and remove; all include the Cloudflare provider", () => {
		expect(feedbackStageApp(PRODUCTION_FEEDBACK_STAGE)).toEqual({
			name: "ledgermath",
			removal: "retain",
			protect: true,
			home: "aws",
			providers: {
				aws: { profile: "tabot-production", region: "us-east-2" },
				cloudflare: {},
			},
		});
		for (const stage of ["dev-feedback", "smr-feedback", "production-feedback-feedback", "-feedback"]) {
			expect(feedbackStageApp(stage)).toEqual({
				name: "ledgermath",
				removal: "remove",
				protect: false,
				home: "aws",
				providers: {
					aws: { profile: "tabot-dev", region: "us-east-2" },
					cloudflare: {},
				},
			});
			expect(feedbackStageAccount(stage)).toBe("development");
			expect(feedbackStageProfile(stage)).toBe(PROFILES.development);
		}
		expect(feedbackStageAccount(PRODUCTION_FEEDBACK_STAGE)).toBe("production");
		expect(feedbackStageProfile(PRODUCTION_FEEDBACK_STAGE)).toBe(PROFILES.production);
		expect(FEEDBACK_REGION).toBe("us-east-2");
		expect(isFeedbackStage("production-feedback")).toBe(true);
		expect(isFeedbackStage("production-site")).toBe(false);
		expect(() => feedbackStageApp("production-runs")).toThrow("is not a -feedback stage");
		expect(() => feedbackStageProfile("production")).toThrow("is not a -feedback stage");
	});

	test("sst.config.ts routes -feedback stages in both app() and run()", () => {
		expect(CONFIG).toContain('if (input?.stage?.endsWith("-feedback")) {');
		expect(CONFIG).toContain('const { feedbackStageApp } = await import("./infra/feedback/stages");');
		expect(CONFIG).toContain("return feedbackStageApp(input.stage);");
		expect(CONFIG).toContain('if ($app.stage.endsWith("-feedback")) {');
		expect(CONFIG).toContain('const { feedbackStack } = await import("./infra/feedback/feedback-stack");');
		expect(CONFIG).toContain("return feedbackStack();");
	});
});

describe("the feedback hosting plan and constants", () => {
	test("pins the public host, carrier zone, carrier target, Route 53 zone, and limits", () => {
		expect(FEEDBACK_HOST).toBe("feedback.ledgermath.com");
		expect(CARRIER_ZONE).toBe("tabot.tech");
		expect(CARRIER_RECORD_LABEL).toBe("ledgermath-feedback");
		expect(CARRIER_TARGET).toBe("ledgermath-feedback.tabot.tech");
		expect(CARRIER_ORIGIN_ADDRESS).toBe("100::");
		expect(FEEDBACK_WORKER_ROUTE).toBe("feedback.ledgermath.com/*");
		expect(FEEDBACK_ROUTE53_ZONE_ID).toBe("Z0500689ZI6XOTQED0HL");
		expect(FEEDBACK_MAX_BODY_BYTES).toBe(65_536);
		expect(FEEDBACK_MAX_MESSAGE_LENGTH).toBe(10_000);
		expect(FEEDBACK_RATE_LIMIT).toEqual({ requests: 5, periodSeconds: 60, period: "1 minute" });
		expect(FEEDBACK_DAILY_CAP).toBe(500);
		expect(FEEDBACK_ADMIN_DEFAULT_LIMIT).toBe(50);
		expect(FEEDBACK_ADMIN_MAX_LIMIT).toBe(200);
		expect(FEEDBACK_ADMIN_MAX_IDS).toBe(200);
		expect(FEEDBACK_DB_NAME).toBe("FeedbackDb");
		expect(FEEDBACK_RATE_LIMIT_NAME).toBe("FeedbackRateLimit");
		expect(FEEDBACK_ADMIN_SECRET_NAME).toBe("FeedbackAdminSecret");
		expect(FEEDBACK_WORKER_NAME).toBe("FeedbackWorker");
		expect(FEEDBACK_WORKER_HANDLER).toBe("feedback/src/worker.ts");
		expect(FEEDBACK_WORKER_TRANSFORM).toEqual({
			logpush: false,
			observability: {
				enabled: false,
				logs: {
					enabled: false,
					invocationLogs: false,
				},
			},
		});
		expect(STACK).toContain("transform: {\n\t\t\tworker: FEEDBACK_WORKER_TRANSFORM,\n\t\t},");
	});

	test("only production-feedback gets the custom hostname, carrier DNS, Worker route and Route 53 CNAME; workers.dev is off in production and on in dev", () => {
		const prod = feedbackPlan("production-feedback");
		expect(prod).toEqual({
			stage: "production-feedback",
			production: true,
			workersDevUrl: false,
			customHostname: true,
			retainDatabase: true,
			rateLimitNamespaceId: PRODUCTION_RATE_LIMIT_NAMESPACE_ID,
		});
		expect(declaredFeedbackResources(prod)).toEqual([
			"FeedbackDb",
			"FeedbackRateLimit",
			"FeedbackAdminSecret",
			"FeedbackWorker",
			"FeedbackCarrierRecord",
			"FeedbackFallbackOrigin",
			"FeedbackCustomHostname",
			"FeedbackWorkerRoute",
			"FeedbackDnsCname",
		]);

		for (const stage of ["dev-feedback", "smr-feedback", "test-feedback"]) {
			const dev = feedbackPlan(stage);
			expect(dev.production).toBe(false);
			expect(dev.workersDevUrl).toBe(true);
			expect(dev.customHostname).toBe(false);
			expect(dev.retainDatabase).toBe(false);
			expect(Number.isInteger(dev.rateLimitNamespaceId)).toBe(true);
			expect(dev.rateLimitNamespaceId).toBeGreaterThan(PRODUCTION_RATE_LIMIT_NAMESPACE_ID);
			expect(declaredFeedbackResources(dev)).toEqual([
				"FeedbackDb",
				"FeedbackRateLimit",
				"FeedbackAdminSecret",
				"FeedbackWorker",
			]);
		}
		expect(rateLimitNamespaceId("dev-feedback")).not.toBe(rateLimitNamespaceId("smr-feedback"));
		expect(rateLimitNamespaceId("dev-feedback")).toBe(rateLimitNamespaceId("dev-feedback"));
	});

	test("Cloudflare and Route 53 resource arguments match the Cloudflare for SaaS carrier design and never use a wildcard route", () => {
		expect(carrierDnsRecordArgs("zone-123")).toEqual({
			zoneId: "zone-123",
			name: "ledgermath-feedback.tabot.tech",
			type: "AAAA",
			content: "100::",
			proxied: true,
			ttl: 1,
			comment: "LedgerMath feedback Worker carrier origin (Cloudflare for SaaS fallback origin)",
		});
		expect(fallbackOriginArgs("zone-123")).toEqual({
			zoneId: "zone-123",
			origin: "ledgermath-feedback.tabot.tech",
		});
		const hostname = customHostnameArgs("zone-123");
		expect(hostname).toEqual({
			zoneId: "zone-123",
			hostname: "feedback.ledgermath.com",
			ssl: {
				method: "http",
				type: "dv",
				settings: {
					minTlsVersion: "1.2",
				},
			},
		});
		// Never specify certificateAuthority (Enterprise-only): default CA lets Cloudflare check CAA records.
		expect("certificateAuthority" in hostname.ssl).toBe(false);
		expect(workerRouteArgs("zone-123", "ledgermath-production-feedback-feedbackworkerscript")).toEqual({
			zoneId: "zone-123",
			pattern: "feedback.ledgermath.com/*",
			script: "ledgermath-production-feedback-feedbackworkerscript",
		});
		expect(FEEDBACK_WORKER_ROUTE).not.toBe("*/*");
		expect(STACK).not.toContain('"*/*"');
		expect(route53CnameArgs()).toEqual({
			zoneId: "Z0500689ZI6XOTQED0HL",
			name: "feedback.ledgermath.com",
			type: "CNAME",
			records: ["ledgermath-feedback.tabot.tech"],
			ttl: FEEDBACK_CNAME_TTL,
			allowOverwrite: true,
		});
	});
});
