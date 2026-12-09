// A showdown (/compare/<slug>): a few Series set side by side to answer one question, in sections
// that each hold one thing fixed (src/data/compare.ts). Each section is a table of its entries, every
// figure as the operation pages say it (./said.ts, ../op/said.ts), each entry linked to its
// operation page, and under it the charts that read best for it: the tail (P50 → P99.9), the
// request phases, a log-scale ladder of round trips, the saturation sweep, and the latency
// histograms. Then where each side wins, in words without figures, and the measured code and
// configuration of the showdown's first entry.
//
// Everything on load is rendered into the page by the build (its route's chunk, scripts/build.ts):
// nothing is fetched. A section's histograms need each Series' own file, fetched only when the
// reader asks for them, since the data API limits requests per reader.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import { benchmarkDocsUrl, type PageData } from "../data";
import { Flags, WindowSwitch } from "../windows";
import { benchmarksOf, type CompareSection, COMPARE_PATH, entryRow, type ShowdownData, statusOf } from "../data/compare";
import { metricOf, type OpData, type OpRow, opPath } from "../data/ops";
import { logShare } from "../home/format";
import { createLoader, type Load } from "../home/Inspector";
import { takeHistograms, withHistograms } from "../home/loader";
import { barsOf } from "../home/histogram";
import { RaceChart } from "../race/RaceChart";
import { tallyOf } from "../race/lanes";
import { CodeExcerpt } from "../home/Provenance";
import { excerptId, isArm } from "../home/excerpts";
import { perOne } from "../op/axes";
import { colorOf, type Held, LatencyHistogramOverlay, PhaseBars, SaturationSweepChart, TailPercentileCurve } from "../op/charts";
import { configLines, hostTitle, isFig } from "../op/said";
import { CODE } from "virtual:ledgermath-excerpts";
import { REPOSITORY_FILES } from "../pages.text";
import { SortHead } from "../tables/SortHead";
import { type Order, sortRows } from "../tables/sort";
import { COLUMN_HEAD, COMPARE_FIRST, type CompareSort, entryBadges, entryItems, entrySortValue, LADDER_SUBTITLE, ladderCaption, ladderTitle, ladderValues, opLinkText, opOfRow, primaryOf, sectionRace, sectionRows, statusWords, sweepChecked, sweepFilter } from "./said";

export default function ShowdownPage(props: { data: PageData; show: ShowdownData }) {
	const data = props.data;
	const show = props.show;
	const loader = createLoader();
	const words = statusWords(statusOf(show));
	const machine = (type: string | null) => data.machines.find((m) => m.instanceType === type);
	const benchmarks = benchmarksOf(show);

	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page cmp-page">
				<div class="op-top">
					<a href={COMPARE_PATH}>← All showdowns</a>
				</div>
				<h1>{show.title}</h1>
				<p class="op-sub">{show.lede}</p>
				<WindowSwitch info={data.windows} />
				<p class="cmp-status">
					<span class={`cmp-badge ${words.badge}`}>{words.badge}</span>
					<span class="muted">
						{words.line} · AWS {data.region}
					</span>
				</p>
				<Show when={words.notes.length > 0}>
					<ul class="cmp-notes">
						<For each={words.notes}>{(n) => <li>{n}</li>}</For>
					</ul>
				</Show>

				<For each={show.sections}>{(section) => <Section show={show} section={section} loader={loader} machine={machine} />}</For>

				<Show when={show.tradeoffs.length > 0}>
					<section class="op-about cmp-trade" aria-label="Tradeoffs">
						<For each={show.tradeoffs}>
							{(t) => (
								<div>
									<h2>{t.who}</h2>
									<ul>
										<For each={t.points}>{(p) => <li>{p}</li>}</For>
									</ul>
								</div>
							)}
						</For>
					</section>
				</Show>
				<Show when={show.more.length > 0}>
					<p class="cmp-more">
						<For each={show.more}>{(m) => <a href={m.href}>{m.text}</a>}</For>
					</p>
				</Show>

				<CodeAndConfig show={show} benchmarks={benchmarks} />
			</main>
			<Footer links={data.links} />
		</>
	);
}

