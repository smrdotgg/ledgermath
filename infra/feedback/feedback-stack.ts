/// <reference path="../../.sst/platform/config.d.ts" />
/// <reference path="./cloudflare-global.d.ts" />

/**
 * Declares the feedback endpoint's Cloudflare and Route 53 resources on a
 * -feedback stage (ADR-0041).
 *
 * Before anything is declared, confirms the AWS provider acts in the account
 * the stage's profile reaches (infra/runs/deploy-account.ts): SST keeps state
 * in AWS and production-feedback writes the Route 53 CNAME in the production
 * account.
 *
 * Every -feedback stage gets its own D1 database, Workers Rate Limiting
 * binding (5 requests per 60 seconds), FeedbackAdminSecret (empty placeholder
 * so /admin/ answers 404 until set with `sst secret set`), and Worker.
 *
 * production-feedback alone turns workers.dev off and attaches
 * https://feedback.ledgermath.com through Cloudflare for SaaS on tabot.tech:
 * a proxied originless AAAA 100:: record at ledgermath-feedback.tabot.tech,
 * designated as the zone's fallback origin, the custom hostname
 * feedback.ledgermath.com (default CA, HTTP validation), the specific Worker
 * route feedback.ledgermath.com/* (never *\/*), and the Route 53 CNAME.
 */

import { confirmDeployAccount } from "../runs/deploy-account";
import {
	CARRIER_TARGET,
	CARRIER_ZONE,
	carrierDnsRecordArgs,
	customHostnameArgs,
	fallbackOriginArgs,
	FEEDBACK_ADMIN_SECRET_NAME,
	FEEDBACK_DB_NAME,
	FEEDBACK_HOST,
	FEEDBACK_RATE_LIMIT,
	FEEDBACK_RATE_LIMIT_NAME,
	FEEDBACK_WORKER_HANDLER,
	FEEDBACK_WORKER_NAME,
	FEEDBACK_WORKER_ROUTE,
	FEEDBACK_WORKER_TRANSFORM,
	type FeedbackPlan,
	feedbackPlan,
	route53CnameArgs,
	workerRouteArgs,
} from "./feedback-hosting";

export interface FeedbackOutputs {
	/** Output<string | undefined> under noUncheckedIndexedAccess because SST's d1.ts uses id.split("/")[1]. */
	databaseId: $util.Output<string | undefined>;
	databaseName: $util.Output<string>;
	workerScript: $util.Output<string>;
	/** Present on non-production -feedback stages (workers.dev is off in production). */
	workerUrl?: $util.Output<string | undefined>;
	/** Present on production-feedback alone. */
	endpoint?: string;
	carrierTarget?: string;
	workerRoute?: string;
	fallbackOriginStatus?: $util.Output<string>;
	customHostnameStatus?: $util.Output<string>;
	customHostnameVerificationErrors?: $util.Output<string[]>;
	customHostnameOwnershipVerification?: $util.Output<{ name: string; type: string; value: string }>;
	customHostnameOwnershipVerificationHttp?: $util.Output<{ httpBody: string; httpUrl: string }>;
}

export interface FeedbackResources {
	outputs: FeedbackOutputs;
	resources: Record<string, $util.Resource>;
}

export async function feedbackStack(): Promise<FeedbackOutputs> {
	// Before anything is declared: the AWS provider must act in the account the
	// stage's profile reaches (infra/runs/deploy-account.ts).
	confirmDeployAccount($app.stage, (await aws.getCallerIdentity({})).accountId);
	return createFeedbackResources(feedbackPlan($app.stage)).outputs;
}

/**
 * Declares every resource for `plan` without calling external CLIs, so
 * tests/feedback-hosting-graph.test.ts can build both production-feedback and
 * dev -feedback stages under Pulumi's mocks.
 */
export function createFeedbackResources(plan: FeedbackPlan): FeedbackResources {
	const db = new sst.cloudflare.D1(FEEDBACK_DB_NAME, undefined, { retainOnDelete: plan.retainDatabase });
	const rateLimit = new sst.cloudflare.RateLimit(FEEDBACK_RATE_LIMIT_NAME, {
		namespaceId: plan.rateLimitNamespaceId,
		limit: FEEDBACK_RATE_LIMIT.requests,
		period: FEEDBACK_RATE_LIMIT.period,
	});
	// Empty placeholder keeps /admin/ returning 404 until `sst secret set FeedbackAdminSecret <value> --stage <stage>` is run.
	const adminSecret = new sst.Secret(FEEDBACK_ADMIN_SECRET_NAME, "");
	const worker = new sst.cloudflare.Worker(FEEDBACK_WORKER_NAME, {
		handler: FEEDBACK_WORKER_HANDLER,
		url: plan.workersDevUrl,
		link: [db, rateLimit, adminSecret],
		transform: {
			worker: FEEDBACK_WORKER_TRANSFORM,
		},
	});

	const resources: Record<string, $util.Resource> = {
		[FEEDBACK_DB_NAME]: db,
		[FEEDBACK_RATE_LIMIT_NAME]: rateLimit,
		[FEEDBACK_ADMIN_SECRET_NAME]: adminSecret,
		[FEEDBACK_WORKER_NAME]: worker,
	};

	const outputs: FeedbackOutputs = {
		databaseId: db.databaseId,
		databaseName: db.nodes.database.name,
		workerScript: worker.nodes.worker.scriptName,
		...(plan.workersDevUrl ? { workerUrl: worker.url } : {}),
	};

	if (plan.customHostname) {
		const carrierZone = cloudflare.getZoneOutput({ filter: { name: CARRIER_ZONE } });
		const carrierRecord = new cloudflare.DnsRecord("FeedbackCarrierRecord", carrierDnsRecordArgs(carrierZone.id));
		// Cloudflare requires the fallback origin's proxied DNS record to exist first.
		const fallbackOrigin = new cloudflare.CustomHostnameFallbackOrigin("FeedbackFallbackOrigin", fallbackOriginArgs(carrierZone.id), {
			dependsOn: [carrierRecord],
		});
		const customHostname = new cloudflare.CustomHostname("FeedbackCustomHostname", customHostnameArgs(carrierZone.id), {
			dependsOn: [fallbackOrigin],
		});
		const workerRoute = new cloudflare.WorkersRoute("FeedbackWorkerRoute", workerRouteArgs(carrierZone.id, worker.nodes.worker.scriptName), {
			dependsOn: [worker],
		});
		// Write the public CNAME only after the custom hostname and Worker route exist
		// so HTTP DCV and real-time hostname validation succeed as soon as DNS resolves.
		const dnsCname = new aws.route53.Record("FeedbackDnsCname", route53CnameArgs(), {
			dependsOn: [customHostname, workerRoute],
		});

		resources.FeedbackCarrierRecord = carrierRecord;
		resources.FeedbackFallbackOrigin = fallbackOrigin;
		resources.FeedbackCustomHostname = customHostname;
		resources.FeedbackWorkerRoute = workerRoute;
		resources.FeedbackDnsCname = dnsCname;

		outputs.endpoint = `https://${FEEDBACK_HOST}`;
		outputs.carrierTarget = CARRIER_TARGET;
		outputs.workerRoute = FEEDBACK_WORKER_ROUTE;
		outputs.fallbackOriginStatus = fallbackOrigin.status;
		outputs.customHostnameStatus = customHostname.status;
		outputs.customHostnameVerificationErrors = customHostname.verificationErrors;
		outputs.customHostnameOwnershipVerification = customHostname.ownershipVerification;
		outputs.customHostnameOwnershipVerificationHttp = customHostname.ownershipVerificationHttp;
	}

	return { outputs, resources };
}
