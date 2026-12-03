// The drawer under a timetable row: the row's Series, fetched whole from the data API when opened.
// Leads with the visual (pooled histogram, or a loop's Runs across machines and over time) and concise key numbers; machine-level
// provenance (Series ID, Method, split facts, pricing formulas and AWS SKUs) stays one click away
// under Details. Every printed figure comes straight from the Series file (in another unit at most).
import { createEffect, createSignal, For, Show } from "solid-js";
import { binLower, binWidth } from "../../../methods/requests/v1/numbers";
import { type CostKey, COST_UNITS, formatCount, formatDuration, formatMoment, type PageMachine, type TimetableCell, type TimetableRow } from "../data";
import { Provenance } from "./Provenance";
import { duration, exactly, logShare, rate, said, usd } from "./format";

type Loose = Record<string, any>;

export type Load = { state: "loading" } | { state: "ok"; file: Loose } | { state: "error"; message: string };

/** At most this many prefetches in flight while only background ("low") ones wait; hovered ("high") ones may use HIGH_LIMIT. */
const LOW_LIMIT = 6;
const HIGH_LIMIT = 10;

/**
 * The Series files this tab has fetched, each once. `ensure` is what a drawer asks for: fetched at
 * once, whatever is queued, its failure shown (and fetched again when asked again). `prefetch`
 * queues files a drawer may soon ask for, so that it finds them held: "high" ones (a row the
 * pointer or focus is on) ahead of "low" ones (rows near the viewport), never more than a few in
 * flight. A prefetch that fails is forgotten quietly, so that `ensure` fetches it again.
 */
export function createLoader() {
	const [files, setFiles] = createSignal<Record<string, Load>>({});
	const put = (url: string, load: Load) => setFiles((now) => ({ ...now, [url]: load }));
	const held = new Set<string>();
	const inFlight = new Set<string>();
	/** The URLs a drawer has asked for: only their failures are shown. */
	const wanted = new Set<string>();
	const high: string[] = [];
	const low: string[] = [];
	let active = 0;

	const fetchOne = (url: string, priority: "high" | "low") => {
		inFlight.add(url);
		active++;
		fetch(url, { mode: "cors", credentials: "omit", priority } as RequestInit)
			.then((response) => {
				if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
				return response.json();
			})
			.then(
				(file: Loose) => {
					held.add(url);
					put(url, { state: "ok", file });
				},
				(error: unknown) => {
					if (wanted.has(url)) put(url, { state: "error", message: error instanceof Error ? error.message : String(error) });
				},
			)
			.finally(() => {
				inFlight.delete(url);
				active--;
				pump();
			});
	};
	const pump = () => {
		while (high.length || low.length) {
			if (active >= (high.length ? HIGH_LIMIT : LOW_LIMIT)) return;
			const fromHigh = high.length > 0;
			const url = (fromHigh ? high : low).shift()!;
			if (!held.has(url) && !inFlight.has(url)) fetchOne(url, fromHigh ? "high" : "low");
		}
	};
	const unqueue = (url: string) => {
		for (const q of [high, low]) {
			const i = q.indexOf(url);
			if (i >= 0) q.splice(i, 1);
		}
	};
	const ensure = (url: string) => {
		wanted.add(url);
		if (held.has(url)) return;
		unqueue(url);
		if (files()[url]?.state !== "loading") put(url, { state: "loading" });
		if (!inFlight.has(url)) fetchOne(url, "high");
	};
	const prefetch = (urls: readonly string[], priority: "high" | "low") => {
		const fresh = urls.filter((url, i) => urls.indexOf(url) === i && !held.has(url) && !inFlight.has(url));
		if (priority === "high") {
			fresh.forEach(unqueue);
			high.unshift(...fresh);
		} else {
			for (const url of fresh) if (!high.includes(url) && !low.includes(url)) low.push(url);
		}
		pump();
	};
	return { files, ensure, prefetch };
}
export type Loader = ReturnType<typeof createLoader>;

/** Calls an element's callback once, when it first comes within 300 px of the viewport. Does nothing on the server. */
export function createNearby() {
	const callbacks = new WeakMap<Element, () => void>();
	let observer: IntersectionObserver | null = null;
	return (element: Element, near: () => void) => {
		if (typeof IntersectionObserver === "undefined") return;
		observer ??= new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					observer!.unobserve(entry.target);
					callbacks.get(entry.target)?.();
				}
			},
			{ rootMargin: "300px 0px" },
		);
		callbacks.set(element, near);
		observer.observe(element);
	};
}

