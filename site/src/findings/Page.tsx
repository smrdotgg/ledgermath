// The findings page (/findings): every finding Method findings (v2, else v1) reads from the data, as the tree
// gives them (src/data/findings.ts), in the API's rank order, one card each: its kind, its severity,
// what it is of, its summary verbatim, the figures it was read from, the Runs it cites, and links
// to its Series' file and its benchmark's operation page. Filters by kind, by severity and by
// benchmark narrow the list in place; each says how many cards it would show; the window switch keeps
// the findings whose dates overlap the reader's window (src/windows.tsx). Everything is
// rendered into the page by the build (its route's chunk, scripts/findings-page.ts); nothing is
// fetched.
import { createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { cardBenchmarks, contextLine, emptyNote, type FindingCard, findingsDocs, type FindingsData, filterCards, KIND_TABS, runLabel, SEVERITY_ORDER } from "../data/findings";
import type { FindingKind, Severity } from "../data/tree";
import { formatMoment } from "../data";
import { windowOf, WindowSwitch } from "../windows";

function Card(props: { card: FindingCard }) {
	const c = props.card;
	return (
		<li class="fd-card" id={`f-${c.id}`} data-finding={c.id} data-kind={c.kind} data-severity={c.severity}>
			<div class="fd-head">
				<span class="fd-kind">{c.kind}</span>
				<span class={`fd-sev ${c.severity}`}>{c.severity}</span>
				<Show when={c.startedAt && c.endedAt}>
					<span class="fd-when" title={`${formatMoment(c.startedAt!).full} to ${formatMoment(c.endedAt!).full}`}>
						{formatMoment(c.startedAt!).date}
						{formatMoment(c.startedAt!).date === formatMoment(c.endedAt!).date ? "" : ` → ${formatMoment(c.endedAt!).date}`}
					</span>
				</Show>
				<code class="fd-id">{c.id}</code>
			</div>
			<Show when={contextLine(c)}>
				<p class="fd-ctx">
					<Show when={c.benchmark}>{(b) => <span class="fd-bench">{b()}</span>}</Show>
					<For each={c.context}>{(w) => <span>{w}</span>}</For>
				</p>
			</Show>
			<p class="fd-summary">{c.summary}</p>
			<Show when={c.figures.length > 0}>
				<dl class="fd-figs">
					<For each={c.figures}>
						{(f) => (
							<div>
								<dt>{f.label}</dt>
								<dd title={f.title ?? undefined}>{f.text}</dd>
							</div>
						)}
					</For>
				</dl>
			</Show>
			<Show when={c.runs.length > 0}>
				<p class="fd-runs">
					<span class="muted">Runs cited</span>
					<For each={c.runs}>
						{(r) =>
							r.href ? (
								<a href={r.href} target="_blank" rel="noopener" title={r.id}>
									{runLabel(r.id)}
								</a>
							) : (
								<code title={r.id}>{runLabel(r.id)}</code>
							)
						}
					</For>
					<Show when={c.runsMore > 0}>
						<span class="muted">+{c.runsMore} more in the Series JSON</span>
					</Show>
				</p>
			</Show>
			<p class="fd-links">
				<Show when={c.opPath}>{(path) => <a href={path()}>{path()}</a>}</Show>
				<a href={c.seriesUrl} target="_blank" rel="noopener">
					Series JSON
				</a>
				<For each={c.related}>
					{(r) => (
						<a href={r.href} target="_blank" rel="noopener">
							{r.label}
						</a>
					)}
				</For>
			</p>
		</li>
	);
}

export default function FindingsPage(props: { data: PageData; findings: FindingsData }) {
	const data = props.data;
	const findings = props.findings;
	const [kind, setKind] = createSignal<FindingKind | "all">("all");
	const [severity, setSeverity] = createSignal<Severity | "all">("all");
	const [benchmark, setBenchmark] = createSignal("all");
	/** The reader's window's bounds: a card shows when its dates overlap them. */
	const bounds = () => data.windows.bounds[windowOf(data.windows)] ?? null;
	/** The benchmarks of the window's cards; the one picked, while the window has it. */
	const benchmarks = createMemo(() => cardBenchmarks(filterCards(findings.cards, "all", "all", "all", bounds())));
	const bench = () => (benchmarks().includes(benchmark()) ? benchmark() : "all");
	const shown = createMemo(() => filterCards(findings.cards, kind(), severity(), bench(), bounds()));
	const rule = () => KIND_TABS.find((t) => t.kind === kind())?.rule ?? null;
	const kindPill = (k: FindingKind | "all", name: string) => (
		<button type="button" class="pill" data-kind={k} aria-pressed={kind() === k ? "true" : "false"} onClick={() => setKind(k)}>
			{name} <span class="n">{filterCards(findings.cards, k, severity(), bench(), bounds()).length}</span>
		</button>
	);
	const severityPill = (s: Severity | "all", name: string) => (
		<button type="button" class="pill" data-severity={s} aria-pressed={severity() === s ? "true" : "false"} onClick={() => setSeverity(s)}>
			{name} <span class="n">{filterCards(findings.cards, kind(), s, bench(), bounds()).length}</span>
		</button>
	);
	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page fd-page">
				<h1>Findings</h1>
				<p class="op-sub">
					What Method findings v{findings.version} reads from the data, each by a fixed rule, ranked by severity, kind and size · <a href={findingsDocs(findings.version)}>How the rules work</a>
					<Show when={findings.url}>
						{(url) => (
							<>
								{" · "}
								<a href={url()} target="_blank" rel="noopener">
									findings.json
								</a>
							</>
						)}
					</Show>
				</p>
				<For each={findings.notes}>{(n) => <p class="fd-note">{n}</p>}</For>
				<div class="fd-controls">
					<WindowSwitch info={data.windows} class="control" />
					<div class="control">
						<span class="control-name" id="fd-kind">
							Kind
						</span>
						<div class="pills" role="group" aria-labelledby="fd-kind">
							{kindPill("all", "All")}
							<For each={KIND_TABS}>{(t) => kindPill(t.kind, t.tab)}</For>
						</div>
					</div>
					<div class="control">
						<span class="control-name" id="fd-severity">
							Severity
						</span>
						<div class="pills" role="group" aria-labelledby="fd-severity">
							{severityPill("all", "All")}
							<For each={SEVERITY_ORDER}>{(s) => severityPill(s, s)}</For>
						</div>
					</div>
					<Show when={benchmarks().length > 1}>
						<div class="control">
							<label class="control-name" for="fd-benchmark">
								Benchmark
							</label>
							<select id="fd-benchmark" class="fd-select" onChange={(e) => setBenchmark(e.currentTarget.value)}>
								<option value="all" selected={bench() === "all"}>
									All
								</option>
								<For each={benchmarks()}>
									{(b) => (
										<option value={b} selected={bench() === b}>
											{b}
										</option>
									)}
								</For>
							</select>
						</div>
					</Show>
				</div>
				<Show when={rule()}>
					{(r) => (
						<p class="fd-rule">
							<code>{kind()}</code>: {r()}
						</p>
					)}
				</Show>
				<Show when={shown().length > 0} fallback={<p class="fd-empty">{emptyNote(findings, kind(), !!bounds()?.start)}</p>}>
					<ol class="fd-cards">
						<For each={shown()}>{(card) => <Card card={card} />}</For>
					</ol>
				</Show>
			</main>
			<Footer links={data.links} />
		</>
	);
}