function Section(props: { show: ShowdownData; section: CompareSection; loader: ReturnType<typeof createLoader>; machine: (type: string | null) => PageData["machines"][number] | undefined }) {
	const show = props.show;
	const section = props.section;
	const rows = sectionRows(show, section);
	const indexOf = new Map(section.entries.map((e, i) => [e.id, i]));
	const labelOf = new Map(rows.map(({ entry, row }) => [row.id, entry.label]));
	const color = (row: OpRow) => colorOf(indexOf.get(row.id) ?? 0);
	const label = (row: OpRow) => labelOf.get(row.id) ?? row.type ?? "";
	const opOf = (row: OpRow): OpData => opOfRow(show, row) ?? rows[0]!.op;
	const race = sectionRace(show, section);
	// The swatches name each entry's colour wherever a chart draws the entries in it.
	const drawn = section.charts.some((c) => c === "tail" || c === "histogram" || c === "phases") || race !== null;
	const [asked, setAsked] = createSignal(false);
	const histRows = rows.filter(({ row }) => row.method !== "runs_v1").map(({ row }) => row);
	createEffect(
		() => (asked() ? histRows.map((row) => row.url) : []),
		(urls) => {
			for (const url of urls) props.loader.ensure(url);
		},
	);
	const held = (): Held[] =>
		histRows.map((row) => {
			const l: Load | undefined = props.loader.files()[row.url];
			if (l?.state === "ok") return { row, file: l.file, state: "ok" };
			if (l?.state === "error") return { row, file: null, state: "error", message: l.message };
			return { row, file: null, state: l?.state === "loading" || asked() ? "loading" : "idle" };
		});
	// The pooled histograms the drawers pack leaves out: the Series' own files, once the reader has asked.
	takeHistograms(props.loader, () => (asked() ? histRows.map((row) => row.url) : []));
	/** The rows' files with their histograms: what the histograms and Live tail draw. */
	const heldWhole = (): Held[] => held().map((h) => withHistograms(props.loader, h.row.url, h));
	/** Asks again for a file that failed, the Series' own file too. */
	const retry = (url: string) => {
		props.loader.ensure(url);
		if (props.loader.extras()[url]?.state === "error") props.loader.take(url);
	};
	/** A race lane's pooled histogram (the lane's key is its entry's place in the section), once its Series file is held: what Live tail draws from. */
	const rowAt = (key: string) => entryRow(show, section.entries[Number(key)]!);
	const raceTail = histRows.length === 0
		? undefined
		: {
				bins: (key: string) => {
					const row = rowAt(key);
					const h = row ? heldWhole().find((x) => x.row === row) : undefined;
					const t = h?.file ? tallyOf(row!.method, metricOf(opOf(row!), row!), h.file) : null;
					return t ? barsOf(t.histogram) : null;
				},
				ask: () => setAsked(true),
				waiting: () => heldWhole().some((h) => h.state === "loading"),
			};
	// The table: in the section's own order until a head is clicked; each entry keeps its colour and its data-entry whatever the order.
	const items = entryItems(show, section);
	const [order, setOrder] = createSignal<Order<CompareSort> | null>(null);
	const shown = createMemo(() => sortRows(items, order(), entrySortValue));
	const head = (key: CompareSort, label: string, cls?: string) => (
		<SortHead col={key} first={COMPARE_FIRST[key]} order={order} onSort={setOrder} class={cls} end={key !== "setup" && !cls}>
			{label}
		</SortHead>
	);
	const [checked, setChecked] = createSignal<string[]>(sweepChecked(show, section));
	const toggle = (row: OpRow) => setChecked((now) => (now.includes(row.id) ? now.filter((id) => id !== row.id) : [...now, row.id]));

	return (
		<section class="cmp-section" id={section.key} aria-labelledby={`h-${section.key}`}>
			<div class="cmp-section-head">
				<h2 id={`h-${section.key}`}>{section.title}</h2>
				<span class="muted">{section.note}</span>
			</div>
			<div class="scroll op-scroll" tabindex="0" role="region" aria-label={section.title}>
				<table class="optbl cmptbl">
					<thead>
						<tr>
							<th scope="col" class="ck">
								<span class="announcer">Colour</span>
							</th>
							{head("setup", "Setup")}
							{head("variant", "Variant", "variant")}
							{head("machine", "Machine")}
							<For each={section.columns}>{(c) => head(c, COLUMN_HEAD[c])}</For>
							{head("runs", "Runs")}
						</tr>
					</thead>
					<tbody>
						<For each={shown()}>
							{(item) => {
								const { entry, row, cells, perTb, runs } = item;
								const i = item.i;
								const m = props.machine(row?.type ?? null);
								return (
									<tr data-entry={`${section.key}/${i}`} class={{ row: true, dim: !row || !isFig(cells[section.columns[0]!]) }}>
										<td class="ck">
											<Show when={drawn && row}>
												<span class="sw" style={{ background: colorOf(i) }} aria-hidden="true" />
											</Show>
										</td>
										<th scope="row" class="lead">
											<Show when={entry.linked} fallback={<span>{entry.label}</span>}>
												<a href={opPath(entry.benchmark)}>{entry.label}</a>
											</Show>
										</th>
										<td class="variant">
											<span class="badges">
												<For each={entryBadges(entry)}>{(b) => <span class="badge">{b}</span>}</For>
											</span>
										</td>
										<td class="host">
											<Show when={row && m} fallback={<span class="muted">{entry.preferred}</span>}>
												<span title={hostTitle(m!, row!.az)}>{row!.type}</span>
											</Show>
										</td>
										<For each={section.columns}>
											{(c) => {
												const cell = cells[c];
												return (
													<td class="num">
														{c === "p50" && row && <Flags flags={row.flags} sid={row.id} context={`${entry.label} on ${row.type}`} />}
														{isFig(cell) ? (
															<span title={cell.title}>
																{cell.short}
																<Show when={cell.unit}>
																	{" "}
																	<span class="u">{cell.unit}</span>
																</Show>
															</span>
														) : (
															<span class="dash" title={`No figure: ${cell.why}.`}>
																—
															</span>
														)}
														{c === "cost" && perTb && (
															<span class="per-tb" title={perTb.title}>
																{perTb.short} <span class="u">{perTb.unit}</span>
															</span>
														)}
													</td>
												);
											}}
										</For>
										<td class="num runs-n">
											<Show when={runs} fallback={<span class="dash">—</span>}>
												{(r) => (
													<span title={r().title}>
														{r().short}
														<Show when={r().unit}>
															{" "}
															<span class="u">{r().unit}</span>
														</Show>
													</span>
												)}
											</Show>
										</td>
									</tr>
								);
							}}
						</For>
					</tbody>
				</table>
			</div>
			<Show when={section.charts.length > 0 || section.sweep || race}>
				<div class="op-charts">
					<Show when={race}>{(r) => <RaceChart race={r} percentiles tail={race!.kind === "latency" ? raceTail : undefined} />}</Show>
					<Show when={section.sweep}>
						{(s) => (
							<div class="op-wide cmp-sweep">
								<p class="cmp-chart-note muted">{s().title}</p>
								<SaturationSweepChart op={s().op} rows={() => s().op.rows} filter={() => sweepFilter(s().op)} checked={checked} onToggle={toggle} />
							</div>
						)}
					</Show>
					<Show when={section.charts.includes("ladder") && rows.length > 0}>
						<LatencyLadder items={rows.map(({ entry, row, op }) => ({ label: entry.label, badges: entry.badges, row, op }))} />
					</Show>
					<Show when={section.charts.includes("tail") && rows.length > 0}>
						<TailPercentileCurve op={rows[0]!.op} rows={() => rows.map((r) => r.row)} color={color} label={label} opOf={opOf} />
					</Show>
					<Show when={section.charts.includes("phases") && rows.length > 0}>
						<PhaseBars op={rows[0]!.op} rows={() => rows.map((r) => r.row)} color={color} label={label} />
					</Show>
					<Show when={section.charts.includes("histogram") && histRows.length > 0}>
						<LatencyHistogramOverlay op={rows[0]!.op} held={heldWhole} color={color} label={label} onLoad={() => setAsked(true)} onRetry={retry} opOf={opOf} />
					</Show>
				</div>
			</Show>
		</section>
	);
}

