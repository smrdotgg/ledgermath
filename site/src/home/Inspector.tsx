// The drawer under a timetable row: the row's Series, fetched whole from the data API when the
// reader opens it (https://api.ledgermath.com allows any origin), and drawn from what the file
// holds: the pooled histogram of every counted Run's operations (ops v1) or requests (requests v1
// and v2), in the bins Method requests v1 defines (binLower and binWidth, imported from the Method
// itself, so the page's bins are the Method's); the medians of a request's phases; for a benchmark
// timed as a loop (runs v1 alone), the spread across Runs and the newest Runs; and where every
// figure came from (Method, Runs, split facts, the file's address, the Run's evidence, and the
// prices economics v1 cites). Nothing here computes a statistic: positions and bar heights are
// drawing, and every number printed is one the file holds, in another unit at most.
import { createEffect, createSignal, For, Show } from "solid-js";
import { binLower, binWidth } from "../../../methods/requests/v1/numbers";
import { type CostKey, COST_UNITS, formatCount, formatDuration, formatMoment, type PageMachine, type TimetableCell, type TimetableRow } from "../data";
import { duration, exactly, logShare, said, usd } from "./format";

type Loose = Record<string, any>;

export type Load = { state: "loading" } | { state: "ok"; file: Loose } | { state: "error"; message: string };

/** The Series files this tab has fetched, each once (until a failed one is asked for again). */
export function createLoader() {
	const [files, setFiles] = createSignal<Record<string, Load>>({});
	const asked = new Map<string, Promise<unknown>>();
	const put = (url: string, load: Load) => setFiles((now) => ({ ...now, [url]: load }));
	const ensure = (url: string) => {
		if (asked.has(url)) return;
		put(url, { state: "loading" });
		asked.set(
			url,
			fetch(url, { mode: "cors", credentials: "omit" })
				.then((response) => {
					if (!response.ok) throw new Error(`the API answered ${response.status} ${response.statusText}`.trim());
					return response.json();
				})
				.then(
					(file: Loose) => put(url, { state: "ok", file }),
					(error: unknown) => {
						asked.delete(url);
						put(url, { state: "error", message: error instanceof Error ? error.message : String(error) });
					},
				),
		);
	};
	return { files, ensure };
}
export type Loader = ReturnType<typeof createLoader>;

const METHOD_NAMES: Record<string, string> = { ops_v1: "ops v1", requests_v1: "requests v1", requests_v2: "requests v2", runs_v1: "runs v1" };

export function Inspector(props: { row: TimetableRow; cell: () => TimetableCell; host: () => PageMachine; loader: Loader; docs: string }) {
	const row = props.row;
	createEffect(
		() => props.cell().url,
		(url) => props.loader.ensure(url),
	);
	const load = (): Load => props.loader.files()[props.cell().url] ?? { state: "loading" };
	const file = (): Loose | null => {
		const l = load();
		return l.state === "ok" ? l.file : null;
	};

	return (
		<div class="inspector">
			<p class="ins-head">
				<span>Series {props.cell().id}</span>
				<span>
					{props.host().instanceType}
					{props.cell().az ? ` · ${props.cell().az}` : ""}
				</span>
				{props.cell().newestRunStartedAt && (
					<span title={formatMoment(props.cell().newestRunStartedAt!).full}>newest Run {formatMoment(props.cell().newestRunStartedAt!).longDate}</span>
				)}
			</p>
			<Show when={load().state !== "ok"}>
				<div class="ins-wait" role="status">
					{load().state === "error" ? (
						<p>
							Could not fetch the Series' file ({(load() as { message: string }).message}).{" "}
							<a href={props.cell().url} target="_blank" rel="noopener">
								Open it
							</a>{" "}
							or{" "}
							<button type="button" class="link" onClick={() => props.loader.ensure(props.cell().url)}>
								try again
							</button>
							.
						</p>
					) : (
						<p>Fetching {props.cell().url}…</p>
					)}
				</div>
			</Show>
			<Show when={file()}>
				{(f) => (
					<>
						<div class="ins-body">
							<div class="ins-main">
								<Distribution row={row} cell={props.cell} file={f} />
							</div>
							<div class="ins-side">
								<Show when={props.cell().method === "requests_v1" || props.cell().method === "requests_v2"}>
									<Phases row={row} derivation={() => f().derivations?.[props.cell().method] as Loose} />
								</Show>
								<NewestRuns row={row} file={f} />
								<Show when={row.cost}>
									<Economics costKey={row.cost!} economics={() => f().derivations?.economics_v1 as Loose | undefined} />
								</Show>
							</div>
						</div>
						<MethodProvenanceBar row={row} cell={props.cell} file={f} docs={props.docs} />
					</>
				)}
			</Show>
		</div>
	);
}

