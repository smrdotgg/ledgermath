// An operation page (/op/<benchmark>): every Series of one benchmark, side by side. A table at the
// top that compares them the way the benchmark varies (across machine types; along a queue depth
// or a connection count; across Services), filtered by the params that vary; up to five rows
// checked, which the charts below draw over one another; what the benchmark measures and does not,
// from its README; and the measured code and configuration of the row checked last.
//
// Everything the page shows on load comes from the Series list, rendered into the page by the
// build (src/data/ops.ts, scripts/op-pages.ts): the table, the tail, the saturation sweep and the
// request phases. Nothing is fetched on load: a Series' own file (its histogram, its Runs) is
// fetched when the pointer or the focus rests on its row, ahead of a click, or when the reader
// checks a row or asks for the files, since the data API limits requests per reader.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import { benchmarkDocsUrl, formatCount, type PageData } from "../data";
import { Flags, WindowSwitch } from "../windows";
import { type About, chooseFilter, filtered, metricOf, type OpData, type OpRow, speedOf } from "../data/ops";
import { createLoader, type Load } from "../home/Inspector";
import { takeHistograms, withHistograms } from "../home/loader";
import { barsOf } from "../home/histogram";
import { RaceChart } from "../race/RaceChart";
import { opRace, tallyOf } from "../race/lanes";
import { CodeExcerpt } from "../home/Provenance";
import { excerptId, isArm } from "../home/excerpts";
import { CODE } from "virtual:ledgermath-excerpts";
import { REPOSITORY_FILES } from "../pages.text";
import { RUN_ID, runPath } from "../runs/address";
import { colorOf, DailyHistoryChart, type Held, LatencyHistogramOverlay, PhaseBars, SaturationSweepChart, TailPercentileCurve } from "./charts";
import { SortHead } from "../tables/SortHead";
import { type Order, sortRows } from "../tables/sort";
import { badgeDims, configLines, differing, groupLabel, groupName, hostTitle, isFig, leadLabel, OP_FIRST, type OpSort, opSortValue, rowBadges, rowCells, seriesLabel, valueLabel } from "./said";

type Scalar = string | number | boolean;
type Loose = Record<string, any>;

/** At most this many rows checked at once: more lines than that no longer read apart. */
export const MAX_CHECKED = 5;

const KIND_TEXT = { machine: "across machine types", sweep: "along a sweep", service: "across Services" } as const;

function Segments(props: { parts: About["measures"] }) {
	return <For each={props.parts}>{(part) => (typeof part === "string" ? part : <code>{part.code}</code>)}</For>;
}

