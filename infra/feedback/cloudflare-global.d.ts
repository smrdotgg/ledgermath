/**
 * Declares the global `cloudflare` namespace from SST's bundled @pulumi/cloudflare
 * package so `scripts/check-stack-types.ts` type-checks infra/feedback/feedback-stack.ts
 * even when `bunx sst install` ran for a stage whose app() did not include the
 * Cloudflare provider (as CI's default-stage install does).
 *
 * When SST runs a -feedback stage, it writes the identical declaration into
 * .sst/platform/config.d.ts and injects `import * as cloudflare from "@pulumi/cloudflare"`
 * at bundle time; TypeScript accepts both identical declarations together.
 */

import * as _cloudflare from "../../.sst/platform/node_modules/@pulumi/cloudflare";

declare global {
	// @ts-expect-error SST emits the same module-augmentation alias in .sst/platform/config.d.ts.
	export import cloudflare = _cloudflare;
}
