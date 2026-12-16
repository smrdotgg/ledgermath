/**
 * The feedback endpoint's resources, built for production-feedback and a dev
 * -feedback stage by the stack's own code (createFeedbackResources in
 * infra/feedback/feedback-stack.ts) under Pulumi's mocks: deterministic, with
 * no request to AWS or Cloudflare.
 *
 * Pulumi and its AWS and Cloudflare providers are SST's, in .sst/platform
 * (`bunx sst install`). Without them these tests are skipped unless
 * LM_STACK_REQUIRED=1, as CI sets it. SST's D1, RateLimit, Secret and Worker
 * components are stood in for; the Cloudflare DNS/SaaS/route and AWS Route 53
 * resources are the providers' own classes.
 */

import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
	CARRIER_ORIGIN_ADDRESS,
	CARRIER_TARGET,
	CARRIER_ZONE,
	declaredFeedbackResources,
	FEEDBACK_ADMIN_SECRET_NAME,
	FEEDBACK_CNAME_TTL,
	FEEDBACK_DB_NAME,
	FEEDBACK_HOST,
	FEEDBACK_RATE_LIMIT_NAME,
	FEEDBACK_ROUTE53_ZONE_ID,
	FEEDBACK_WORKER_HANDLER,
	FEEDBACK_WORKER_NAME,
	FEEDBACK_WORKER_ROUTE,
	FEEDBACK_WORKER_TRANSFORM,
	feedbackPlan,
} from "../infra/feedback/feedback-hosting";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const PLATFORM = join(ROOT, ".sst", "platform", "node_modules");
const AVAILABLE =
	existsSync(join(PLATFORM, "@pulumi", "pulumi", "index.js")) &&
	existsSync(join(PLATFORM, "@pulumi", "aws", "index.js")) &&
	existsSync(join(PLATFORM, "@pulumi", "cloudflare", "index.js"));
const REQUIRED = process.env.LM_STACK_REQUIRED === "1";

if (!AVAILABLE && !REQUIRED) console.log("skipping the feedback resource graph: SST's platform is not installed (bunx sst install)");

test("SST's platform with @pulumi/cloudflare is installed where CI requires it", () => {
	if (REQUIRED) expect(AVAILABLE).toBe(true);
});

interface Registered {
	type: string;
	name: string;
	inputs: Record<string, unknown>;
}

interface Invoke {
	token: string;
	inputs: Record<string, unknown>;
}

// biome-ignore lint: Pulumi's modules are loaded at run time, from SST's platform.
type Any = any;
let pulumi: Any;
let aws: Any;
let cloudflare: Any;
let sstTransform: Any;

function outputsOf(type: string, name: string, inputs: Record<string, unknown>): Record<string, unknown> {
	switch (type) {
		case "cloudflare:index/workersScript:WorkersScript":
			return { ...inputs, etag: `etag-${name}` };
		case "cloudflare:index/dnsRecord:DnsRecord":
			return { ...inputs, proxiable: true };
		case "cloudflare:index/customHostnameFallbackOrigin:CustomHostnameFallbackOrigin":
			return { ...inputs, status: "active", errors: [] };
		case "cloudflare:index/customHostname:CustomHostname":
			return {
				...inputs,
				status: "pending",
				verificationErrors: [],
				ownershipVerification: { name: "_cf-custom-hostname.feedback.ledgermath.com", type: "txt", value: "token-123" },
				ownershipVerificationHttp: { httpUrl: "http://feedback.ledgermath.com/.well-known/cf-custom-hostname-challenge/1", httpBody: "body-123" },
			};
		case "cloudflare:index/workersRoute:WorkersRoute":
			return { ...inputs };
		case "aws:route53/record:Record":
			return { ...inputs, fqdn: String(inputs.name).replace(/\.$/, "") };
		default:
			return { ...inputs, name };
	}
}

interface Built {
	registered: Registered[];
	invokes: Invoke[];
	sstCalls: {
		d1: Array<{ name: string; args: Any; opts: Any }>;
		rateLimit: Array<{ name: string; args: Any }>;
		secret: Array<{ name: string; placeholder: Any }>;
		worker: Array<{ name: string; args: Any }>;
	};
	byName(name: string): Registered;
	has(name: string): boolean;
	resourceNames: string[];
	outputs: Any;
}

