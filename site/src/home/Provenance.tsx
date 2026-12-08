// A drawer's Code & config, opened from the toggle at the left of its foot (Inspector.tsx's
// MethodProvenanceBar): the proof (the benchmark's documentation, the Series file, its newest Run,
// the price file AWS's figure comes from), the measured code (./excerpts.ts, verbatim, the excerpt
// for the Series' params and the machine's architecture), what the Series fixed (its benchmark,
// build, target, Service and params, as the Series file gives them), and one plain line of what
// the figures rest on. The code is coloured at build time (scripts/excerpts.ts): no highlighter
// ships, and no excerpt's text but the colours'.
import { For, Show } from "solid-js";
import { COST_UNITS, formatCount, type TimetableCell, type TimetableRow } from "../data";
import { regionOf } from "../data/tree";
import { RUN_ID, runPath } from "../runs/address";
import { CODE } from "virtual:ledgermath-excerpts";
import { excerptId, isArm, pathTaken } from "./excerpts";
import { basisFigure } from "../data/corecost";
import { coreUnit, usd } from "./format";
import { factsChangedAcross } from "./groupview";

type Loose = Record<string, any>;

/** prices/2026/12/02/aws.json, as an economics v1 citation names it, is served at /v1/prices/2026-12-02.json. */
function priceFileUrl(path: unknown): string | null {
	const m = /^prices\/(\d{4})\/(\d{2})\/(\d{2})\/aws\.json$/.exec(String(path ?? ""));
	return m ? `https://api.ledgermath.com/v1/prices/${m[1]}-${m[2]}-${m[3]}.json` : null;
}

/** An economics formula with its long decimals cut: 0.3187967123287671 to 0.31880, 3246.4976 to 3,246. */
const shortFormula = (formula: string) =>
	formula.replace(/\d+\.\d{5,}/g, (n) => {
		const v = Number(n);
		return v >= 100 ? formatCount(Math.round(v)).full : String(Number(v.toPrecision(5)));
	});

const plural = (n: number, one: string, many: string) => `${formatCount(n).full} ${n === 1 ? one : many}`;

const said = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

