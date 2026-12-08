import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { FINDINGS_V2_PATH, LAYOUT } from "../scripts/lib/api";
import { WINDOW_NAMES } from "../scripts/lib/api-windows";
import { CURRENT_RULES, measuredFromSchedule } from "../scripts/lib/price-rules";
import { PAGE_FACTS } from "../site/src/docs/pages";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

interface ScheduleEntry {
	name: string;
	service?: string;
	instance_types?: string[];
	params: Array<Record<string, unknown>>;
}

interface ScheduleFile {
	targets: Array<{ instance_type: string; vcpus: number; zone: string; boots_utc: string[] }>;
	az_targets?: Array<{ instance_type: string; vcpus: number; zone: string; boots_utc: string[]; benchmarks: string[] }>;
	remote_targets?: Array<{ instance_type: string; zone: string; boots_utc: string[]; benchmarks: string[] }>;
	benchmarks: ScheduleEntry[];
}

const SCHEDULE = JSON.parse(read("schedule.json")) as ScheduleFile;
const SERIES_SCHEMA = JSON.parse(read("schemas/api/v1/series.schema.json")) as {
	properties: { derivations: { properties: Record<string, unknown> } };
};

const METHODS_DOC = read("site/content/docs/methods.md");
const GLOSSARY_DOC = read("site/content/docs/glossary.md");
const PRICES_DOC = read("site/content/docs/prices.md");
const START_HERE_DOC = read("site/content/docs/from-a-question-to-a-number.md");
const README_DOC = read("README.md");

/** Extract a level-2 section (`## <heading>`) from Markdown up to the next `## ` heading. */
function sectionOf(markdown: string, heading: string): string {
	const lines = markdown.split("\n");
	const start = lines.findIndex((line) => line === `## ${heading}`);
	if (start < 0) throw new Error(`missing heading "## ${heading}"`);
	const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
	return lines.slice(start, end < 0 ? lines.length : end).join("\n");
}