// ---------------------------------------------------------------- the distribution

type Mark = { name: string; ns: number };

function Distribution(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose }) {
	// Which tally to draw: the row's ops metric, or the request's total; a file with others offers them too.
	const tallies = (): { name: string; t: Loose }[] => {
		const c = props.cell();
		const d = props.file().derivations?.[c.method] as Loose | undefined;
		if (!d) return [];
		if (c.method === "ops_v1") {
			const metrics = (d.pool?.metrics ?? {}) as Record<string, Loose>;
			const names = Object.keys(metrics).sort((a, b) => (a === props.row.metric ? -1 : b === props.row.metric ? 1 : a.localeCompare(b)));
			return names.map((name) => ({ name, t: metrics[name]! }));
		}
		if (c.method === "requests_v1" || c.method === "requests_v2") {
			const phases = (d.pool?.phases ?? {}) as Record<string, Loose>;
			const names = Object.keys(phases).sort((a, b) => (a === "total" ? -1 : b === "total" ? 1 : 0));
			return names.map((name) => ({ name, t: phases[name]! }));
		}
		return [];
	};
	const [chosen, setChosen] = createSignal<string | null>(null);
	const current = () => tallies().find((x) => x.name === chosen()) ?? tallies()[0] ?? null;

	return (
		<Show when={props.cell().method !== "runs_v1"} fallback={<RunsSpread row={props.row} cell={props.cell} file={props.file} />}>
			<Show when={current()} fallback={<p class="muted">The file has no pooled histogram for this Series yet: no counted Run gave one.</p>}>
				{(cur) => {
					const ops = () => props.cell().method === "ops_v1";
					const t = () => cur().t;
					const marks = (): Mark[] =>
						(ops()
							? [
									["P50", t().p50_ns],
									["P90", t().p90_ns],
									["P95", t().p95_ns],
									["P99", t().p99_ns],
									["P99.9", t().p99_9_ns],
								]
							: [
									["P50", t().p50],
									["P90", t().p90],
									["P95", t().p95],
									["P99", t().p99],
									["P99.9", t()["p99.9"]],
								]
						).flatMap(([name, ns]) => (typeof ns === "number" ? [{ name: name as string, ns }] : []));
					const missing = () => ["P50", "P90", "P95", "P99", "P99.9"].filter((n) => !marks().some((m) => m.name === n));
					const count = (): number => t().count ?? 0;
					const min = (): number | null => (ops() ? t().min_ns : t().min) ?? null;
					const max = (): number | null => (ops() ? t().max_ns : t().max) ?? null;
					return (
						<>
							<div class="ins-title">
								<h3>{ops() ? "Every operation, pooled across counted Runs" : "Every request, pooled across counted Runs"}</h3>
								<Show when={tallies().length > 1}>
									<div class="seg" role="group" aria-label={ops() ? "Metric" : "Phase"}>
										<For each={tallies()}>
											{(x) => (
												<button type="button" aria-pressed={cur().name === x.name ? "true" : "false"} onClick={() => setChosen(x.name)}>
													{x.name}
												</button>
											)}
										</For>
									</div>
								</Show>
							</div>
							<Show when={Array.isArray(t().histogram) && t().histogram.length > 0} fallback={<p class="muted">The file gives no histogram for {cur().name}.</p>}>
								<LatencyHistogram bins={t().histogram as [number, number][]} marks={marks()} />
							</Show>
							<p class="ins-facts">
								<span>{formatCount(count()).full} {ops() ? "operations" : "requests"}</span>
								{min() !== null && <span title={exactly(formatDuration(min()!))}>min {said(formatDuration(min()!))}</span>}
								{max() !== null && <span title={exactly(formatDuration(max()!))}>max {said(formatDuration(max()!))}</span>}
								{ops() && typeof t().overflow === "number" && <span>overflow {formatCount(t().overflow).full}</span>}
								<span>{formatCount(t().runs ?? props.cell().counted).full} Runs</span>
							</p>
							<Show when={missing().length > 0}>
								<p class="muted small">
									{missing().join(", ")} not reported: the Method gives the q-th per-mille percentile of n times only when n × (1000 − q) ≥ 1000.
								</p>
							</Show>
						</>
					);
				}}
			</Show>
		</Show>
	);
}