export function Provenance(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose; docs: string }) {
	const derivation = () => props.file().derivations?.[props.cell().method] as Loose | undefined;
	const runsV1 = () => props.file().derivations?.runs_v1 as Loose | undefined;
	const ratio = () => (props.row.cost ? (props.file().derivations?.economics_v1?.ratios?.[props.row.cost] as Loose | null | undefined) : null);
	/** The cost per physical core over every Run, where the API gives one (a single-threaded CPU Series, ../data/corecost.ts). */
	const coreRatio = () => (props.row.cost ? (basisFigure(props.file().derivations?.economics_v1?.per_physical_core, props.row.cost) as Loose | null | undefined) : null);
	const target = () => (props.file().target ?? {}) as Loose;
	const region = () => (target().region as string | undefined) ?? regionOf({ target: target() } as never);
	const params = () => (props.file().params ?? {}) as Loose;
	const newestPoint = () => {
		const pts = ((derivation()?.newest_points ?? runsV1()?.newest_points ?? []) as Loose[]).filter((p) => p.evidence);
		return pts.length ? pts[pts.length - 1]! : null;
	};
	const newest = () => (newestPoint()?.evidence as string | undefined) ?? null;
	/** The newest Run in the inspector (/runs/<id>), a page change in place. */
	const newestRun = () => {
		const run = newestPoint()?.run;
		return typeof run === "string" && RUN_ID.test(run) ? runPath(run) : null;
	};
	const priceFile = () => priceFileUrl(((ratio()?.citations ?? []) as Loose[])[0]?.price_file);
	const code = () => {
		const instanceType = String(target().instance_type ?? "");
		const points = (derivation()?.newest_points ?? runsV1()?.newest_points ?? []) as Loose[];
		const recorded = props.file().path_taken ?? points[points.length - 1]?.path_taken;
		const id = excerptId(String(props.file().benchmark ?? props.row.benchmark), params(), isArm(instanceType), pathTaken(instanceType, recorded));
		return id ? CODE[id] : undefined;
	};

	/** What the Series fixed, by the Series file's own names: its params under params. */
	const config = () => {
		const f = props.file();
		const t = target();
		const lines: [string, string][] = [["benchmark", String(f.benchmark ?? props.row.benchmark)]];
		if (f.build) lines.push(["build", String(f.build)]);
		if (t.instance_type) lines.push(["instance", String(t.instance_type)]);
		if (region()) lines.push(["region", region()!]);
		if (t.availability_zone_id) lines.push(["az", String(t.availability_zone_id)]);
		if (f.service) lines.push(["service", String(f.service)]);
		for (const [key, value] of Object.entries(params())) lines.push([`params.${key}`, said(value)]);
		return lines;
	};

	const summary = () => {
		const parts: string[] = [];
		const t = target();
		const where = [t.instance_type, region() ? `in ${region()}` : null, t.availability_zone_id ? `(${t.availability_zone_id})` : null].filter(Boolean).join(" ");
		if (where) parts.push(where);
		const counted: number = derivation()?.counted_runs ?? props.cell().counted;
		const failed: number = derivation()?.failed_runs ?? props.cell().failed;
		parts.push(plural(counted, "clean run", "clean runs") + (failed > 0 ? `, ${formatCount(failed).full} failed` : ""));
		const g = derivation()?.groups ?? runsV1()?.groups;
		const groups = Array.isArray(g) ? g.length : typeof g === "number" ? g : props.cell().groups;
		const changed = Array.isArray(g) ? factsChangedAcross(g) : [];
		if (groups === 1) parts.push("same binary & kernel");
		else if (groups > 1) parts.push(`${formatCount(groups).full} groups${changed.length ? ` (${changed.join(", ")})` : ""}`);
		const r = ratio();
		const c = coreRatio();
		if (c?.covered && props.row.cost) parts.push(`$${usd(c.value).short} ${coreUnit(props.row.cost)}`);
		else if (r?.covered && props.row.cost) parts.push(`$${usd(r.value).short} ${COST_UNITS[props.row.cost].short}${props.cell().core ? " whole box" : ""}`);
		return parts.join(" · ");
	};
	/** The formulas of the cost over every Run: per physical core where the API gives one, then the whole box's. */
	const priceMath = () => {
		const out: { label: string; formula: string }[] = [];
		const c = coreRatio();
		if (c?.covered && typeof c.formula === "string") out.push({ label: "Price per physical core", formula: shortFormula(c.formula) });
		const r = ratio();
		if (r?.covered && typeof r.formula === "string") out.push({ label: out.length > 0 || props.cell().core ? "Price, whole box" : "Price", formula: shortFormula(r.formula) });
		return out;
	};

	return (
		<section class="pv" aria-label="Code & config">
			<div class="pv-head">
				<h3>Code &amp; config</h3>
				<span class="pv-links">
					<a href={props.docs}>Benchmark docs</a>
					<a href={props.cell().url} target="_blank" rel="noopener">
						Series JSON
					</a>
					<Show when={newestRun()}>{(u) => <a href={u()}>Latest run</a>}</Show>
					<Show when={newest()}>
						{(u) => (
							<a href={u()} target="_blank" rel="noopener">
								Latest run JSON
							</a>
						)}
					</Show>
					<Show when={priceFile()}>
						{(u) => (
							<a href={u()} target="_blank" rel="noopener">
								AWS price file
							</a>
						)}
					</Show>
				</span>
			</div>
			<div class="pv-body">
				<Show when={code()}>{(e) => <CodeExcerpt e={e()} />}</Show>
				<div class="pv-env">
					<h4>Configuration</h4>
					<ul>
						<For each={config()}>
							{([k, v]) => (
								<li>
									<span class="muted">{k}</span>
									<span>{v}</span>
								</li>
							)}
						</For>
					</ul>
				</div>
			</div>
			<p class="pv-summary">{summary()}</p>
			<For each={priceMath()}>
				{(m) => (
					<p class="pv-price muted">
						{m.label}: {m.formula}
					</p>
				)}
			</For>
		</section>
	);
}

type Excerpt = (typeof CODE)[string];

/** The measured code, as the build coloured it: its lines, and a link to the range on GitHub. */
export function CodeExcerpt(props: { e: Excerpt }) {
	return (
		<a class="pv-code" href={props.e.href} target="_blank" rel="noopener" aria-label={`Measured code: ${props.e.path}, lines ${props.e.from} to ${props.e.to}, on GitHub`}>
			<span class="pv-code-bar">
				<span>
					{props.e.path} · L{props.e.from}–L{props.e.to} (excerpt)
				</span>
				<span>Open on GitHub ↗</span>
			</span>
			{/* Focusable, so a keyboard can scroll a long line into view. */}
			<pre tabindex="0">
				<For each={props.e.lines}>
					{(l) =>
						l === null ? (
							<span class="pv-ln gap">
								<span class="pv-no" />
								<span>{"// …"}</span>
							</span>
						) : (
							<span class="pv-ln">
								<span class="pv-no">{l[0]}</span>
								<span>
									{/* [text] in the page's colour, [text, light, dark] in GitHub's. */}
									<For each={l[1]}>{(t) => (t.length === 1 ? t[0] : <span class="tk" style={{ "--l": t[1], "--d": t[2] }}>{t[0]}</span>)}</For>
								</span>
							</span>
						)
					}
				</For>
			</pre>
		</a>
	);
}