const METHOD_NAMES: Record<string, string> = { ops_v1: "ops v1", requests_v1: "requests v1", requests_v2: "requests v2", runs_v1: "runs v1" };
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PHASE_LABELS: Record<string, string> = {
	total: "Total",
	dns: "DNS",
	connect: "Connect",
	tls: "TLS",
	send: "Send",
	first_byte: "First byte",
	headers: "Headers",
	body: "Body",
};

function labelOf(name: string): string {
	return PHASE_LABELS[name] ?? name.replace(/_/g, " ");
}

function shortDay(iso: string): string {
	const m = /^\d{4}-(\d{2})-(\d{2})/.exec(iso);
	if (!m) return iso;
	return `${SHORT_MONTHS[Number(m[1]) - 1]} ${Number(m[2])}`;
}

/** A failed request's kind as a reader says it: status_403 is "HTTP 403"; anything else, "phase: kind". */
function failureKind(f: Loose): string {
	const status = /^status_(\d{3})$/.exec(String(f.kind ?? ""));
	if (status) return `HTTP ${status[1]}`;
	return [f.phase, f.kind].filter(Boolean).join(": ") || "failed";
}

/** Every kind of failed request, with its count: "100× HTTP 403, 2× connect: timeout". */
const failuresSaid = (failures: unknown): string =>
	(Array.isArray(failures) ? (failures as Loose[]) : []).map((f) => `${formatCount(f.count ?? 0).full}× ${failureKind(f)}`).join(", ");

const isRequests = (method: string) => method === "requests_v1" || method === "requests_v2";

function shortDateTime(iso: string): string {
	const at = formatMoment(iso);
	return `${shortDay(iso)}, ${at.minute}`;
}

/** Stable colour for a machine's index when the Over time chart compares all machines at once. */
const machineColor = (index: number) => `var(--mc-${index % 8})`;

/** The row's cell on every machine type, and which one the drawer inspects: a runs v1 drawer compares them. */
export type Across = { machines: readonly PageMachine[]; cells: () => (TimetableCell | null)[]; active: () => number; onPick: (index: number) => void };

export function Inspector(props: { row: TimetableRow; cell: () => TimetableCell; host: () => PageMachine; loader: Loader; docs: string; across?: Across }) {
	const row = props.row;
	const [allMachines, setAllMachines] = createSignal(false);
	const hasAcross = () => !!props.across && props.cell().method === "runs_v1" && props.across.cells().filter(Boolean).length >= 2;
	createEffect(
		() => props.cell().url,
		(url) => props.loader.ensure(url),
	);
	// The other machines' files, which Across machines and All machines switch to: next in line.
	createEffect(
		() => (props.across ? props.across.cells().flatMap((c) => (c ? [c.url] : [])) : []),
		(urls) => props.loader.prefetch(urls, "high"),
	);
	createEffect(
		() => (allMachines() && hasAcross() ? props.across!.cells().flatMap((c) => (c ? [c.url] : [])) : []),
		(urls) => {
			for (const url of urls) props.loader.ensure(url);
		},
	);
	/** Whether Details (or Provenance) is open: held here, so that it stays open while another machine's or Region's file loads. */
	const [details, setDetails] = createSignal(false);
	const load = (): Load => props.loader.files()[props.cell().url] ?? { state: "loading" };
	const file = (): Loose | null => {
		const l = load();
		return l.state === "ok" ? l.file : null;
	};

	return (
		<div class="inspector">
			<Show when={hasAcross()}>
				<AcrossMachines row={row} across={props.across!} colored={allMachines} />
			</Show>
			<Show when={load().state !== "ok"}>
				<div class="ins-wait" role="status">
					{load().state === "error" ? (
						<p>
							Could not load data ({(load() as { message: string }).message}).{" "}
							<a href={props.cell().url} target="_blank" rel="noopener">
								Open JSON
							</a>{" "}
							or{" "}
							<button type="button" class="link" onClick={() => props.loader.ensure(props.cell().url)}>
								retry
							</button>
							.
						</p>
					) : (
						<p>Loading…</p>
					)}
				</div>
			</Show>
			<Show when={file()}>
				{(f) => (
					<>
						<div class="ins-body">
							<div class="ins-main">
								<Distribution
									row={row}
									cell={props.cell}
									file={f}
									across={hasAcross() ? props.across : undefined}
									loader={props.loader}
									allMachines={allMachines}
									setAllMachines={setAllMachines}
								/>
							</div>
							<div class="ins-side">
								<Show when={props.cell().method === "requests_v1" || props.cell().method === "requests_v2"}>
									<Phases derivation={() => f().derivations?.[props.cell().method] as Loose} />
								</Show>
								<NewestRuns row={row} cell={props.cell} file={f} />
								<Show when={row.cost}>
									<CostSummary costKey={row.cost!} economics={() => f().derivations?.economics_v1 as Loose | undefined} />
								</Show>
							</div>
						</div>
						<MethodProvenanceBar row={row} cell={props.cell} host={props.host} file={f} docs={props.docs} open={details} onToggle={() => setDetails((v) => !v)} />
					</>
				)}
			</Show>
		</div>
	);
}

