// A drawer's Provenance, always shown across its foot: the proof (the benchmark's documentation,
// the Series file, its newest Run, the price file AWS's figure comes from), the measured code
// (./excerpts.ts, verbatim), what the Series fixed (its benchmark, target, Service and params,
// as the Series file gives them), and one plain line of what the figures rest on. Prototyped on
// one row (Inspector.tsx's PROVENANCE_ROWS), where MethodProvenanceBar's toggle opens it in place
// of Details. The code is coloured at build time (scripts/excerpts.ts): no highlighter ships.
import { For, Show } from "solid-js";
import { COST_UNITS, formatCount, type TimetableCell, type TimetableRow } from "../data";
import { regionOf } from "../data/tree";
import { HIGHLIGHTED } from "virtual:ledgermath-excerpts";
import { type Excerpt, EXCERPTS, githubUrl } from "./excerpts";
import { rate, said, usd } from "./format";

type Loose = Record<string, any>;

/** prices/2026/12/02/aws.json, as an economics v1 citation names it, is served at /v1/prices/2026-12-02.json. */
function priceFileUrl(path: unknown): string | null {
	const m = /^prices\/(\d{4})\/(\d{2})\/(\d{2})\/aws\.json$/.exec(String(path ?? ""));
	return m ? `https://api.ledgermath.com/v1/prices/${m[1]}-${m[2]}-${m[3]}.json` : null;
}

/** auth to AUTH, object_bytes to OBJECT_BYTES. */
const upperSnake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();

const plural = (n: number, one: string, many: string) => `${formatCount(n).full} ${n === 1 ? one : many}`;

export function Provenance(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose; docs: string }) {
	const derivation = () => props.file().derivations?.[props.cell().method] as Loose | undefined;
	const runsV1 = () => props.file().derivations?.runs_v1 as Loose | undefined;
	const ratio = () => (props.row.cost ? (props.file().derivations?.economics_v1?.ratios?.[props.row.cost] as Loose | null | undefined) : null);
	const target = () => (props.file().target ?? {}) as Loose;
	const region = () => (target().region as string | undefined) ?? regionOf({ target: target() } as never);
	const newest = () => {
		const pts = ((derivation()?.newest_points ?? runsV1()?.newest_points ?? []) as Loose[]).filter((p) => p.evidence);
		return pts.length ? (pts[pts.length - 1]!.evidence as string) : null;
	};
	const priceFile = () => priceFileUrl(((ratio()?.citations ?? []) as Loose[])[0]?.price_file);
	const excerpt = (): Excerpt | undefined => EXCERPTS[props.row.benchmark];

	const env = () => {
		const f = props.file();
		const t = target();
		const lines: [string, string][] = [
			["LM_BENCHMARK", String(f.benchmark ?? props.row.benchmark)],
			["LM_TARGET_INSTANCE", String(t.instance_type ?? "")],
		];
		if (region()) lines.push(["LM_TARGET_REGION", region()!]);
		if (t.availability_zone_id) lines.push(["LM_TARGET_AZ", String(t.availability_zone_id)]);
		if (f.service) lines.push(["LM_SERVICE", String(f.service)]);
		for (const [key, value] of Object.entries((f.params ?? {}) as Loose)) lines.push([`LM_PARAM_${upperSnake(key)}`, typeof value === "string" ? value : JSON.stringify(value)]);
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
		const groups = Array.isArray(derivation()?.groups) ? (derivation()!.groups as unknown[]).length : props.cell().groups;
		if (groups === 1) parts.push("same binary & kernel");
		else if (groups > 1) parts.push(`across ${formatCount(groups).full} builds/kernels`);
		const r = ratio();
		const key = props.row.cost;
		if (r?.covered && key) {
			const value = `$${usd(r.value).short} ${COST_UNITS[key].short}`;
			const hourly = props.cell().totalUsdPerHour;
			parts.push(key === "usd_per_gb_s" && hourly != null && props.cell().rate != null ? `$${usd(hourly).short}/h ÷ ${said(rate(props.cell().rate!))} = ${value}` : value);
		}
		return parts.join(" · ");
	};

	return (
		<section class="pv" aria-label="Code & config">
			<div class="pv-head">
				<h3>Code &amp; config</h3>
				<span class="pv-links">
					<a href={props.docs}>Benchmark docs</a>
					<a href={props.cell().url}>Series JSON</a>
					<Show when={newest()}>{(u) => <a href={u()}>Latest run JSON</a>}</Show>
					<Show when={priceFile()}>{(u) => <a href={u()}>AWS price file</a>}</Show>
				</span>
			</div>
			<div class="pv-body">
				<Show when={excerpt()}>
					{(e) => (
						<a class="pv-code" href={githubUrl(e())} target="_blank" rel="noopener" aria-label={`Measured code: ${e().path}, lines ${e().from} to ${e().to}, on GitHub`}>
							<span class="pv-code-bar">
								<span>
									{e().path} · L{e().from}–L{e().to} (excerpt)
								</span>
								<span>Open on GitHub ↗</span>
							</span>
							<pre>
								<For each={e().lines}>
									{(l, i) =>
										"gap" in l ? (
											<span class="pv-ln gap">
												<span class="pv-no" />
												<span>{"// …"}</span>
											</span>
										) : (
											<span class="pv-ln">
												<span class="pv-no">{l.line}</span>
												<span>
													{/* Syntax colours from the build (scripts/excerpts.ts): [text] in the page's colour, [text, light, dark] in GitHub's. */}
													<For each={HIGHLIGHTED[props.row.benchmark]?.[i()] ?? [[l.text] as const]}>
														{(t) => (t.length === 1 ? t[0] : <span class="tk" style={{ "--l": t[1], "--d": t[2] }}>{t[0]}</span>)}
													</For>
												</span>
											</span>
										)
									}
								</For>
							</pre>
						</a>
					)}
				</Show>
				<div class="pv-env">
					<h4>Environment &amp; parameters</h4>
					<ul>
						<For each={env()}>
							{([k, v]) => (
								<li>
									<span class="muted">{k}=</span>
									{v}
								</li>
							)}
						</For>
					</ul>
				</div>
			</div>
			<p class="pv-summary">{summary()}</p>
		</section>
	);
}
