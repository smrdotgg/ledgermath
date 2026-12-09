// The drawer under a timetable row: the row's Series, from the site's drawers pack, or fetched whole from the data API (./loader.ts).
// Leads with the visual (pooled histogram, or a loop's Runs across machines and over time) and concise key numbers; the
// measured code, the Series' configuration, its Runs and its pricing stay one click away under Code & config
// (./Provenance.tsx). Every printed figure comes straight from the Series file (in another unit at most).
//
// The drawer shows the reader's window of the Series (its Groups, its findings, its Runs over time and
// its newest Runs, its unit cost) and, when a Group is picked, that Group's Runs alone. What the Series
// file gives only over every Run (the pooled histogram, the phases) says so. The Runs come from the
// file's newest points and, for a window that reaches further back, the months of Runs it overlaps,
// fetched while the drawer shows them (./runpoints.ts); the pooled histograms the drawers pack leaves
// out come with the Series' own file, fetched when the drawer draws one.
import { createEffect, createMemo, createSignal, For, onCleanup, type Signal, Show } from "solid-js";
import { type CostKey, formatCount, formatDuration, formatMoment, type PageMachine, type TimetableCell, type TimetableRow } from "../data";
import { opPath } from "../data/ops";
import { RUN_ID, runPath } from "../runs/address";
import { histogramsDeferred, type Load, type Loader, type Takes, takeAll, wholeFile } from "./loader";
import { Provenance } from "./Provenance";
import { barGroups } from "./across";
import { type Flag, type SiteWindow, WINDOW_LABELS, type WindowInfo } from "../data/windows";
import { kept, windowOf } from "../windows";
import { FindingsPanel, GroupStrip } from "./Groups";
import { type CostBases, type Figures, windowView } from "./groupview";
import { basesSaid, basisCostSaid, basisLong, costShown, duration, exactly, type PerTb, perTbSaid, rate, said, usd } from "./format";
import { smtSaid, topologySaid } from "../data/corecost";
import { axisTicks, BODY, barsOf, bodyOf, domainOf, type Mark, placeMarks, type Range, range, rangesOf, setRange, shareOf } from "./histogram";
import { type Bounds, inBounds, mergedPoints, monthsNeeded, ofGroup, pointValue, type RunPoint, runPoints } from "./runpoints";
import { machineLines, pathOf, plotOf, steadySpread } from "./trend";

type Loose = Record<string, any>;

export { createLoader, type Load, type Loader } from "./loader";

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

/** "pooled over every Run": what a panel the Series file gives only over every Run says, in a window that is not every Run. */
const EVERY_RUN = "every Run";

/** The row's cell on every machine type, and which one the drawer inspects: a runs v1 drawer compares them. */
export type Across = { machines: readonly PageMachine[]; cells: () => (TimetableCell | null)[]; active: () => number; onPick: (index: number) => void };

/**
 * A flag's activation: the flag the drawer was opened at, and which activation it was. Every click
 * of a flag is a new one, the same flag's again too, so that each picks the flag's Group afresh.
 */
export type Activation = { flag: Flag; n: number };

/** What a drawer keeps while its page is rendered again in another window (src/windows.tsx, kept). */
type InspectorState = {
	/** The Group the reader (or a flag) picked, and the Series file it is of; null: none (every Run in the window). */
	choice: Signal<{ url: string; id: string | null } | null>;
	allMachines: Signal<boolean>;
	/** Whether Code & config is open: held here, so that it stays open while another machine's or Region's file loads. */
	details: Signal<boolean>;
	/** The activation of a flag last applied. */
	applied: { n: number };
};

/**
 * INFO is the site's windows (the drawer shows the reader's window of the Series: its Groups, its
 * findings, its Runs); FOCUS is the activation of the flag the drawer was opened at, whose Group it
 * picks. KEEP_AS names the drawer for what its page keeps across windows (the row): the Group picked,
 * All machines, Code & config.
 */