// ---------------------------------------------------------------- the distribution

type Mark = { name: string; ns: number };

function Distribution(props: {
	row: TimetableRow;
	cell: () => TimetableCell;
	file: () => Loose;
	across?: Across;
	loader?: Loader;
	allMachines?: () => boolean;
	setAllMachines?: (v: boolean) => void;
}) {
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
	/** The requests Method's pool: how many requests succeeded and failed, and how. */
	const pool = (): Loose | null => (isRequests(props.cell().method) ? ((props.file().derivations?.[props.cell().method] as Loose | undefined)?.pool ?? null) : null);
	const failed = (): number => pool()?.failed ?? 0;
	const [chosen, setChosen] = createSignal<string | null>(null);
	const [log, setLog] = createSignal(true);
	const current = () => tallies().find((x) => x.name === chosen()) ?? tallies()[0] ?? null;

	return (
		<Show
			when={props.cell().method !== "runs_v1"}
			fallback={
				<OverTime
					row={props.row}
					cell={props.cell}
					file={props.file}
					across={props.across}
					loader={props.loader}
					allMachines={props.allMachines}
					setAllMachines={props.setAllMachines}
				/>
			}
		>
			<Show
					when={current()}
					fallback={
						failed() > 0 ? (
							<p class="muted ins-failed" title={failuresSaid(pool()!.failures)}>
								{formatCount(pool()!.requests ?? 0).full} of {formatCount((pool()!.requests ?? 0) + failed()).full} requests succeeded ({failuresSaid(pool()!.failures)})
							</p>
						) : (
							<p class="muted">No histogram recorded yet.</p>
						)
					}
				>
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
					const count = (): number => t().count ?? 0;
					const min = (): number | null => (ops() ? t().min_ns : t().min) ?? null;
					const max = (): number | null => (ops() ? t().max_ns : t().max) ?? null;
					const runsCount = () => t().runs ?? props.cell().counted;
					return (
						<>
							<div class="ins-title">
								<h3>Latency</h3>
								<div class="ins-controls">
									<Show when={tallies().length > 1}>
										<div class="seg" role="group" aria-label={ops() ? "Metric" : "Phase"}>
											<For each={tallies()}>
												{(x) => (
													<button type="button" aria-pressed={cur().name === x.name ? "true" : "false"} onClick={() => setChosen(x.name)}>
														{labelOf(x.name)}
													</button>
												)}
											</For>
										</div>
									</Show>
									<Show when={Array.isArray(t().histogram) && t().histogram.length > 0}>
										<div class="seg" role="group" aria-label="Scale">
											<button type="button" aria-pressed={log() ? "false" : "true"} onClick={() => setLog(false)}>
												Linear
											</button>
											<button type="button" aria-pressed={log() ? "true" : "false"} onClick={() => setLog(true)}>
												Log
											</button>
										</div>
									</Show>
								</div>
							</div>
							<Show when={Array.isArray(t().histogram) && t().histogram.length > 0} fallback={<p class="muted">No histogram for {labelOf(cur().name)}.</p>}>
								<LatencyHistogram bins={t().histogram as [number, number][]} marks={marks()} log={log()} />
							</Show>
							<p class="ins-facts">
								<span>
									{formatCount(count()).full} {ops() ? "ops" : "requests"}
								</span>
								<Show when={failed() > 0}>
									<span title={failuresSaid(pool()!.failures)}>{formatCount(failed()).full} failed</span>
								</Show>
								<span>{formatCount(runsCount()).full} runs</span>
								{min() !== null && max() !== null && (
									<span title={`min ${exactly(formatDuration(min()!))} · max ${exactly(formatDuration(max()!))}`}>
										{said(formatDuration(min()!))} – {said(formatDuration(max()!))}
									</span>
								)}
							</p>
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

export function LatencyHistogram(props: { bins: [number, number][]; marks: Mark[]; log?: boolean }) {
	const isLog = () => props.log ?? true;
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
		if (isLog()) {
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
		return isLog() ? logShare(v, Math.log10(d.lo), Math.log10(d.hi)) : (v - d.lo) / (d.hi - d.lo);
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
		return (isLog() ? logTicks(d.lo, d.hi) : linearTicks(d.lo, d.hi)).map((v) => ({ v, at: x(v) }));
	};
	return (
		<figure class="hist">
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

// ---------------------------------------------------------------- a loop's Runs: across machines

type Bar = { index: number; machine: PageMachine; cell: TimetableCell; value: number | null; text: string };

/**
 * The row on every machine type that has a cell, as bars: by speed (the median rate, longest
 * fastest; or the median time, shortest fastest) or by unit cost (shortest cheapest). A bar's
 * length is drawing only. A bar picks the machine the drawer inspects.
 */
function AcrossMachines(props: { row: TimetableRow; across: Across; colored?: () => boolean }) {
	const [by, setBy] = createSignal<"speed" | "cost">("speed");
	const all = () => props.across.machines.flatMap((machine, index) => (props.across.cells()[index] ? [{ machine, index, cell: props.across.cells()[index]! }] : []));
	const costed = () => !!props.row.cost && all().filter((x) => x.cell.cost != null).length >= 2;
	const byRate = () => all().some((x) => x.cell.rate != null);
	const bars = (): Bar[] => {
		const mode = costed() ? by() : "speed";
		const list = all().map((x): Bar => {
			if (mode === "cost") {
				const v = x.cell.cost;
				return { ...x, value: v, text: v != null ? `$${usd(v).short} ${COST_UNITS[props.row.cost!].short}` : "—" };
			}
			if (byRate()) {
				const v = x.cell.rate;
				return { ...x, value: v, text: v != null ? said(rate(v)) : "—" };
			}
			const v = x.cell.p50;
			return { ...x, value: v, text: v != null ? said(duration(v, props.row)) : "—" };
		});
		const descending = mode === "speed" && byRate();
		return list.sort((a, b) => (a.value === null ? 1 : b.value === null ? -1 : descending ? b.value - a.value : a.value - b.value));
	};
	const most = () => Math.max(0, ...bars().map((b) => b.value ?? 0));
	const title = (b: Bar) => {
		const parts = [b.machine.instanceType];
		if (b.cell.rate != null) parts.push(`median ${exactly(rate(b.cell.rate))}`);
		if (b.cell.p50 != null) parts.push(`P50 ${exactly(duration(b.cell.p50, props.row))}`);
		if (props.row.cost && b.cell.cost != null) parts.push(`$${usd(b.cell.cost).full} ${COST_UNITS[props.row.cost].long}`);
		return parts.join(" · ");
	};
	return (
		<section class="across">
			<div class="ins-title">
				<h3>Across machines</h3>
				<Show when={costed()}>
					<div class="seg" role="group" aria-label="Order by">
						<button type="button" aria-pressed={by() === "speed" ? "true" : "false"} onClick={() => setBy("speed")}>
							Speed
						</button>
						<button type="button" aria-pressed={by() === "cost" ? "true" : "false"} onClick={() => setBy("cost")}>
							$/perf
						</button>
					</div>
				</Show>
			</div>
			<div class="bars" role="group" aria-label="Machine to inspect">
				<For each={bars()}>
					{(b) => {
						const active = () => props.across.active() === b.index;
						const colored = () => !!props.colored?.();
						return (
							<button type="button" class="dest" aria-pressed={active() ? "true" : "false"} title={title(b)} onClick={() => props.across.onPick(b.index)}>
								<span class="dest-name">
									<Show when={colored()}>
										<span class="sw" style={{ background: machineColor(b.index) }} aria-hidden="true" />
									</Show>
									<span>{b.machine.instanceType}</span>
								</span>
								<span class="dest-track" aria-hidden="true">
									<span
										class="dest-bar"
										style={{
											width: `${b.value !== null && most() > 0 ? ((b.value / most()) * 100).toFixed(2) : 0}%`,
											...(colored() ? { background: machineColor(b.index), opacity: active() ? "1" : "0.7" } : {}),
										}}
									/>
								</span>
								<span class="dest-val">{b.text}</span>
							</button>
						);
					}}
				</For>
			</div>
		</section>
	);
}

// ---------------------------------------------------------------- a loop's Runs: over time

const SW = 1000;
const SH = 100;

type RunPoint = { at: number; started: string; v: number; group: string | null };

function extractPoints(file: Loose): RunPoint[] {
	return ((file.derivations?.runs_v1?.newest_points ?? []) as Loose[])
		.filter((p) => p.counted && typeof p.time_per_repetition_ns === "number")
		.map((p) => ({ at: Date.parse(p.started_at), started: p.started_at as string, v: p.time_per_repetition_ns as number, group: (p.group as string | undefined) ?? null }))
		.sort((a, b) => a.at - b.at);
}

/**
 * The inspected machine's newest counted Runs (or every machine's, colour-coded, when toggled),
 * oldest left, by when they started. Single-machine mode draws the median dashed across with at
 * least 15% either side so steady benchmarks look flat, and marks group changes (new build/kernel).
 * All-machines mode shares the time and y-axes and defaults to a log y-axis when machines span 3×+.
 */
function OverTime(props: {
	row: TimetableRow;
	cell: () => TimetableCell;
	file: () => Loose;
	across?: Across;
	loader?: Loader;
	allMachines?: () => boolean;
	setAllMachines?: (v: boolean) => void;
}) {
	const r = () => props.cell().runs;
	const points = () => extractPoints(props.file());
	const canAll = () => !!props.across && !!props.loader && !!props.allMachines && !!props.setAllMachines;
	const showAll = () => canAll() && props.allMachines!();
	const [scalePref, setScalePref] = createSignal<"auto" | "log" | "linear">("auto");

	type LineSeries = { index: number; machine: PageMachine; color: string; selected: boolean; points: RunPoint[] };
	const allSeries = (): LineSeries[] => {
		if (!showAll() || !props.across || !props.loader) return [];
		const files = props.loader.files();
		const active = props.across.active();
		const out: LineSeries[] = [];
		props.across.cells().forEach((c, index) => {
			if (!c) return;
			const l = files[c.url];
			if (!l || l.state !== "ok") return;
			const pts = extractPoints(l.file);
			if (pts.length === 0) return;
			out.push({ index, machine: props.across!.machines[index]!, color: machineColor(index), selected: index === active, points: pts });
		});
		// Paint the selected machine last so its line and dots sit on top.
		return out.sort((a, b) => Number(a.selected) - Number(b.selected));
	};
	const loadingCount = () => {
		if (!showAll() || !props.across || !props.loader) return 0;
		const files = props.loader.files();
		return props.across.cells().filter((c) => c && (!files[c.url] || files[c.url]!.state === "loading")).length;
	};

	const median = () => r()?.p50 ?? null;
	const rawBounds = () => {
		const vs = showAll() ? allSeries().flatMap((s) => s.points.map((p) => p.v)) : points().map((p) => p.v);
		if (vs.length === 0) return null;
		return { lo: Math.min(...vs), hi: Math.max(...vs) };
	};
	const useLog = () => {
		if (!showAll()) return false;
		const b = rawBounds();
		if (!b || b.lo <= 0) return false;
		if (scalePref() === "log") return true;
		if (scalePref() === "linear") return false;
		return b.hi / b.lo >= 3;
	};
	const yDomain = () => {
		if (showAll()) {
			const b = rawBounds();
			if (!b) return null;
			if (useLog()) {
				const l0 = Math.log10(Math.max(b.lo, 1e-6));
				const l1 = Math.log10(Math.max(b.hi, 1e-6));
				const pad = Math.max((l1 - l0) * 0.1, 0.06);
				return { lo: 10 ** (l0 - pad), hi: 10 ** (l1 + pad) };
			}
			const span = b.hi - b.lo;
			const mid = (b.lo + b.hi) / 2;
			const pad = Math.max(span * 0.1, mid * 0.12);
			return { lo: Math.max(0, b.lo - pad), hi: b.hi + pad };
		}
		const vs = points().map((p) => p.v);
		const m = median() ?? (vs.length ? vs[Math.floor(vs.length / 2)]! : null);
		if (m === null) return null;
		return { lo: Math.min(m * 0.85, ...vs), hi: Math.max(m * 1.15, ...vs) };
	};
	const timeBounds = () => {
		const ps = showAll() ? allSeries().flatMap((s) => s.points) : points();
		if (ps.length === 0) return null;
		let min = ps[0]!;
		let max = ps[0]!;
		for (const p of ps) {
			if (p.at < min.at) min = p;
			if (p.at > max.at) max = p;
		}
		return { min, max };
	};
	const x = (at: number) => {
		const tb = timeBounds();
		if (!tb || tb.max.at <= tb.min.at) return 0.5;
		return (at - tb.min.at) / (tb.max.at - tb.min.at);
	};
	const y = (v: number) => {
		const d = yDomain()!;
		if (useLog()) return 1 - logShare(v, Math.log10(d.lo), Math.log10(d.hi));
		return 1 - (v - d.lo) / (d.hi - d.lo);
	};
	const pathOf = (pts: RunPoint[]) =>
		pts.map((p, i) => `${i ? "L" : "M"}${(x(p.at) * SW).toFixed(1)} ${(y(p.v) * SH).toFixed(1)}`).join("");
	const changes = () =>
		showAll()
			? []
			: points().flatMap((p, i, ps) => {
					const prev = ps[i - 1];
					return prev && p.group !== prev.group ? [{ at: (x(prev.at) + x(p.at)) / 2, group: p.group ?? "?" }] : [];
				});
	const quantiles = () =>
		(
			[
				["P5", r()?.p5],
				["P50", r()?.p50],
				["P95", r()?.p95],
			] as const
		).flatMap(([name, v]) => (typeof v === "number" ? [{ name, v }] : []));
	const unit = () => (props.row.perCount ? props.row.perCount.of : (props.row.per ?? "repetition"));
	const pct = (share: number) => `${(share * 100).toFixed(3)}%`;
	const hasPlot = () => (showAll() ? allSeries().length > 0 : points().length > 0) && !!yDomain() && !!timeBounds();
	const activeMachine = () => (props.across ? props.across.machines[props.across.active()] : undefined);

	return (
		<>
			<div class="ins-title">
				<h3>Over time</h3>
				<div class="ins-controls">
					<Show when={loadingCount() > 0}>
						<span class="muted small">loading…</span>
					</Show>
					<Show when={!showAll()}>
						<span class="muted small">
							{formatCount(points().length).full} runs · per {unit()}
						</span>
					</Show>
					<Show when={showAll() && rawBounds() && rawBounds()!.lo > 0}>
						<div class="seg" role="group" aria-label="Y axis scale">
							<button type="button" aria-pressed={useLog() ? "true" : "false"} onClick={() => setScalePref("log")}>
								Log
							</button>
							<button type="button" aria-pressed={useLog() ? "false" : "true"} onClick={() => setScalePref("linear")}>
								Linear
							</button>
						</div>
					</Show>
					<Show when={canAll()}>
						<div class="seg" role="group" aria-label="Machines shown">
							<button type="button" aria-pressed={showAll() ? "false" : "true"} onClick={() => props.setAllMachines!(false)}>
								Selected
							</button>
							<button type="button" aria-pressed={showAll() ? "true" : "false"} onClick={() => props.setAllMachines!(true)}>
								All machines
							</button>
						</div>
					</Show>
				</div>
			</div>
			<Show when={hasPlot()} fallback={<p class="muted">No runs recorded yet.</p>}>
				<figure class="trend">
					<div class={{ "trend-plot": true, multi: showAll() }}>
						<svg viewBox={`0 0 ${SW} ${SH}`} preserveAspectRatio="none" aria-hidden="true">
							<Show when={!showAll() && median() !== null}>
								<line class="trend-median" x1="0" x2={SW} y1={y(median()!) * SH} y2={y(median()!) * SH} vector-effect="non-scaling-stroke" />
							</Show>
							<Show
								when={showAll()}
								fallback={<path class="trend-line" d={pathOf(points())} vector-effect="non-scaling-stroke" />}
							>
								<For each={allSeries()}>
									{(s) => (
										<path
											class={s.selected ? "trend-line sel" : "trend-line other"}
											d={pathOf(s.points)}
											style={{ stroke: s.color }}
											vector-effect="non-scaling-stroke"
										/>
									)}
								</For>
							</Show>
						</svg>
						<For each={changes()}>
							{(c) => (
								<span class="trend-group" style={{ left: pct(c.at) }} aria-hidden="true">
									<span>{c.group}</span>
								</span>
							)}
						</For>
						<Show
							when={showAll()}
							fallback={
								<For each={points()}>
									{(p) => (
										<span
											class="trend-dot"
											style={{ left: pct(x(p.at)), top: `calc(.5rem + ${y(p.v).toFixed(4)} * (100% - 1rem))` }}
											title={`${shortDateTime(p.started)} · ${said(duration(p.v, props.row))}${p.group ? ` · group ${p.group}` : ""}`}
										/>
									)}
								</For>
							}
						>
							<For each={allSeries()}>
								{(s) => (
									<For each={s.points}>
										{(p) => (
											<button
												type="button"
												class={{ "trend-dot": true, can: true, sel: s.selected }}
												style={{
													left: pct(x(p.at)),
													top: `calc(.5rem + ${y(p.v).toFixed(4)} * (100% - 1rem))`,
													background: s.color,
													opacity: s.selected ? "1" : "0.82",
												}}
												aria-label={`Inspect ${s.machine.instanceType}`}
												title={`${s.machine.instanceType} · ${shortDateTime(p.started)} · ${said(duration(p.v, props.row))}${p.group ? ` · group ${p.group}` : ""}`}
												onClick={() => props.across!.onPick(s.index)}
											/>
										)}
									</For>
								)}
							</For>
						</Show>
						<span class="trend-y top" aria-hidden="true">
							{said(duration(yDomain()!.hi, props.row, 3))}
						</span>
						<span class="trend-y bottom" aria-hidden="true">
							{said(duration(yDomain()!.lo, props.row, 3))}
						</span>
					</div>
					<div class="trend-x" aria-hidden="true">
						<span>{shortDateTime(timeBounds()!.min.started)}</span>
						<Show when={timeBounds()!.max.at > timeBounds()!.min.at}>
							<span>{shortDateTime(timeBounds()!.max.started)}</span>
						</Show>
					</div>
				</figure>
			</Show>
			<Show when={quantiles().length > 0}>
				<p class="hist-legend">
					<Show when={showAll() && activeMachine()}>
						{(m) => (
							<span class="trend-host">
								<span class="sw" style={{ background: machineColor(props.across!.active()) }} aria-hidden="true" />
								<span>{m().instanceType}</span>
							</span>
						)}
					</Show>
					<For each={quantiles()}>
						{(q) => (
							<span title={exactly(duration(q.v, props.row))}>
								<b>{q.name}</b> {said(duration(q.v, props.row))}
							</span>
						)}
					</For>
					<span class="muted">across {formatCount(r()?.count ?? 0).full} runs</span>
				</p>
			</Show>
		</>
	);
}

// ---------------------------------------------------------------- a request's phases

const PHASES = ["dns", "connect", "tls", "send", "first_byte", "headers", "body"];

function Phases(props: { derivation: () => Loose | undefined }) {
	const phases = () => {
		const all = (props.derivation()?.pool?.phases ?? {}) as Record<string, Loose>;
		return PHASES.flatMap((name) => (all[name] && typeof all[name]!.p50 === "number" ? [{ name, p50: all[name]!.p50 as number }] : []));
	};
	const sum = () => phases().reduce((s, p) => s + p.p50, 0);
	return (
		<Show when={phases().length > 0}>
			<section class="phases">
				<h3 title="Each phase's own P50 median">Phases</h3>
				<div class="phase-bar" aria-hidden="true">
					<For each={phases()}>{(p) => <span class={`ph ph-${p.name}`} style={{ "flex-grow": String(p.p50 / sum()) }} />}</For>
				</div>
				<ul class="phase-list">
					<For each={phases()}>
						{(p) => (
							<li title={exactly(formatDuration(p.p50))}>
								<span class={`sw ph-${p.name}`} />
								<span>{labelOf(p.name)}</span>
								<span>{said(formatDuration(p.p50))}</span>
							</li>
						)}
					</For>
				</ul>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- recent Runs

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

function NewestRuns(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose }) {
	// A request row's Runs as the requests Method counts them (a Run whose requests partly failed
	// still counts there); any other row's as runs v1 does.
	const points = (): Loose[] => {
		const m = props.cell().method;
		const d = props.file().derivations?.[isRequests(m) ? m : "runs_v1"] as Loose | undefined;
		return ((d?.newest_points ?? []) as Loose[]).slice(-5).reverse();
	};
	const result = (p: Loose) => {
		if (!p.counted) {
			return (
				<span class="fail" title={failureText(p.failure)}>
					failed
				</span>
			);
		}
		if (isRequests(props.cell().method)) {
			const succeeded: number = p.succeeded ?? 0;
			const failed: number = p.failed ?? 0;
			const p50 = p.phases?.total?.p50;
			if (succeeded > 0 && typeof p50 === "number") {
				const shown = formatDuration(p50);
				return (
					<span title={exactly(shown)}>
						{said(shown)}
						{failed > 0 && (
							<span class="muted" title={failuresSaid(p.failures)}>
								{" "}
								· {formatCount(failed).full} failed
							</span>
						)}
					</span>
				);
			}
			if (failed > 0) {
				const kinds = Array.isArray(p.failures) ? (p.failures as Loose[]) : [];
				return (
					<span class="fail" title={`${formatCount(succeeded).full} of ${formatCount(succeeded + failed).full} requests succeeded: ${failuresSaid(p.failures)}`}>
						{formatCount(succeeded).full}/{formatCount(succeeded + failed).full} · {kinds[0] ? failureKind(kinds[0]) : "failed"}
						{kinds.length > 1 ? " …" : ""}
					</span>
				);
			}
			return <span class="muted">—</span>;
		}
		if (typeof p.time_per_repetition_ns === "number") {
			return <span title={exactly(duration(p.time_per_repetition_ns, props.row))}>{said(duration(p.time_per_repetition_ns, props.row))}</span>;
		}
		return <span class="muted">—</span>;
	};
	return (
		<Show when={points().length > 0}>
			<section class="runs">
				<h3>Recent runs</h3>
				<ul>
					<For each={points()}>
						{(p) => {
							const at = formatMoment(p.started_at);
							const groupTip = p.group ? ` · group ${p.group}` : "";
							return (
								<li>
									<a href={p.evidence} title={`${at.full}${groupTip} · Run ${p.run}`}>
										{shortDateTime(p.started_at)}
									</a>
									{result(p)}
								</li>
							);
						}}
					</For>
				</ul>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- compact cost line (formula & SKUs live in Details)

function CostSummary(props: { costKey: CostKey; economics: () => Loose | undefined }) {
	const ratio = () => props.economics()?.ratios?.[props.costKey] as Loose | null | undefined;
	return (
		<Show when={ratio()?.covered}>
			<section class="econ">
				<h3>Cost</h3>
				<p title={`${usd(ratio()!.value).full} ${ratio()!.unit}`}>
					${usd(ratio()!.value).short} <span class="muted">{COST_UNITS[props.costKey].short}</span>
				</p>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- compact footer + collapsible provenance

/** The rows whose footer opens the full Provenance (./Provenance.tsx) rather than Details: a prototype. */
const PROVENANCE_ROWS: ReadonlySet<string> = new Set(["s3-throughput-cross"]);

export function MethodProvenanceBar(props: { row: TimetableRow; cell: () => TimetableCell; host?: () => PageMachine; file: () => Loose; docs: string; open: () => boolean; onToggle: () => void }) {
	const derivation = () => props.file().derivations?.[props.cell().method] as Loose | undefined;
	const runsV1 = () => props.file().derivations?.runs_v1 as Loose | undefined;
	const economics = () => props.file().derivations?.economics_v1 as Loose | undefined;
	const ratio = () => (props.row.cost ? (economics()?.ratios?.[props.row.cost] as Loose | null | undefined) : null);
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
	const showDetails = () => props.open();
	/** This row's toggle opens Code & config (./Provenance.tsx) instead of Details. */
	const full = PROVENANCE_ROWS.has(props.row.key);
	const toggleLabel = full ? "Code & config" : "Details";
	const toggle = () => (
		<button type="button" class={{ link: true, "prov-toggle": full }} aria-expanded={showDetails() ? "true" : "false"} onClick={props.onToggle}>
			{showDetails() ? `▾ ${toggleLabel}` : `▸ ${toggleLabel}`}
		</button>
	);
	return (
		<div class="prov-wrap">
			<div class="prov">
				<span class="prov-meta">
					{/* Code & config leads the strip, on the left; Details stays with the links on the right. */}
					{full && toggle()}
					{props.cell().az ? `${props.cell().az}` : props.host?.().instanceType ?? ""}
					{props.cell().newestRunStartedAt ? (
						<>
							{props.cell().az ? " · " : ""}
							<span title={formatMoment(props.cell().newestRunStartedAt!).full}>Updated {shortDay(props.cell().newestRunStartedAt!)}</span>
						</>
					) : null}
				</span>
				<span class="prov-actions">
					<a href={props.docs}>How it works</a>
					<a href={props.cell().url}>JSON</a>
					{!full && toggle()}
				</span>
			</div>
			<Show when={showDetails() && full}>
				<Provenance row={props.row} cell={props.cell} file={props.file} docs={props.docs} />
			</Show>
			<Show when={showDetails() && !full}>
				<dl class="ins-details">
					<div>
						<dt>Series</dt>
						<dd>
							<a href={props.cell().url}>{props.cell().id}</a>
						</dd>
					</div>
					<div>
						<dt>Method</dt>
						<dd>{method()}</dd>
					</div>
					<div>
						<dt>Runs</dt>
						<dd>
							{formatCount(derivation()?.counted_runs ?? props.cell().counted).full} counted · {formatCount(derivation()?.failed_runs ?? props.cell().failed).full} failed
						</dd>
					</div>
					<div>
						<dt>Groups</dt>
						<dd title={split().length ? `Split on: ${split().join(", ")}` : undefined}>
							{formatCount(groups()).full}
							{split().length ? ` (split on ${split().length} facts)` : ""}
						</dd>
					</div>
					<Show when={newest()}>
						{(p) => (
							<div>
								<dt>Evidence</dt>
								<dd>
									<a href={p().evidence}>Newest run JSON</a>
								</dd>
							</div>
						)}
					</Show>
					<Show when={ratio()?.covered ? ratio() : null}>
						{(r) => (
							<div class="ins-details-wide">
								<dt>Pricing</dt>
								<dd>
									<div>{r().formula}</div>
									<For each={(r().citations ?? []) as Loose[]}>
										{(c) => (
											<div class="muted" title={`rate code ${c.rate_code} · rule ${c.rule}`}>
												SKU {c.sku} · ${String(c.price_usd)} per {c.unit} · {c.price_file}
											</div>
										)}
									</For>
								</dd>
							</div>
						)}
					</Show>
				</dl>
			</Show>
		</div>
	);
}