/** DRAWERS: the address of the site's drawers pack, used only when the tab already holds it (../home/loader.ts). */
export default function OpPage(props: { data: PageData; op: OpData; about: About; drawers?: string | null }) {
	const op = props.op;
	const data = props.data;
	const loader = createLoader(props.drawers, fetch, { ifHeld: true });
	const byId = new Map(op.rows.map((row) => [row.id, row]));
	const machine = (type: string | null) => data.machines.find((m) => m.instanceType === type);

	const [filter, setFilter] = createSignal<Record<string, Scalar | null>>({ ...op.defaults });
	/** The column the reader sorted the table by; until then, the fastest first (a sweep: each group along its sweep). */
	const [order, setOrder] = createSignal<Order<OpSort> | null>(null);
	const [checked, setChecked] = createSignal<string[]>([...op.checked]);
	/** Whether the reader has asked for the checked Series' own files: by checking a row, or with a button. */
	const [asked, setAsked] = createSignal(false);

	const shown = createMemo(() => filtered(op, filter()));
	const badges = createMemo(() => badgeDims(op, filter()));
	/** ROWS in the column order the reader chose, if any. */
	const byColumn = (rows: OpRow[]) => sortRows(rows, order(), (row, key) => opSortValue(op, row, key, badges()));
	const sorted = createMemo(() => {
		const rows = [...shown()].sort((a, b) => {
			const sa = speedOf(a);
			const sb = speedOf(b);
			if (!sa) return sb ? 1 : 0;
			if (!sb) return -1;
			return sa.higher ? sb.value - sa.value : sa.value - sb.value;
		});
		return byColumn(rows);
	});
	/** A sweep page's rows, in groups that differ only in the sweep, each walked in order. */
	const groups = createMemo(() => {
		const out = new Map<string, OpRow[]>();
		for (const row of shown()) out.set(groupLabel(op, row), [...(out.get(groupLabel(op, row)) ?? []), row]);
		const sweep = op.sweep!;
		return [...out.values()].map((rows) => ({ label: groupName(op, rows[0]!, filter()), rows: byColumn(rows.sort((a, b) => Number(a.p[sweep] ?? op.fixed[sweep] ?? 0) - Number(b.p[sweep] ?? op.fixed[sweep] ?? 0))) }));
	});

	const checkedRows = () => checked().flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
	const color = (row: OpRow) => colorOf(Math.max(0, checked().indexOf(row.id)));
	/** A checked row's name in the charts: its machine type, and what tells it from the other checked rows. */
	const label = (row: OpRow) => seriesLabel(op, row, differing(op, checkedRows()));
	const toggle = (row: OpRow) => {
		setChecked((now) => (now.includes(row.id) ? now.filter((id) => id !== row.id) : now.length >= MAX_CHECKED ? now : [...now, row.id]));
		setAsked(true);
	};
	const soon = (row: OpRow) => loader.prefetch([row.url], "high");
	// The checked Series' files, once the reader has asked for them.
	createEffect(
		() => (asked() ? checkedRows().map((row) => row.url) : []),
		(urls) => {
			for (const url of urls) loader.ensure(url);
		},
	);
	const held = (): Held[] =>
		checkedRows().map((row) => {
			const l: Load | undefined = loader.files()[row.url];
			if (l?.state === "ok") return { row, file: l.file, state: "ok" };
			if (l?.state === "error") return { row, file: null, state: "error", message: l.message };
			return { row, file: null, state: l?.state === "loading" || asked() ? "loading" : "idle" };
		});
	// The pooled histograms the drawers pack leaves out: the Series' own files, once the reader has asked for the checked rows'.
	takeHistograms(loader, () => (asked() ? checkedRows().map((row) => row.url) : []));
	/** The checked rows' files with their histograms: what the histograms and Live tail draw. */
	const heldWhole = (): Held[] => held().map((h) => withHistograms(loader, h.row.url, h));
	/** Asks again for a file that failed, the Series' own file too. */
	const retry = (url: string) => {
		loader.ensure(url);
		if (loader.extras()[url]?.state === "error") loader.take(url);
	};
	/** The checked rows as a race (src/race): where the page races and two or more have a figure within a linear spread. */
	const race = createMemo(() => opRace(op, checkedRows(), label, color));
	/** A race lane's pooled histogram (its key is its row's id), once its Series file is held: what Live tail draws from. Asking loads the checked rows' files, as the histograms' button does. */
	const raceTail = {
		bins: (key: string) => {
			const h = heldWhole().find((x) => x.row.id === key);
			const t = h?.file ? tallyOf(h.row.method, metricOf(op, h.row), h.file) : null;
			return t ? barsOf(t.histogram) : null;
		},
		ask: () => setAsked(true),
		waiting: () => heldWhole().some((h) => h.state === "loading"),
	};
	/** The row Code & config shows: the one checked last, else the first the filter shows. */
	const primary = (): OpRow | undefined => checkedRows().at(-1) ?? sorted()[0];

	const hasRate = op.rows.some((row) => row.rate !== null);
	const hasRequests = op.rows.some((row) => row.phases !== null);
	const hasHistogram = op.rows.some((row) => row.method !== "runs_v1");
	const types = new Set(op.rows.map((row) => row.type).filter(Boolean)).size;
	const leadHead = op.kind === "sweep" ? (op.sweep === "queue_depth" ? "Queue depth" : "Connections") : op.kind === "service" ? "Service" : "Machine";
	const columns = 4 + (op.kind === "machine" ? 0 : 1) + 3 + (hasRate ? 1 : 0) + (op.cost ? 1 : 0);
	const head = (key: OpSort, label: string, cls?: string) => (
		<SortHead col={key} first={OP_FIRST[key]} order={order} onSort={setOrder} class={cls} end={key !== "lead" && !cls}>
			{label}
		</SortHead>
	);

	function Row(p: { row: OpRow }) {
		const row = p.row;
		const cells = rowCells(op, row);
		const on = () => checked().includes(row.id);
		const full = () => !on() && checked().length >= MAX_CHECKED;
		const m = machine(row.type);
		const MachineName = () => (m ? <span title={hostTitle(m, row.az)}>{row.type}</span> : <span>{row.type ?? "—"}</span>);
		const Fig = (c: { cell: ReturnType<typeof rowCells>["p50"] }) =>
			isFig(c.cell) ? (
				<span title={c.cell.title}>
					{c.cell.short} <span class="u">{c.cell.unit}</span>
				</span>
			) : (
				<span class="dash" title={`No figure: ${c.cell.why}.`}>
					—
				</span>
			);
		return (
			<tr data-id={row.id} class={{ row: true, on: on(), dim: speedOf(row) === null }} onPointerEnter={() => soon(row)} onFocusIn={() => soon(row)}>
				<td class="ck">
					<input
						type="checkbox"
						checked={on()}
						disabled={full()}
						aria-label={`Compare ${seriesLabel(op, row)}`}
						title={full() ? `At most ${MAX_CHECKED} rows at once` : undefined}
						style={on() ? { "accent-color": color(row) } : undefined}
						onChange={() => toggle(row)}
					/>
				</td>
				<th scope="row" class="lead">
					<Show when={op.kind === "machine"} fallback={<span>{leadLabel(op, row)}</span>}>
						<MachineName />
					</Show>
				</th>
				<td class="variant">
					<span class="badges">
						<For each={rowBadges(op, row, badges())}>{(b) => <span class="badge">{b}</span>}</For>
					</span>
				</td>
				<Show when={op.kind !== "machine"}>
					<td class="host">
						<MachineName />
					</td>
				</Show>
				<td class="num">
					<Flags flags={row.flags} sid={row.id} context={`${op.title}, ${leadLabel(op, row)}`} />
					<Fig cell={cells.p50} />
				</td>
				<td class="num">
					<Fig cell={cells.p99} />
				</td>
				<td class="num">
					<Fig cell={cells.tail} />
				</td>
				<Show when={hasRate}>
					<td class="num">
						<Fig cell={cells.rate} />
					</td>
				</Show>
				<Show when={op.cost}>
					<td class="num cost">
						<Fig cell={cells.cost} />
						<Show when={cells.perTb}>
							{(t) => (
								<span class="per-tb" title={t().title}>
									{t().short} <span class="u">{t().unit}</span>
								</span>
							)}
						</Show>
					</td>
				</Show>
				<td class="num runs-n">
					<span title={cells.runs.title}>
						{cells.runs.short}
						<Show when={cells.runs.unit}>
							{" "}
							<span class="u">{cells.runs.unit}</span>
						</Show>
					</span>
				</td>
			</tr>
		);
	}

	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page">
				<div class="op-top">
					<a href={data.links.home}>← All benchmarks</a>
					<a href={benchmarkDocsUrl(op.benchmark)}>How {op.benchmark} works</a>
				</div>
				<h1>{op.title}</h1>
				<p class="op-sub">
					<code>{op.benchmark}</code> · compared {KIND_TEXT[op.kind]} ·{" "}
					<span class="op-count">
						{formatCount(op.rows.length).full} Series on {formatCount(types).full} machine types
					</span>{" "}
					· AWS {data.region}
				</p>

				<div class="controls op-controls">
					<WindowSwitch info={data.windows} class="control" />
					<For each={op.dims}>
						{(dim) => (
							<div class="control">
								<span class="control-name" id={`f-${dim.key}`}>
									{dim.label}
								</span>
								<div class="pills" role="group" aria-labelledby={`f-${dim.key}`}>
									<button type="button" class="pill" aria-pressed={filter()[dim.key] === "*" ? "true" : "false"} onClick={() => setFilter((f) => chooseFilter(op, f, dim.key, "*"))}>
										All
									</button>
									<For each={dim.values}>
										{(v) => (
											<button type="button" class="pill" aria-pressed={filter()[dim.key] === v ? "true" : "false"} onClick={() => setFilter((f) => chooseFilter(op, f, dim.key, v))}>
												{valueLabel(dim.key, v)}
											</button>
										)}
									</For>
								</div>
							</div>
						)}
					</For>
				</div>

				<div class="scroll op-scroll" tabindex="0" role="region" aria-label="Every Series in the filter">
					<table class="optbl">
						<thead>
							<tr>
								<th scope="col" class="ck">
									<span class="announcer">Compare</span>
								</th>
								{head("lead", leadHead)}
								{head("variant", "Variant", "variant")}
								<Show when={op.kind !== "machine"}>{head("machine", "Machine")}</Show>
								{head("p50", "P50")}
								{head("p99", "P99")}
								{head("tail", "P99/P50")}
								<Show when={hasRate}>{head("rate", "Rate")}</Show>
								<Show when={op.cost}>{head("cost", "Unit cost")}</Show>
								{head("runs", "Runs")}
							</tr>
						</thead>
						<Show
							when={op.kind === "sweep" && op.sweep}
							fallback={
								<tbody>
									<For each={sorted()}>{(row) => <Row row={row} />}</For>
								</tbody>
							}
						>
							<For each={groups()}>
								{(g) => (
									<tbody>
										<tr class="section">
											<th scope="rowgroup" colspan={columns}>
												<span>{g.label}</span>
											</th>
										</tr>
										<For each={g.rows}>{(row) => <Row row={row} />}</For>
									</tbody>
								)}
							</For>
						</Show>
					</table>
					<Show when={shown().length === 0}>
						<p class="muted op-empty">No Series in this filter.</p>
					</Show>
				</div>

				<section class="op-compare" aria-label="Checked rows">
					<div class="op-checked">
						<span class="muted">Compared:</span>
						<For each={checkedRows()} fallback={<span class="muted">check rows in the table to draw them below</span>}>
							{(row) => (
								<span class="lg">
									<span class="sw" style={{ background: color(row) }} aria-hidden="true" />
									<span>{label(row)}</span>
									<button type="button" class="link" aria-label={`Uncheck ${label(row)}`} onClick={() => toggle(row)}>
										×
									</button>
								</span>
							)}
						</For>
					</div>
					<div class="op-charts">
						<Show when={race()}>
							<RaceChart race={race} percentiles tail={hasHistogram ? raceTail : undefined} />
						</Show>
						<Show when={op.kind === "sweep" && op.sweep}>
							<SaturationSweepChart op={op} rows={shown} filter={filter} checked={checked} onToggle={toggle} />
						</Show>
						<TailPercentileCurve op={op} rows={checkedRows} color={color} label={label} />
						<Show when={hasRequests}>
							<PhaseBars op={op} rows={checkedRows} color={color} label={label} />
						</Show>
						<Show when={hasHistogram}>
							<LatencyHistogramOverlay op={op} held={heldWhole} color={color} label={label} onLoad={() => setAsked(true)} onRetry={retry} />
						</Show>
						<DailyHistoryChart op={op} held={held} color={color} label={label} onLoad={() => setAsked(true)} onRetry={loader.ensure} />
					</div>
				</section>

				<section class="op-about" aria-label="What this measures">
					<div>
						<h2>What this measures</h2>
						<p>
							<Segments parts={props.about.measures} />
						</p>
					</div>
					<div>
						<h2>What it does not measure</h2>
						<ul>
							<For each={props.about.not}>
								{(item) => (
									<li>
										<Segments parts={item} />
									</li>
								)}
							</For>
						</ul>
						<p class="op-more">
							<a href={benchmarkDocsUrl(op.benchmark)}>The whole method, on its page →</a>
						</p>
					</div>
				</section>

				<Show when={primary()}>{(row) => <MethodologyAndBeatItPanel op={op} row={row} loader={loader} />}</Show>
			</main>
			<Footer links={data.links} />
		</>
	);
}