export function Inspector(props: { row: TimetableRow; cell: () => TimetableCell; host: () => PageMachine; loader: Loader; docs: string; across?: Across; info?: WindowInfo | null; focus?: () => Activation | null; keepAs?: string }) {
	const row = props.row;
	const win = () => windowOf(props.info);
	const make = (): InspectorState => ({ choice: createSignal<{ url: string; id: string | null } | null>(null), allMachines: createSignal(false), details: createSignal(false), applied: { n: 0 } });
	const state = props.keepAs ? kept(`inspector:${props.keepAs}`, make) : make();
	const [choice, setChoice] = state.choice;
	const [allMachines, setAllMachines] = state.allMachines;
	const [details, setDetails] = state.details;
	// Each activation of a flag picks its Group (none: every Run) on the cell it opened the drawer at.
	createEffect(
		() => props.focus?.() ?? null,
		(act) => {
			if (!act || act.n === state.applied.n) return;
			state.applied.n = act.n;
			setChoice({ url: props.cell().url, id: act.flag.g ?? null });
		},
	);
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
	const load = (): Load => props.loader.files()[props.cell().url] ?? { state: "loading" };
	const file = (): Loose | null => {
		const l = load();
		return l.state === "ok" ? l.file : null;
	};
	const view = () => {
		const f = file();
		return f ? windowView(f, props.cell(), row, win()) : null;
	};
	/**
	 * The Group the drawer shows: the one picked, while the cell is the Series it was picked on (none
	 * on another); in a window without it, the window's newest Group; null for every Run.
	 */
	const group = (): string | null => {
		const c = choice();
		const v = view();
		if (!c || !v || c.id === null || c.url !== props.cell().url) return null;
		const ids = v.groups.map((g) => g.id);
		return ids.includes(c.id) ? c.id : (ids.at(-1) ?? null);
	};
	const onGroup = (id: string | null) => setChoice({ url: props.cell().url, id });

	// ---- the Runs: the newest points, and the months of Runs the window needs beyond them

	/** The window's bounds (null: every Run): the site's, else the Series file's own. */
	const bounds = (): Bounds => {
		const b = props.info?.bounds[win()];
		return b && b.start && b.end ? { start: b.start, end: b.end } : (view()?.bounds ?? null);
	};
	const monthsOf = (f: Loose | null) => monthsNeeded(f, props.cell().method, bounds());
	/** The files whose Runs the drawer draws: the cell's, and, under All machines, every machine's. */
	const drawn = (): string[] => [props.cell().url, ...(allMachines() && hasAcross() ? props.across!.cells().flatMap((c) => (c && c.url !== props.cell().url ? [c.url] : [])) : [])];
	/** The months they need, said as one string, so that the fetches change only when the months do. */
	const wantedMonths = (): string => {
		const files = props.loader.files();
		const out = new Set<string>();
		for (const url of drawn()) {
			const l = files[url];
			if (l?.state === "ok") for (const m of monthsOf(l.file)) out.add(m);
		}
		return [...out].join("\n");
	};
	// Fetched while the drawer shows them; a switch away (another window, machine or Group of rows), or
	// the drawer closing, stops those no longer wanted, a month retried too (takeAll).
	let monthTakes: Takes | null = null;
	createEffect(wantedMonths, (key) => {
		const takes = takeAll(props.loader, key ? key.split("\n") : []);
		monthTakes = takes;
		return takes.release;
	});
	const monthFile = (url: string): Loose | null => {
		const l = props.loader.extras()[url];
		return l?.state === "ok" ? l.file : null;
	};
	/** File F's points of the cell's Method in the window, each Run once, oldest first: its newest points and the months fetched. */
	const pointsOf = (f: Loose): Loose[] => inBounds(mergedPoints(f, props.cell().method, monthsOf(f).map(monthFile)), bounds());
	/** Worked out once per change: Over time places each of a year's dots from them. */
	const points = createMemo((): Loose[] => {
		const f = file();
		return f ? pointsOf(f) : [];
	});
	const runs = createMemo(() => runPoints(points(), props.cell(), row));
	/** Whether the cell's months the window needs are in, on their way, or failed. */
	const monthsState = (): "ok" | "loading" | "error" => {
		const states = monthsOf(file()).map((url) => props.loader.extras()[url]?.state ?? "loading");
		return states.includes("error") ? "error" : states.includes("loading") ? "loading" : "ok";
	};
	const retryMonths = () => monthTakes?.retry();

	// ---- the pooled histograms the drawers pack leaves out: the Series' own file, while the drawer draws one

	const needsWhole = () => props.cell().method !== "runs_v1" && histogramsDeferred(file());
	let wholeTakes: Takes | null = null;
	createEffect(
		() => (needsWhole() ? props.cell().url : null),
		(url) => {
			const takes = takeAll(props.loader, url ? [url] : []);
			wholeTakes = takes;
			return takes.release;
		},
	);
	const whole = (): Loose | null => wholeFile(props.loader, props.cell().url) ?? (needsWhole() ? null : file());
	const wholeState = (): "ok" | "loading" | "error" => {
		if (!needsWhole()) return "ok";
		const l = props.loader.extras()[props.cell().url];
		return l?.state === "ok" ? "ok" : l?.state === "error" ? "error" : "loading";
	};
	const retryWhole = () => wholeTakes?.retry();

	/** The figures of the Group shown, else of every Run in the window. */
	const shownFigures = (): Figures | null => {
		const v = view();
		if (!v) return null;
		const g = group();
		return (g ? v.groups.find((x) => x.id === g)?.figures : undefined) ?? v.total;
	};
	/** What a panel of the window's Runs says it is of: "group B", "30d", "group B · 30d"; null for every Run, no Group. */
	const scope = (): string | null => {
		const parts = [group() ? `group ${group()}` : null, win() === "all" ? null : WINDOW_LABELS[win()].short].filter(Boolean);
		return parts.length ? parts.join(" · ") : null;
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
					{/* The way to every Series of the benchmark does not wait on this one's file. */}
					<p>
						<a class="explore" href={opPath(row.benchmark)}>
							Explore all variants →
						</a>
					</p>
				</div>
			</Show>
			<Show when={file()}>
				{(f) => {
					const v = () => view()!;
					return (
						<>
							<GroupStrip view={v} row={row} cell={props.cell} group={group} onGroup={onGroup} />
							<FindingsPanel view={v} row={row} info={props.info} focus={() => props.focus?.()?.flag ?? null} onGroup={onGroup} />
							<div class="ins-body">
								<div class="ins-main">
									<Show when={props.cell().method !== "runs_v1"}>
										<Distribution row={row} cell={props.cell} file={whole} fallback={f} state={wholeState} onRetry={retryWhole} windowed={() => win() !== "all" || group() !== null} />
									</Show>
									<OverTime
										row={row}
										cell={props.cell}
										points={runs}
										pointsOf={(other) => runPoints(pointsOf(other), props.cell(), row)}
										months={monthsState}
										onRetryMonths={retryMonths}
										across={hasAcross() ? props.across : undefined}
										loader={props.loader}
										allMachines={allMachines}
										setAllMachines={setAllMachines}
										windowed={() => bounds() !== null}
										group={group}
										onGroup={onGroup}
									/>
								</div>
								<div class="ins-side">
									<Show when={isRequests(props.cell().method)}>
										<Phases derivation={() => f().derivations?.[props.cell().method] as Loose} windowed={() => win() !== "all" || group() !== null} />
									</Show>
									<NewestRuns row={row} cell={props.cell} points={() => ofGroup(points(), group())} scope={scope} />
									<Show when={row.cost}>
										<CostSummary
											costKey={row.cost!}
											figures={shownFigures}
											bases={() => view()?.bases ?? null}
											single={() => props.cell().core !== undefined}
											group={group}
											scope={scope}
											perTb={() => perTbSaid(row.benchmark, props.cell().service ?? null, row.cost, shownFigures()?.cost ?? null, props.cell().fee)}
										/>
									</Show>
								</div>
							</div>
							<MethodProvenanceBar row={row} cell={props.cell} host={props.host} file={f} docs={props.docs} window={win} open={details} onToggle={() => setDetails((on) => !on)} />
						</>
					);
				}}
			</Show>
		</div>
	);
}