function valueOf<T>(output: Any): Promise<T> {
	return new Promise((resolve) => output.apply((value: T) => resolve(value)));
}

let builds = 0;

async function build(stage: string): Promise<Built> {
	const registered: Registered[] = [];
	const invokes: Invoke[] = [];
	const sstCalls: Built["sstCalls"] = { d1: [], rateLimit: [], secret: [], worker: [] };

	await pulumi.runtime.setMocks(
		{
			newResource: (args: { type: string; name: string; inputs: Record<string, unknown> }) => {
				registered.push({ type: args.type, name: args.name, inputs: args.inputs });
				return { id: `${args.name}-id`, state: outputsOf(args.type, args.name, args.inputs) };
			},
			call: (args: { token: string; inputs: Record<string, unknown> }) => {
				invokes.push({ token: args.token, inputs: args.inputs });
				if (args.token === "cloudflare:index/getZone:getZone") {
					return { id: "cf-zone-tabot-tech", zoneId: "cf-zone-tabot-tech", name: CARRIER_ZONE, status: "active" };
				}
				return {};
			},
		},
		"ledgermath",
		`${stage}-${builds++}`,
		false,
	);

	class D1 extends pulumi.ComponentResource {
		databaseId: Any;
		nodes: { database: { name: Any } };
		constructor(name: string, args?: Any, opts?: Any) {
			super("sst:cloudflare:D1", name, {}, {});
			sstCalls.d1.push({ name, args, opts });
			this.databaseId = pulumi.output(`d1-uuid-${stage}`);
			this.nodes = { database: { name: pulumi.output(`ledgermath-${stage}-${name.toLowerCase()}`) } };
			this.registerOutputs({});
		}
	}

	class RateLimit extends pulumi.ComponentResource {
		constructor(name: string, args: Any) {
			super("sst:cloudflare:RateLimit", name, {}, {});
			sstCalls.rateLimit.push({ name, args });
			this.registerOutputs({});
		}
	}

	class Secret extends pulumi.ComponentResource {
		constructor(name: string, placeholder?: Any) {
			super("sst:sst:Secret", name, {}, {});
			sstCalls.secret.push({ name, placeholder });
			this.registerOutputs({});
		}
	}

	class Worker extends pulumi.ComponentResource {
		url: Any;
		nodes: { worker: Any };
		constructor(name: string, args: Any) {
			super("sst:cloudflare:Worker", name, {}, {});
			sstCalls.worker.push({ name, args });
			const scriptName = `ledgermath-${stage}-${name.toLowerCase()}script`;
			// Apply SST's real transform() helper to a real cloudflare.WorkersScript
			// resource so tests assert on the actual WorkersScript arguments emitted.
			const script = new cloudflare.WorkersScript(
				...sstTransform(
					args.transform?.worker,
					`${name}Script`,
					{ scriptName, mainModule: "placeholder" },
					{ parent: this, ignoreChanges: ["scriptName"] },
				),
			);
			this.url = pulumi.output(args.url ? `https://${scriptName}.example.workers.dev` : undefined);
			this.nodes = { worker: script };
			this.registerOutputs({});
		}
	}

	Object.assign(globalThis, {
		$util: pulumi,
		$resolve: pulumi.all,
		$output: pulumi.output,
		$interpolate: pulumi.interpolate,
		aws,
		cloudflare,
		sst: { Secret, cloudflare: { D1, RateLimit, Worker } },
	});

	// Computed path so tsconfig.json does not include the stack module.
	const { createFeedbackResources } = (await import(join(ROOT, "infra", "feedback", "feedback-stack.ts"))) as Any;
	const created = createFeedbackResources(feedbackPlan(stage));
	for (const resource of Object.values(created.resources)) {
		await valueOf((resource as Any).urn);
	}
	await valueOf((created.resources[FEEDBACK_WORKER_NAME] as Any).nodes.worker.urn);
	await valueOf(created.outputs.databaseId);
	await valueOf(created.outputs.databaseName);
	await valueOf(created.outputs.workerScript);
	if (created.outputs.workerUrl !== undefined) await valueOf(created.outputs.workerUrl);
	if (created.outputs.customHostnameStatus !== undefined) await valueOf(created.outputs.customHostnameStatus);

	const byName = (name: string): Registered => {
		const found = registered.find((entry) => entry.name === name);
		if (found === undefined) throw new Error(`no resource ${name} was made`);
		return found;
	};

	return {
		registered,
		invokes,
		sstCalls,
		byName,
		has: (name) => registered.some((entry) => entry.name === name),
		resourceNames: Object.keys(created.resources),
		outputs: created.outputs,
	};
}