/** Nice round numbers between LO and HI for a linear axis: 1, 2 or 5 times a power of ten apart. */
function linearTicks(lo: number, hi: number, want = 5): number[] {
	const span = hi - lo;
	if (!(span > 0)) return [lo];
	const raw = span / want;
	const p = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
	const out: number[] = [];
	for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Number(v.toPrecision(12)));
	return out;
}

/** Decades, and 2× and 5× each, between LO and HI. */
function logTicks(lo: number, hi: number): number[] {
	const out: number[] = [];
	for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
		for (const m of [1, 2, 5]) {
			const v = m * 10 ** e;
			if (v >= lo && v <= hi) out.push(Number(v.toPrecision(12)));
		}
	}
	return out;
}

const W = 1000;
const H = 180;

export function LatencyHistogram(props: { bins: [number, number][]; marks: Mark[] }) {
	const [log, setLog] = createSignal(true);
	const bars = () => props.bins.map(([bin, count]) => ({ lo: binLower(bin), hi: binLower(bin) + binWidth(bin), count }));
	const domain = () => {
		const b = bars();
		let lo = b[0]!.lo;
		let hi = b[b.length - 1]!.hi;
		for (const m of props.marks) {
			lo = Math.min(lo, m.ns);
			hi = Math.max(hi, m.ns);
		}
		lo = Math.max(lo, 1);
		if (log()) {
			const l0 = Math.log10(lo);
			const l1 = Math.log10(hi);
			const pad = Math.max((l1 - l0) * 0.04, 0.02);
			return { lo: 10 ** (l0 - pad), hi: 10 ** (l1 + pad) };
		}
		const pad = (hi - lo) * 0.04 || lo * 0.05;
		return { lo: Math.max(0, lo - pad), hi: hi + pad };
	};
	const x = (v: number) => {
		const d = domain();
		return log() ? logShare(v, Math.log10(d.lo), Math.log10(d.hi)) : (v - d.lo) / (d.hi - d.lo);
	};
	const path = () => {
		const b = bars();
		const most = Math.max(...b.map((bar) => bar.count));
		return b
			.map((bar) => {
				const x0 = x(bar.lo) * W;
				const x1 = Math.max(x(bar.hi) * W, x0 + 1.2);
				const h = Math.max((bar.count / most) * (H - 4), 1.5);
				return `M${x0.toFixed(2)} ${H}V${(H - h).toFixed(2)}H${x1.toFixed(2)}V${H}Z`;
			})
			.join("");
	};
	const ticks = () => {
		const d = domain();
		return (log() ? logTicks(d.lo, d.hi) : linearTicks(d.lo, d.hi)).map((v) => ({ v, at: x(v) }));
	};
	return (
		<figure class="hist">
			<div class="hist-tools">
				<span class="muted small">Count per bin · 64 bins per doubling</span>
				<div class="seg" role="group" aria-label="Scale of the time axis">
					<button type="button" aria-pressed={log() ? "false" : "true"} onClick={() => setLog(false)}>
						Linear X
					</button>
					<button type="button" aria-pressed={log() ? "true" : "false"} onClick={() => setLog(true)}>
						Log X
					</button>
				</div>
			</div>
			<div class="hist-plot">
				<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
					<path class="hist-bars" d={path()} />
				</svg>
				<For each={props.marks}>
					{(m, i) => (
						<span class={`hist-mark row${i() % 3}`} style={{ left: `${(x(m.ns) * 100).toFixed(3)}%` }}>
							<span>{m.name}</span>
						</span>
					)}
				</For>
			</div>
			<div class="hist-axis" aria-hidden="true">
				<For each={ticks()}>
					{(t) => (
						<span style={{ left: `${(t.at * 100).toFixed(3)}%` }}>
							{formatDuration(t.v, { significant: 3 }).short} {formatDuration(t.v).unit}
						</span>
					)}
				</For>
			</div>
			<figcaption class="hist-legend">
				<For each={props.marks}>
					{(m) => (
						<span title={exactly(formatDuration(m.ns))}>
							<b>{m.name}</b> {said(formatDuration(m.ns))}
						</span>
					)}
				</For>
			</figcaption>
		</figure>
	);
}

