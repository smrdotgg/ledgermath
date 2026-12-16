import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import { LATEST_START_MS } from "../infra/runs/launch-event";
import { SCHEDULE } from "../infra/runs/placement";
import { MAX_AGE_MS } from "../infra/runs/reap-boxes";
import { minuteOfDay, targetMaxBoxAgeMinutes } from "../infra/runs/schedule";
import { STACK_FILES } from "../scripts/check-stack-types";
import { MAX_PUBLISH_AGE_MS } from "../scripts/lib/api-freshness";
import { bootRounds, scheduledMinutes } from "./runs-schedule";

// They read the workflows; on a loaded machine even that can take longer than bun's five-second default.
setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");

interface Step {
	name?: string;
	id?: string;
	uses?: string;
	run?: string;
	if?: string;
	with?: Record<string, string>;
	env?: Record<string, string>;
	"working-directory"?: string;
	"timeout-minutes"?: number;
}

interface Job {
	name?: string;
	needs?: string | string[];
	if?: string;
	"timeout-minutes"?: number;
	permissions?: Record<string, string>;
	concurrency?: { group: string; "cancel-in-progress"?: boolean; queue?: string };
	env?: Record<string, string>;
	outputs?: Record<string, string>;
	steps: Step[];
}

interface Workflow {
	on: { schedule: Array<{ cron: string }>; workflow_dispatch: { inputs?: Record<string, { description?: string; type?: string; default?: unknown }> } | null };
	permissions: Record<string, string>;
	concurrency?: Job["concurrency"];
	jobs: Record<string, Job>;
}

const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "runs.yml"), "utf8")) as Workflow;
const job = workflow.jobs.runs as Job;
const steps = job.steps;
const runs = steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));
const publish = workflow.jobs.publish as Job;
const site = workflow.jobs.site as Job;
const siteWorkflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "site.yml"), "utf8")) as Workflow;

const RUNS_WORKFLOW = ".github/workflows/runs.yml";
const SITE_WORKFLOW = ".github/workflows/site.yml";
const FEEDBACK_DIGEST_STEP = "Send a Telegram digest of new feedback messages";