const run = AVAILABLE ? describe : describe.skip;

run("the feedback endpoint's resources, built for dev and production under Pulumi's mocks", () => {
	let dev: Built;
	let prod: Built;

	beforeAll(async () => {
		pulumi = await import(join(PLATFORM, "@pulumi", "pulumi", "index.js"));
		aws = await import(join(PLATFORM, "@pulumi", "aws", "index.js"));
		cloudflare = await import(join(PLATFORM, "@pulumi", "cloudflare", "index.js"));
		sstTransform = (await import(join(ROOT, ".sst", "platform", "src", "components", "component.ts"))).transform;
		dev = await build("dev-feedback");
		prod = await build("production-feedback");
	});

	test("each stage makes exactly the resources declaredFeedbackResources lists", () => {
		expect([...dev.resourceNames].sort()).toEqual([...declaredFeedbackResources(feedbackPlan("dev-feedback"))].sort());
		expect([...prod.resourceNames].sort()).toEqual([...declaredFeedbackResources(feedbackPlan("production-feedback"))].sort());
	});

	test("every stage explicitly disables Workers observability, invocation logs, and Logpush on the underlying WorkersScript", () => {
		for (const built of [dev, prod]) {
			const script = built.byName("FeedbackWorkerScript");
			expect(script.type).toBe("cloudflare:index/workersScript:WorkersScript");
			expect(script.inputs.logpush).toBe(false);
			expect(script.inputs.observability).toEqual({
				enabled: false,
				logs: {
					enabled: false,
					invocationLogs: false,
				},
			});
			expect(script.inputs).toMatchObject(FEEDBACK_WORKER_TRANSFORM);
		}
	});

	test("dev-feedback enables workers.dev, drops D1 on remove, and creates no carrier DNS, custom hostname, Worker route or Route 53 record", async () => {
		expect(dev.sstCalls.d1).toEqual([{ name: FEEDBACK_DB_NAME, args: undefined, opts: { retainOnDelete: false } }]);
		expect(dev.sstCalls.rateLimit).toEqual([
			{
				name: FEEDBACK_RATE_LIMIT_NAME,
				args: { namespaceId: feedbackPlan("dev-feedback").rateLimitNamespaceId, limit: 5, period: "1 minute" },
			},
		]);
		expect(dev.sstCalls.secret).toEqual([{ name: FEEDBACK_ADMIN_SECRET_NAME, placeholder: "" }]);
		expect(dev.sstCalls.worker).toHaveLength(1);
		expect(dev.sstCalls.worker[0]?.name).toBe(FEEDBACK_WORKER_NAME);
		expect(dev.sstCalls.worker[0]?.args.handler).toBe(FEEDBACK_WORKER_HANDLER);
		expect(dev.sstCalls.worker[0]?.args.url).toBe(true);
		expect(dev.sstCalls.worker[0]?.args.link).toHaveLength(3);

		expect(dev.invokes).toEqual([]);
		expect(dev.has("FeedbackCarrierRecord")).toBe(false);
		expect(dev.has("FeedbackFallbackOrigin")).toBe(false);
		expect(dev.has("FeedbackCustomHostname")).toBe(false);
		expect(dev.has("FeedbackWorkerRoute")).toBe(false);
		expect(dev.has("FeedbackDnsCname")).toBe(false);

		expect(await valueOf<string>(dev.outputs.databaseId)).toBe("d1-uuid-dev-feedback");
		expect(await valueOf<string>(dev.outputs.databaseName)).toBe("ledgermath-dev-feedback-feedbackdb");
		expect(await valueOf<string>(dev.outputs.workerUrl)).toBe("https://ledgermath-dev-feedback-feedbackworkerscript.example.workers.dev");
		expect(dev.outputs.endpoint).toBeUndefined();
		expect(dev.outputs.customHostnameStatus).toBeUndefined();
	});

	test("production-feedback disables workers.dev, retains D1, and wires Cloudflare for SaaS on tabot.tech plus the Route 53 CNAME", async () => {
		expect(prod.sstCalls.d1).toEqual([{ name: FEEDBACK_DB_NAME, args: undefined, opts: { retainOnDelete: true } }]);
		expect(prod.sstCalls.rateLimit).toEqual([
			{ name: FEEDBACK_RATE_LIMIT_NAME, args: { namespaceId: 1001, limit: 5, period: "1 minute" } },
		]);
		expect(prod.sstCalls.secret).toEqual([{ name: FEEDBACK_ADMIN_SECRET_NAME, placeholder: "" }]);
		expect(prod.sstCalls.worker[0]?.args.url).toBe(false);
		expect(prod.sstCalls.worker[0]?.args.handler).toBe(FEEDBACK_WORKER_HANDLER);

		expect(prod.invokes).toEqual([
			{ token: "cloudflare:index/getZone:getZone", inputs: { filter: { name: CARRIER_ZONE }, zoneId: undefined } },
		]);

		const carrier = prod.byName("FeedbackCarrierRecord");
		expect(carrier.type).toBe("cloudflare:index/dnsRecord:DnsRecord");
		expect(carrier.inputs).toMatchObject({
			zoneId: "cf-zone-tabot-tech",
			name: CARRIER_TARGET,
			type: "AAAA",
			content: CARRIER_ORIGIN_ADDRESS,
			proxied: true,
			ttl: 1,
		});

		const fallback = prod.byName("FeedbackFallbackOrigin");
		expect(fallback.type).toBe("cloudflare:index/customHostnameFallbackOrigin:CustomHostnameFallbackOrigin");
		expect(fallback.inputs).toMatchObject({
			zoneId: "cf-zone-tabot-tech",
			origin: CARRIER_TARGET,
		});

		const hostname = prod.byName("FeedbackCustomHostname");
		expect(hostname.type).toBe("cloudflare:index/customHostname:CustomHostname");
		expect(hostname.inputs).toMatchObject({
			zoneId: "cf-zone-tabot-tech",
			hostname: FEEDBACK_HOST,
			ssl: { method: "http", type: "dv", settings: { minTlsVersion: "1.2" } },
		});
		expect((hostname.inputs.ssl as Record<string, unknown>).certificateAuthority).toBeUndefined();

		const route = prod.byName("FeedbackWorkerRoute");
		expect(route.type).toBe("cloudflare:index/workersRoute:WorkersRoute");
		expect(route.inputs).toMatchObject({
			zoneId: "cf-zone-tabot-tech",
			pattern: FEEDBACK_WORKER_ROUTE,
			script: "ledgermath-production-feedback-feedbackworkerscript",
		});

		const cname = prod.byName("FeedbackDnsCname");
		expect(cname.type).toBe("aws:route53/record:Record");
		expect(cname.inputs).toMatchObject({
			zoneId: FEEDBACK_ROUTE53_ZONE_ID,
			name: FEEDBACK_HOST,
			type: "CNAME",
			records: [CARRIER_TARGET],
			ttl: FEEDBACK_CNAME_TTL,
			allowOverwrite: true,
		});

		expect(prod.outputs.workerUrl).toBeUndefined();
		expect(prod.outputs.endpoint).toBe("https://feedback.ledgermath.com");
		expect(prod.outputs.carrierTarget).toBe("ledgermath-feedback.tabot.tech");
		expect(prod.outputs.workerRoute).toBe("feedback.ledgermath.com/*");
		expect(await valueOf<string>(prod.outputs.databaseId)).toBe("d1-uuid-production-feedback");
		expect(await valueOf<string>(prod.outputs.databaseName)).toBe("ledgermath-production-feedback-feedbackdb");
		expect(await valueOf<string>(prod.outputs.fallbackOriginStatus)).toBe("active");
		expect(await valueOf<string>(prod.outputs.customHostnameStatus)).toBe("pending");
		expect(await valueOf<string[]>(prod.outputs.customHostnameVerificationErrors)).toEqual([]);
	});
});