// ---------------------------------------------------------------- the distribution

/**
 * A tally's pooled histogram (an ops v1 metric, a requests phase), over every Run: FILE is the
 * Series file with its histograms, null while it is on its way (STATE), and FALLBACK the one held,
 * whose figures are shown meanwhile. WINDOWED says the drawer shows fewer Runs than every one (a
 * window, a Group), and the panel says it is of every Run.
 */
function Distribution(props: { row: TimetableRow; cell: () => TimetableCell; file: () => Loose | null; fallback: () => Loose; state: () => "ok" | "loading" | "error"; onRetry: () => void; windowed: () => boolean }) {
	const source = (): Loose => props.file() ?? props.fallback();
	const tallies = (): { name: string; t: Loose }[] => {
		const c = props.cell();
		const d = source().derivations?.[c.method] as Loose | undefined;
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
	const pool = (): Loose | null => (isRequests(props.cell().method) ? ((source().derivations?.[props.cell().method] as Loose | undefined)?.pool ?? null) : null);
	const failed = (): number => pool()?.failed ?? 0;
	const [chosen, setChosen] = createSignal<string | null>(null);
	const [log, setLog] = createSignal(true);
	const current = () => tallies().find((x) => x.name === chosen()) ?? tallies()[0] ?? null;

	return (
		<div class="ins-dist" data-hist={props.state()}>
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
					const bars = () => barsOf(t().histogram);
					const hasBins = () => bars().length > 0;
					/** The reader's range (held for the tab, ./histogram.ts) as this tally shows it: Max where it lacks the mark; none hidden without a histogram. */
					const view = () => bodyOf(bars(), marks(), range());
					const shown = (): Range => view().range;
					const unitOf = (n: number) => `${ops() ? "op" : "request"}${n === 1 ? "" : "s"}`;
					const hiddenSaid = () => {
						const v = view();
						const parts: string[] = [];
						if (v.below > 0) parts.push(`${formatCount(v.below).full} below ${v.lowName}`);
						if (v.above > 0) parts.push(`${formatCount(v.above).full} above ${v.highName}`);
						return parts.length ? `${parts.join(" · ")} hidden` : "";
					};
					return (
						<>
							<div class="ins-title">
								<h3>
									Latency
									<Show when={props.windowed()}>
										<span class="ins-scope muted" title="The Series file gives the pooled histogram over every Run alone">
											{" "}
											· pooled over {EVERY_RUN}
										</span>
									</Show>
								</h3>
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
									<Show when={hasBins() && rangesOf(marks()).length > 1}>
										<div class="seg" role="group" aria-label="Range">
											<For each={rangesOf(marks())}>
												{([r, label]) => (
													<button type="button" aria-pressed={shown() === r ? "true" : "false"} title={BODY[r].title} onClick={() => setRange(r)}>
														{BODY[r].label}
													</button>
												)}
											</For>
										</div>
									</Show>
									<Show when={hasBins()}>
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
							<Show
								when={hasBins()}
								fallback={
									props.state() === "loading" ? (
										<p class="muted" role="status">
											Loading the histogram…
										</p>
									) : props.state() === "error" ? (
										<p class="muted">
											Could not load the histogram.{" "}
											<button type="button" class="link" onClick={props.onRetry}>
												retry
											</button>
										</p>
									) : (
										<p class="muted">No histogram for {labelOf(cur().name)}.</p>
									)
								}
							>
								<LatencyHistogram bins={t().histogram as [number, number][]} marks={marks()} log={log()} range={range()} min={min()} max={max()} />
							</Show>
							<p class="ins-facts">
								<span>
									{formatCount(count()).full} {ops() ? "ops" : "requests"}
								</span>
								<Show when={failed() > 0}>
									<span title={failuresSaid(pool()!.failures)}>{formatCount(failed()).full} failed</span>
								</Show>
								<span>{formatCount(runsCount()).full} runs</span>
								<Show when={hiddenSaid()}>
									<span class="hist-hidden" title={`${formatCount(view().below + view().above).full} ${unitOf(view().below + view().above)} outside the body drawn; Max draws every bin`}>
										{hiddenSaid()}
									</span>
								</Show>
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
		</div>
	);
}

const W = 1000;
const H = 180;
const MH = 24;

/**
 * A tally's histogram with its percentiles marked, on a log or linear axis. RANGE draws the body
 * (bodyOf, ./histogram.ts): P1–P99 or P0.1–P99.9 trims both tails to the bins holding those
 * quantiles and leaves off the marks past them; Max (or a tally lacking the high mark) draws every
 * bin. Mark labels sit in as many rows as they need never to touch (placeMarks). Zoomed, a strip
 * under the axis draws every bin from MIN to MAX on a log axis and boxes the body drawn above. The
 * legend still says every mark.
 */
export function LatencyHistogram(props: { bins: [number, number][]; marks: Mark[]; log?: boolean; range?: Range; min?: number | null; max?: number | null }) {
	const isLog = () => props.log ?? true;
	const view = () => bodyOf(barsOf(props.bins), props.marks, props.range ?? "max");
	const bars = () => view().bars;
	// The plot's width in px, so that mark labels can be laid out clear of each other.
	const [width, setWidth] = createSignal(800);
	const measure = (el: HTMLElement) => {
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver((es) => setWidth(es[0]!.contentRect.width || 800));
		ro.observe(el);
		onCleanup(() => ro.disconnect());
	};
	const layout = () => placeMarks(view().marks.map((m) => ({ ...m, at: x(m.ns) })), width());
	// The minimap: every bin on a log axis from the fastest op to the slowest, the body drawn above boxed in it.
	const all = () => barsOf(props.bins);
	const fullDomain = () => {
		const b = all();
		const lo = Math.max(props.min ?? b[0]?.lo ?? 1, 1);
		const hi = Math.max(props.max ?? b.at(-1)?.hi ?? lo, lo + 1);
		return { lo, hi };
	};
	const mx = (v: number) => shareOf(v, fullDomain(), true);
	const miniPath = () => {
		const b = all();
		const most = Math.log1p(Math.max(...b.map((bar) => bar.count)));
		return b
			.map((bar) => {
				const x0 = mx(bar.lo) * W;
				const x1 = Math.max(mx(bar.hi) * W, x0 + 1.5);
				const h = Math.max((Math.log1p(bar.count) / most) * MH, 1);
				return `M${x0.toFixed(2)} ${MH}V${(MH - h).toFixed(2)}H${x1.toFixed(2)}V${MH}Z`;
			})
			.join("");
	};
	const win = () => {
		const b = bars();
		return { from: mx(b[0]?.lo ?? 1), to: mx(b.at(-1)?.hi ?? 1) };
	};
	const domain = () => domainOf(bars(), view().marks, isLog());
	const x = (v: number) => shareOf(v, domain(), isLog());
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
	const ticks = () => axisTicks(domain(), isLog(), (v) => `${formatDuration(v, { significant: 3 }).short} ${formatDuration(v).unit}`);
	return (
		<figure class="hist">
			<div class="hist-plot" ref={measure} style={{ "--mark-rows": String(layout().rows) }}>
				<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
					<path class="hist-bars" d={path()} />
				</svg>
				<For each={layout().placed}>
					{(m) => (
						<span class={{ "hist-mark": true, flip: m.flip }} style={{ left: `${(m.at * 100).toFixed(3)}%`, "--row": String(m.row) }}>
							<span>{m.name}</span>
						</span>
					)}
				</For>
			</div>
			<div class="hist-axis" aria-hidden="true">
				<For each={ticks()}>{(t) => <span style={{ left: `${(t.at * 100).toFixed(3)}%` }}>{t.label}</span>}</For>
			</div>
			<Show when={view().range !== "max" && all().length > 1}>
				<div class="hist-mini" title="Every bin, fastest to slowest, on a log axis; the box is the body drawn above">
					<div class="hist-mini-strip">
						<svg viewBox={`0 0 ${W} ${MH}`} preserveAspectRatio="none" aria-hidden="true">
							<path d={miniPath()} />
						</svg>
						<span class="hist-mini-win" style={{ left: `${(win().from * 100).toFixed(3)}%`, width: `${Math.max((win().to - win().from) * 100, 0.4).toFixed(3)}%` }} />
					</div>
					<div class="hist-mini-axis">
						<span>{said(formatDuration(fullDomain().lo))}</span>
						<span class="muted">full range · log</span>
						<span>{said(formatDuration(fullDomain().hi))}</span>
					</div>
				</div>
			</Show>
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

type Bar = { index: number; machine: PageMachine; cell: TimetableCell; value: number | null; text: string; basis?: "core" | "box" };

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
				const c = v != null ? costShown(props.row.cost!, v, x.cell.core) : null;
				return { ...x, value: v, basis: c?.basis, text: c ? `${c.short} ${c.unit}` : "—" };
			}
			if (byRate()) {
				const v = x.cell.rate;
				return { ...x, value: v, text: v != null ? said(rate(v)) : "—" };
			}
			const v = x.cell.p50;
			return { ...x, value: v, text: v != null ? said(duration(v, props.row)) : "—" };
		});
		const descending = mode === "speed" && byRate();
		// A per-core cost compares with per-core costs only: those first, then any machine's whole-box cost (a window without one topology).
		const rank = (b: Bar) => (b.basis === "box" ? 1 : 0);
		return list.sort((a, b) => (a.value === null ? 1 : b.value === null ? -1 : rank(a) - rank(b) || (descending ? b.value - a.value : a.value - b.value)));
	};
	// Each basis on its own scale, named, where per-core and whole-box costs are both drawn (./across.ts).
	const groups = () => barGroups(bars());
	const title = (b: Bar) => {
		const parts = [b.machine.instanceType];
		if (b.cell.rate != null) parts.push(`median ${exactly(rate(b.cell.rate))}`);
		if (b.cell.p50 != null) parts.push(`P50 ${exactly(duration(b.cell.p50, props.row))}`);
		if (props.row.cost && b.cell.cost != null) parts.push(costShown(props.row.cost, b.cell.cost, b.cell.core).title);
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
				<For each={groups()}>
					{(g) => (
						<>
							<Show when={g.label}>{(label) => <p class="dest-group muted">{label()}</p>}</Show>
							<For each={g.bars}>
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
														width: `${b.width.toFixed(2)}%`,
														...(colored() ? { background: machineColor(b.index), opacity: active() ? "1" : "0.7" } : {}),
													}}
												/>
											</span>
											<span class="dest-val">{b.text}</span>
										</button>
									);
								}}
							</For>
						</>
					)}
				</For>
			</div>
		</section>
	);
}

