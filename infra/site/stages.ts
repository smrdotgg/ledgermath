/**
 * Which AWS account a -site stage deploys to. A -site stage holds the
 * website's hosting (infra/site/site-stack.ts) and nothing else, so deploying
 * it can never touch a -runs stage, which launches the boxes and keeps the
 * Runs: the two have different stage names, and so different SST state.
 * sst.config.ts takes a -site stage's app settings from siteStageApp, and
 * infra/runs/deploy-account.ts reads the account and the profile from here.
 *
 *   - production-site: the production account (tabot-production), where
 *     ledgermath.com's hosted zone is; protected, and retained on removal;
 *   - every other -site stage: the development account (tabot-dev), where
 *     preview.ledgermath.com's hosted zone is; preview-site holds the previews
 *     of pull requests (infra/site/site-hosting.ts, PREVIEW_HOSTING), and any
 *     other -site stage makes nothing. Not protected, and removed on removal.
 *
 * Plain data, imported by sst.config.ts's app(), so it imports nothing but
 * the profiles' names.
 */

import { PROFILES } from "../runs/stages";

/** The Region of every -site stage's bucket, in either account: the Region of everything else of the project. */
export const SITE_REGION = "us-east-2";

/** The stage that deploys the website's hosting to the production account. */
export const PRODUCTION_SITE_STAGE = "production-site";

/** The stage that holds the pull requests' previews, in the development account. */
export const PREVIEW_SITE_STAGE = "preview-site";

export type SiteAccount = keyof typeof PROFILES;

/** What sst.config.ts's app() returns for a -site stage. */
export interface SiteStageApp {
	name: "ledgermath";
	/** production-site keeps its bucket and distribution on `sst remove`; every other -site stage removes them. */
	removal: "retain" | "remove";
	/** True for production-site: SST refuses `sst remove` on it outright. */
	protect: boolean;
	home: "aws";
	providers: { aws: { profile: string; region: string } };
}

export function isSiteStage(stage: string): boolean {
	return stage.endsWith("-site");
}

function checkedSiteStage(stage: string): string {
	if (!isSiteStage(stage)) throw new Error(`${JSON.stringify(stage)} is not a -site stage: its name must end in -site`);
	return stage;
}

/** The account a -site stage deploys to: production for PRODUCTION_SITE_STAGE, development for every other. */
export function siteStageAccount(stage: string): SiteAccount {
	return checkedSiteStage(stage) === PRODUCTION_SITE_STAGE ? "production" : "development";
}

/** The AWS CLI profile a -site stage deploys with. */
export function siteStageProfile(stage: string): string {
	return PROFILES[siteStageAccount(stage)];
}

export function siteStageApp(stage: string): SiteStageApp {
	const production = siteStageAccount(stage) === "production";
	return {
		name: "ledgermath",
		removal: production ? "retain" : "remove",
		protect: production,
		home: "aws",
		providers: { aws: { profile: siteStageProfile(stage), region: SITE_REGION } },
	};
}