/** Every file under .github, at any depth: the workflows, and any action or workflow a later change adds. */
function githubFiles(): Array<{ name: string; text: string }> {
	return readdirSync(join(ROOT, ".github"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.map((path) => ({ name: relative(ROOT, path).split(sep).join("/"), text: readFileSync(path, "utf8") }));
}

/**
 * Every way the files under .github let the Telegram secrets out of the
 * allowed notification steps (runs.yml's alarm, feedback digest, and site
 * failure steps, and site.yml's main-only notify-failure job): empty when
 * none. Judged on the text (any reference to a TELEGRAM_ secret,
 * toJSON(secrets)) and on the parsed YAML (a job's `secrets` that is not a
 * mapping, which is `inherit` however it is quoted; the exact step `env`s;
 * triggers and main-only guards; and no test options), so a spelling cannot
 * slip past.
 */
function telegramSecretProblems(files: Array<{ name: string; text: string }>): string[] {
	const problems: string[] = [];
	const EXPECTED_TELEGRAM_ENV = JSON.stringify([
		["TELEGRAM_BOT_TOKEN", "${{ secrets.TELEGRAM_BOT_TOKEN }}"],
		["TELEGRAM_CHAT_ID", "${{ secrets.TELEGRAM_CHAT_ID }}"],
	]);
	for (const { name, text } of files) {
		const expectedRefs = name === RUNS_WORKFLOW ? 6 : name === SITE_WORKFLOW ? 2 : 0;
		// secrets.TELEGRAM_…, secrets['TELEGRAM_…'], in any case.
		const references = text.match(/secrets\s*(\.|\[\s*['"])\s*TELEGRAM/gi)?.length ?? 0;
		if (references !== expectedRefs) problems.push(`${name}: ${references} references to a TELEGRAM_ secret`);
		if (/toJSON\(\s*secrets\s*\)/i.test(text)) problems.push(`${name}: hands over every secret with toJSON(secrets)`);
		if (name !== RUNS_WORKFLOW && name !== SITE_WORKFLOW && /TELEGRAM/i.test(text)) problems.push(`${name}: names TELEGRAM`);
		if (!/\.ya?ml$/.test(name)) continue;
		let parsed: { on?: unknown; env?: unknown; jobs?: Record<string, { if?: unknown; secrets?: unknown; env?: unknown; steps?: Step[] }> };
		try {
			parsed = Bun.YAML.parse(text) as typeof parsed;
		} catch {
			problems.push(`${name}: not YAML this check can read`);
			continue;
		}
		const jobs = Object.entries(parsed?.jobs ?? {});
		for (const [id, each] of jobs) {
			// A job's secrets are a mapping of names, or the keyword inherit, which hands over every secret: by its parsed value, however it is quoted.
			const secrets = each?.secrets;
			if (secrets !== undefined && (typeof secrets !== "object" || secrets === null || Array.isArray(secrets))) problems.push(`${name}: job ${id} hands over its secrets as ${JSON.stringify(secrets)}`);
		}
		if (name !== RUNS_WORKFLOW && name !== SITE_WORKFLOW) continue;
		const allowedSteps = new Set<Step>();
		if (name === RUNS_WORKFLOW) {
			const alarms = jobs.flatMap(([, each]) => (each?.steps ?? []).filter((step) => step.run?.includes("scripts/alarm.ts")));
			const digests = (parsed.jobs?.runs?.steps ?? []).filter(
				(step) => step.name === FEEDBACK_DIGEST_STEP && step.run?.trim() === "bun scripts/feedback-digest.ts",
			);
			const siteNotifies = (parsed.jobs?.site?.steps ?? []).filter((step) => step.run?.includes("scripts/notify-telegram.ts"));
			if (alarms.length !== 1) problems.push(`${name}: ${alarms.length} alarm steps`);
			else allowedSteps.add(alarms[0] as Step);
			if (digests.length !== 1) problems.push(`${name}: ${digests.length} feedback digest steps`);
			else allowedSteps.add(digests[0] as Step);
			if (siteNotifies.length !== 1) problems.push(`${name}: ${siteNotifies.length} site notify steps`);
			else allowedSteps.add(siteNotifies[0] as Step);
			// Started on its schedule and by hand, never by a pull request or anything else.
			const on = parsed.on;
			const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys((on as object | null) ?? {});
			if (triggers.join(",") !== "schedule,workflow_dispatch") problems.push(`${name}: started by ${triggers.join(", ")}`);
		} else {
			const notifyJob = parsed.jobs?.["notify-failure"];
			const notifies = (notifyJob?.steps ?? []).filter((step) => step.run?.includes("scripts/notify-telegram.ts"));
			if (!notifyJob) problems.push(`${name}: missing notify-failure job`);
			else if (typeof notifyJob.if !== "string" || !notifyJob.if.includes("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'")) {
				problems.push(`${name}: notify-failure job is not restricted to non-pull_request runs on main`);
			}
			if (notifies.length !== 1) problems.push(`${name}: ${notifies.length} notify steps in notify-failure`);
			else allowedSteps.add(notifies[0] as Step);
			const on = parsed.on;
			const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys((on as object | null) ?? {});
			if (triggers.includes("pull_request_target")) problems.push(`${name}: started by pull_request_target`);
		}
		// No workflow env, no job env, no other step names TELEGRAM_ secrets.
		const secretMention = /TELEGRAM_|secrets\s*(\.|\[\s*['"])\s*TELEGRAM/i;
		if (secretMention.test(JSON.stringify(parsed.env ?? {}))) problems.push(`${name}: the workflow's environment names TELEGRAM`);
		for (const [id, each] of jobs) {
			if (secretMention.test(JSON.stringify({ ...each, steps: (each?.steps ?? []).filter((step) => !allowedSteps.has(step)) }))) {
				problems.push(`${name}: job ${id} names TELEGRAM outside an allowed notification step`);
			}
		}
		for (const step of allowedSteps) {
			const named = Object.entries(step.env ?? {}).filter(([key, value]) => /TELEGRAM/i.test(key) || /TELEGRAM/i.test(String(value)));
			if (JSON.stringify(named) !== EXPECTED_TELEGRAM_ENV) problems.push(`${name}: a notification step's environment holds ${JSON.stringify(named)}`);
			const { env: _env, ...besidesEnv } = step;
			if (secretMention.test(JSON.stringify(besidesEnv)) || /--(telegram-|feedback-url|budget-ms)/.test(step.run ?? "")) {
				problems.push(`${name}: a notification step names Telegram outside its environment, or passes a test's option`);
			}
		}
	}
	return problems;
}

/**
 * Every way the files under .github let FEEDBACK_ADMIN_SECRET out of the one
 * feedback digest step in runs.yml's first job: empty when none. Enforces the
 * same containment guarantees as telegramSecretProblems (no workflow or job
 * env, no other step or workflow, no secrets: inherit, no toJSON(secrets),
 * never on pull_request, exact step env with nothing else secret, and no test
 * flags).
 */
function feedbackSecretProblems(files: Array<{ name: string; text: string }>): string[] {
	const problems: string[] = [];
	const EXPECTED_DIGEST_ENV = JSON.stringify({
		FEEDBACK_ADMIN_SECRET: "${{ secrets.FEEDBACK_ADMIN_SECRET }}",
		TELEGRAM_BOT_TOKEN: "${{ secrets.TELEGRAM_BOT_TOKEN }}",
		TELEGRAM_CHAT_ID: "${{ secrets.TELEGRAM_CHAT_ID }}",
	});
	const secretMention = /FEEDBACK_ADMIN_SECRET|secrets\s*(\.|\[\s*['"])\s*FEEDBACK/i;
	for (const { name, text } of files) {
		const expectedRefs = name === RUNS_WORKFLOW ? 1 : 0;
		const references = text.match(/secrets\s*(\.|\[\s*['"])\s*FEEDBACK/gi)?.length ?? 0;
		if (references !== expectedRefs) problems.push(`${name}: ${references} references to a FEEDBACK secret`);
		if (/toJSON\(\s*secrets\s*\)/i.test(text)) problems.push(`${name}: hands over every secret with toJSON(secrets)`);
		if (name !== RUNS_WORKFLOW && /FEEDBACK_ADMIN_SECRET/i.test(text)) problems.push(`${name}: names FEEDBACK_ADMIN_SECRET`);
		if (!/\.ya?ml$/.test(name)) continue;
		let parsed: { on?: unknown; env?: unknown; jobs?: Record<string, { if?: unknown; secrets?: unknown; env?: unknown; steps?: Step[] }> };
		try {
			parsed = Bun.YAML.parse(text) as typeof parsed;
		} catch {
			problems.push(`${name}: not YAML this check can read`);
			continue;
		}
		const jobs = Object.entries(parsed?.jobs ?? {});
		for (const [id, each] of jobs) {
			const secrets = each?.secrets;
			if (secrets !== undefined && (typeof secrets !== "object" || secrets === null || Array.isArray(secrets))) {
				problems.push(`${name}: job ${id} hands over its secrets as ${JSON.stringify(secrets)}`);
			}
		}
		if (name !== RUNS_WORKFLOW) continue;
		const on = parsed.on;
		const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys((on as object | null) ?? {});
		if (triggers.join(",") !== "schedule,workflow_dispatch") problems.push(`${name}: started by ${triggers.join(", ")}`);
		if (secretMention.test(JSON.stringify(parsed.env ?? {}))) problems.push(`${name}: the workflow's environment names FEEDBACK_ADMIN_SECRET`);
		const digests = (parsed.jobs?.runs?.steps ?? []).filter(
			(step) => step.name === FEEDBACK_DIGEST_STEP && step.run?.trim() === "bun scripts/feedback-digest.ts",
		);
		if (digests.length !== 1) {
			problems.push(`${name}: ${digests.length} feedback digest steps`);
			continue;
		}
		const digest = digests[0] as Step;
		for (const [id, each] of jobs) {
			if (secretMention.test(JSON.stringify({ ...each, steps: (each?.steps ?? []).filter((step) => step !== digest) }))) {
				problems.push(`${name}: job ${id} names FEEDBACK_ADMIN_SECRET outside the feedback digest step`);
			}
		}
		if (JSON.stringify(digest.env ?? {}) !== EXPECTED_DIGEST_ENV) {
			problems.push(`${name}: the feedback digest step's environment holds ${JSON.stringify(digest.env ?? {})}`);
		}
		const { env: _env, ...besidesEnv } = digest;
		if (secretMention.test(JSON.stringify(besidesEnv)) || /--(feedback-url|telegram-endpoint|budget-ms)/.test(digest.run ?? "")) {
			problems.push(`${name}: the feedback digest step names FEEDBACK_ADMIN_SECRET outside its environment, or passes a test's option`);
		}
	}
	return problems;
}

/**
 * The site's two deploy roles (ADR-0040), each with its bucket and its distribution, the variables
 * that name them, and the jobs that may use them, by workflow: production's in runs.yml's site job
 * and site.yml's deploy-production; the previews' in site.yml's deploy-preview alone.
 */
const DEPLOY_ROLES = [
	{ role: "SITE_AWS_ROLE_ARN", bucket: "SITE_BUCKET", distribution: "SITE_DISTRIBUTION_ID", jobs: { [RUNS_WORKFLOW]: ["site"], [SITE_WORKFLOW]: ["deploy-production"] } as Record<string, string[]>, preview: false },
	{ role: "PREVIEW_AWS_ROLE_ARN", bucket: "PREVIEW_SITE_BUCKET", distribution: "PREVIEW_SITE_DISTRIBUTION_ID", jobs: { [SITE_WORKFLOW]: ["deploy-preview"] } as Record<string, string[]>, preview: true },
] as const;
/** The condition deploy-preview runs on: a pull request from a branch of this repository, never a fork's. */
const PREVIEW_IF = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository";
/** The one command that uploads the site; the only step that may hold a deploy role's keys. */
const UPLOAD = "bun site/deploy/upload-aws.ts ";
/** A name, as itself: SITE_BUCKET is not PREVIEW_SITE_BUCKET. */
const named = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
/**
 * A reference to the outputs of the step ID, however an expression spells it: steps.ID.outputs,
 * steps['ID'].outputs, steps['ID']['outputs'], and steps.*.outputs, which reaches every step's, in
 * any case, with white space allowed. Read on a step's JSON, so a quote may come escaped.
 */
function outputsOf(id: string): RegExp {
	const quote = `\\\\?['"]`;
	const member = (name: string) => `(?:\\.\\s*${name}(?![A-Za-z0-9_-])|\\[\\s*${quote}${name}${quote}\\s*\\])`;
	const escaped = id.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
	return new RegExp(`steps\\s*(?:${member(escaped)}|\\.\\s*\\*)\\s*${member("outputs")}`, "i");
}
/** A reference to a variable of that name, however it is spelled (vars.X, vars['X'], in any case). */
const variableReferences = (text: string, name: string) => text.match(new RegExp(`vars\\s*(?:\\.|\\[\\s*['"])\\s*${name}(?![A-Za-z0-9_])`, "gi"))?.length ?? 0;

/**
 * Every way the files under .github let a site deploy role's keys, or the role, bucket and
 * distribution that go with them, out of the upload steps that need them (ADR-0040), and every
 * trace of Vercel: empty when there is none. For each role, in each job that may use it, exactly
 * one step names the role, configure-aws-credentials taking it through OIDC in us-east-2 with
 * output-env-credentials false and output-credentials true; exactly one step reads that step's
 * outputs, the upload, whose environment is exactly the bucket, the distribution and the three
 * keys, and no other step names the bucket or the distribution. Nothing else of a job or a
 * workflow names them, no other job and no other workflow does, and deploy-preview runs only on
 * a pull request from a branch of this repository. Judged on the text (references to the
 * variables, toJSON, VERCEL in any case, pull_request_target) and on the parsed YAML, so a
 * spelling cannot slip past.
 */
function siteDeployProblems(files: Array<{ name: string; text: string }>): string[] {
	const problems: string[] = [];
	for (const { name, text } of files) {
		if (/vercel/i.test(text)) problems.push(`${name}: names Vercel`);
		if (/toJSON\(\s*(secrets|vars)\s*\)/i.test(text)) problems.push(`${name}: hands over every secret or variable with toJSON`);
		if (/toJSON\(\s*steps\s*\)/i.test(text)) problems.push(`${name}: hands over every step's outputs, a role's keys among them, with toJSON(steps)`);
		if (/pull_request_target/.test(text)) problems.push(`${name}: started by pull_request_target, which hands a fork's code the repository's credentials`);
		for (const spec of DEPLOY_ROLES) {
			const allowed = spec.jobs[name] ?? [];
			for (const variable of [spec.role, spec.bucket, spec.distribution]) {
				const references = variableReferences(text, variable);
				if (references !== allowed.length) problems.push(`${name}: ${references} references to vars.${variable}; ${allowed.length} allowed`);
				if (new RegExp(`secrets\\s*(?:\\.|\\[\\s*['"])\\s*${variable}(?![A-Za-z0-9_])`, "i").test(text)) problems.push(`${name}: names ${variable} as a secret`);
			}
		}
		if (!/\.ya?ml$/.test(name)) continue;
		let parsed: { on?: unknown; env?: unknown; jobs?: Record<string, Job & { secrets?: unknown; with?: unknown }> };
		try {
			parsed = Bun.YAML.parse(text) as typeof parsed;
		} catch {
			problems.push(`${name}: not YAML this check can read`);
			continue;
		}
		const jobs = Object.entries(parsed?.jobs ?? {});
		for (const spec of DEPLOY_ROLES) {
			const names = [spec.role, spec.bucket, spec.distribution];
			const mentions = (value: unknown) => names.some((each) => named(each).test(JSON.stringify(value ?? {})));
			const allowed = spec.jobs[name] ?? [];
			if (mentions(parsed.env)) problems.push(`${name}: the workflow's environment names ${spec.role}, ${spec.bucket} or ${spec.distribution}`);
			for (const id of allowed) if (!jobs.some(([each]) => each === id)) problems.push(`${name}: no job ${id}`);
			for (const [id, each] of jobs) {
				const steps = each?.steps ?? [];
				const expected = allowed.includes(id) ? 1 : 0;
				const { steps: _steps, ...besidesSteps } = each ?? ({} as Job);
				if (mentions(besidesSteps)) problems.push(`${name}: job ${id} names ${spec.role}, ${spec.bucket} or ${spec.distribution} outside its steps`);
				const roleSteps = steps.filter((step) => named(spec.role).test(JSON.stringify(step)));
				if (roleSteps.length !== expected) {
					problems.push(`${name}: job ${id} has ${roleSteps.length} steps naming ${spec.role}; ${expected} allowed`);
					continue;
				}
				if (expected === 0) {
					if (steps.some((step) => mentions(step))) problems.push(`${name}: job ${id} names ${spec.bucket} or ${spec.distribution}`);
					continue;
				}
				const action = roleSteps[0] as Step;
				const wanted = { "role-to-assume": `\${{ vars.${spec.role} }}`, "aws-region": "us-east-2", "output-env-credentials": false, "output-credentials": true };
				if (!action.uses?.startsWith("aws-actions/configure-aws-credentials@") || JSON.stringify(action.with) !== JSON.stringify(wanted) || action.env !== undefined || action.run !== undefined) {
					problems.push(`${name}: job ${id} takes ${spec.role} otherwise than through OIDC with its keys as outputs alone: ${JSON.stringify(action)}`);
					continue;
				}
				if (action.id === undefined) {
					problems.push(`${name}: job ${id}'s credentials step for ${spec.role} has no id`);
					continue;
				}
				// The action's outputs reach one step, the upload, in its environment: exactly the bucket, the distribution and the three keys.
				const outputs = `steps.${action.id}.outputs`;
				const reads = outputsOf(action.id);
				const holding = steps.filter((step) => step !== action && reads.test(JSON.stringify(step)));
				const upload = holding[0];
				const env = {
					[spec.bucket]: `\${{ vars.${spec.bucket} }}`,
					[spec.distribution]: `\${{ vars.${spec.distribution} }}`,
					AWS_ACCESS_KEY_ID: `\${{ ${outputs}.aws-access-key-id }}`,
					AWS_SECRET_ACCESS_KEY: `\${{ ${outputs}.aws-secret-access-key }}`,
					AWS_SESSION_TOKEN: `\${{ ${outputs}.aws-session-token }}`,
				};
				if (holding.length !== 1 || upload === undefined) {
					problems.push(`${name}: job ${id}: ${holding.length} steps read the keys of ${spec.role}; one allowed, the upload`);
					continue;
				}
				const { env: _env, ...uploadBesidesEnv } = upload;
				const command = upload.run ?? "";
				if (!command.startsWith(UPLOAD) || command.includes("\n")) problems.push(`${name}: job ${id}: the keys of ${spec.role} reach ${JSON.stringify(command)}, not the upload alone`);
				if (JSON.stringify(upload.env) !== JSON.stringify(env)) problems.push(`${name}: job ${id}'s upload step's environment is ${JSON.stringify(upload.env)}`);
				if (reads.test(JSON.stringify(uploadBesidesEnv)) || mentions(uploadBesidesEnv.name) || /\$\{\{/.test(command)) problems.push(`${name}: job ${id}'s upload step names its keys or variables outside its environment`);
				if (!command.includes(`--bucket "$${spec.bucket}" --distribution "$${spec.distribution}"`) || !/ --region us-east-2$/.test(command)) problems.push(`${name}: job ${id} uploads elsewhere than its bucket and distribution, in us-east-2: ${command}`);
				if (spec.preview !== / --prefix "\$PREVIEW" /.test(command)) problems.push(`${name}: job ${id}'s upload ${spec.preview ? "lacks" : "has"} a pull request's prefix`);
				// No other step names the bucket or the distribution, nor holds keys of AWS from anywhere but its own action.
				for (const step of steps) if (step !== upload && step !== action && mentions(step)) problems.push(`${name}: job ${id}'s step ${step.name ?? step.run ?? step.uses} names ${spec.bucket} or ${spec.distribution}`);
				if (steps.filter((step) => step.run?.startsWith(UPLOAD)).length !== 1) problems.push(`${name}: job ${id} uploads the site more than once`);
				if (spec.preview && each.if !== PREVIEW_IF) problems.push(`${name}: job ${id} runs on ${JSON.stringify(each.if)}, not only on a pull request from a branch of this repository`);
				if (!spec.preview && name === SITE_WORKFLOW && each.if !== "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'") problems.push(`${name}: job ${id} runs on ${JSON.stringify(each.if)}, not only on main`);
			}
		}
		// No job uploads the site but the three allowed.
		for (const [id, each] of jobs) {
			const may = DEPLOY_ROLES.some((spec) => (spec.jobs[name] ?? []).includes(id));
			if (!may && (each?.steps ?? []).some((step) => (step.run ?? "").includes("upload-aws.ts"))) problems.push(`${name}: job ${id} uploads the site`);
		}
		if (name === RUNS_WORKFLOW) {
			// Started on its schedule and by hand, never by a pull request, whose code could take the role.
			const on = parsed.on;
			const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys((on as object | null) ?? {});
			if (triggers.join(",") !== "schedule,workflow_dispatch") problems.push(`${name}: started by ${triggers.join(", ")}`);
		}
	}
	return problems;
}

describe("the runs workflow", () => {
	test("runs daily at 00:05 UTC, and by hand; its first job holds the group runs, shared with prices.yml, the publish job only api-bucket, and the site job the production deploys' group", () => {
		expect(workflow.on.schedule.map((entry) => entry.cron)).toEqual(["5 0 * * *"]);
		expect(scheduledMinutes()).toEqual([5]);
		expect("workflow_dispatch" in workflow.on).toBe(true);
		expect(Object.keys(workflow.jobs)).toEqual(["runs", "publish", "site"]);
		// No group for the workflow as a whole: then a run would hold runs, the lock prices.yml shares, through its publish job too.
		expect(workflow.concurrency).toBeUndefined();
		// The first job holds runs exactly as long as the workflow did before the publish job: for itself.
		expect(job.concurrency).toEqual({ group: "runs", "cancel-in-progress": false });
		// The publish job holds api-bucket alone, so the next run's first job, and prices.yml, can start while it uploads.
		expect(publish.concurrency).toEqual({ group: "api-bucket", "cancel-in-progress": false });
		// The site job holds the group of site.yml's production deploys, keeping every waiting job, exactly as they do.
		expect(site.concurrency).toEqual({ group: "site-deploy-production", queue: "max" });
		expect(site.concurrency).toEqual(siteWorkflow.jobs["deploy-production"]?.concurrency as Job["concurrency"]);
		const text = readFileSync(join(ROOT, ".github", "workflows", "runs.yml"), "utf8");
		expect(text.match(/^\s*group:/gm)?.length).toBe(3);
	});

	test("cuts a tree only between rounds of boots, never in the middle of one: after the latest a round's last box can end, and within 24 hours of it", () => {
		// A launch is refused when it is more than LATEST_START_MS late; the reaper, every few minutes, ends any box older than MAX_AGE_MS.
		const reaper = Number(/const REAP_SCHEDULE = "rate\((\d+) minutes\)";/.exec(readFileSync(join(ROOT, "infra", "runs", "stack.ts"), "utf8"))?.[1]);
		expect(reaper).toBe(5);
		const latestEnd = (last: number) => last + (LATEST_START_MS + MAX_AGE_MS) / 60_000 + reaper;
		const rounds = bootRounds();
		// Three rounds every six hours across the week's targets:
		//   Waves 1 and 4: :15 to :50 (to :55 at 00 and 12 UTC for c8gn.8xlarge) at 00, 06, 12, 18 UTC
		//   Wave 2: :30 to :45 (to :50 at 02 UTC for m6id.2xlarge) at 02, 08, 14, 20 UTC
		//   Wave 3: :30 at 04, 10, 16, 22 UTC (c8gn.16xlarge + peers)
		const expectedRounds = [0, 6, 12, 18].flatMap((base) => [
			{ first: base * 60 + 15, last: base * 60 + (base % 12 === 0 ? 55 : 50) },
			{ first: (base + 2) * 60 + 30, last: (base + 2) * 60 + (base === 0 ? 50 : 45) },
			{ first: (base + 4) * 60 + 30, last: (base + 4) * 60 + 30 },
		]);
		expect(rounds).toEqual(expectedRounds);
		const starts = scheduledMinutes();
		expect(starts).toEqual([5]);
		for (const start of starts) {
			for (const round of rounds) {
				// Never from a round's first boot to the latest its last box can end, across midnight too.
				const during = [start, start + 1_440].some((at) => at >= round.first && at <= latestEnd(round.last));
				expect({ start, round, during }).toEqual({ start, round, during: false });
			}
		}
		rounds.forEach((round) => {
			// The next daily cut after the round has ended by those limits, within 24 hours of it.
			const next = Math.min(...starts.map((start) => (start > latestEnd(round.last) % 1_440 ? start : start + 1_440)).map((start) => start - (latestEnd(round.last) % 1_440)));
			expect({ round, within: next > 0 && next <= 24 * 60 }).toEqual({ round, within: true });
		});
		// 10 minutes late, 70 to the reaper, 5 between its runs: the last round of a cycle has ended by 05:55, ten minutes before the cut.
		expect(latestEnd(4 * 60 + 30)).toBe(5 * 60 + 55);
		expect(latestEnd(2 * 60 + 50)).toBe(4 * 60 + 15);
		// Every individual boot across primary, AZ probe, and remote targets (including extended 100m reaper on 85m targets) also ends before every scheduled cut.
		const allTargets = [
			...SCHEDULE.targets.map((target) => ({ label: target.instance_type, boots_utc: target.boots_utc, maxAgeMinutes: targetMaxBoxAgeMinutes(target) })),
			...(SCHEDULE.az_targets ?? []).map((target) => ({ label: `${target.instance_type}@${target.zone}`, boots_utc: target.boots_utc, maxAgeMinutes: MAX_AGE_MS / 60_000 })),
			...(SCHEDULE.remote_targets ?? []).map((target) => ({ label: `${target.instance_type}@${target.zone}`, boots_utc: target.boots_utc, maxAgeMinutes: MAX_AGE_MS / 60_000 })),
		];
		for (const target of allTargets) {
			for (const time of target.boots_utc) {
				const boot = minuteOfDay(time);
				const end = boot + LATEST_START_MS / 60_000 + target.maxAgeMinutes + reaper;
				for (const start of starts) {
					const during = [start, start + 1_440].some((at) => at >= boot && at <= end);
					expect({ target: target.label, time, start, during }).toEqual({
						target: target.label,
						time,
						start,
						during: false,
					});
				}
			}
		}
	});

	test("the words claim no more than the schedule gives: no tree is said to hold whole rounds, and each place names when one can still hold part of a round", () => {
		const places = {
			"runs.yml": readFileSync(join(ROOT, ".github", "workflows", "runs.yml"), "utf8").split("\n  workflow_dispatch:")[0] as string,
			"docs/operations.md": readFileSync(join(ROOT, "docs", "operations.md"), "utf8").split("### The workflow")[1]?.split("It checks out this")[0] ?? "",
			"ADR-0035": readFileSync(join(ROOT, "docs", "adr", "0035-the-home-page-is-rebuilt-after-every-publish.md"), "utf8"),
		};
		for (const [place, raw] of Object.entries(places)) {
			const text = raw.replace(/\s*#\s*/g, " ").replace(/\s+/g, " ");
			expect({ place, claims: /holds? whole rounds/.test(text) }).toEqual({ place, claims: false });
			for (const said of ["started by hand", "more than ten minutes late", "does not confirm", "arrives late"]) expect({ place, said, found: text.includes(said) }).toEqual({ place, said, found: true });
		}
	});

	test("gives the workflow no permission, and each job its own: the first may read contents and Actions, ask for an OIDC token and write issues", () => {
		expect(workflow.permissions).toEqual({});
		expect(job.permissions).toEqual({ contents: "read", "id-token": "write", issues: "write", actions: "read" });
	});

	test("takes AWS credentials through OIDC from the role in RUNS_AWS_ROLE_ARN, and the bucket from RUNS_BUCKET", () => {
		const aws = steps.find((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@"));
		expect(aws?.with).toEqual({ "role-to-assume": "${{ vars.RUNS_AWS_ROLE_ARN }}", "aws-region": "us-east-2" });
		expect(job.env?.RUNS_BUCKET).toBe("${{ vars.RUNS_BUCKET }}");
		// Never a static key given to the action: OIDC only (the site job reads the keys the action gives as outputs).
		for (const each of Object.values(workflow.jobs)) {
			for (const step of each.steps) expect(Object.keys(step.with ?? {}).filter((input) => /^aws-(access-key-id|secret-access-key|session-token)$/.test(input))).toEqual([]);
		}
	});

	test("checks out the Runs repository with the deploy key", () => {
		const checkout = steps.find((step) => step.with?.repository === "smrdotgg/ledgermath-runs");
		expect(checkout?.uses?.startsWith("actions/checkout@")).toBe(true);
		expect(checkout?.with?.["ssh-key"]).toBe("${{ secrets.RUNS_REPO_DEPLOY_KEY }}");
		expect(checkout?.with?.path).toBe("ledgermath-runs");
	});

	test("copies, pushes, derives, builds the page, keeps it, then raises the alarm with its own token", () => {
		const order = [
			"bun scripts/copy-runs.ts --bucket",
			"git push origin HEAD:main",
			"bun scripts/derive.ts --runs ledgermath-runs --bucket",
			"bun scripts/build-page.ts page/derivations.json page/index.html",
			"bun scripts/alarm.ts --runs ledgermath-runs",
		];
		const positions = order.map((text) => runs.findIndex((run) => run.includes(text)));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		for (const script of ["copy-runs", "derive", "build-page", "alarm"]) expect(existsSync(join(ROOT, "scripts", `${script}.ts`))).toBe(true);

		const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
		expect(upload?.with?.path).toBe("page/");
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts"));
		expect(alarm?.env?.GITHUB_TOKEN).toBe("${{ github.token }}");
		expect(alarm?.if).toContain("steps.runs-repository.outcome == 'success'");
	});

	test("derives with both Methods into one page, and keeps dump blobs and reduced records between runs, never stdout blobs", () => {
		const derive = steps.find((step) => step.run?.includes("scripts/derive.ts")) as Step;
		const command = (derive.run as string).replace(/\s+/g, " ");
		expect(command).toContain("--out page/derivations.json");
		expect(command).toContain("--requests-out page/requests-derivations.json");
		// The Methods beside runs v1 and requests v1: ops v1, requests v2, probes v1, economics v1 and findings v1.
		expect(command).toContain("--ops-out page/ops-derivations.json");
		expect(command).toContain("--requests-v2-out page/requests-v2-derivations.json");
		expect(command).toContain("--probes-out page/probes-derivations.json");
		expect(command).toContain("--economics-out page/economics-derivations.json");
		expect(command).toContain("--findings-out page/findings-derivations.json");
		expect(command).not.toContain("--prices-dir");
		expect(command).toContain("--cache .cache/blobs");
		expect(command).toContain("--records .cache/records");
		const page = steps.find((step) => step.run?.includes("scripts/build-page.ts")) as Step;
		expect(page.run).toContain("--requests page/requests-derivations.json");
		const paths = (step: Step): string[] => (step.with?.path ?? "").trim().split("\n").map((line) => line.trim());
		const cache = steps.find((step) => step.uses?.startsWith("actions/cache/restore@")) as Step;
		expect(paths(cache)).toEqual([".cache/blobs", ".cache/records"]);
		// This attempt's key: a run attempted again saves its own work, not under a key an earlier attempt took.
		expect(cache.with?.key).toBe("derive-${{ github.run_id }}-${{ github.run_attempt }}");
		// Caches made before the records held stdout blobs: their prefix is never restored.
		expect(cache.with?.["restore-keys"]).toBe("derive-");
		expect(steps.indexOf(cache)).toBeLessThan(steps.indexOf(derive));
		// Saved right after the derive step however it ended, cut off included, so a rebuild stopped part way resumes (#77); under the key restored with.
		const save = steps.find((step) => step.uses?.startsWith("actions/cache/save@")) as Step;
		expect(steps.indexOf(save)).toBe(steps.indexOf(derive) + 1);
		expect(save.if).toBe("${{ always() && (steps.derive.outcome == 'success' || steps.derive.outcome == 'failure' || steps.derive.outcome == 'cancelled') }}");
		expect(paths(save)).toEqual(paths(cache));
		expect(save.with?.key).toBe(`\${{ steps.${cache.id}.outputs.cache-primary-key }}`);
		expect(cache.id).toBe("derive-cache");
		// One restore and one save, the same pinned action, and no other cache of the job.
		expect(steps.filter((step) => step.uses?.startsWith("actions/cache")).length).toBe(2);
		expect(save.uses?.split("@")[1]).toBe(cache.uses?.split("@")[1] as string);
		// The derive step's own limit stops it with 20 of the job's minutes left: always() runs the save after the step
		// is stopped, but no step runs once the job is out of time. The only step with a limit of its own.
		expect(derive["timeout-minutes"]).toBe(40);
		expect((job["timeout-minutes"] as number) - (derive["timeout-minutes"] as number)).toBeGreaterThanOrEqual(20);
		expect(steps.filter((step) => step["timeout-minutes"] !== undefined)).toEqual([derive]);
		// A failed Method still leaves the other's Derivations, the page and the artifact; the run ends failed all the same.
		const ran = "${{ !cancelled() && (steps.derive.outcome == 'success' || steps.derive.outcome == 'failure') }}";
		expect(derive.id).toBe("derive");
		expect(derive.if).toBeUndefined();
		expect(page.if).toBe(ran);
		const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")) as Step;
		expect(upload.if).toBe(ran);
		expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(page));
		expect(JSON.stringify(workflow)).not.toContain("continue-on-error");
		// The alarm still runs whatever the Methods and the page did.
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		expect(alarm.if).toBe("${{ !cancelled() && steps.runs-repository.outcome == 'success' }}");
		expect(steps.indexOf(alarm)).toBeGreaterThan(steps.indexOf(page));
	});

	test("builds the data API's files after the page when both Methods succeeded, checks them against the tree the latest earlier run that checked its own kept, and keeps only a checked tree, as the artifact api, for a week", () => {
		const text = readFileSync(join(ROOT, ".github", "workflows", "runs.yml"), "utf8");
		const derive = steps.find((step) => step.id === "derive") as Step;
		const pageUpload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "page") as Step;
		const build = steps.find((step) => step.run?.includes("scripts/build-api.ts")) as Step;
		const previous = steps.find((step) => step.run?.includes("scripts/previous-api.ts")) as Step;
		const check = steps.find((step) => step.run?.includes("scripts/check-api.ts")) as Step;
		const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "api") as Step;
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		for (const script of ["build-api", "previous-api", "check-api"]) expect(existsSync(join(ROOT, "scripts", `${script}.ts`))).toBe(true);
		const order = [derive, pageUpload, build, previous, check, upload, alarm].map((step) => steps.indexOf(step));
		expect(order.every((position) => position >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);

		const command = (step: Step): string => (step.run as string).replace(/\s+/g, " ").trim();
		expect(command(build)).toBe(
			"bun scripts/build-api.ts --derivations page/derivations.json --requests-derivations page/requests-derivations.json --runs ledgermath-runs --out api " +
				"--ops page/ops-derivations.json --requests-v2 page/requests-v2-derivations.json --probes page/probes-derivations.json --economics page/economics-derivations.json --findings page/findings-derivations.json --findings-v2 page/findings-v2-derivations.json --records .cache/records",
		);
		// The previous tree: the artifact api of the latest earlier run on main that kept one, with this run's token; said to be comparable or not as the step's output.
		expect(command(previous)).toBe('bun scripts/previous-api.ts --repository "$GITHUB_REPOSITORY" --workflow runs.yml --branch main --run-id "$GITHUB_RUN_ID" --tree api --out api-previous');
		expect(previous.id).toBe("api-previous");
		expect(previous.if).toBe("${{ !cancelled() && steps.api.outcome == 'success' }}");
		expect(previous.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
		// The check compares with it. It is told a new baseline is declared only by a human, through the workflow_dispatch input new_baseline: no step's output, nothing automatic.
		expect(command(check)).toBe(
			"bun scripts/check-api.ts --tree api --derivations page/derivations.json --requests-derivations page/requests-derivations.json --runs ledgermath-runs " +
				"--ops page/ops-derivations.json --requests-v2 page/requests-v2-derivations.json --probes page/probes-derivations.json --economics page/economics-derivations.json --findings page/findings-derivations.json --findings-v2 page/findings-v2-derivations.json --records .cache/records " +
				"--previous api-previous ${{ inputs.new_baseline == true && '--allow-no-previous' || '' }}",
		);
		expect(workflow.on.workflow_dispatch?.inputs?.new_baseline).toMatchObject({ type: "boolean", default: false });
		expect(workflow.on.workflow_dispatch?.inputs?.new_baseline?.description).toContain("new baseline");
		// The only command the flag is written in, and no step decides it.
		expect(runs.join("\n").split("--allow-no-previous").length).toBe(2);
		expect(text).not.toContain("outputs.comparable");
		// No step of the first job writes an output (the site job's own decision, whether to deploy, is its only one).
		expect(JSON.stringify(job)).not.toMatch(/GITHUB_OUTPUT/);
		expect(JSON.stringify(publish)).not.toMatch(/GITHUB_OUTPUT/);
		expect(build.id).toBe("api");
		expect(build.if).toBe("${{ !cancelled() && steps.derive.outcome == 'success' }}");
		expect(check.id).toBe("api-check");
		expect(check.if).toBe("${{ !cancelled() && steps.api.outcome == 'success' && steps.api-previous.outcome == 'success' }}");
		expect(upload.if).toBe("${{ !cancelled() && steps.api-check.outcome == 'success' }}");
		// Only the latest is needed, by the next run's check; the tree grows by about 1.8 GB a year.
		expect(upload.with).toEqual({ name: "api", path: "api/", "if-no-files-found": "error", "retention-days": 7 as unknown as string });
		// The same pinned action as the page's artifact.
		expect(upload.uses).toBe(pageUpload.uses as string);
		// No copy with the AWS CLI and no deploy of the stack anywhere in the workflow; the site's upload only in the site job.
		expect(text).not.toMatch(/aws s3 (cp|sync)|s3:\/\/|sst deploy/i);
		expect(JSON.stringify({ runs: job, publish })).not.toMatch(/vercel|upload-aws|SITE_AWS_ROLE_ARN|SITE_BUCKET|SITE_DISTRIBUTION_ID/i);
	});

	test("the first job does not publish: no step of it uploads or checks a bucket of the tree, only the alarm names the API bucket, to read it, and only the feedback digest follows the alarm, within its own 60 minutes", () => {
		const publishing = /upload-api|check-api-bucket|download-artifact|group: api-bucket/;
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		for (const step of steps) {
			const named = step === alarm ? publishing.test(JSON.stringify(step)) : /API_BUCKET|api-bucket/.test(JSON.stringify(step)) || publishing.test(JSON.stringify(step));
			expect({ step: step.name ?? step.uses ?? step.run, publishing: named }).toEqual({ step: step.name ?? step.uses ?? step.run, publishing: false });
		}
		// The alarm is given the bucket's name and nothing else of publishing; reading it never fails the step (tests/api-freshness.test.ts).
		expect(alarm.env?.API_BUCKET).toBe("${{ vars.API_BUCKET }}");
		expect(JSON.stringify(job.env)).not.toMatch(/API_BUCKET|api-bucket/);
		expect(JSON.stringify(job.env)).not.toMatch(publishing);
		expect(job.needs).toBeUndefined();
		// Room to reduce every stream again after the records' keys change; a job cut off still saves what its derive step made.
		expect(job["timeout-minutes"]).toBe(60);
		expect(steps.at(-2)?.run).toContain("bun scripts/alarm.ts");
		expect(steps.at(-1)?.run?.trim()).toBe("bun scripts/feedback-digest.ts");
		// Its caches are saved by its own derive step having run, whatever any other job does.
		expect(steps.some((step) => step.uses?.startsWith("actions/cache/save@"))).toBe(true);
	});

	test("the publish job runs after the first, only when it succeeded and API_BUCKET is set, with its own 15 minutes, its own minimal permissions, and one at a time against the bucket", () => {
		expect(publish.needs).toBe("runs");
		expect(publish.if).toBe("${{ needs.runs.result == 'success' && vars.API_BUCKET != '' }}");
		expect(publish["timeout-minutes"]).toBe(15);
		expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
		expect(publish.concurrency).toEqual({ group: "api-bucket", "cancel-in-progress": false });
		expect(publish.env).toEqual({ API_BUCKET: "${{ vars.API_BUCKET }}" });
	});

	test("the publish job takes this run's checked artifact api, asks the public edge whether it serves every kind of file in it, checks the bucket, uploads with the run's id, and checks what the bucket holds, each step only after the one before succeeded", () => {
		const command = (step: Step): string => (step.run as string).replace(/\s+/g, " ").trim();
		const p = publish.steps;
		expect(p.map((step) => step.uses?.split("@")[0] ?? command(step))).toEqual([
			"actions/checkout",
			"oven-sh/setup-bun",
			"bun install --frozen-lockfile",
			"actions/download-artifact",
			"bun scripts/check-api-edge.ts --tree api",
			"aws-actions/configure-aws-credentials",
			'bun scripts/upload-api.ts --tree api --bucket "$API_BUCKET" --run "$GITHUB_RUN_ID" --preflight',
			'bun scripts/upload-api.ts --tree api --bucket "$API_BUCKET" --run "$GITHUB_RUN_ID"',
			'bun scripts/check-api-bucket.ts --tree api --bucket "$API_BUCKET" --run "$GITHUB_RUN_ID"',
		]);
		expect(p[3]?.with).toEqual({ name: "api", path: "api" });
		expect(p[5]?.with).toEqual({ "role-to-assume": "${{ vars.RUNS_AWS_ROLE_ARN }}", "aws-region": "us-east-2" });
		// The edge is asked before any credentials exist in the job, and with no environment of its own: it needs none.
		expect(p[4]?.env).toBeUndefined();
		// No step runs after a failure (no if of its own), and nothing hides one.
		for (const step of p) expect(step.if).toBeUndefined();
		expect(JSON.stringify(publish)).not.toContain("continue-on-error");
		for (const script of ["check-api-edge", "upload-api", "check-api-bucket"]) expect(existsSync(join(ROOT, "scripts", `${script}.ts`))).toBe(true);
	});

	test("the next run's baseline is the artifact api, which the first job keeps only when its check passed, never how the run ended nor whether it has, so the publish job cannot change it", () => {
		const keep = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "api") as Step;
		expect(keep.if).toBe("${{ !cancelled() && steps.api-check.outcome == 'success' }}");
		const source = readFileSync(join(ROOT, "scripts", "previous-api.ts"), "utf8");
		// Runs of every status are searched: the run before may still be publishing when this run's first job starts.
		expect(source).not.toContain("status=");
		expect(source).not.toMatch(/conclusion === "success"/);
		// tests/previous-api.test.ts: a run whose publish job failed, or is still going, is a baseline; one whose check failed is not.
	});

	test("tells the alarm whether this pass's copy and push succeeded", () => {
		expect(steps.find((step) => step.run?.includes("scripts/copy-runs.ts"))?.id).toBe("copy");
		expect(steps.find((step) => step.run?.includes("git push"))?.id).toBe("push");
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts"));
		expect(alarm?.run).toContain('--copy "$COPY"');
		expect(alarm?.env?.COPY).toBe("${{ steps.copy.outcome == 'success' && steps.push.outcome == 'success' && 'succeeded' || 'failed' }}");
	});

	test("tells the alarm when main last changed schedule.json, from the whole history", () => {
		const checkout = steps[0];
		expect(checkout?.uses?.startsWith("actions/checkout@")).toBe(true);
		expect(checkout?.with?.["fetch-depth"]).toBe(0 as unknown as string);
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts"));
		expect(alarm?.run).toContain('changed="$(git log -1 --first-parent --format=%cI -- schedule.json)"');
		expect(alarm?.run).toContain('--schedule-changed-at "$changed"');
	});

	test("tells the alarm the API bucket, as API_BUCKET names it, empty when it is unset", () => {
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		expect(alarm.env?.API_BUCKET).toBe("${{ vars.API_BUCKET }}");
		expect(alarm.run).toContain('--api-bucket "$API_BUCKET"');
		// The same variable, by the same name, as the publish job's.
		expect(publish.env?.API_BUCKET).toBe(alarm.env?.API_BUCKET as string);
		// And no endpoint of its own: the tests' stand-in only.
		expect(alarm.run).not.toContain("--api-endpoint");
	});

	test("the first job has its exact steps in order, with the alarm condition unchanged and the feedback digest step last", () => {
		const key = (step: Step): string => step.name ?? step.uses?.split("@")[0] ?? (step.run ?? "").trim();
		expect(steps.map(key)).toEqual([
			"actions/checkout",
			"oven-sh/setup-bun",
			"bun install --frozen-lockfile",
			"AWS credentials for the bucket, through OIDC",
			"Check out the Runs repository",
			"Copy new Run files and boot summaries from the bucket",
			"Commit and push them to the Runs repository",
			"Keep the dump blobs and the streams' reduced records",
			"Derive every Series with each Method (runs v1, requests v1, ops v1, requests v2, probes v1, economics v1, findings v1, findings v2)",
			"Save the dump blobs and the streams' reduced records, however the derive step ended",
			"Build the page",
			"Keep the page and the Derivations",
			"Build the data API's files",
			"Fetch the data API's files the last run that checked its tree kept",
			"Check the data API's files",
			"Keep the data API's files",
			"Check for watched Series with no Run, and price files, for 14 days",
			FEEDBACK_DIGEST_STEP,
		]);
		expect(steps[0]?.id).toBe("checkout");
		expect(steps[1]?.id).toBe("setup-bun");
		const alarm = steps.at(-2) as Step;
		expect(alarm.if).toBe("${{ !cancelled() && steps.runs-repository.outcome == 'success' }}");
		// main's environment for the step, and four more: the bucket's name, the drill, and the two Telegram secrets (ADR-0033).
		expect(Object.keys(alarm.env ?? {})).toEqual(["GITHUB_TOKEN", "COPY", "API_BUCKET", "ALARM_DRILL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);
		const digest = steps.at(-1) as Step;
		expect(digest.name).toBe(FEEDBACK_DIGEST_STEP);
		expect(digest.if).toBe("${{ !cancelled() && steps.checkout.outcome == 'success' && steps.setup-bun.outcome == 'success' }}");
		expect(digest.env).toEqual({
			FEEDBACK_ADMIN_SECRET: "${{ secrets.FEEDBACK_ADMIN_SECRET }}",
			TELEGRAM_BOT_TOKEN: "${{ secrets.TELEGRAM_BOT_TOKEN }}",
			TELEGRAM_CHAT_ID: "${{ secrets.TELEGRAM_CHAT_ID }}",
		});
		expect(digest.run?.trim()).toBe("bun scripts/feedback-digest.ts");
		expect(existsSync(join(ROOT, "scripts", "feedback-digest.ts"))).toBe(true);
	});

	test("the schedule's runs are 24 hours apart, which the alarm's 50 hours assume: two gaps, and two hours for a late start", () => {
		const minutes = scheduledMinutes();
		const gaps = minutes.map((minute, index) => (index === 0 ? minute + 1_440 - (minutes.at(-1) as number) : minute - (minutes[index - 1] as number)));
		expect(Math.max(...gaps) * 60_000).toBe(24 * 3_600_000);
		expect(MAX_PUBLISH_AGE_MS).toBe(2 * Math.max(...gaps) * 60_000 + 2 * 3_600_000);
	});

	test("the input alarm_drill: only on a run started by hand, off by default, reaching only the alarm step, never the publish job", () => {
		const text = readFileSync(join(ROOT, ".github", "workflows", "runs.yml"), "utf8");
		// Present only on dispatch: a scheduled run has no inputs.
		expect(workflow.on.workflow_dispatch?.inputs?.alarm_drill).toMatchObject({ type: "boolean", default: false });
		expect(workflow.on.workflow_dispatch?.inputs?.alarm_drill?.description).toContain("publishing is untouched");
		expect(Object.keys(workflow.on)).toEqual(["schedule", "workflow_dispatch"]);
		// Read in one place, the alarm step's environment, as yes only when true.
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		expect(alarm.env?.ALARM_DRILL).toBe("${{ inputs.alarm_drill == true && 'yes' || 'no' }}");
		expect(alarm.run).toContain('--drill "$ALARM_DRILL"');
		expect(text.match(/inputs\.alarm_drill/g)?.length).toBe(1);
		for (const step of steps) if (step !== alarm) expect(JSON.stringify(step)).not.toMatch(/alarm_drill|ALARM_DRILL|--drill/);
		expect(JSON.stringify(job.env ?? {})).not.toMatch(/alarm_drill|ALARM_DRILL/);
		// The publish job never sees it, and publishes to API_BUCKET as on any run.
		expect(JSON.stringify(publish)).not.toMatch(/alarm_drill|ALARM_DRILL|drill/i);
		expect(publish.env).toEqual({ API_BUCKET: "${{ vars.API_BUCKET }}" });
	});

	test("the Telegram secrets reach only the allow-listed notification steps, from their own environments: in no other step, job or workflow, and never in a workflow a pull request starts", () => {
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts")) as Step;
		const digest = steps.find((step) => step.name === FEEDBACK_DIGEST_STEP) as Step;
		for (const step of [alarm, digest]) {
			expect(Object.fromEntries(Object.entries(step.env ?? {}).filter(([name]) => /TELEGRAM/i.test(name)))).toEqual({
				TELEGRAM_BOT_TOKEN: "${{ secrets.TELEGRAM_BOT_TOKEN }}",
				TELEGRAM_CHAT_ID: "${{ secrets.TELEGRAM_CHAT_ID }}",
			});
		}
		const files = githubFiles();
		expect(files.map((file) => file.name)).toContain(RUNS_WORKFLOW);
		expect(files.filter((file) => /\.ya?ml$/.test(file.name)).length).toBeGreaterThanOrEqual(4);
		expect(telegramSecretProblems(files)).toEqual([]);
		// The workflow runs on its schedule and by hand, never for a pull request, whose code could read the step's environment.
		expect(Object.keys(workflow.on)).toEqual(["schedule", "workflow_dispatch"]);
	});

	test("the check of the Telegram secrets rejects every way of letting them out: by reference, by handing over every secret however the value is spelled, by trigger", () => {
		const files = githubFiles();
		const runsText = (files.find((file) => file.name === RUNS_WORKFLOW) as { text: string }).text;
		/** The repository's files, with runs.yml changed by `change`, and one more workflow, `extra`, when given. */
		const variant = (change: (text: string) => string, extra?: string) => [
			...files.map((file) => (file.name === RUNS_WORKFLOW ? { ...file, text: change(file.text) } : file)),
			...(extra === undefined ? [] : [{ name: ".github/workflows/extra.yml", text: extra }]),
		];
		const same = (text: string): string => text;
		/** Another workflow calling a reusable one, handing it `secrets` as written. */
		const caller = (secrets: string) => `name: extra\non: workflow_dispatch\njobs:\n  call:\n    uses: ./.github/workflows/reusable.yml\n    secrets: ${secrets}\n`;
		const replaced = (from: string, to: string) => (text: string) => {
			if (!text.includes(from)) throw new Error(`runs.yml no longer holds ${JSON.stringify(from)}: the fixture needs updating`);
			return text.replace(from, to);
		};
		const fixtures: Array<[string, Array<{ name: string; text: string }>]> = [
			["secrets: inherit", variant(same, caller("inherit"))],
			['secrets: "inherit"', variant(same, caller('"inherit"'))],
			["secrets: 'inherit'", variant(same, caller("'inherit'"))],
			["secrets: inherit in runs.yml's own jobs", variant(replaced("  publish:\n", "  handed:\n    uses: ./.github/workflows/reusable.yml\n    secrets: 'inherit'\n  publish:\n"))],
			["a secret passed by name to a reusable workflow", variant(same, caller("\n      token: ${{ secrets.TELEGRAM_BOT_TOKEN }}"))],
			["toJSON(secrets)", variant(same, "name: extra\non: workflow_dispatch\njobs:\n  dump:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n        env:\n          ALL: ${{ toJSON(secrets) }}\n")],
			["a reference in another workflow", variant(same, "name: extra\non: pull_request\njobs:\n  leak:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n        env:\n          T: ${{ secrets['TELEGRAM_BOT_TOKEN'] }}\n")],
			["a reference in runs.yml's job environment", variant(replaced("      RUNS_BUCKET: ${{ vars.RUNS_BUCKET }}\n", "      RUNS_BUCKET: ${{ vars.RUNS_BUCKET }}\n      TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}\n"))],
			["runs.yml started by a pull request", variant(replaced("on:\n  schedule:\n", "on:\n  pull_request:\n  schedule:\n"))],
			["runs.yml started by pull_request_target", variant(replaced("on:\n  schedule:\n", "on:\n  pull_request_target:\n  schedule:\n"))],
			["the alarm pointed at a stand-in for Telegram", variant(replaced('--drill "$ALARM_DRILL"', '--drill "$ALARM_DRILL" --telegram-endpoint http://127.0.0.1:1'))],
			["the alarm given a shorter Telegram deadline", variant(replaced('--drill "$ALARM_DRILL"', '--drill "$ALARM_DRILL" --telegram-budget-ms 100'))],
			["the feedback digest pointed at a stand-in for Telegram", variant(replaced("run: bun scripts/feedback-digest.ts", "run: bun scripts/feedback-digest.ts --telegram-endpoint http://127.0.0.1:1"))],
			["the feedback digest step renamed outside the allow-list", variant(replaced(`name: ${FEEDBACK_DIGEST_STEP}`, "name: Some other step"))],
		];
		for (const [label, fixture] of fixtures) expect({ label, rejected: telegramSecretProblems(fixture).length > 0 }).toEqual({ label, rejected: true });
		// And the repository's own files, unchanged, pass.
		expect(telegramSecretProblems(variant(same))).toEqual([]);
		expect(runsText).toContain("secrets.TELEGRAM_BOT_TOKEN");
	});

	test("FEEDBACK_ADMIN_SECRET reaches only the feedback digest step's environment: in no other step, job or workflow, and never in a workflow a pull request starts", () => {
		const files = githubFiles();
		expect(feedbackSecretProblems(files)).toEqual([]);
		const variant = (change: (text: string) => string, extra?: string) => [
			...files.map((file) => (file.name === RUNS_WORKFLOW ? { ...file, text: change(file.text) } : file)),
			...(extra === undefined ? [] : [{ name: ".github/workflows/extra.yml", text: extra }]),
		];
		const same = (text: string): string => text;
		const caller = (secrets: string) => `name: extra\non: workflow_dispatch\njobs:\n  call:\n    uses: ./.github/workflows/reusable.yml\n    secrets: ${secrets}\n`;
		const replaced = (from: string, to: string) => (text: string) => {
			if (!text.includes(from)) throw new Error(`runs.yml no longer holds ${JSON.stringify(from)}: the fixture needs updating`);
			return text.replace(from, to);
		};
		const fixtures: Array<[string, Array<{ name: string; text: string }>]> = [
			["secrets: inherit", variant(same, caller("inherit"))],
			['secrets: "inherit"', variant(same, caller('"inherit"'))],
			["secrets: 'inherit'", variant(same, caller("'inherit'"))],
			["a secret passed by name to a reusable workflow", variant(same, caller("\n      secret: ${{ secrets.FEEDBACK_ADMIN_SECRET }}"))],
			["toJSON(secrets)", variant(same, "name: extra\non: workflow_dispatch\njobs:\n  dump:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n        env:\n          ALL: ${{ toJSON(secrets) }}\n")],
			["a reference in another workflow", variant(same, "name: extra\non: pull_request\njobs:\n  leak:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n        env:\n          S: ${{ secrets['FEEDBACK_ADMIN_SECRET'] }}\n")],
			["a reference in runs.yml's job environment", variant(replaced("      RUNS_BUCKET: ${{ vars.RUNS_BUCKET }}\n", "      RUNS_BUCKET: ${{ vars.RUNS_BUCKET }}\n      FEEDBACK_ADMIN_SECRET: ${{ secrets.FEEDBACK_ADMIN_SECRET }}\n"))],
			["a reference in the alarm step", variant(replaced("          ALARM_DRILL: ${{ inputs.alarm_drill == true && 'yes' || 'no' }}\n", "          ALARM_DRILL: ${{ inputs.alarm_drill == true && 'yes' || 'no' }}\n          FEEDBACK_ADMIN_SECRET: ${{ secrets.FEEDBACK_ADMIN_SECRET }}\n"))],
			["an extra secret in the digest step's env", variant(replaced("          FEEDBACK_ADMIN_SECRET: ${{ secrets.FEEDBACK_ADMIN_SECRET }}\n", "          FEEDBACK_ADMIN_SECRET: ${{ secrets.FEEDBACK_ADMIN_SECRET }}\n          EXTRA: ${{ secrets.RUNS_REPO_DEPLOY_KEY }}\n"))],
			["runs.yml started by a pull request", variant(replaced("on:\n  schedule:\n", "on:\n  pull_request:\n  schedule:\n"))],
			["runs.yml started by pull_request_target", variant(replaced("on:\n  schedule:\n", "on:\n  pull_request_target:\n  schedule:\n"))],
			["--feedback-url passed in workflow", variant(replaced("run: bun scripts/feedback-digest.ts", "run: bun scripts/feedback-digest.ts --feedback-url http://127.0.0.1:1"))],
			["--budget-ms passed in workflow", variant(replaced("run: bun scripts/feedback-digest.ts", "run: bun scripts/feedback-digest.ts --budget-ms 100"))],
			["the digest step renamed", variant(replaced(`name: ${FEEDBACK_DIGEST_STEP}`, "name: Something else"))],
		];
		for (const [label, fixture] of fixtures) expect({ label, rejected: feedbackSecretProblems(fixture).length > 0 }).toEqual({ label, rejected: true });
		expect(feedbackSecretProblems(variant(same))).toEqual([]);
	});

	test("tells the alarm when the prices workflow first existed on main, from the whole history", () => {
		const alarm = steps.find((step) => step.run?.includes("scripts/alarm.ts"));
		expect(alarm?.run).toContain('prices_since="$(git log --first-parent --reverse --format=%cI -- .github/workflows/prices.yml | sed -n 1p)"');
		expect(alarm?.run).toContain('--prices-since "$prices_since"');
		expect(existsSync(join(ROOT, ".github", "workflows", "prices.yml"))).toBe(true);
	});
});

describe("the site job: the home page rebuilt and deployed after every publish (ADR-0035)", () => {
	const s = site.steps;
	/** An action by its name, a command by its first line. */
	const key = (step: Step): string => step.uses?.split("@")[0] ?? (step.run ?? "").trim().split("\n")[0]!;

	/** The production deploy's own steps, in order, as the rule names them: checkout, credentials, read, build, check, the site's credentials, upload, live check. */
	const READ = 'bun scripts/read-api-tree.ts --bucket "$API_BUCKET" --region us-east-2 --out "$RUNNER_TEMP/tree"';
	/** The read step's environment: the bucket, and the role's keys from the credentials step's outputs. */
	const READ_ENV = {
		API_BUCKET: "${{ vars.API_BUCKET }}",
		AWS_ACCESS_KEY_ID: "${{ steps.credentials.outputs.aws-access-key-id }}",
		AWS_SECRET_ACCESS_KEY: "${{ steps.credentials.outputs.aws-secret-access-key }}",
		AWS_SESSION_TOKEN: "${{ steps.credentials.outputs.aws-session-token }}",
	};
	const publishCredentials = () => publish.steps.find((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@"))?.with as Record<string, string>;
	/** The credentials step of a production job: the publish job's role and Region, giving the keys as outputs, not to the environment. */
	const CREDENTIALS_WITH = () => ({ ...publishCredentials(), "output-env-credentials": false as unknown as string, "output-credentials": true as unknown as string });
	/** The upload of a production job: the build it made, to the website's bucket, invalidating ledgermath.com's distribution. */
	const UPLOAD_PRODUCTION = 'bun site/deploy/upload-aws.ts --dir site/dist/client --bucket "$SITE_BUCKET" --distribution "$SITE_DISTRIBUTION_ID" --region us-east-2';
	/** The upload step's environment: the bucket, the distribution, and the site role's keys from its credentials step's outputs. */
	const UPLOAD_ENV = {
		SITE_BUCKET: "${{ vars.SITE_BUCKET }}",
		SITE_DISTRIBUTION_ID: "${{ vars.SITE_DISTRIBUTION_ID }}",
		AWS_ACCESS_KEY_ID: "${{ steps.site-credentials.outputs.aws-access-key-id }}",
		AWS_SECRET_ACCESS_KEY: "${{ steps.site-credentials.outputs.aws-secret-access-key }}",
		AWS_SESSION_TOKEN: "${{ steps.site-credentials.outputs.aws-session-token }}",
	};
	/** The site role's credentials step: through OIDC, in the same Region, its keys as outputs alone. */
	const SITE_CREDENTIALS_WITH = { "role-to-assume": "${{ vars.SITE_AWS_ROLE_ARN }}", "aws-region": "us-east-2", "output-env-credentials": false as unknown as string, "output-credentials": true as unknown as string };
	const LIVE = "bun scripts/check-live.ts --aws https://ledgermath.com/";
	const ruleOrder = (steps: Step[]) =>
		[
			steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")),
			steps.findIndex((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@") && step.with?.["role-to-assume"] === "${{ vars.RUNS_AWS_ROLE_ARN }}"),
			steps.findIndex((step) => step.run === READ),
			steps.findIndex((step) => step.run?.startsWith("bun run build --tree")),
			steps.findIndex((step) => step.run === "bun run check"),
			steps.findIndex((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@") && step.with?.["role-to-assume"] === "${{ vars.SITE_AWS_ROLE_ARN }}"),
			steps.findIndex((step) => step.run === UPLOAD_PRODUCTION),
			steps.findIndex((step) => step.run === LIVE),
		] as const;

	test("runs after the publish job, only when it succeeded and only on main, with its own 15 minutes, reading contents and asking for an OIDC token, nothing more", () => {
		expect(site.needs).toBe("publish");
		// Never when the publish job failed, was skipped or was cancelled. A scheduled run's ref is main.
		expect(site.if).toBe("${{ needs.publish.result == 'success' && github.ref == 'refs/heads/main' }}");
		expect(site["timeout-minutes"]).toBe(15);
		expect(site.permissions).toEqual({ contents: "read", "id-token": "write" });
		expect(site.env).toBeUndefined();
		expect(site.outputs).toBeUndefined();
		// The first job and the publish job are as they were: the site job adds no need to them.
		expect(job.needs).toBeUndefined();
		expect(publish.needs).toBe("runs");
	});

	test("inside the group, checks out main as it is now, takes the publish job's role, reads the tree from the API bucket, builds and checks the site from those bytes, takes the site's role, uploads, and checks the live site, in that order, every step after the one before succeeded", () => {
		expect(s.map(key)).toEqual([
			"actions/checkout",
			"oven-sh/setup-bun",
			"bun install --frozen-lockfile",
			"aws-actions/configure-aws-credentials",
			READ,
			"bun install --frozen-lockfile",
			'bun run build --tree "$RUNNER_TEMP/tree"',
			"bun run check",
			"cmp public/third-party-notices.txt dist/client/third-party-notices.txt",
			"aws-actions/configure-aws-credentials",
			UPLOAD_PRODUCTION,
			"newest=$(jq -r '.newest_run_started_at' \"$RUNNER_TEMP/tree/v1/index.json\")",
			LIVE,
			'failed="the checkout of main, or setting up Bun"',
			"if [ -f scripts/notify-telegram.ts ] && command -v bun >/dev/null 2>&1; then bun scripts/notify-telegram.ts; fi",
		]);
		const order = ruleOrder(s);
		expect(order.every((at) => at >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual([...order]);
		// main as it is now, never this run's commit, which main may have left; no credential kept in the clone.
		expect(s[0]?.with).toEqual({ ref: "refs/heads/main", "persist-credentials": false as unknown as string });
		// The publish job's role and region, the keys as outputs; the bucket the variable names and the keys, in the read step alone.
		expect(s[3]?.with).toEqual(CREDENTIALS_WITH());
		expect(s[3]?.id).toBe("credentials");
		expect(s[4]?.env).toEqual(READ_ENV);
		expect(s.filter((step) => JSON.stringify(step).includes("API_BUCKET")).length).toBe(1);
		expect(s[7]?.env).toEqual({ LEDGERMATH_TREE: "${{ runner.temp }}/tree" });
		// The site's role, after the build and its checks; its keys, the bucket and the distribution in the upload step alone, run from the checkout's root.
		expect(s[9]?.with).toEqual(SITE_CREDENTIALS_WITH);
		expect(s[9]?.id).toBe("site-credentials");
		expect(s[10]?.env).toEqual(UPLOAD_ENV);
		expect(s[10]?.id).toBe("deploy");
		expect(s[10]?.["working-directory"]).toBeUndefined();
		for (const step of [s[5], s[6], s[7], s[8], s[12]]) expect(step?.["working-directory"]).toBe("site");
		// Bun's package cache in the job's temporary directory, as everywhere on the runner that persists.
		for (const step of [s[2], s[5]]) expect(step?.env).toEqual({ BUN_INSTALL_CACHE_DIR: "${{ runner.temp }}/bun-cache" });
		// Nothing skips and nothing hides a failure: every step runs only after the one before succeeded, but the failure notice and its Telegram ping.
		for (const step of s.slice(0, -2)) expect({ step: step.name ?? key(step), if: step.if }).toEqual({ step: step.name ?? key(step), if: undefined });
		expect(JSON.stringify(site)).not.toContain("continue-on-error");
		// Never the edge, never an artifact.
		expect(JSON.stringify(site)).not.toMatch(/fetch-tree|api\.ledgermath\.com\/v1|artifact/);
		for (const script of ["scripts/read-api-tree.ts", "site/deploy/upload-aws.ts", "site/scripts/build.ts", "site/scripts/check-live.ts"]) expect(existsSync(join(ROOT, script))).toBe(true);
		// Vercel's deploy is gone, and nothing installs a deploy CLI.
		for (const gone of ["site/deploy/deploy.sh", "site/deploy/vercel-config.ts", "site/deploy/package.json", "site/deploy/bun.lock"]) expect({ gone, exists: existsSync(join(ROOT, gone)) }).toEqual({ gone, exists: false });
		expect(JSON.stringify(site)).not.toContain("site/deploy\"");
	});

	test("site.yml's production deploy follows the same rule inside the same group, after its freshness check; its build job takes no AWS credentials, and neither it nor the previews read the API bucket", () => {
		const build = siteWorkflow.jobs.build as Job;
		const deploy = siteWorkflow.jobs["deploy-production"] as Job;
		const preview = siteWorkflow.jobs["deploy-preview"] as Job;
		expect(deploy.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
		expect(deploy.permissions).toEqual({ contents: "read", "id-token": "write" });
		const fresh = deploy.steps.findIndex((step) => step.id === "fresh");
		const order = ruleOrder(deploy.steps);
		expect(order.every((at) => at >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual([...order]);
		// The freshness check comes before the role is taken; every step after it runs only when it said to deploy.
		expect(fresh).toBeGreaterThan(order[0]);
		expect(fresh).toBeLessThan(order[1]);
		for (const step of deploy.steps.slice(fresh + 1)) expect({ step: step.name, if: step.if }).toEqual({ step: step.name, if: "steps.fresh.outputs.deploy == 'true'" });
		expect(deploy.steps[order[1]]?.with).toEqual(CREDENTIALS_WITH());
		expect(deploy.steps[order[1]]?.id).toBe("credentials");
		expect(deploy.steps[order[2]]?.env).toEqual(READ_ENV);
		expect(deploy.steps[order[5]]?.with).toEqual(SITE_CREDENTIALS_WITH);
		expect(deploy.steps[order[5]]?.id).toBe("site-credentials");
		expect(deploy.steps[order[6]]?.env).toEqual(UPLOAD_ENV);
		// It deploys what it built in its turn, not the build job's artifact.
		expect(JSON.stringify(deploy)).not.toMatch(/download-artifact|fetch-tree/);
		// The build job asks for no OIDC token and names no role and no bucket. A preview asks for one, for the previews' role alone (siteDeployProblems), and never names the runs workflow's role or the API bucket.
		expect(build.permissions === undefined || build.permissions["id-token"] === undefined).toBe(true);
		expect(JSON.stringify(build)).not.toMatch(/AWS_ROLE_ARN|BUCKET|DISTRIBUTION_ID|configure-aws-credentials|read-api-tree|upload-aws/);
		expect(JSON.stringify(preview)).not.toMatch(/RUNS_AWS_ROLE_ARN|API_BUCKET|read-api-tree/);
		expect(siteWorkflow.permissions).toEqual({ contents: "read" });
		expect(build.steps.find((step) => step.run?.includes("fetch-tree.ts"))?.if).toBeUndefined();
	});

	test("in each production job each role's keys reach one step and no other: the API bucket's the read, the site's the upload; the actions do not export them, the build and the checks never hold them, and each step gets the Region its keys were taken for", () => {
		const keys = /AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|aws-(access-key-id|secret-access-key|session-token)/;
		for (const [name, each] of [
			["runs.yml site", site],
			["site.yml deploy-production", siteWorkflow.jobs["deploy-production"] as Job],
		] as const) {
			const credentials = each.steps.filter((step) => step.uses?.startsWith("aws-actions/configure-aws-credentials@"));
			expect({ name, roles: credentials.map((step) => step.with?.["role-to-assume"]) }).toEqual({ name, roles: ["${{ vars.RUNS_AWS_ROLE_ARN }}", "${{ vars.SITE_AWS_ROLE_ARN }}"] });
			// The keys appear in exactly two steps besides the actions: the read and the upload, each in its environment, each from its own action's outputs.
			const holding = each.steps.filter((step) => !credentials.includes(step) && keys.test(JSON.stringify(step)));
			expect({ name, holding: holding.map((step) => step.run) }).toEqual({ name, holding: [READ, UPLOAD_PRODUCTION] });
			for (const [action, step] of [
				[credentials[0], holding[0]],
				[credentials[1], holding[1]],
			] as Array<[Step, Step]>) {
				expect({ name, export: action.with?.["output-env-credentials"], outputs: action.with?.["output-credentials"] }).toEqual({ name, export: false as unknown as string, outputs: true as unknown as string });
				expect(Object.fromEntries(Object.entries(step.env ?? {}).filter(([key]) => key.startsWith("AWS_")))).toEqual({
					AWS_ACCESS_KEY_ID: `\${{ steps.${action.id}.outputs.aws-access-key-id }}`,
					AWS_SECRET_ACCESS_KEY: `\${{ steps.${action.id}.outputs.aws-secret-access-key }}`,
					AWS_SESSION_TOKEN: `\${{ steps.${action.id}.outputs.aws-session-token }}`,
				});
				// The Region the step signs for is the one the credentials were taken for.
				expect({ name, region: /--region (\S+)/.exec(step.run ?? "")?.[1] }).toEqual({ name, region: action.with?.["aws-region"] });
			}
			expect(credentials[0]?.id).not.toBe(credentials[1]?.id);
			expect(JSON.stringify(each.env ?? {})).not.toMatch(keys);
		}
	});

	test("no workflow and no script decides a deploy from run ids or artifacts any more: the rule needs neither, and they cannot creep back", () => {
		const deploys = [site, siteWorkflow.jobs["deploy-production"] as Job];
		const decided = /artifact|run-id|run_id|GITHUB_RUN_ID|run_attempt|actions\/runs|gh (api|run)|published\.ts|GH_TOKEN/i;
		for (const each of deploys) {
			expect(JSON.stringify(each)).not.toMatch(decided);
			expect(each.permissions?.actions).toBeUndefined();
		}
		expect(existsSync(join(ROOT, "site", "deploy", "published.ts"))).toBe(false);
		const scripts = [
			join(ROOT, "scripts", "read-api-tree.ts"),
			...readdirSync(join(ROOT, "site", "deploy")).filter((name) => /\.(ts|sh)$/.test(name)).map((name) => join(ROOT, "site", "deploy", name)),
			...readdirSync(join(ROOT, "site", "scripts")).filter((name) => name.endsWith(".ts")).map((name) => join(ROOT, "site", "scripts", name)),
		];
		for (const path of scripts) {
			const text = readFileSync(path, "utf8");
			// GitHub's record of runs and artifacts, read by the API or the CLI, or a run's own ids: none of it.
			expect({ path: relative(ROOT, path), decides: /actions\/(runs|artifacts|workflows)|GITHUB_RUN_(ID|ATTEMPT)|run_attempt|\bgh (api|run)\b|artifact-ids|download-artifact/i.test(text) }).toEqual({
				path: relative(ROOT, path),
				decides: false,
			});
		}
	});

	test("the site's deploy roles reach only their upload steps: production's in runs.yml's site job and site.yml's deploy-production, the previews' in deploy-preview; and nothing under .github names Vercel", () => {
		const upload = s.find((step) => step.id === "deploy") as Step;
		expect(upload.run).toBe(UPLOAD_PRODUCTION);
		expect(upload.env).toEqual(UPLOAD_ENV);
		const files = githubFiles();
		expect(files.map((file) => file.name)).toEqual(expect.arrayContaining([RUNS_WORKFLOW, SITE_WORKFLOW]));
		expect(siteDeployProblems(files)).toEqual([]);
	});

	test("the check of the site's deploy roles rejects every way of letting them out: another step, the job's or workflow's environment, another job or workflow, keys exported, a fork's pull request, Vercel", () => {
		const files = githubFiles();
		const variant = (file: string, change: (text: string) => string, extra?: string) => [
			...files.map((each) => (each.name === file ? { ...each, text: change(each.text) } : each)),
			...(extra === undefined ? [] : [{ name: ".github/workflows/extra.yml", text: extra }]),
		];
		const same = (text: string): string => text;
		const replaced = (from: string, to: string) => (text: string) => {
			if (!text.includes(from)) throw new Error(`the workflow no longer holds ${JSON.stringify(from)}: the fixture needs updating`);
			return text.replace(from, to);
		};
		const key = "          AWS_ACCESS_KEY_ID: ${{ steps.site-credentials.outputs.aws-access-key-id }}\n";
		const build = '        run: bun run build --tree "$RUNNER_TEMP/tree"\n';
		const live = "        run: bun scripts/check-live.ts --aws https://ledgermath.com/\n\n";
		const previewLive = '        working-directory: site\n        run: bun scripts/check-live.ts "https://$PREVIEW.preview.ledgermath.com/"\n';
		const extra = (step: string) => `name: extra\non: workflow_dispatch\njobs:\n  leak:\n    runs-on: ubuntu-24.04\n    steps:\n      - ${step}\n`;
		const fixtures: Array<[string, Array<{ name: string; text: string }>]> = [
			["a Vercel token back in the site job", variant(RUNS_WORKFLOW, replaced(live, `        env:\n          VERCEL_TOKEN: \${{ secrets.VERCEL_TOKEN }}\n${live}`))],
			["Vercel named in a comment of another workflow", variant(RUNS_WORKFLOW, same, "# Deploys to Vercel.\nname: extra\non: workflow_dispatch\njobs: {}\n")],
			["the site role's keys in the build step", variant(RUNS_WORKFLOW, replaced(build, `        env:\n  ${key}${build}`))],
			["the site role's keys in the live check", variant(RUNS_WORKFLOW, replaced(live, `        env:\n  ${key}${live}`))],
			["the site role's keys exported to the job's environment", variant(RUNS_WORKFLOW, replaced("          output-env-credentials: false\n          output-credentials: true\n\n      # Only what changed", "          output-env-credentials: true\n          output-credentials: true\n\n      # Only what changed"))],
			["the site role's keys not given as outputs", variant(RUNS_WORKFLOW, replaced("          output-env-credentials: false\n          output-credentials: true\n\n      # Only what changed", "          output-env-credentials: false\n\n      # Only what changed"))],
			["the bucket in the site job's environment", variant(RUNS_WORKFLOW, replaced("      group: site-deploy-production\n      queue: max\n", "      group: site-deploy-production\n      queue: max\n    env:\n      SITE_BUCKET: ${{ vars.SITE_BUCKET }}\n"))],
			["the upload given the runs role's keys", variant(RUNS_WORKFLOW, replaced(key, key.replace("site-credentials", "credentials")))],
			["the upload without its keys", variant(RUNS_WORKFLOW, replaced(key, ""))],
			["the upload to a bucket named in its command", variant(RUNS_WORKFLOW, replaced('--dir site/dist/client --bucket "$SITE_BUCKET"', "--dir site/dist/client --bucket ledgermath-other"))],
			["the site role in site.yml's build job", variant(SITE_WORKFLOW, replaced("      - name: Type-check\n        run: bun run typecheck\n", "      - name: Type-check\n        env:\n          ROLE: ${{ vars.SITE_AWS_ROLE_ARN }}\n        run: bun run typecheck\n"))],
			["the previews' role in the production deploy", variant(SITE_WORKFLOW, replaced("role-to-assume: ${{ vars.SITE_AWS_ROLE_ARN }}", "role-to-assume: ${{ vars.PREVIEW_AWS_ROLE_ARN }}"))],
			["a preview for a fork's pull request too", variant(SITE_WORKFLOW, replaced(`    if: ${PREVIEW_IF}\n`, "    if: github.event_name == 'pull_request'\n"))],
			["a preview without its pull request's prefix", variant(SITE_WORKFLOW, replaced(' --prefix "$PREVIEW"', ""))],
			["the previews' keys in the preview's live check, by bracket notation", variant(SITE_WORKFLOW, replaced(previewLive, `        env:\n          K: \${{ steps['credentials']['outputs']['aws-secret-access-key'] }}\n${previewLive}`))],
			["the previews' keys in the preview's live check, by bracket notation in another case and spacing", variant(SITE_WORKFLOW, replaced(previewLive, `        env:\n          K: \${{ Steps [ 'Credentials' ] . outputs['aws-session-token'] }}\n${previewLive}`))],
			["every step's outputs in the preview's live check", variant(SITE_WORKFLOW, replaced(previewLive, `        env:\n          K: \${{ steps.*.outputs['aws-access-key-id'] }}\n${previewLive}`))],
			["the site role's keys in the summary, by bracket notation", variant(RUNS_WORKFLOW, replaced("        id: summary\n", "        id: summary\n        env:\n          K: ${{ steps['site-credentials'].outputs.aws-secret-access-key }}\n"))],
			["toJSON(steps)", variant(RUNS_WORKFLOW, same, extra("run: echo ${{ toJSON(steps) }}"))],
			["the site role in another workflow", variant(RUNS_WORKFLOW, same, extra("run: echo ${{ vars.SITE_AWS_ROLE_ARN }}"))],
			["the previews' bucket spelled another way, in another workflow", variant(RUNS_WORKFLOW, same, extra("run: echo ${{ vars['preview_site_bucket'] }}"))],
			["a distribution named as a secret", variant(RUNS_WORKFLOW, same, extra("run: echo ${{ secrets.SITE_DISTRIBUTION_ID }}"))],
			["an upload in another workflow", variant(RUNS_WORKFLOW, same, extra('run: bun site/deploy/upload-aws.ts --dir x --bucket y'))],
			["toJSON(vars)", variant(RUNS_WORKFLOW, same, extra("run: echo ${{ toJSON(vars) }}"))],
			["runs.yml started by a pull request", variant(RUNS_WORKFLOW, replaced("\non:\n", "\non:\n  pull_request:\n"))],
			["site.yml started by pull_request_target", variant(SITE_WORKFLOW, replaced("on:\n  pull_request:\n", "on:\n  pull_request_target:\n"))],
		];
		for (const [label, fixture] of fixtures) expect({ label, rejected: siteDeployProblems(fixture).length > 0 }).toEqual({ label, rejected: true });
		expect(siteDeployProblems(variant(RUNS_WORKFLOW, same))).toEqual([]);
	});

	test("site.yml's build job, whose artifact a preview deploys, names the social-share tags on the pull request's preview (LEDGERMATH_SITE_ORIGIN), on its build and check steps alone; no build production deploys sets it", () => {
		const build = siteWorkflow.jobs.build as Job;
		const origin = "${{ github.event_name == 'pull_request' && format('https://pr-{0}.preview.ledgermath.com', github.event.pull_request.number) || '' }}";
		// Not the job's environment: `bun test` builds fixture sites and checks them as production's.
		expect(build.env).toBeUndefined();
		expect((siteWorkflow.jobs["deploy-preview"] as Job).env).toEqual({ PREVIEW: "pr-${{ github.event.pull_request.number }}" });
		const setting = build.steps.filter((step) => JSON.stringify(step).includes("LEDGERMATH_SITE_ORIGIN"));
		expect(setting.map((step) => step.run)).toEqual(["bun run build", "bun run check"]);
		for (const step of setting) expect(step.env).toEqual({ LEDGERMATH_TREE: "${{ runner.temp }}/tree", LEDGERMATH_SITE_ORIGIN: origin });
		expect(build.steps.find((step) => step.run === "bun test")?.env).toBeUndefined();
		// Production's builds (deploy-production, and the runs workflow's site job) name ledgermath.com, the default.
		for (const [label, built] of [
			["site.yml deploy-production", siteWorkflow.jobs["deploy-production"]],
			["runs.yml site", site],
		] as const) {
			expect({ label, names: JSON.stringify(built).includes("LEDGERMATH_SITE_ORIGIN") }).toEqual({ label, names: false });
		}
		expect(JSON.stringify(workflow)).not.toContain("LEDGERMATH_SITE_ORIGIN");
	});

	test("site.yml's preview: a pull request from a branch of this repository alone, the build job's artifact uploaded under pr-<number>/, its address in the job summary, its live pages checked; a fork's pull request skips both deploy jobs", () => {
		const preview = siteWorkflow.jobs["deploy-preview"] as Job;
		const production = siteWorkflow.jobs["deploy-production"] as Job;
		expect(preview.needs).toBe("build");
		expect(preview.if).toBe(PREVIEW_IF);
		expect(preview.permissions).toEqual({ contents: "read", "id-token": "write" });
		expect(preview.env).toEqual({ PREVIEW: "pr-${{ github.event.pull_request.number }}" });
		const p = preview.steps;
		expect(p.map(key)).toEqual([
			"actions/checkout",
			"oven-sh/setup-bun",
			"bun install --frozen-lockfile",
			"bun install --frozen-lockfile",
			"actions/download-artifact",
			"aws-actions/configure-aws-credentials",
			'bun site/deploy/upload-aws.ts --dir "$RUNNER_TEMP/site" --bucket "$PREVIEW_SITE_BUCKET" --distribution "$PREVIEW_SITE_DISTRIBUTION_ID" --prefix "$PREVIEW" --region us-east-2',
			"{",
			'bun scripts/check-live.ts "https://$PREVIEW.preview.ledgermath.com/"',
		]);
		expect(p[4]?.with).toEqual({ name: "site", path: "${{ runner.temp }}/site" });
		expect(p[5]?.with).toEqual({ "role-to-assume": "${{ vars.PREVIEW_AWS_ROLE_ARN }}", "aws-region": "us-east-2", "output-env-credentials": false as unknown as string, "output-credentials": true as unknown as string });
		expect(p[7]?.run).toContain('echo "- Preview: https://$PREVIEW.preview.ledgermath.com/"');
		expect(p[7]?.run).toContain('>>"$GITHUB_STEP_SUMMARY"');
		expect(p[8]?.["working-directory"]).toBe("site");
		// The live check of a preview makes no check of production's alone (--aws: www, a year's caching).
		expect(p[8]?.run).not.toContain("--aws");

		/** A job's condition, as Actions evaluates it, for an event: a property the event lacks is null. */
		const runs = (condition: string, event: { name: string; ref: string; head?: string }) => {
			const values: Record<string, string | null> = {
				"github.event.pull_request.head.repo.full_name": event.head ?? null,
				"github.event_name": event.name,
				"github.repository": "smrdotgg/ledgermath",
				"github.ref": event.ref,
			};
			let code = condition;
			for (const [name, value] of Object.entries(values)) code = code.split(name).join(JSON.stringify(value));
			code = code.replace(/'([^']*)'/g, (_, text: string) => JSON.stringify(text)).replace(/==/g, "===").replace(/!=/g, "!==").replace(/!===/g, "!==");
			expect(code).toMatch(/^[\s"a-zA-Z0-9/_.\-=!&|()]+$/);
			return new Function(`return (${code});`)() as boolean;
		};
		const events = {
			fork: { name: "pull_request", ref: "refs/pull/7/merge", head: "someone/ledgermath" },
			branch: { name: "pull_request", ref: "refs/pull/7/merge", head: "smrdotgg/ledgermath" },
			main: { name: "push", ref: "refs/heads/main" },
			"by hand on main": { name: "workflow_dispatch", ref: "refs/heads/main" },
			"by hand on a branch": { name: "workflow_dispatch", ref: "refs/heads/feature" },
		};
		const decided = Object.fromEntries(Object.entries(events).map(([label, event]) => [label, { preview: runs(preview.if as string, event), production: runs(production.if as string, event) }]));
		expect(decided).toEqual({
			fork: { preview: false, production: false },
			branch: { preview: true, production: false },
			main: { preview: false, production: true },
			"by hand on main": { preview: false, production: true },
			"by hand on a branch": { preview: false, production: false },
		});
	});

	test("when a step fails, the failure-notice step says which and whether ledgermath.com serves the new build or the one it had, and the last step pings Telegram", () => {
		const noticeStep = s.at(-2) as Step;
		const telegramStep = s.at(-1) as Step;
		expect(noticeStep.id).toBe("failure-notice");
		expect(noticeStep.if).toBe("failure()");
		expect(telegramStep.if).toBe("failure()");
		expect(telegramStep.env).toEqual({
			NOTIFY_MESSAGE: "LedgerMath site rebuild failed (runs workflow). ${{ steps.failure-notice.outputs.message }}",
			TELEGRAM_BOT_TOKEN: "${{ secrets.TELEGRAM_BOT_TOKEN }}",
			TELEGRAM_CHAT_ID: "${{ secrets.TELEGRAM_CHAT_ID }}",
		});
		const ids = ["packages", "credentials", "tree", "site-packages", "build", "check", "notices", "site-credentials", "deploy", "summary", "live"];
		const variable = (id: string) => id.toUpperCase().replace("-", "_");
		expect(s.slice(2, -2).map((step) => step.id)).toEqual(ids);
		expect(noticeStep.env).toEqual(Object.fromEntries(ids.map((id) => [variable(id), `\${{ steps.${id}.outcome }}`])));
		const dir = mkdtempSync(join(tmpdir(), "site-job-failure-"));
		const script = join(dir, "failure.sh");
		writeFileSync(script, noticeStep.run as string);
		/** The step's script, as Actions runs it (bash -e), with these outcomes. */
		const notice = (outcomes: Record<string, string>) => {
			const summary = join(dir, `summary-${Object.keys(outcomes).length}-${Object.values(outcomes).join("-")}.md`);
			writeFileSync(summary, "");
			const env: Record<string, string> = { PATH: process.env.PATH ?? "", GITHUB_STEP_SUMMARY: summary };
			for (const id of ids) env[variable(id)] = outcomes[id] ?? "skipped";
			const run = Bun.spawnSync(["bash", "-e", script], { env, stdout: "pipe", stderr: "pipe" });
			expect(run.exitCode).toBe(0);
			return { stdout: run.stdout.toString().trim(), summary: readFileSync(summary, "utf8") };
		};
		const built = { packages: "success", credentials: "success", tree: "success", "site-packages": "success", build: "success", check: "success", notices: "success", "site-credentials": "success" };
		expect(notice({ packages: "success", credentials: "success", tree: "success", "site-packages": "success", build: "failure" }).stdout).toBe(
			"::error title=Site not rebuilt::The step that failed: building the site from the bucket's files. Nothing was deployed: ledgermath.com serves the build it had.",
		);
		// The upload writes phase by phase, invalidates, then writes its summary: a failure of that step cannot say nothing was deployed, nor that nothing was invalidated.
		const deployFailed = notice({ ...built, deploy: "failure" });
		expect(deployFailed.stdout).toBe(
			"::error title=Site not rebuilt::The step that failed: the upload to the website's bucket. What ledgermath.com serves is not confirmed: the upload may have stopped while writing the new build, or after CloudFront accepted its invalidation. Its output says how far it got; the next upload finishes it.",
		);
		expect(notice({ ...built, "site-credentials": "failure" }).stdout).toContain("The step that failed: taking AWS credentials for the website's bucket. Nothing was deployed");
		expect(deployFailed.stdout).not.toContain("Nothing was deployed");
		expect(notice({ ...built, notices: "failure" }).stdout).toContain("Nothing was deployed: ledgermath.com serves the build it had.");
		expect(notice({ packages: "success", credentials: "success", tree: "failure" }).stdout).toContain("The step that failed: reading the data API's files from the API bucket. Nothing was deployed");
		expect(notice({ packages: "success", credentials: "failure" }).stdout).toContain("The step that failed: taking AWS credentials for the API bucket. Nothing was deployed");
		// A successful upload confirms the files and CloudFront's acceptance of the invalidation, not what every edge serves: only the live check verifies that.
		const uploaded = "The upload succeeded: the new build is in the bucket and CloudFront accepted its invalidation, which can take some minutes to reach every edge.";
		const live = notice({ ...built, deploy: "success", summary: "success", live: "failure" });
		expect(live.stdout).toBe(`::error title=Site not rebuilt::The step that failed: the live check of https://ledgermath.com/. ${uploaded} The live check of https://ledgermath.com/ then failed, so what ledgermath.com serves is not verified.`);
		expect(live.summary).toBe(`### Site not rebuilt\n\nThe step that failed: the live check of https://ledgermath.com/. ${uploaded} The live check of https://ledgermath.com/ then failed, so what ledgermath.com serves is not verified.\n`);
		expect(notice({ ...built, deploy: "success", summary: "failure" }).stdout).toBe(`::error title=Site not rebuilt::The step that failed: writing the job summary. ${uploaded} The live check did not run, so what ledgermath.com serves is not verified.`);
		for (const outcomes of [{ ...built, deploy: "success", live: "failure" }, { ...built, deploy: "success", summary: "failure" }, { ...built, deploy: "failure" }]) expect(notice(outcomes).stdout).not.toMatch(/serves the new build/);
		expect(notice({ packages: "failure" }).stdout).toContain("The step that failed: installing the repository's packages.");
		expect(notice({}).stdout).toContain("The step that failed: the checkout of main, or setting up Bun.");
	});
});

describe("the check workflow", () => {
	const check = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "check.yml"), "utf8")) as Workflow;
	const testJob = (check.jobs["test-shard"] ?? check.jobs.test) as { steps: Step[] };

	test("installs SST's platform, type-checks the -runs stage's wiring against it, and requires the public API's resource graph in bun test", () => {
		const install = testJob.steps.findIndex((step) => step.run === "bunx sst install");
		const types = testJob.steps.findIndex((step) => step.run === "bun scripts/check-stack-types.ts");
		const tests = testJob.steps.findIndex((step) => step.run?.startsWith("bun test"));
		expect(install).toBeGreaterThan(testJob.steps.findIndex((step) => step.run === "bun install --frozen-lockfile"));
		expect(types).toBeGreaterThan(install);
		expect(tests).toBeGreaterThan(install);
		expect(testJob.steps[tests]?.env?.LM_STACK_REQUIRED).toBe("1");
		expect(existsSync(join(ROOT, "scripts", "check-stack-types.ts"))).toBe(true);
		expect(existsSync(join(ROOT, "tsconfig.stack.json"))).toBe(true);
		// No AWS credentials: installing SST's platform asks AWS nothing.
		expect(readFileSync(join(ROOT, ".github", "workflows", "check.yml"), "utf8")).not.toMatch(/aws-actions|id-token|aws-access-key-id/);
	});
});

describe("the stack's type check", () => {
	test("fails on an error in this project's files, or one tied to no file, and leaves SST's own sources' errors aside", async () => {
		const { sortErrors } = await import("../scripts/check-stack-types");
		const output = [
			".sst/platform/src/components/aws/bucket.ts(999,15): error TS2322: Type 'x' is not assignable to type 'y'.",
			"  more of that message",
			"infra/runs/public-blobs-stack.ts(12,3): error TS2304: Cannot find name 'nope'.",
			"error TS2688: Cannot find type definition file for 'bun'.",
			`${ROOT}/.sst/platform/src/components/aws/cdn.ts(1,1): error TS1000: SST's own.`,
		].join("\n");
		expect(sortErrors(output, ROOT)).toEqual({
			ours: ["infra/runs/public-blobs-stack.ts(12,3): error TS2304: Cannot find name 'nope'.", "error TS2688: Cannot find type definition file for 'bun'."],
			sst: 2,
			unread: [],
		});
		expect(sortErrors("", ROOT)).toEqual({ ours: [], sst: 0, unread: [] });
		expect(sortErrors("FATAL ERROR: Reached heap limit\n    at something", ROOT).unread).toEqual(["FATAL ERROR: Reached heap limit", "    at something"]);
	});

	test("passes a compiler run only when it ended by itself, with its status accounted for by SST's diagnostics alone, and nothing else in its output", async () => {
		const { judge } = await import("../scripts/check-stack-types");
		const sst = ".sst/platform/src/components/aws/bucket.ts(999,15): error TS2322: Type 'x' is not assignable to type 'y'.\n  more of it";
		const ours = "infra/runs/stack.ts(1,1): error TS2304: Cannot find name 'x'.";
		const cases: Array<[Parameters<typeof judge>[0], string | null]> = [
			[{ status: 0, signal: null, output: "" }, null],
			[{ status: 2, signal: null, output: sst }, null],
			[{ status: 2, signal: null, output: `${sst}\n${ours}` }, ours],
			[{ status: null, signal: "SIGKILL", output: sst }, "the compiler was ended by SIGKILL"],
			[{ status: 1, signal: null, output: "" }, "the compiler exited 1 with no diagnostic to account for it"],
			[{ status: 134, signal: null, output: "FATAL ERROR: Reached heap limit" }, "output that is no diagnostic: FATAL ERROR: Reached heap limit"],
			[{ status: 2, signal: null, output: `${sst}\nSegmentation fault` }, "output that is no diagnostic: Segmentation fault"],
			[{ status: 0, signal: null, output: sst }, "the compiler exited 0 and printed 1 error"],
			[{ status: null, signal: null, output: "", error: "spawn ENOENT" }, "the compiler could not be started: spawn ENOENT"],
		];
		for (const [ended, problem] of cases) {
			const problems = judge(ended, ROOT).problems;
			if (problem === null) expect(problems).toEqual([]);
			else expect(problems).toContainEqual(expect.stringContaining(problem));
		}
	});

	test("the script fails, through a stand-in compiler, when the compiler is killed, fails silently, prints what it cannot read, or finds an error of ours; and passes on SST's errors alone", async () => {
		const directory = mkdtempSync(join(tmpdir(), "stack-types-"));
		const fake = join(directory, "tsc");
		writeFileSync(
			fake,
			[
				"#!/usr/bin/env bun",
				"const args = process.argv.slice(2);",
				`if (args.includes("--listFilesOnly")) { console.log(${JSON.stringify([...STACK_FILES].map((file) => join(ROOT, file)).join("\n"))}); process.exit(0); }`,
				"const mode = process.env.LM_FAKE_TSC;",
				'if (mode === "killed") process.kill(process.pid, "SIGKILL");',
				'if (mode === "silent") process.exit(2);',
				'if (mode === "garbage") { console.log("Segmentation fault (core dumped)"); process.exit(1); }',
				'if (mode === "ours") { console.log("infra/runs/stack.ts(1,1): error TS2304: Cannot find name \'x\'."); process.exit(2); }',
				'if (mode === "sst") { console.log(".sst/platform/src/a.ts(1,1): error TS1000: SST\'s own."); process.exit(2); }',
				"process.exit(0);",
				"",
			].join("\n"),
		);
		chmodSync(fake, 0o755);
		const check = async (mode: string) => {
			const child = Bun.spawn(["bun", join(ROOT, "scripts", "check-stack-types.ts"), "--tsc", fake], { cwd: ROOT, env: { ...process.env, LM_FAKE_TSC: mode }, stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
			return { exitCode, output: `${stdout}${stderr}` };
		};
		for (const [mode, said] of [
			["killed", "the compiler was ended by SIGKILL"],
			["silent", "the compiler exited 2 with no diagnostic to account for it"],
			["garbage", "output that is no diagnostic: Segmentation fault (core dumped)"],
			["ours", "infra/runs/stack.ts(1,1): error TS2304"],
		] as const) {
			const done = await check(mode);
			expect({ mode, exitCode: done.exitCode }).toEqual({ mode, exitCode: 1 });
			expect(done.output).toContain(said);
		}
		for (const mode of ["sst", "clean"]) expect((await check(mode)).exitCode).toBe(0);
	});

	test("holds the stack files and sorts errors alike when the checkout is reached through a symbolic link, as the compiler lists real paths", async () => {
		const { real, sortErrors } = await import("../scripts/check-stack-types");
		const directory = mkdtempSync(join(tmpdir(), "stack-types-link-"));
		const linked = join(directory, "checkout");
		symlinkSync(real(ROOT), linked);
		const realStack = join(real(ROOT), "infra/runs/stack.ts");
		// The compiler names files by their real paths; the root was reached through the link.
		expect(sortErrors(`${realStack}(1,1): error TS2304: Cannot find name 'x'.\n${real(ROOT)}/.sst/platform/src/missing.ts(1,1): error TS1000: SST's own.`, linked)).toEqual({
			ours: [`${realStack}(1,1): error TS2304: Cannot find name 'x'.`],
			sst: 1,
			unread: [],
		});
		const fake = join(directory, "tsc");
		writeFileSync(
			fake,
			[
				"#!/usr/bin/env bun",
				`if (process.argv.includes("--listFilesOnly")) { console.log(${JSON.stringify([...STACK_FILES].map((file) => join(real(ROOT), file)).join("\n"))}); }`,
				"process.exit(0);",
				"",
			].join("\n"),
		);
		chmodSync(fake, 0o755);
		const child = Bun.spawn(["bun", join(linked, "scripts", "check-stack-types.ts"), "--tsc", fake], { cwd: linked, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		expect({ exitCode, output: `${stdout}${stderr}` }).toEqual({ exitCode: 0, output: expect.stringContaining("type-checks") });
	});

	test("checks the stack files, which tsconfig.json leaves out, as strictly as the rest", () => {
		const stack = Bun.JSONC.parse(readFileSync(join(ROOT, "tsconfig.stack.json"), "utf8")) as { extends: string; include: string[] };
		const root = Bun.JSONC.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as { exclude: string[] };
		expect(stack.extends).toBe("./tsconfig.json");
		expect(stack.include).toEqual(["infra/runs/stack.ts", "infra/runs/public-blobs-stack.ts", "infra/site/site-stack.ts", "infra/feedback/feedback-stack.ts"]);
		expect(stack.include).toEqual([...STACK_FILES]);
		for (const file of stack.include) expect(root.exclude).toContain(file);
	});
});

describe("the prices workflow", () => {
	const prices = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "prices.yml"), "utf8")) as Workflow;
	const pricesJob = Object.values(prices.jobs)[0] as { env?: Record<string, string>; steps: Step[] };
	const pricesSteps = pricesJob.steps;
	const pricesRuns = pricesSteps.flatMap((step) => (step.run === undefined ? [] : [step.run]));

	test("runs weekly on Sunday, with a second chance the same day, and by hand, hours away from the runs workflow's time", () => {
		const crons = prices.on.schedule.map((entry) => entry.cron);
		expect(crons).toEqual(["17 3 * * 0", "17 15 * * 0"]);
		expect("workflow_dispatch" in prices.on).toBe(true);
		expect(Object.keys(prices.jobs).length).toBe(1);
		// These start at least two hours from any of the runs workflow's times, as its crons give them.
		const runsStarts = scheduledMinutes();
		expect(runsStarts.length).toBeGreaterThan(0);
		for (const cron of crons) {
			const [minute, hour] = cron.split(" ").map(Number) as [number, number];
			const at = hour * 60 + minute;
			for (const start of runsStarts) expect(Math.min(Math.abs(at - start), 1440 - Math.abs(at - start))).toBeGreaterThanOrEqual(120);
		}
	});

	test("shares the group of the runs workflow's first job, so the two never push to the Runs repository at once", () => {
		// A workflow's group and a job's of the same name are one: GitHub's groups are the repository's, for jobs and workflow runs alike.
		expect(prices.concurrency).toEqual(job.concurrency);
		expect(prices.concurrency).toEqual({ group: "runs", "cancel-in-progress": false });
	});

	test("may read this repository's contents only, and takes no AWS credentials", () => {
		expect(prices.permissions).toEqual({ contents: "read" });
		const text = readFileSync(join(ROOT, ".github", "workflows", "prices.yml"), "utf8");
		expect(text).not.toMatch(/aws-actions|aws-access-key-id|aws-secret-access-key|id-token|RUNS_AWS_ROLE_ARN/);
	});

	test("checks out the Runs repository with the deploy key, fetches the day's prices into it, then commits and pushes only new files", () => {
		const checkout = pricesSteps.find((step) => step.with?.repository === "smrdotgg/ledgermath-runs");
		expect(checkout?.uses?.startsWith("actions/checkout@")).toBe(true);
		expect(checkout?.with?.["ssh-key"]).toBe("${{ secrets.RUNS_REPO_DEPLOY_KEY }}");
		expect(checkout?.with?.path).toBe("ledgermath-runs");
		expect(checkout?.with?.ref).toBe("main");

		const order = ["bun install --frozen-lockfile", 'bun scripts/fetch-prices.ts --work "$RUNNER_TEMP/prices" ledgermath-runs', "git push origin HEAD:main"];
		const positions = order.map((text) => pricesRuns.findIndex((run) => run.includes(text)));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		expect(pricesSteps.indexOf(checkout as Step)).toBeLessThan(pricesSteps.findIndex((step) => step.run?.includes("fetch-prices.ts")));
		expect(existsSync(join(ROOT, "scripts", "fetch-prices.ts"))).toBe(true);

		const push = pricesSteps.find((step) => step.run?.includes("git push")) as Step;
		expect(push["working-directory"]).toBe("ledgermath-runs");
		expect(push.run).toContain("git add -- prices");
		expect(push.run).toContain("git diff --cached --name-only --diff-filter=a");
		// The bot identity the runs workflow commits as.
		const identity = (run: string): string[] => run.match(/user\.(name|email)="[^"]+"/g) ?? [];
		const runsPush = steps.find((step) => step.run?.includes("git push"))?.run as string;
		expect(identity(push.run as string)).toEqual(identity(runsPush));
		expect(identity(push.run as string).length).toBe(2);
	});
});

describe("every action in the workflows", () => {
	const files = ["runs.yml", "check.yml", "prices.yml"].map((name) => ({ name, text: readFileSync(join(ROOT, ".github", "workflows", name), "utf8") }));

	test("is pinned to a full commit SHA, with its version in a trailing comment", () => {
		const pins = new Map<string, string>();
		for (const { name, text } of files) {
			const uses = text.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
			expect(uses.length).toBeGreaterThan(0);
			for (const line of uses) {
				// An action, or one of its sub-actions (actions/cache/restore): the repository it is in is pinned.
				const match = /^\s*(?:-\s+)?uses: ([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/.exec(line);
				if (match === null) throw new Error(`${name}: not pinned to a commit with its version: ${line.trim()}`);
				const [, action, sha, version] = match as unknown as [string, string, string, string];
				// One action, one pin, across every file and every sub-action of it.
				expect(pins.get(action) ?? `${sha} ${version}`).toBe(`${sha} ${version}`);
				pins.set(action, `${sha} ${version}`);
			}
		}
		expect([...pins.keys()].sort()).toEqual([
			"actions/cache",
			"actions/checkout",
			"actions/download-artifact",
			"actions/upload-artifact",
			"aws-actions/configure-aws-credentials",
			"oven-sh/setup-bun",
		]);
	});
});