// ---------------------------------------------------------------- the Runs over time

const SW = 1000;
const SH = 100;

/**
 * The inspected Series' counted Runs in the window (POINTS, each Run's own figure for the row:
 * ./runpoints.ts), oldest left, by when they started; or every machine's, colour-coded, when toggled
 * (a runs v1 row). A Group picked draws its Runs alone, its line and its dots from the one filter
 * (ofGroup), wherever they fall, under All machines too (the inspected machine's; another machine's
 * Series has Groups of its own, so its line draws every Run); the marks where the Group changes stay,
 * to pick another. The axes are worked out once per drawing (./trend.ts), each dot placed from them.
 * Single-machine mode draws runs v1's median dashed across with at least 15% either side so steady
 * benchmarks look flat. All-machines mode shares the time and y-axes and defaults to a log y-axis
 * when machines span 3×+. MONTHS says whether the older Runs the window needs are in.
 */
function OverTime(props: {
	row: TimetableRow;
	cell: () => TimetableCell;
	points: () => RunPoint[];
	pointsOf: (file: Loose) => RunPoint[];
	months: () => "ok" | "loading" | "error";
	onRetryMonths: () => void;
	across?: Across;
	loader?: Loader;
	allMachines?: () => boolean;
	setAllMachines?: (v: boolean) => void;
	windowed: () => boolean;
	group?: () => string | null;
	onGroup?: (id: string | null) => void;
}) {
	const loop = () => props.cell().method === "runs_v1";
	const r = () => (loop() ? props.cell().runs : null);
	const points = () => props.points();
	const picked = () => props.group?.() ?? null;
	/** The Runs drawn: the Group's alone when one is picked (its line and its dots alike). */
	const shown = createMemo(() => ofGroup(points(), picked()));
	const canAll = () => !!props.across && !!props.loader && !!props.allMachines && !!props.setAllMachines;
	const showAll = () => canAll() && props.allMachines!();
	const [scalePref, setScalePref] = createSignal<"auto" | "log" | "linear">("auto");

	/** Every machine's line, the inspected one's of the Group picked as well (./trend.ts). */
	const allSeries = createMemo(() => {
		if (!showAll() || !props.across || !props.loader) return [];
		const loaded = props.loader.files();
		const files = props.across.cells().map((c) => {
			const l = c ? loaded[c.url] : undefined;
			return l?.state === "ok" ? l.file : null;
		});
		return machineLines(props.across.machines, files, props.across.active(), points(), picked(), props.pointsOf).map((line) => ({ ...line, color: machineColor(line.index) }));
	});
	const loadingCount = () => {
		if (!showAll() || !props.across || !props.loader) return 0;
		const files = props.loader.files();
		return props.across.cells().filter((c) => c && (!files[c.url] || files[c.url]!.state === "loading")).length;
	};

	const median = () => r()?.p50 ?? null;
	/** The axes, worked out once per drawing: each dot is placed from them in constant time. */
	const plot = createMemo(() => plotOf(showAll() ? allSeries().map((s) => s.points) : [shown()], { all: showAll(), median: median(), scale: scalePref() }));
	const useLog = () => plot()?.log ?? false;
	const yDomain = () => plot()?.domain ?? null;
	const timeBounds = () => plot()?.time ?? null;
	const x = (at: number) => plot()!.x(at);
	const y = (v: number) => plot()!.y(v);
	const path = (pts: RunPoint[]) => pathOf(pts, plot()!, SW, SH);
	/** Where the Group changes between two Runs in the window (of every Group, to pick another), inside the span drawn. */
	const changes = () =>
		showAll()
			? []
			: points().flatMap((p, i, ps) => {
					const prev = ps[i - 1];
					if (!prev || p.group === prev.group) return [];
					const at = (x(prev.at) + x(p.at)) / 2;
					return at >= 0 && at <= 1 ? [{ at, group: p.group ?? "?" }] : [];
				});
	const quantiles = () =>
		(
			[
				["P5", r()?.p5],
				["P50", r()?.p50],
				["P95", r()?.p95],
			] as const
		).flatMap(([name, v]) => (typeof v === "number" ? [{ name, v }] : []));
	const unit = () => (props.row.perCount ? props.row.perCount.of : props.row.metric ? "op" : isRequests(props.cell().method) ? "request" : (props.cell().per ?? props.row.per ?? "repetition"));
	const pct = (share: number) => `${(share * 100).toFixed(3)}%`;
	const hasPlot = () => plot() !== null;
	/**
	 * Whether the Runs drawn read the same, within 1% of their middle value (steadySpread, ./trend.ts:
	 * a histogram's bins quantise each Run's P50, so a steady disk reads one bin or its neighbour):
	 * then the chart folds to a short strip with one dashed line at the middle value, and the title
	 * says "steady", or "steady ±x%" when they spread at all. Never with every machine drawn.
	 */
	const steady = createMemo(() => {
		if (showAll() || plot() === null) return null;
		const s = steadySpread(shown());
		if (!s?.steady) return null;
		const { lo, hi } = plot()!.raw;
		const title = s.pct === 0 ? `Every Run reads ${said(duration(s.mid, props.row))}` : `${said(duration(lo, props.row))} – ${said(duration(hi, props.row))} across ${formatCount(shown().length).full} runs`;
		return { mid: s.mid, text: s.pct === 0 ? "steady" : `steady ±${s.pct.toFixed(1)}%`, title };
	});
	/** The dashed line: at the middle value when steady, else at runs v1's median with no Group picked. */
	const lineAt = () => steady()?.mid ?? (!showAll() && picked() === null ? median() : null);
	const activeMachine = () => (props.across ? props.across.machines[props.across.active()] : undefined);

	return (
		<>
			<div class="ins-title">
				<h3>
					{loop() ? "Over time" : "Each Run's P50"}
					<Show when={steady()}>{(st) => <span class="badge trend-badge" title={st().title}>{st().text}</span>}</Show>
				</h3>
				<div class="ins-controls">
					<Show when={loadingCount() > 0 || props.months() === "loading"}>
						<span class="muted small" role="status">
							{props.months() === "loading" ? "loading older runs…" : "loading…"}
						</span>
					</Show>
					<Show when={props.months() === "error"}>
						<span class="muted small">
							older runs could not be loaded ·{" "}
							<button type="button" class="link" onClick={props.onRetryMonths}>
								retry
							</button>
						</span>
					</Show>
					<Show when={!showAll()}>
						<span class="muted small">
							{formatCount(shown().length).full} runs{picked() === null ? "" : ` in group ${picked()}`} · per {unit()}
						</span>
					</Show>
					<Show when={showAll() && (plot()?.raw.lo ?? 0) > 0}>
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
			<Show when={hasPlot()} fallback={<p class="muted">{props.months() === "loading" ? "Loading runs…" : props.windowed() ? (picked() === null ? "No run in this window." : `No run of group ${picked()} in this window.`) : "No runs recorded yet."}</p>}>
				<figure class={{ trend: true, steady: !!steady() }}>
					<div class={{ "trend-plot": true, multi: showAll() }}>
						<svg viewBox={`0 0 ${SW} ${SH}`} preserveAspectRatio="none" aria-hidden="true">
							<Show when={lineAt() !== null}>
								<line class="trend-median" x1="0" x2={SW} y1={y(lineAt()!) * SH} y2={y(lineAt()!) * SH} vector-effect="non-scaling-stroke" />
							</Show>
							<Show when={showAll()} fallback={<path class="trend-line" d={path(shown())} vector-effect="non-scaling-stroke" />}>
								<For each={allSeries()}>{(s) => <path class={s.selected ? "trend-line sel" : "trend-line other"} d={path(s.points)} style={{ stroke: s.color }} vector-effect="non-scaling-stroke" />}</For>
							</Show>
						</svg>
						<For each={changes()}>
							{(c) => (
								<button
									type="button"
									class="trend-group"
									style={{ left: pct(c.at) }}
									aria-pressed={picked() === c.group ? "true" : "false"}
									title={`Group ${c.group} from here: ${picked() === c.group ? "show every Run again" : "show only its Runs"}`}
									onClick={() => props.onGroup?.(picked() === c.group ? null : c.group)}
								>
									<span>{c.group}</span>
								</button>
							)}
						</For>
						<Show
							when={showAll()}
							fallback={
								<For each={shown()}>
									{(p) => (
										<span
											class="trend-dot"
											data-group={p.group ?? undefined}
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
						<Show
							when={steady()}
							fallback={
								<>
									<span class="trend-y top" aria-hidden="true">
										{said(duration(yDomain()!.hi, props.row, 3))}
									</span>
									<span class="trend-y bottom" aria-hidden="true">
										{said(duration(yDomain()!.lo, props.row, 3))}
									</span>
								</>
							}
						>
							{(st) => (
								<span class="trend-y mid" style={{ top: `calc(.5rem + ${y(st().mid).toFixed(4)} * (100% - 1rem))` }}>
									{said(duration(st().mid, props.row))}
								</span>
							)}
						</Show>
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

/** Each phase's own P50, over every Run (the Series file gives them so alone): WINDOWED says the drawer shows fewer, and the panel says it is of every Run. */
function Phases(props: { derivation: () => Loose | undefined; windowed: () => boolean }) {
	const phases = () => {
		const all = (props.derivation()?.pool?.phases ?? {}) as Record<string, Loose>;
		return PHASES.flatMap((name) => (all[name] && typeof all[name]!.p50 === "number" ? [{ name, p50: all[name]!.p50 as number }] : []));
	};
	const sum = () => phases().reduce((s, p) => s + p.p50, 0);
	return (
		<Show when={phases().length > 0}>
			<section class="phases">
				<h3 title="Each phase's own P50 median">
					Phases
					<Show when={props.windowed()}>
						<span class="ins-scope muted"> · {EVERY_RUN}</span>
					</Show>
				</h3>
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

/**
 * The newest Runs of the window (POINTS: the Group's alone when one is picked), newest first, as the
 * row's Method counts them: a request row's as the requests Method does (a Run whose requests partly
 * failed still counts there), any other's by what it measured of the Run (./runpoints.ts). SCOPE
 * says which Runs they are of.
 */
function NewestRuns(props: { row: TimetableRow; cell: () => TimetableCell; points: () => Loose[]; scope: () => string | null }) {
	const points = (): Loose[] => props.points().slice(-5).reverse();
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
		const v = pointValue(p, props.cell(), props.row);
		if (v !== null) return <span title={exactly(duration(v, props.row))}>{said(duration(v, props.row))}</span>;
		return <span class="muted">—</span>;
	};
	return (
		<Show when={points().length > 0}>
			<section class="runs">
				<h3>
					Recent runs
					<Show when={props.scope()}>
						<span class="ins-scope muted"> · {props.scope()}</span>
					</Show>
				</h3>
				<ul>
					<For each={points()}>
						{(p) => {
							const at = formatMoment(p.started_at);
							const groupTip = p.group ? ` · group ${p.group}` : "";
							return (
								<li>
									{/* The Run in the inspector (/runs/<id>), a page change in place; its external fallback opens in a new tab. */}
									{typeof p.run === "string" && RUN_ID.test(p.run) ? (
										<a href={runPath(p.run)} title={`${at.full}${groupTip} · Run ${p.run}`}>
											{shortDateTime(p.started_at)}
										</a>
									) : (
										<a href={p.evidence} target="_blank" rel="noopener" title={`${at.full}${groupTip} · Run ${p.run}`}>
											{shortDateTime(p.started_at)}
										</a>
									)}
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

// ---------------------------------------------------------------- compact cost line (its formula and price file are under Code & config)

/**
 * The unit cost of the Runs the drawer shows (FIGURES: the Group's, else the window's; economics
 * v1's), and which Runs it is of (SCOPE). For a single-threaded CPU Series (SINGLE: its cell
 * carries the bases) the window's cost on every basis the API gives (BASES): per physical core, per
 * vCPU on a box with SMT, and the whole box, with the hourly price of each, the box's topology and,
 * over every Run, the formula of the per-core price; or, where the window's per-core cost is not
 * covered, the whole box's and the API's reason. A Group's cost is the whole box's: the API gives
 * no per-core figure of a Group.
 */
function CostSummary(props: { costKey: CostKey; figures: () => Figures | null; bases: () => CostBases | null; single: () => boolean; group: () => string | null; scope: () => string | null; perTb: () => PerTb | null }) {
	const cost = () => props.figures()?.cost ?? null;
	const line = () => basisCostSaid(props.costKey, cost()!, props.figures()!.basis, props.single());
	const b = () => (props.group() === null ? props.bases() : null);
	const onCore = () => props.figures()?.basis === "core" && b() !== null && b()!.core !== null;
	const smt = () => (b()?.cpu?.smt ?? 1) > 1;
	const hourly = () => {
		const x = b()!;
		const parts: string[] = [];
		if (x.coreHour !== null) parts.push(`$${usd(x.coreHour).short}/hr per ${smt() ? "physical core" : "core"}`);
		if (smt() && x.vcpuHour !== null) parts.push(`$${usd(x.vcpuHour).short}/hr per vCPU`);
		if (x.boxHour !== null) parts.push(`$${usd(x.boxHour).short}/hr whole box`);
		return parts.join(" · ");
	};
	return (
		<Show when={cost() !== null}>
			<section class="econ">
				<h3>
					Cost
					<Show when={props.scope()}>
						<span class="ins-scope muted"> · {props.scope()}</span>
					</Show>
				</h3>
				<p title={onCore() ? `${basesSaid({ ...b()!, core: b()!.core! })}: ${basisLong(props.costKey)}` : line().title}>
					{line().short} <span class="muted">{line().unit}</span>
					<Show when={line().note}>{(note) => <span class="muted"> {note()}</span>}</Show>
				</p>
				<Show when={props.perTb()}>
					{(t) => (
						<p class="econ-bases muted" title={t().title}>
							{t().short} {t().unit}
						</p>
					)}
				</Show>
				<Show when={onCore()}>
					<p class="econ-bases muted" title={basesSaid({ ...b()!, core: b()!.core! })}>
						{smt() ? "per physical core" : "per core (1 vCPU = 1 core)"}
						<Show when={smt() && b()!.vcpu !== null}> · ${usd(b()!.vcpu!).short} per vCPU ({smtSaid(b()!.cpu!)})</Show>
						<Show when={b()!.box !== null}> · ${usd(b()!.box!).short} whole box</Show>
					</p>
					<Show when={b()!.cpu}>{(cpu) => <p class="econ-bases muted">{topologySaid(cpu())}</p>}</Show>
					<Show when={hourly()}>{(h) => <p class="econ-bases muted">{h()}</p>}</Show>
					<Show when={b()!.coreHourFormula}>{(m) => <p class="econ-bases muted">Price per core: {m()}</p>}</Show>
				</Show>
				<Show when={props.single() && props.group() !== null}>
					<p class="econ-bases muted">Per-core figures are given for the whole window, not per Group.</p>
				</Show>
				<Show when={props.single() && props.group() === null && !onCore()}>
					<p class="econ-bases muted">No per-core figure: {b()?.why ?? "this Series file gives none for these Runs"}.</p>
				</Show>
			</section>
		</Show>
	);
}

// ---------------------------------------------------------------- compact footer + collapsible provenance

export function MethodProvenanceBar(props: { row: TimetableRow; cell: () => TimetableCell; host?: () => PageMachine; file: () => Loose; docs: string; window?: () => SiteWindow; open: () => boolean; onToggle: () => void }) {
	return (
		<div class="prov-wrap">
			<div class="prov">
				<span class="prov-meta">
					<button type="button" class="link prov-toggle" aria-expanded={props.open() ? "true" : "false"} onClick={props.onToggle}>
						{props.open() ? "▾ Code & config" : "▸ Code & config"}
					</button>
					{props.cell().az ? `${props.cell().az}` : props.host?.().instanceType ?? ""}
					{props.cell().newestRunStartedAt ? (
						<>
							{props.cell().az ? " · " : ""}
							<span title={formatMoment(props.cell().newestRunStartedAt!).full}>Updated {shortDay(props.cell().newestRunStartedAt!)}</span>
						</>
					) : null}
				</span>
				<span class="prov-actions">
					{/* Every Series of the benchmark, side by side: its operation page (src/op/Page.tsx), a page change in place. */}
					<a class="explore" href={opPath(props.row.benchmark)}>
						Explore all variants →
					</a>
					<a href={props.docs}>How it works</a>
					<a href={props.cell().url} target="_blank" rel="noopener">
						JSON
					</a>
				</span>
			</div>
			<Show when={props.open()}>
				<Provenance row={props.row} cell={props.cell} file={props.file} docs={props.docs} window={props.window} />
			</Show>
		</div>
	);
}