/** 1, 2 and 5 times each power of ten between LO and HI (nanoseconds), for the ladder's axis. */
function ticks(lo: number, hi: number): number[] {
	const out: number[] = [];
	for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) if (e >= lo && e <= hi) out.push(10 ** e);
	return out;
}
const TICK_NAMES: Record<number, string> = { 0: "1 ns", 1: "10 ns", 2: "100 ns", 3: "1 µs", 4: "10 µs", 5: "100 µs", 6: "1 ms", 7: "10 ms", 8: "100 ms", 9: "1 s", 10: "10 s" };

/**
 * Each entry's P50 as a bar, and its P99 as a tick, on one log time axis: round trips a thousand
 * times apart read on one line. Drawing only; every figure is in its mark's title.
 */
function LatencyLadder(props: { items: { label: string; badges: readonly string[]; row: OpRow; op: OpData }[] }) {
	const items = props.items.map((it) => ({ ...it, v: ladderValues(it.row) })).filter((it) => it.v.p50 !== null && it.v.p50 > 0);
	// Each mark at its time per what its table says it per (mutex: per critical section), as its title says it.
	const all = items.flatMap((it) => [perOne(it.op, it.v.p50!), ...(it.v.p99 ? [perOne(it.op, it.v.p99)] : [])]);
	if (all.length === 0) return null;
	const lo = Math.floor(Math.log10(Math.min(...all)));
	const hi = Math.max(lo + 1, Math.ceil(Math.log10(Math.max(...all))));
	const at = (ns: number) => `${(logShare(ns, lo, hi) * 100).toFixed(3)}%`;
	const caption = ladderCaption(items);
	return (
		<section class="op-panel op-wide" aria-label="Round trips on one scale">
			<div class="ins-title">
				<h3>Round trips on one scale</h3>
				<span class="muted small">{LADDER_SUBTITLE}</span>
			</div>
			<div class="cmp-ladder">
				<For each={items}>
					{(it) => (
						<div class="cmp-rung">
							<span class="cmp-rung-name">{it.label}</span>
							<span class="cmp-rung-track">
								<span class="cmp-rung-bar" style={{ width: at(perOne(it.op, it.v.p50!)) }} title={ladderTitle(it.op, it.label, "P50", it.v.p50!)} />
								<Show when={it.v.p99}>{(p99) => <span class="cmp-rung-p99" style={{ left: at(perOne(it.op, p99())) }} title={ladderTitle(it.op, it.label, "P99", p99())} />}</Show>
							</span>
						</div>
					)}
				</For>
				<div class="cmp-rung cmp-rung-axis" aria-hidden="true">
					<span />
					<span class="cmp-rung-track">
						<For each={ticks(lo, hi)}>
							{(t) => (
								<span class={{ tick: true, start: logShare(t, lo, hi) < 0.08, end: logShare(t, lo, hi) > 0.92 }} style={{ left: at(t) }}>
									{TICK_NAMES[Math.round(Math.log10(t))]}
								</span>
							)}
						</For>
					</span>
				</div>
			</div>
			<Show when={caption}>{(c) => <p class="muted small cmp-ladder-note">{c()}</p>}</Show>
		</section>
	);
}