// ---------------------------------------------------------------- a loop's Runs

function RunsSpread(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose }) {
	const r = () => props.cell().runs;
	const points = (): Loose[] => ((props.file().derivations?.runs_v1?.newest_points ?? []) as Loose[]).filter((p) => p.counted && typeof p.time_per_repetition_ns === "number");
	const domain = () => {
		const vs = points().map((p) => p.time_per_repetition_ns as number);
		const q = r();
		for (const v of [q?.p5, q?.p95, q?.p50]) if (typeof v === "number") vs.push(v);
		if (vs.length === 0) return null;
		const lo = Math.min(...vs);
		const hi = Math.max(...vs);
		const pad = (hi - lo) * 0.08 || lo * 0.01 || 1;
		return { lo: lo - pad, hi: hi + pad };
	};
	const x = (v: number) => {
		const d = domain()!;
		return ((v - d.lo) / (d.hi - d.lo)) * 100;
	};
	const quantiles = () =>
		(
			[
				["P5", r()?.p5],
				["P50", r()?.p50],
				["P95", r()?.p95],
			] as const
		).flatMap(([name, v]) => (typeof v === "number" ? [{ name, v }] : []));
	return (
		<>
			<div class="ins-title">
				<h3>Across counted Runs: each Run's median time per {props.row.perCount ? props.row.perCount.of : (props.row.per ?? "repetition")}</h3>
			</div>
			<p class="muted small">This benchmark times a loop, not single operations, so the data have no per-operation histogram: each Run gives one figure (runs v1).</p>
			<Show when={domain()} fallback={<p class="muted">No counted Run yet.</p>}>
				<div class="spread" aria-hidden="true">
					<span class="spread-axis" />
					<For each={points()}>{(p) => <span class="spread-dot" style={{ left: `${x(p.time_per_repetition_ns).toFixed(3)}%` }} />}</For>
					<For each={quantiles()}>
						{(q) => (
							<span class="spread-mark" style={{ left: `${x(q.v).toFixed(3)}%` }}>
								<span>{q.name}</span>
							</span>
						)}
					</For>
				</div>
				<p class="hist-legend">
					<For each={quantiles()}>
						{(q) => (
							<span title={exactly(duration(q.v, props.row))}>
								<b>{q.name}</b> {said(duration(q.v, props.row))}
							</span>
						)}
					</For>
					<span>
						{formatCount(r()?.count ?? 0).full} counted Runs · dots: the newest {formatCount(points().length).full}
					</span>
				</p>
			</Show>
		</>
	);
}

// ---------------------------------------------------------------- a request's phases

const PHASES = ["dns", "connect", "tls", "send", "first_byte", "headers", "body"];

