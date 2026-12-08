import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FINDINGS_V2_PATH, LAYOUT } from "../scripts/lib/api";
import { WINDOW_NAMES } from "../scripts/lib/api-windows";
import { CURRENT_RULES, measuredFromSchedule } from "../scripts/lib/price-rules";
import { buildDocs, generateApiReference } from "../site/scripts/docs";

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

interface SchemaDef {
	$ref?: string;
	properties?: Record<string, unknown>;
}

const SCHEDULE = JSON.parse(read("schedule.json")) as ScheduleFile;
const SERIES_SCHEMA = JSON.parse(read("schemas/api/v1/series.schema.json")) as {
	properties: { derivations: { properties: Record<string, SchemaDef> } };
	$defs: Record<string, SchemaDef>;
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

/** Resolve whether a Series derivation definition in series.schema.json exposes a `windows` property. */
function derivationHasWindows(key: string): boolean {
	const prop = SERIES_SCHEMA.properties.derivations.properties[key];
	if (!prop) return false;
	const ref = prop.$ref?.replace("#/$defs/", "");
	const def = ref ? SERIES_SCHEMA.$defs[ref] : prop;
	return Boolean(def?.properties && Object.hasOwn(def.properties, "windows"));
}

/** Extract all backtick-quoted Method keys (`<name>_v<digits>`) from a slice of Markdown. */
function methodKeysIn(text: string): string[] {
	return [...new Set(text.match(/\b[a-z]+_v[0-9]+\b/g) ?? [])].sort();
}

describe("public documentation matches structural codebase facts (Layer 1 drift checks)", () => {
	test("every published Method key in schemas/api/v1/series.schema.json is documented with no stale or extra keys", () => {
		const publishedMethods = Object.keys(SERIES_SCHEMA.properties.derivations.properties).sort();
		expect(publishedMethods.length).toBeGreaterThan(0);

		for (const [file, text] of [
			["methods.md", METHODS_DOC],
			["glossary.md", GLOSSARY_DOC],
			["from-a-question-to-a-number.md", START_HERE_DOC],
		] as const) {
			const versionsOrDoc = file === "methods.md" ? sectionOf(text, "Versions") : text;
			const documented = methodKeysIn(versionsOrDoc);
			for (const key of publishedMethods) {
				expect({ file, key, documented: documented.includes(key) }).toEqual({ file, key, documented: true });
			}
			// Guard against stale/nonexistent Method keys in the complete list in methods.md#Versions.
			if (file === "methods.md") {
				expect(documented).toEqual(publishedMethods);
			}
		}

		// Guard against stale Method-count claims.
		for (const [name, text] of [
			["methods.md", METHODS_DOC],
			["glossary.md", GLOSSARY_DOC],
		] as const) {
			expect({ name, stale: /\b(?:Two|Four|Six) Methods exist\b|\bTwo exist\b/i.test(text) }).toEqual({ name, stale: false });
		}
	});

	test("every instance_store target and benchmark in schedule.json matches glossary.md exactly", () => {
		const instanceStoreEntries = SCHEDULE.benchmarks.filter((entry) => entry.params.some((param) => param.disk === "instance_store"));
		const instanceStoreTypes = [...new Set(instanceStoreEntries.flatMap((entry) => entry.instance_types ?? []))].sort();
		const instanceStoreBenchmarks = [...new Set(instanceStoreEntries.map((entry) => entry.name))].sort();
		expect(instanceStoreTypes.length).toBeGreaterThan(1);

		const section = sectionOf(GLOSSARY_DOC, "instance store");
		const documentedTypes = [...new Set(section.match(/`[a-z][0-9][a-z0-9]*\.[a-z0-9]+`/g)?.map((m) => m.slice(1, -1)) ?? [])].sort();
		expect(documentedTypes).toEqual(instanceStoreTypes);

		const documentedBenchmarks = [...new Set([...section.matchAll(/\[([a-z0-9_]+)\]\(\/docs\/benchmarks\/\1\)/g)].map((m) => m[1] as string))].sort();
		expect(documentedBenchmarks).toEqual(instanceStoreBenchmarks);
		expect(section).not.toMatch(/only `i4i\.2xlarge`/i);
	});

	test("CURRENT_RULES version, exact active price rules, and measured.remote_regions match prices.md", () => {
		const measured = measuredFromSchedule(SCHEDULE as never);
		expect(CURRENT_RULES.version).toBeGreaterThanOrEqual(3);
		expect(measured.remote_regions?.length ?? 0).toBeGreaterThan(0);

		const rulesSection = sectionOf(PRICES_DOC, "Which prices LedgerMath keeps");
		expect(rulesSection).toContain(`Rule set version ${CURRENT_RULES.version}`);
		expect(rulesSection).toContain("`measured.remote_regions`");

		const tableRuleNames = rulesSection
			.split("\n")
			.map((line) => /^\|\s*`([a-z0-9-]+)`\s*\|/.exec(line)?.[1])
			.filter((name): name is string => Boolean(name))
			.sort();
		const activeRuleNames = CURRENT_RULES.rules.map((r) => r.name).sort();
		expect(tableRuleNames).toEqual(activeRuleNames);

		for (const remote of measured.remote_regions ?? []) {
			expect({ region: remote.region, documented: rulesSection.includes(`\`${remote.region}\``) }).toEqual({ region: remote.region, documented: true });
		}
		// Guard against stale "us-east-2 only" claims for price files.
		expect(START_HERE_DOC).not.toMatch(/Price files \(`v1\/prices\/`\) hold only public AWS On-Demand prices in `us-east-2`/);
		expect(PRICES_DOC).not.toMatch(/only transfer out of the Region to the internet appears/i);
	});

	test("Layout 4 sliding windows and Series-file windowed derivations match schemas/api/v1/series.schema.json", () => {
		expect(LAYOUT).toBe(4);
		expect(FINDINGS_V2_PATH).toBe("v1/findings-v2.json");

		const publishedMethods = Object.keys(SERIES_SCHEMA.properties.derivations.properties).sort();
		const windowedMethods = publishedMethods.filter(derivationHasWindows);
		const unwindowedMethods = publishedMethods.filter((k) => !derivationHasWindows(k));
		expect(windowedMethods.length).toBeGreaterThan(0);
		expect(unwindowedMethods).toContain("findings_v2");

		const windowsSection = sectionOf(METHODS_DOC, "Sliding windows (Layout 4)");
		const seriesStratLine = windowsSection.split("\n").find((line) => line.startsWith("- **Series-file stratification:**"));
		expect(seriesStratLine).toBeDefined();
		// Extract the first sentence (which lists the derivations that carry `windows` + `by_group`).
		const firstSentence = (seriesStratLine as string).split(". ")[0] as string;
		expect(methodKeysIn(firstSentence)).toEqual(windowedMethods);
		expect(firstSentence).not.toContain("findings_v2");

		for (const [name, text] of [
			["glossary.md", GLOSSARY_DOC],
			["methods.md", METHODS_DOC],
		] as const) {
			expect({ name, layout: text.includes(`Layout ${LAYOUT}`) || text.includes(`\`${LAYOUT}\``) }).toEqual({ name, layout: true });
			expect({ name, windowsPath: text.includes("v1/windows/") }).toEqual({ name, windowsPath: true });
			expect({ name, byGroup: text.includes("`by_group`") }).toEqual({ name, byGroup: true });
			for (const w of WINDOW_NAMES) {
				expect({ name, window: w, documented: text.includes(`\`${w}\``) || text.includes(`${w}.json`) }).toEqual({ name, window: w, documented: true });
			}
			for (const token of [FINDINGS_V2_PATH, "`cloud_step`", "`transient_spike`", "`started_at`", "`ended_at`"]) {
				expect({ name, token, documented: text.includes(token) }).toEqual({ name, token, documented: true });
			}
		}
		expect(GLOSSARY_DOC).not.toContain("set to 2 on 2026-11-26");
	});

	test("multi-AZ targets, exact scheduled Services, and Spot probe counts match schedule.json", () => {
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
		// Ensure no undocumented concrete Service tokens appear as bogus Service names in the Service section.
		const concreteServiceTokens = [
			...new Set(
				serviceSection
					.match(/`(?:s3|net_peer|ec2_api)[a-z0-9_]*`/g)
					?.map((m) => m.slice(1, -1))
					.filter((name) => !name.includes("<")) ?? [],
			),
		].sort();
		expect(concreteServiceTokens).toEqual(services);

		const spotConfigs = SCHEDULE.benchmarks
			.filter((b) => b.name === "ec2_launch_probe")
			.flatMap((b) => b.params.filter((p) => p.mode === "spot_price"));
		expect(spotConfigs.length).toBeGreaterThan(0);

		const probesSection = sectionOf(METHODS_DOC, "Method `probes`, version 1");
		expect(probesSection).toContain(`${spotConfigs.length} measured Spot`);
		const spotGlossarySection = sectionOf(GLOSSARY_DOC, "Spot probe");
		expect(spotGlossarySection).toContain(`all ${spotConfigs.length} measured`);
	});

	test("every benchmark in schedule.json has a built documentation page", () => {
		const scheduled = [...new Set(SCHEDULE.benchmarks.map((entry) => entry.name))].sort();
		expect(scheduled.length).toBeGreaterThan(0);
		const work = mkdtempSync(join(tmpdir(), "docs-drift-"));
		try {
			const addresses = new Set(buildDocs(ROOT, generateApiReference(ROOT, work)).map((page) => page.address));
			for (const name of scheduled) {
				const address = `/docs/benchmarks/${name}`;
				expect({ address, built: addresses.has(address) }).toEqual({ address, built: true });
			}
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	test("README.md mentions the current Layout and arm64 support without stale Method counts", () => {
		expect(README_DOC).toContain(`Layout ${LAYOUT}`);
		expect(README_DOC).toContain("arm64");
		expect(README_DOC).not.toMatch(/\b(?:Two|Four|Six) versioned \[Methods\]/i);
	});
});

describe("scripts/parse-docs-drift.py (Layer 2 response parser)", () => {
	function runParser(payload: unknown): { exitCode: number; stdout: string; stderr: string; body: string | null } {
		const dir = mkdtempSync(join(tmpdir(), "docs-drift-parser-"));
		try {
			const inFile = join(dir, "fx.json");
			const outFile = join(dir, "body.md");
			writeFileSync(inFile, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
			const proc = Bun.spawnSync(["python3", join(ROOT, "scripts/parse-docs-drift.py"), inFile, outFile], {
				stdout: "pipe",
				stderr: "pipe",
			});
			let body: string | null = null;
			try {
				body = readFileSync(outFile, "utf8");
			} catch {
				body = null;
			}
			return {
				exitCode: proc.exitCode,
				stdout: proc.stdout.toString("utf8").trim(),
				stderr: proc.stderr.toString("utf8").trim(),
				body,
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("accepts clean single-line response (including surrounding whitespace)", () => {
		const res = runParser({ status: "completed", final_output: "\n  STATUS: CLEAN  \n\n" });
		expect(res.exitCode).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({ status: "clean", truncated: false });
		expect(res.body).toBeNull();
	});

	test("rejects STATUS: CLEAN with extra trailing text or markdown fences", () => {
		expect(runParser({ final_output: "STATUS: CLEAN\nExtra explanation here." }).exitCode).toBe(1);
		expect(runParser({ final_output: "```\nSTATUS: CLEAN\n```" }).exitCode).toBe(1);
	});

	test("accepts STATUS: DRIFT even with leading blank lines and strips status line from body", () => {
		const res = runParser({ final_output: "\n\nSTATUS: DRIFT\n\n- Drift item 1\n- Drift item 2\n" });
		expect(res.exitCode).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({ status: "drift", truncated: false });
		expect(res.body).toBe("- Drift item 1\n- Drift item 2\n");
	});

	test("rejects bare STATUS: DRIFT with empty body and non-completed status", () => {
		expect(runParser({ final_output: "STATUS: DRIFT\n   \n" }).exitCode).toBe(1);
		expect(runParser({ status: "failed", final_output: "STATUS: CLEAN" }).exitCode).toBe(1);
	});

	test("falls back from empty string final_output to output", () => {
		const res = runParser({ final_output: "", output: "STATUS: CLEAN" });
		expect(res.exitCode).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({ status: "clean", truncated: false });
	});

	test("bounds oversized drift reports to 32,000 chars plus truncation note", () => {
		const huge = "STATUS: DRIFT\n" + "x".repeat(40_000);
		const res = runParser({ final_output: huge });
		expect(res.exitCode).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({ status: "drift", truncated: true });
		expect(res.body).toContain("_(Truncated to 32,000 characters.)_");
		expect((res.body as string).length).toBeLessThan(33_000);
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
				needs?: string | string[];
				"runs-on": string;
				permissions?: Record<string, string>;
				steps: Array<{ name?: string; id?: string; uses?: string; with?: Record<string, unknown>; run?: string; if?: string; env?: Record<string, string> }>;
			}
		>;
	};

	test("runs strictly on main via weekly cron and workflow_dispatch, never on pull_request or push", () => {
		const triggers = Object.keys(parsed.on).sort();
		expect(triggers).toEqual(["schedule", "workflow_dispatch"]);
		expect(parsed.on.schedule).toEqual([{ cron: "0 7 * * 1" }]);
		expect(raw).not.toMatch(/^\s*pull_request(?:_target)?:/m);
		expect(parsed.jobs.audit?.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
		expect(parsed.jobs.report?.needs).toBe("audit");
		expect(parsed.jobs.report?.if).toContain("needs.audit.outputs.status == 'drift'");
	});

	test("enforces least-privilege job-scoped permissions, ubuntu-24.04, persist-credentials: false, and SHA-pinned actions", () => {
		expect(parsed.permissions).toEqual({});
		expect(parsed.jobs.audit?.["runs-on"]).toBe("ubuntu-24.04");
		expect(parsed.jobs.report?.["runs-on"]).toBe("ubuntu-24.04");
		expect(parsed.jobs.audit?.permissions).toEqual({
			contents: "read",
			"id-token": "write",
		});
		expect(parsed.jobs.report?.permissions).toEqual({
			issues: "write",
		});

		const checkoutStep = parsed.jobs.audit?.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
		expect(checkoutStep?.with?.["persist-credentials"]).toBe(false);

		const usesLines = raw.split("\n").filter((line) => /^\s*(?:-\s+)?uses:/.test(line));
		expect(usesLines.length).toBeGreaterThanOrEqual(3);
		for (const line of usesLines) {
			expect(line).toMatch(/^\s*(?:-\s+)?uses: ([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/);
		}
		const checkoutPin = checkRaw.split("\n").find((line) => line.includes("actions/checkout@"))?.trim();
		expect(checkoutPin).toBeDefined();
		expect(raw).toContain(checkoutPin as string);
	});

	test("installs a pinned, SHA-256-verified fx binary before any OIDC token exchange", () => {
		expect(raw).not.toContain("fx.sh/setup.sh");
		const steps = parsed.jobs.audit?.steps ?? [];
		const installIdx = steps.findIndex((s) => s.name === "Install pinned fx");
		const auditIdx = steps.findIndex((s) => s.id === "audit");
		expect(installIdx).toBeGreaterThan(0);
		expect(auditIdx).toBeGreaterThan(installIdx);
		const installStep = steps[installIdx];
		expect(installStep?.env?.FX_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
		expect(installStep?.env?.FX_SHA256).toMatch(/^[0-9a-f]{64}$/);
		expect(installStep?.run).toContain("sha256sum -c -");
	});

	test("scopes keyless OpenCode OIDC token strictly to the audit step and validates non-empty tokens", () => {
		expect(raw).not.toMatch(/secrets\s*(?:\.|\[\s*['"])\s*OPENCODE_API_KEY/i);
		expect(raw).not.toContain('OPENCODE_API_KEY=$token" >> "$GITHUB_ENV"');
		expect(raw).toContain("https://opencode.ai/console");
		expect(raw).toContain("https://opencode.ai/console/auth/oauth/token");
		expect(raw).toContain("client_id=sk_772f2931-a578-4400-93c7-d871ccd5c991");
		expect(raw).toContain(".value | strings | select(length > 0)");
		expect(raw).toContain(".access_token | strings | select(length > 0)");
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
		expect(raw).toContain('"edit": "deny"');
		expect(raw).toContain('"bash": "deny"');
		expect(raw).toContain('"web_fetch": "deny"');
	});

	test("uses paginated gh api lookup with HTML marker and exact title to update a single open issue", () => {
		expect(raw).toContain('title="Docs drift audit"');
		expect(raw).toContain("<!-- ledgermath:docs-drift-audit -->");
		expect(raw).toContain("gh api --paginate");
		expect(raw).toContain("select(.pull_request == null)");
		expect(raw).toContain("gh issue comment");
		expect(raw).toContain("gh issue create");
	});
});