/** The measured code and configuration of the showdown's first entry, and every benchmark it shows, each with its operation page and its documentation. */
function CodeAndConfig(props: { show: ShowdownData; benchmarks: { benchmark: string; linked: boolean }[] }) {
	const primary = primaryOf(props.show);
	const code = () => {
		if (!primary) return undefined;
		const id = excerptId(primary.op.benchmark, { ...primary.op.fixed, ...primary.row.p }, isArm(primary.row.type ?? ""));
		return id ? CODE[id] : undefined;
	};
	return (
		<section class="pv op-pv cmp-pv" aria-label="Code & config">
			<div class="pv-head">
				<h3>Code &amp; config</h3>
				<Show when={primary}>
					{(p) => (
						<span class="pv-links">
							<a href={benchmarkDocsUrl(p().op.benchmark)}>Benchmark docs</a>
							<a href={p().row.url} target="_blank" rel="noopener">
								Series JSON
							</a>
						</span>
					)}
				</Show>
			</div>
			<Show
				when={primary}
				fallback={
					<div class="pv-env">
						<h4>Configuration</h4>
						<p class="muted">No entry of this showdown has a Series in the data yet.</p>
					</div>
				}
			>
				{(p) => (
					<>
						<p class="op-for">{`${p().entry.label} · ${p().row.type ?? "unknown machine"}`}</p>
						<div class="pv-body">
							<Show
								when={code()}
								fallback={
									<p class="muted">
										No excerpt for these settings:{" "}
										<a href={`${REPOSITORY_FILES[1]}benchmarks/${p().op.benchmark}`} target="_blank" rel="noopener">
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
									<For each={configLines(p().op, p().row)}>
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
					</>
				)}
			</Show>
			<ul class="cmp-ops-list">
				<For each={props.benchmarks}>
					{(b) => (
						<li>
							<Show when={b.linked} fallback={<span>{opLinkText(b.benchmark)}</span>}>
								<a href={opPath(b.benchmark)}>{opLinkText(b.benchmark)}</a>
							</Show>
							<a class="muted" href={benchmarkDocsUrl(b.benchmark)}>
								How it works
							</a>
						</li>
					)}
				</For>
			</ul>
		</section>
	);
}
