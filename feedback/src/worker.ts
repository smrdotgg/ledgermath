/**
 * Thin Cloudflare Worker entrypoint bundled by SST (`sst.cloudflare.Worker`).
 *
 * SST binds linked components directly onto `env`:
 *   - `FeedbackDb`: D1 database (`sst.cloudflare.D1("FeedbackDb")`)
 *   - `FeedbackRateLimit`: Rate Limiting binding (`sst.cloudflare.RateLimit("FeedbackRateLimit")`)
 *   - `SST_RESOURCE_FeedbackAdminSecret`: JSON `{"value":"..."}` (`sst.Secret("FeedbackAdminSecret", "")`)
 */

import { createD1FeedbackStore, type D1DatabaseLike, type SchemaCache } from "./d1-store";
import { handleFeedbackRequest } from "./handler";
import type { RateLimiter } from "./store";

export interface FeedbackWorkerEnv {
	FeedbackDb?: D1DatabaseLike;
	FeedbackRateLimit?: RateLimiter;
	SST_RESOURCE_FeedbackAdminSecret?: string;
}

/** Shared across requests within one isolate so schema DDL runs once per isolate. */
const isolateSchemaCache: SchemaCache = { ready: null };

/** Extracts the linked sst.Secret value from SST's JSON secret_text binding. */
export function readAdminSecret(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed === "object" && parsed !== null && "value" in parsed && typeof (parsed as { value?: unknown }).value === "string") {
			const value = (parsed as { value: string }).value;
			return value.length > 0 ? value : undefined;
		}
	} catch {
		// Treat a malformed secret binding as unset so /admin/ stays closed (404).
	}
	return undefined;
}

/** Builds a Worker fetch handler with its own isolate-level schema cache. */
export function createFeedbackWorker(schemaCache: SchemaCache = { ready: null }) {
	return {
		async fetch(request: Request, env: FeedbackWorkerEnv): Promise<Response> {
			const store =
				env.FeedbackDb !== undefined
					? createD1FeedbackStore(env.FeedbackDb, schemaCache)
					: {
							async writeFeedback(): Promise<never> {
								throw new Error("FeedbackDb binding is not configured");
							},
							async listMessages(): Promise<never> {
								throw new Error("FeedbackDb binding is not configured");
							},
							async markNotified(): Promise<never> {
								throw new Error("FeedbackDb binding is not configured");
							},
						};
			return handleFeedbackRequest(request, {
				store,
				rateLimiter: env.FeedbackRateLimit,
				adminSecret: readAdminSecret(env.SST_RESOURCE_FeedbackAdminSecret),
			});
		},
	};
}

export default createFeedbackWorker(isolateSchemaCache);