function Phases(props: { row: TimetableRow; derivation: () => Loose | undefined }) {
	const phases = () => {
		const all = (props.derivation()?.pool?.phases ?? {}) as Record<string, Loose>;
		return PHASES.flatMap((name) => (all[name] && typeof all[name]!.p50 === "number" ? [{ name, p50: all[name]!.p50 as number }] : []));
	};
	const sum = () => phases().reduce((s, p) => s + p.p50, 0);
	return (
		<Show when={phases().length > 0}>
			<section class="phases">
				<h3>Phases of a request · P50 each</h3>
				<div class="phase-bar" aria-hidden="true">
					<For each={phases()}>{(p, i) => <span class={`ph ph${i() % 4}`} style={{ "flex-grow": String(p.p50 / sum()) }} />}</For>
				</div>
				<ul class="phase-list">
					<For each={phases()}>
						{(p, i) => (
							<li title={exactly(formatDuration(p.p50))}>
								<span class={`sw ph${i() % 4}`} />
								<span>{p.name}</span>
								<span>{said(formatDuration(p.p50))}</span>
							</li>
						)}
					</For>
				</ul>
				<p class="muted small">Each phase's own median: medians do not add up to the total's.</p>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- the newest Runs

function failureText(failure: unknown): string {
	if (typeof failure === "string") return failure;
	if (failure && typeof failure === "object") {
		const f = failure as Loose;
		const reasons = Array.isArray(f.reasons) ? f.reasons : null;
		if (reasons && reasons.length > 0) return String(reasons[0]);
		return JSON.stringify(failure).slice(0, 200);
	}
	return "failed";
}

function NewestRuns(props: { row: TimetableRow; file: () => Loose }) {
	const points = (): Loose[] => ((props.file().derivations?.runs_v1?.newest_points ?? []) as Loose[]).slice(-5).reverse();
	return (
		<Show when={points().length > 0}>
			<section class="runs">
				<h3>Newest Runs · each Run's median (runs v1)</h3>
				<ul>
					<For each={points()}>
						{(p) => {
							const at = formatMoment(p.started_at);
							return (
								<li>
									<a href={p.evidence} title={`${at.full} · Run ${p.run}`}>
										{at.date} {at.minute}
									</a>
									<span class="muted">group {p.group ?? "—"}</span>
									{p.counted && typeof p.time_per_repetition_ns === "number" ? (
										<span title={exactly(duration(p.time_per_repetition_ns, props.row))}>{said(duration(p.time_per_repetition_ns, props.row))}</span>
									) : (
										<span class="fail" title={failureText(p.failure)}>
											failed
										</span>
									)}
								</li>
							);
						}}
					</For>
				</ul>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- what it costs, and the prices cited

function Economics(props: { costKey: CostKey; economics: () => Loose | undefined }) {
	const ratio = () => props.economics()?.ratios?.[props.costKey] as Loose | null | undefined;
	return (
		<section class="econ">
			<h3>Unit cost · economics v1</h3>
			<Show when={ratio()} fallback={<p class="muted small">{props.economics()?.reason ?? `economics v1 gives no ${props.costKey} for this Series`}.</p>}>
				{(r) => (
					<Show when={r().covered} fallback={<p class="muted small">Not covered: {r().reason ?? "the Method says why in the file"}.</p>}>
						<p title={`${usd(r().value).full} ${r().unit}`}>
							${usd(r().value).short} <span class="muted">{COST_UNITS[props.costKey].short}</span>
						</p>
						<p class="muted small">{r().formula}</p>
						<ul class="cites">
							<For each={(r().citations ?? []) as Loose[]}>
								{(c) => (
									<li class="small" title={`rate code ${c.rate_code} · rule ${c.rule}`}>
										SKU {c.sku} · ${String(c.price_usd)} per {c.unit} · {c.price_file}
									</li>
								)}
							</For>
						</ul>
					</Show>
				)}
			</Show>
		</section>
	);
}

// ---------------------------------------------------------------- where it came from

export function MethodProvenanceBar(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose; docs: string }) {
	const derivation = () => props.file().derivations?.[props.cell().method] as Loose | undefined;
	const runsV1 = () => props.file().derivations?.runs_v1 as Loose | undefined;
	const method = () => {
		const m = derivation()?.method;
		return m ? `${m.name} v${m.version}` : METHOD_NAMES[props.cell().method];
	};
	const split = () => ((runsV1()?.split_on ?? []) as Loose[]).map((s) => s.fact as string);
	const groups = () => (Array.isArray(runsV1()?.groups) ? (runsV1()!.groups as unknown[]).length : props.cell().groups);
	const newest = () => {
		const pts = ((derivation()?.newest_points ?? runsV1()?.newest_points ?? []) as Loose[]).filter((p) => p.evidence);
		return pts.length ? pts[pts.length - 1]! : null;
	};
	const [copied, setCopied] = createSignal("");
	const copy = () => {
		const url = props.cell().url;
		const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
		if (!clip) return setCopied("Select the address to copy it.");
		clip.writeText(url).then(
			() => setCopied("Copied."),
			() => setCopied("Could not copy."),
		);
	};
	return (
		<div class="prov">
			<span>
				<b>Method</b> {method()}
			</span>
			<span>
				<b>Runs</b> {formatCount(derivation()?.counted_runs ?? props.cell().counted).full} counted · {formatCount(derivation()?.failed_runs ?? props.cell().failed).full} failed
			</span>
			<span title={split().length ? `Split on: ${split().join(", ")}` : undefined}>
				<b>Groups</b> {formatCount(groups()).full}
				{split().length ? ` · split on ${split().length} facts` : ""}
			</span>
			<span class="prov-url">
				<a href={props.cell().url}>{props.cell().url.replace(/^https?:\/\//, "")}</a>
				<button type="button" class="link" onClick={copy}>
					Copy
				</button>
				<span class="said" role="status">
					{copied()}
				</span>
			</span>
			<a href={props.docs}>How {props.row.benchmark} works</a>
			<Show when={newest()}>{(p) => <a href={p().evidence}>Newest Run's evidence</a>}</Show>
		</div>
	);
}