describe("public documentation matches structural codebase facts (Layer 1 drift checks)", () => {
	test("every published Method key in schemas/api/v1/series.schema.json is documented in methods.md, glossary.md, and from-a-question-to-a-number.md", () => {
		const publishedMethods = Object.keys(SERIES_SCHEMA.properties.derivations.properties).sort();
		expect(publishedMethods).toEqual([
			"economics_v1",
			"findings_v1",
			"findings_v2",
			"ops_v1",
			"probes_v1",
			"requests_v1",
			"requests_v2",
			"runs_v1",
		]);
		for (const key of publishedMethods) {
			expect({ file: "methods.md", key, documented: METHODS_DOC.includes(`\`${key}\``) }).toEqual({ file: "methods.md", key, documented: true });
			expect({ file: "glossary.md", key, documented: GLOSSARY_DOC.includes(`\`${key}\``) }).toEqual({ file: "glossary.md", key, documented: true });
			expect({ file: "from-a-question-to-a-number.md", key, documented: START_HERE_DOC.includes(`\`${key}\``) }).toEqual({
				file: "from-a-question-to-a-number.md",
				key,
				documented: true,
			});
		}
		// Guard against stale Method-count claims.
		for (const [name, text] of [
			["methods.md", METHODS_DOC],
			["glossary.md", GLOSSARY_DOC],
		] as const) {
			expect({ name, stale: /\b(?:Two|Four|Six) Methods exist\b|\bTwo exist\b/i.test(text) }).toEqual({ name, stale: false });
		}
	});

	test("every instance_store target and benchmark in schedule.json is accurately documented in glossary.md", () => {
		const instanceStoreEntries = SCHEDULE.benchmarks.filter((entry) => entry.params.some((param) => param.disk === "instance_store"));
		const instanceStoreTypes = [...new Set(instanceStoreEntries.flatMap((entry) => entry.instance_types ?? []))].sort();
		const instanceStoreBenchmarks = [...new Set(instanceStoreEntries.map((entry) => entry.name))].sort();
		expect(instanceStoreTypes.length).toBeGreaterThan(1);

		const section = sectionOf(GLOSSARY_DOC, "instance store");
		for (const type of instanceStoreTypes) {
			expect({ type, documented: section.includes(`\`${type}\``) }).toEqual({ type, documented: true });
		}
		for (const bench of instanceStoreBenchmarks) {
			expect({ bench, linked: section.includes(`[${bench}](/docs/benchmarks/${bench})`) }).toEqual({ bench, linked: true });
		}
		expect(section).not.toMatch(/only `i4i\.2xlarge`/i);
	});

	test("CURRENT_RULES version, every active price rule, and measured.remote_regions are documented in prices.md", () => {
		const measured = measuredFromSchedule(SCHEDULE as never);
		expect(CURRENT_RULES.version).toBeGreaterThanOrEqual(3);
		expect(measured.remote_regions?.length ?? 0).toBeGreaterThan(0);

		expect(PRICES_DOC).toContain(`Rule set version ${CURRENT_RULES.version}`);
		expect(PRICES_DOC).toContain("`measured.remote_regions`");
		for (const rule of CURRENT_RULES.rules) {
			expect({ rule: rule.name, documented: PRICES_DOC.includes(`\`${rule.name}\``) }).toEqual({ rule: rule.name, documented: true });
		}
		for (const remote of measured.remote_regions ?? []) {
			expect({ region: remote.region, documented: PRICES_DOC.includes(`\`${remote.region}\``) }).toEqual({ region: remote.region, documented: true });
		}
		// Guard against stale "us-east-2 only" claims for price files.
		expect(START_HERE_DOC).not.toMatch(/Price files \(`v1\/prices\/`\) hold only public AWS On-Demand prices in `us-east-2`/);
		expect(PRICES_DOC).not.toMatch(/only transfer out of the Region to the internet appears/i);
	});

	test("Layout 4 sliding windows (v1/windows/, 1d/7d/30d/365d, by_group) and findings v2 (v1/findings-v2.json, cloud_step, transient_spike, started_at, ended_at) are documented in glossary.md and methods.md", () => {
		expect(LAYOUT).toBe(4);
		expect(FINDINGS_V2_PATH).toBe("v1/findings-v2.json");

		for (const [name, text] of [
			["glossary.md", GLOSSARY_DOC],
			["methods.md", METHODS_DOC],
		] as const) {
			expect({ name, layout: text.includes(`Layout ${LAYOUT}`) || text.includes(`\`${LAYOUT}\``) }).toEqual({ name, layout: true });
			expect({ name, windowsPath: text.includes("v1/windows/") }).toEqual({ name, windowsPath: true });
			expect({ name, byGroup: text.includes("`by_group`") }).toEqual({ name, byGroup: true });
			for (const w of WINDOW_NAMES) {
				expect({ name, window: w, documented: text.includes(w) }).toEqual({ name, window: w, documented: true });
			}
			for (const token of [FINDINGS_V2_PATH, "`cloud_step`", "`transient_spike`", "`started_at`", "`ended_at`"]) {
				expect({ name, token, documented: text.includes(token) }).toEqual({ name, token, documented: true });
			}
		}
		expect(GLOSSARY_DOC).not.toContain("set to 2 on 2026-11-26");
	});

	test("multi-AZ targets, all scheduled Services (including ec2_api_<region>), and all Spot probe configs are documented in glossary.md", () => {
		const primaryZones = [...new Set(SCHEDULE.targets.map((t) => t.zone))];
		const azZones = [...new Set((SCHEDULE.az_targets ?? []).map((t) => t.zone))];
		for (const zone of [...primaryZones, ...azZones]) {
			expect({ zone, documented: GLOSSARY_DOC.includes(`\`${zone}\``) }).toEqual({ zone, documented: true });
		}

		const services = [...new Set(SCHEDULE.benchmarks.map((b) => b.service).filter((s): s is string => typeof s === "string"))].sort();
		const serviceSection = sectionOf(GLOSSARY_DOC, "Service");
		for (const service of services) {
			expect({ service, documented: serviceSection.includes(`\`${service}\``) }).toEqual({ service, documented: true });
		}

		const spotConfigs = SCHEDULE.benchmarks
			.filter((b) => b.name === "ec2_launch_probe")
			.flatMap((b) => b.params.filter((p) => p.mode === "spot_price"));
		expect(spotConfigs.length).toBeGreaterThan(0);
		expect(GLOSSARY_DOC).toContain(`${spotConfigs.length}`);
		expect(METHODS_DOC).toContain(`${spotConfigs.length}`);
	});

	test("every benchmark in schedule.json has a README.md and is registered in site/src/docs/pages.ts", () => {
		const scheduled = [...new Set(SCHEDULE.benchmarks.map((entry) => entry.name))].sort();
		expect(scheduled.length).toBeGreaterThan(0);
		for (const name of scheduled) {
			const pagePath = `benchmarks/${name}/README.md`;
			expect({ pagePath, exists: existsSync(join(ROOT, pagePath)) }).toEqual({ pagePath, exists: true });
			expect({ pagePath, registered: Object.hasOwn(PAGE_FACTS, pagePath) }).toEqual({ pagePath, registered: true });
		}
	});

	test("README.md reflects the current 8-Method Layout 4 pipeline and arm64 support", () => {
		expect(README_DOC).toContain("Eight versioned [Methods]");
		expect(README_DOC).toContain("Layout 4");
		expect(README_DOC).toContain("arm64");
	});
});