// ---------------------------------------------------------------- Code & config, and the build behind a Run

type RunLoad = { state: "loading" } | { state: "ok"; run: Loose } | { state: "error"; message: string };

/**
 * The measured code and configuration of one row (the one checked last), with a link to change
 * the code; and, on the reader's click, the build behind the row's newest counted Run, read from
 * the Run's own file: compiler, command, and the binary's and source's SHA-256.
 */
function MethodologyAndBeatItPanel(props: { op: OpData; row: () => OpRow; loader: ReturnType<typeof createLoader> }) {
	const op = props.op;
	const code = () => {
		const row = props.row();
		const id = excerptId(op.benchmark, { ...op.fixed, ...row.p }, isArm(row.type ?? ""));
		return id ? CODE[id] : undefined;
	};
	/** The measured file on GitHub, to change it; or the benchmark's directory, where no excerpt is. */
	const beat = () => (code() ? `${REPOSITORY_FILES[0]}${code()!.path}` : `${REPOSITORY_FILES[1]}benchmarks/${op.benchmark}`);
	const [wanted, setWanted] = createSignal(false);
	const [runs, setRuns] = createSignal<Record<string, RunLoad>>({});
	const file = (): Loose | null => {
		const l = props.loader.files()[props.row().url];
		return l?.state === "ok" ? l.file : null;
	};
	const newestPoint = (): Loose | null => {
		const f = file();
		if (!f) return null;
		const d = (f.derivations?.[props.row().method] ?? f.derivations?.runs_v1) as Loose | undefined;
		const points = ((d?.newest_points ?? []) as Loose[]).filter((p) => p.counted && p.evidence);
		return points.length ? points[points.length - 1]! : null;
	};
	const newest = (): string | null => (newestPoint()?.evidence as string | undefined) ?? null;
	/** The newest counted Run in the inspector (/runs/<id>), a page change in place. */
	const newestRun = (): string | null => {
		const run = newestPoint()?.run;
		return typeof run === "string" && RUN_ID.test(run) ? runPath(run) : null;
	};
	createEffect(
		() => (wanted() ? props.row().url : null),
		(url) => {
			if (url) props.loader.ensure(url);
		},
	);
	const fetchRun = (url: string) => {
		setRuns((now) => ({ ...now, [url]: { state: "loading" } }));
		fetch(url, { mode: "cors", credentials: "omit" })
			.then((response) => {
				if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
				return response.json();
			})
			.then(
				(run: Loose) => setRuns((now) => ({ ...now, [url]: { state: "ok", run } })),
				(error: unknown) => setRuns((now) => ({ ...now, [url]: { state: "error", message: error instanceof Error ? error.message : String(error) } })),
			);
	};
	createEffect(
		() => (wanted() ? newest() : null),
		(url) => {
			if (url && !runs()[url]) fetchRun(url);
		},
	);
	/** Where the Series file stands once asked for: why it failed, or that it has no counted Run to show. */
	const seriesLoad = () => props.loader.files()[props.row().url];
	const run = (): RunLoad | null => {
		const url = newest();
		return url ? (runs()[url] ?? null) : null;
	};
	const facts = (r: Loose): [string, string][] =>
		(
			[
				["compiler", r.binary?.compiler],
				["command", r.binary?.command],
				["binary", r.binary?.blob],
				["resolved flags", r.binary?.resolved_flags],
				["source", r.source],
				["commit", r.source_commit],
			] as [string, unknown][]
		).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : []));

	return (
		<section class="pv op-pv" aria-label="Code & config">
			<div class="pv-head">
				<h3>Code &amp; config</h3>
				<span class="pv-links">
					<a href={benchmarkDocsUrl(op.benchmark)}>Benchmark docs</a>
					<a href={props.row().url} target="_blank" rel="noopener">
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
				</span>
			</div>
			<p class="op-for">{seriesLabel(op, props.row())}</p>
			<div class="pv-body">
				<Show
					when={code()}
					fallback={
						<p class="muted">
							No excerpt for these settings:{" "}
							<a href={beat()} target="_blank" rel="noopener">
								read the benchmark's source on GitHub ↗
							</a>
						</p>
					}
				>
					{(e) => <CodeExcerpt e={e()} />}
				</Show>
				<div class="pv-env">
					<h4>Configuration</h4>
					<ul>
						<For each={configLines(op, props.row())}>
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
			<div class="op-build">
				<Show
					when={run()}
					fallback={
						<Show
							when={wanted()}
							fallback={
								<button type="button" class="link" onClick={() => setWanted(true)}>
									{`Show the ${props.row().build} build behind the newest Run: compiler, flags, SHA-256`}
								</button>
							}
						>
							{(() => {
								const l = seriesLoad();
								if (l?.state === "error")
									return (
										<p class="op-error" role="alert">
											Could not load the Series file ({l.message}).{" "}
											<button type="button" class="link" onClick={() => props.loader.ensure(props.row().url)}>
												Retry
											</button>
										</p>
									);
								if (l?.state === "ok") return <p class="muted">No counted Run of this Series records its build yet.</p>;
								return <p class="muted">Loading the newest Run…</p>;
							})()}
						</Show>
					}
				>
					{(r) => (
						<Show
							when={r().state === "ok"}
							fallback={
								r().state === "loading" ? (
									<p class="muted">Loading the newest Run…</p>
								) : (
									<p class="op-error" role="alert">
										Could not load the Run ({(r() as { message: string }).message}).{" "}
										<button type="button" class="link" onClick={() => newest() && fetchRun(newest()!)}>
											Retry
										</button>
									</p>
								)
							}
						>
							<ul class="op-facts">
								<For each={facts((r() as { run: Loose }).run)}>
									{([k, v]) => (
										<li>
											<span class="muted">{k}</span>
											<span>{v}</span>
										</li>
									)}
								</For>
							</ul>
						</Show>
					)}
				</Show>
			</div>
			<p class="op-beat">
				<a href={beat()} target="_blank" rel="noopener">
					Beat this hot path on GitHub ↗
				</a>
			</p>
		</section>
	);
}
