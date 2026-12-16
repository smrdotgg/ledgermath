/**
 * Which AWS account a -feedback stage deploys to, and its Cloudflare provider.
 * A -feedback stage holds the feedback Cloudflare Worker, its D1 database, its
 * rate-limit binding, its admin secret, and (for production-feedback alone) the
 * Cloudflare for SaaS custom hostname, carrier DNS record, Worker route and
 * Route 53 CNAME (infra/feedback/feedback-stack.ts), and nothing else:
 * deploying it can never touch a -runs or -site stage.
 *
 * SST keeps its own state in AWS (`home: "aws"`), and production-feedback also
 * writes the Route 53 CNAME in ledgermath.com's hosted zone:
 *
 *   - production-feedback: the production AWS account (tabot-production);
 *     protected against `sst remove`, retained on removal;
 *   - every other -feedback stage: the development AWS account (tabot-dev);
 *     not protected, and removed on removal.
 *
 * Cloudflare credentials come from the environment: CLOUDFLARE_API_TOKEN (and
 * CLOUDFLARE_DEFAULT_ACCOUNT_ID so SST and Pulumi select the account without
 * listing accounts).
 *
 * Plain data, imported by sst.config.ts's app(), so it imports nothing but
 * the profiles' names.
 */

import { PROFILES } from "../runs/stages";

/** The AWS Region for SST's state and AWS provider on every -feedback stage. */
export const FEEDBACK_REGION = "us-east-2";

/** The stage that serves https://feedback.ledgermath.com. */
export const PRODUCTION_FEEDBACK_STAGE = "production-feedback";

export type FeedbackAccount = keyof typeof PROFILES;

/** What sst.config.ts's app() returns for a -feedback stage. */
export interface FeedbackStageApp {
	name: "ledgermath";
	/** production-feedback retains resources on removal; every other -feedback stage removes them. */
	removal: "retain" | "remove";
	/** True for production-feedback: SST refuses `sst remove` on it outright. */
	protect: boolean;
	home: "aws";
	providers: {
		aws: { profile: string; region: string };
		cloudflare: Record<string, never>;
	};
}

export function isFeedbackStage(stage: string): boolean {
	return stage.endsWith("-feedback");
}

function checkedFeedbackStage(stage: string): string {
	if (!isFeedbackStage(stage)) throw new Error(`${JSON.stringify(stage)} is not a -feedback stage: its name must end in -feedback`);
	return stage;
}

/** The AWS account a -feedback stage deploys to: production for PRODUCTION_FEEDBACK_STAGE, development for every other. */
export function feedbackStageAccount(stage: string): FeedbackAccount {
	return checkedFeedbackStage(stage) === PRODUCTION_FEEDBACK_STAGE ? "production" : "development";
}

/** The AWS CLI profile a -feedback stage deploys with. */
export function feedbackStageProfile(stage: string): string {
	return PROFILES[feedbackStageAccount(stage)];
}

export function feedbackStageApp(stage: string): FeedbackStageApp {
	const production = feedbackStageAccount(stage) === "production";
	return {
		name: "ledgermath",
		removal: production ? "retain" : "remove",
		protect: production,
		home: "aws",
		providers: {
			aws: { profile: feedbackStageProfile(stage), region: FEEDBACK_REGION },
			// An empty object tells SST 4.17.0 to load its bundled @pulumi/cloudflare
			// provider (6.15.0) and take credentials from CLOUDFLARE_API_TOKEN and
			// CLOUDFLARE_DEFAULT_ACCOUNT_ID in the environment.
			cloudflare: {},
		},
	};
}