describe(".github/workflows/docs-drift.yml (Layer 2 main-only LLM audit workflow)", () => {
	const raw = read(".github/workflows/docs-drift.yml");
	const checkRaw = read(".github/workflows/check.yml");
	const parsed = Bun.YAML.parse(raw) as {
		on: Record<string, unknown>;
		permissions: Record<string, string>;
		concurrency?: { group: string; "cancel-in-progress"?: boolean };
		jobs: Record<
			string,
			{
				if?: string;
				"runs-on": string;
				steps: Array<{ name?: string; id?: string; uses?: string; run?: string; if?: string; env?: Record<string, string> }>;
			}
		>;
	};

	test("runs strictly on main via weekly cron and workflow_dispatch, never on pull_request or push", () => {
		const triggers = Object.keys(parsed.on).sort();
		expect(triggers).toEqual(["schedule", "workflow_dispatch"]);
		expect(parsed.on.schedule).toEqual([{ cron: "0 7 * * 1" }]);
		expect(raw).not.toMatch(/^\s*pull_request(?:_target)?:/m);
		const audit = parsed.jobs.audit;
		expect(audit).toBeDefined();
		expect(audit?.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
	});

	test("uses ubuntu-24.04, minimal permissions, and SHA-pinned actions matching check.yml", () => {
		expect(parsed.jobs.audit?.["runs-on"]).toBe("ubuntu-24.04");
		expect(parsed.permissions).toEqual({
			contents: "read",
			"id-token": "write",
			issues: "write",
		});

		const usesLines = raw.split("\n").filter((line) => /^\s*(?:-\s+)?uses:/.test(line));
		expect(usesLines.length).toBeGreaterThan(0);
		for (const line of usesLines) {
			expect(line).toMatch(/^\s*(?:-\s+)?uses: ([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/);
		}
		const checkoutPin = checkRaw.split("\n").find((line) => line.includes("actions/checkout@"))?.trim();
		expect(checkoutPin).toBeDefined();
		expect(raw).toContain(checkoutPin as string);
	});

	test("uses keyless OpenCode OIDC auth with no static OPENCODE_API_KEY secret", () => {
		expect(raw).not.toMatch(/secrets\s*(?:\.|\[\s*['"])\s*OPENCODE_API_KEY/i);
		expect(raw).toContain("https://opencode.ai/console");
		expect(raw).toContain("https://opencode.ai/console/auth/oauth/token");
		expect(raw).toContain("client_id=sk_772f2931-a578-4400-93c7-d871ccd5c991");
		expect(raw).toContain("::add-mask::$token");
	});

	test("configures isolated read-only fx profile with deepseek-v4.1-flash, high effort, and per-run OPENCODE_SESSION_ID", () => {
		expect(raw).toContain("OPENCODE_SESSION_ID");
		expect(raw).toContain("uuid.uuid4()");
		expect(raw).toContain("FX_HOME");
		expect(raw).toContain('"provider": "opencode-go"');
		expect(raw).toContain('"base_url": "https://opencode.ai/inference/go/openai/v1"');
		expect(raw).toContain('"protocol": "openai-chat-completions"');
		expect(raw).toContain('"deepseek-v4.1-flash"');
		expect(raw).toContain('"context_window": 1000000');
		expect(raw).toContain('"max_output_tokens": 384000');
		expect(raw).toContain('"supports_tool_use": true');
		expect(raw).toContain('"supports_vision": true');
		expect(raw).toContain('"effort": "high"');
		expect(raw).toContain("--effort high");
		expect(raw).toContain("--model deepseek-v4.1-flash");
		expect(raw).toContain("--no-save");
		expect(raw).toContain("--json");
		// Read-only permissions enforced in fx settings.
		expect(raw).toContain('"edit": "deny"');
		expect(raw).toContain('"bash": "deny"');
		expect(raw).toContain('"web_fetch": "deny"');
	});

	test("idempotently opens or comments on a single open 'Docs drift audit' GitHub issue only when drift is found", () => {
		expect(raw).toContain('title="Docs drift audit"');
		expect(raw).toContain("gh issue list");
		expect(raw).toContain("gh issue comment");
		expect(raw).toContain("gh issue create");
		const reportStep = parsed.jobs.audit?.steps.find((s) => s.name === "Report drift on GitHub issue");
		expect(reportStep?.if).toBe("steps.audit.outputs.status == 'drift'");
	});
});
