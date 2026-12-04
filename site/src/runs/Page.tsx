// The Run inspector: /runs, where a reader pastes a Run's ID or its file's address, and
// /runs/<id>, the Run itself, every fact its file holds, laid out as a receipt, with its evidence
// one click away: its environment dumps and its stdout's events, each fetched only when opened.
//
// The host has one page for every Run: runs/index.html, which it serves at /runs and at any
// /runs/<version 7 UUID> (infra/site/site-functions.ts). So the build renders it with no Run, and the
// browser hydrates that same render (the shell, below) before it reads the address: until the
// application has taken the page over, a Run's address shows "Loading the Run…" in place of the
// lookup (data-run on <html>, set by the script in Document.tsx, and site.css). Then it asks the
// data API for the Run's file (src/runs/address.ts says where), and for nothing else until the
// reader opens a part. Nothing on /runs itself asks the data API anything: its recent Runs are
// compiled in by the build (scripts/run-pages.ts).
import { useLocation, useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import type { RecentRun } from "../data/runs";
import { API, blobUrl, bootDays, bootUrl, candidateDays, dayOfMoment, EMPTY_BLOB, idDay, idOfPath, readLookup, RUN_ID, runFileUrl, runPath, RUNS_PATH } from "./address";
import { fetchCapped, fetchJson, FetchProblem, firstFound } from "./fetch";
import { bytesSaid, type DumpEntry, type DumpIndex, durationSaid, type EventLine, type EventsRead, exitSaid, LINES_KEPT, momentSaid, readDumpIndex, readDumpSection, readEvents, sectionMentions } from "./parse";

/** The page's <title> when it shows no Run (src/pages.text.ts's RUNS). */
const TITLE = "Run inspector: LedgerMath";

/** How much of each file the page reads at most: a Run file, a dump's index, one dump section, a stream, any other blob shown as text. */
export const CAPS = { run: 2 << 20, index: 1 << 20, section: 2 << 20, events: 8 << 20, text: 1 << 20 } as const;
/** How many lines of a stream are shown at first, and how many more each "Show more" adds. */
export const LINES_SHOWN = 200;
/**
 * "Expand all" of a dump: at most this many sections fetched at once, and no more started once the
 * sections held, with a whole section's cap for each still in flight, would pass BYTES. The
 * sections past it stay closed, each loaded when the reader opens it.
 */
export const EXPAND_ALL = { concurrent: 4, bytes: 8 << 20 } as const;

type Loose = Record<string, any>;
type Got<T> = { state: "idle" } | { state: "loading" } | { state: "ok"; value: T } | { state: "error"; message: string };

const problemText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function RunsPage(props: { data: PageData; recent: readonly RecentRun[]; benchmarks: readonly string[]; machines: readonly string[] }) {
	const location = useLocation();
	// The Run the address names: /runs/<id>, or none on /runs. Read only once the application has
	// taken the page over (mounted), so that hydration finds the page the build rendered.
	const [mounted, setMounted] = createSignal(false);
	onSettled(() => void setMounted(true));
	const id = createMemo(() => idOfPath(location.pathname));
	const day = createMemo(() => new URLSearchParams(location.search).get("date"));

	return (
		<>
			<Header links={props.data.links} />
			<main class="wrap op-page rn-page">
				<Show
					when={mounted()}
					fallback={
						<div class="rn-shell">
							<div class="rn-pending">
								<h1>Run</h1>
								<p class="op-sub">Loading the Run…</p>
							</div>
							<div class="rn-lookup">
								<Intro />
								<Lookup />
								<Recent recent={props.recent} />
							</div>
						</div>
					}
				>
					<Show
						when={id()}
						fallback={
							<>
								<Intro />
								<Lookup />
								<Recent recent={props.recent} />
							</>
						}
					>
						{(runId) => <Receipt id={runId()} day={day()} benchmarks={props.benchmarks} machines={props.machines} />}
					</Show>
				</Show>
			</main>
			<Footer links={props.data.links} />
		</>
	);
}

function Intro() {
	return (
		<>
			<h1>Run inspector</h1>
			<p class="op-sub">Every figure on LedgerMath comes from Runs: one execution of one benchmark binary on one machine, recorded whether it succeeded or failed. Open one to see what ran, where, and what it printed.</p>
		</>
	);
}

// ---------------------------------------------------------------- the lookup and the recent Runs

function Lookup() {
	const navigate = useNavigate();
	const [draft, setDraft] = createSignal("");
	const [problem, setProblem] = createSignal<string | null>(null);
	const go = (event: SubmitEvent) => {
		event.preventDefault();
		const found = readLookup(draft());
		if ("problem" in found) return setProblem(found.problem);
		setProblem(null);
		navigate(runPath(found.id) + (found.day ? `?date=${found.day}` : ""));
	};
	return (
		<form class="rn-form" onSubmit={go} role="search" aria-label="Find a Run">
			<label for="rn-input">Paste a Run ID or Run JSON URL</label>
			<div class="rn-form-row">
				<input
					id="rn-input"
					type="text"
					inputmode="url"
					autocomplete="off"
					spellcheck={false}
					placeholder="01a23888-9a92-7b99-89f3-1daeb662c2e5"
					value={draft()}
					onInput={(e) => setDraft(e.currentTarget.value)}
					aria-invalid={problem() ? "true" : undefined}
					aria-describedby={problem() ? "rn-problem" : undefined}
				/>
				<button type="submit" class="pill">
					Inspect
				</button>
			</div>
			<Show when={problem()}>
				{(p) => (
					<p class="rn-problem" id="rn-problem" role="alert">
						{p()}
					</p>
				)}
			</Show>
		</form>
	);
}

function Recent(props: { recent: readonly RecentRun[] }) {
	return (
		<section class="rn-recent" aria-labelledby="rn-recent-h">
			<h2 id="rn-recent-h">Recent Runs</h2>
			<Show when={props.recent.length > 0} fallback={<p class="muted">The data this site was built from lists no Run yet. A Run's ID is on every point of a Series' month file, and in each drawer's Recent runs.</p>}>
				<p class="muted small">The newest Run of each benchmark in the data this site was built from.</p>
				<ul class="rn-recent-list">
					<For each={props.recent}>
						{(r) => (
							<li>
								<a href={runPath(r.id)}>
									<span class="rn-r-bench">{r.benchmark}</span>
									<span class="muted">{[r.instanceType, r.az].filter(Boolean).join(" · ")}</span>
								</a>
								<span class="rn-r-when">
									<span class="muted">{momentSaid(r.startedAt).slice(0, 16)} UTC</span>
									{r.counted === false ? (
										<span class="rn-tag stopped" title={r.failure ?? undefined}>
											failed
										</span>
									) : null}
								</span>
							</li>
						)}
					</For>
				</ul>
			</Show>
		</section>
	);
}

// ---------------------------------------------------------------- the receipt

function Receipt(props: { id: string; day: string | null; benchmarks: readonly string[]; machines: readonly string[] }) {
	const [attempt, setAttempt] = createSignal(0);
	const [got, setGot] = createSignal<Got<{ run: Loose; url: string }>>({ state: "loading" });
	// A Run ID names its day (address.ts), but a version 7 UUID's timestamp can pass the year 9999,
	// which no key of the evidence can write: such an ID names no Run file either.
	const datable = () => idDay(props.id) !== null;
	const valid = () => RUN_ID.test(props.id) && datable();
	// What this Run's page asks of the data API once it shows the Run (its stream, its dumps, its
	// blobs): aborted when the address names another Run, or the page goes, so that nothing of the
	// Run left keeps loading.
	// An effect, not a memo, so that the abort comes as the address changes, not once the next Run
	// is shown.
	let scope = new AbortController();
	createEffect(
		() => props.id,
		() => () => {
			scope.abort();
			scope = new AbortController();
		},
	);
	createEffect(
		() => (valid() ? ([props.id, props.day, attempt()] as const) : null),
		(key) => {
			if (!key) return;
			const [id, day] = key;
			const controller = new AbortController();
			setGot({ state: "loading" });
			const urls = candidateDays(id, day).map((d) => runFileUrl(d, id));
			firstFound(urls, CAPS.run, controller.signal).then(
				({ url, json }) => {
					const run = json as Loose;
					if (!run || typeof run !== "object" || run.id !== id) setGot({ state: "error", message: `${url} holds no Run of this ID` });
					else setGot({ state: "ok", value: { run, url } });
				},
				(error: unknown) => {
					if (controller.signal.aborted) return;
					const notFound = error instanceof FetchProblem && error.missing;
					setGot({
						state: "error",
						message: notFound ? `No Run file of this ID: the data API has none at ${urls.map((u) => u.slice(API.length)).join(", ")}.` : `The Run could not be loaded: ${problemText(error)}.`,
					});
				},
			);
			return () => controller.abort();
		},
	);
	// The tab's title: the Run's, once it is known.
	createEffect(
		() => {
			const g = got();
			return g.state === "ok" ? `${g.value.run.benchmark} Run ${props.id.slice(0, 8)}: LedgerMath` : TITLE;
		},
		(title) => {
			document.title = title;
			return () => (document.title = TITLE);
		},
	);

	return (
		<Show
			when={valid()}
			fallback={
				<div class="rn-error" role="alert">
					<h1>Not a Run ID</h1>
					<Show
						when={RUN_ID.test(props.id)}
						fallback={
							<p>
								<code>{props.id}</code> is not a version 7 UUID, which every Run's ID is.
							</p>
						}
					>
						<p>
							<code>{props.id}</code> is a version 7 UUID, but its timestamp falls after the year 9999, which no Run file's address can name.
						</p>
					</Show>
					<p>
						<a href={RUNS_PATH}>Find a Run →</a>
					</p>
				</div>
			}
		>
			{(() => {
				const g = got();
				if (g.state === "ok") return <RunView run={g.value.run} url={g.value.url} benchmarks={props.benchmarks} machines={props.machines} signal={scope.signal} />;
				if (g.state === "error")
					return (
						<div class="rn-error" role="alert">
							<h1>Run {props.id.slice(0, 8)}…</h1>
							<p>{g.message}</p>
							<p class="rn-actions">
								<button type="button" class="pill" onClick={() => setAttempt((n) => n + 1)}>
									Retry
								</button>
								<a href={RUNS_PATH}>Find another Run →</a>
							</p>
						</div>
					);
				return (
					<div class="rn-loading" aria-busy="true">
						<h1>Run</h1>
						<p class="op-sub">
							Loading <code>{props.id}</code>…
						</p>
					</div>
				);
			})()}
		</Show>
	);
}

/** A blob's name with a link to it, its hex shortened on screen (the whole name is the link's title and text for copying). */
function BlobLink(props: { name: unknown; label?: string }) {
	const url = () => blobUrl(props.name);
	return (
		<Show when={url()} fallback={<span class="muted">{String(props.name ?? "—")}</span>}>
			{(u) => (
				<a class="rn-hash" href={u()} target="_blank" rel="noopener" title={String(props.name)}>
					{props.label ?? `${String(props.name).slice(0, 19)}…`}
				</a>
			)}
		</Show>
	);
}

const scalar = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function RunView(props: { run: Loose; url: string; benchmarks: readonly string[]; machines: readonly string[]; signal: AbortSignal }) {
	const run = props.run;
	const provider = (run.provider ?? {}) as Loose;
	const binary = (run.binary ?? {}) as Loose;
	const exit = exitSaid(run.exit);
	const took = durationSaid(run.started_at, run.ended_at);
	const runDay = dayOfMoment(String(run.started_at ?? "")) ?? candidateDays(String(run.id))[0] ?? null;
	const instanceType = typeof provider.instance_type === "string" ? provider.instance_type : null;
	const hasOp = props.benchmarks.includes(String(run.benchmark));
	const hasMachine = instanceType !== null && props.machines.includes(instanceType);
	const params = Object.entries((run.params ?? {}) as Loose);
	const service = run.service as Loose | undefined;
	const lines = typeof run.stdout_lines === "number" ? (run.stdout_lines as number) : Array.isArray(run.events) ? run.events.length : null;
	const where = [instanceType, typeof provider.region === "string" ? provider.region : null].filter(Boolean).join(" in ");

	return (
		<article class="rn-run" data-run={run.id}>
			<p class="rn-kicker">
				<a href={RUNS_PATH}>← Run inspector</a>
			</p>
			<h1>
				{String(run.benchmark)}
				<Show when={where}>
					<span class="muted"> on {where}</span>
				</Show>
			</h1>
			<p class="op-sub rn-sub">
				<span>
					Run <code>{run.id}</code>
				</span>
				<span class={`rn-tag ${exit.tone}`} title={exit.detail ?? undefined}>
					{exit.label}
				</span>
			</p>

			<dl class="mc-facts rn-facts">
				<div>
					<dt>Benchmark</dt>
					<dd>{hasOp ? <a href={`/op/${run.benchmark}`}>{String(run.benchmark)}</a> : String(run.benchmark)}</dd>
				</div>
				<div>
					<dt>Build</dt>
					<dd>{String(binary.build ?? "—")}</dd>
				</div>
				<div data-fact="exit">
					<dt>Exit</dt>
					<dd>
						<span class={`rn-tag ${exit.tone}`}>{exit.label}</span>
						<Show when={exit.detail}>{(d) => <span class="muted small">{d()}</span>}</Show>
					</dd>
				</div>
				<div>
					<dt>Started</dt>
					<dd>{momentSaid(run.started_at)}</dd>
				</div>
				<div>
					<dt>Ended</dt>
					<dd>{momentSaid(run.ended_at)}</dd>
				</div>
				<div>
					<dt>Duration</dt>
					<dd title={took?.exact}>{took ? took.short : "—"}</dd>
				</div>
				<div>
					<dt>Samples asked for</dt>
					<dd>{typeof run.samples === "number" ? run.samples.toLocaleString("en") : "—"}</dd>
				</div>
				<div>
					<dt>Instance type</dt>
					<dd>{hasMachine ? <a href={`/machines/${instanceType}`}>{instanceType}</a> : (instanceType ?? "—")}</dd>
				</div>
				<div>
					<dt>Region</dt>
					<dd>{String(provider.region ?? "—")}</dd>
				</div>
				<div>
					<dt>Availability Zone</dt>
					<dd>
						{String(provider.availability_zone ?? "—")}
						<Show when={provider.availability_zone_id}>
							<span class="muted">{String(provider.availability_zone_id)}</span>
						</Show>
					</dd>
				</div>
				<div>
					<dt>Image</dt>
					<dd>{String(provider.image_id ?? "—")}</dd>
				</div>
				<div>
					<dt>Instance</dt>
					<dd>{String(provider.instance_id ?? "—")}</dd>
				</div>
				<div data-fact="boot">
					<dt>Boot</dt>
					<dd>
						<code class="rn-wrap">{String(run.boot ?? "—")}</code>
						<Show when={runDay}>{(d) => <BootSummary boot={run.boot} day={d()} />}</Show>
					</dd>
				</div>
				<div>
					<dt>Stdout</dt>
					<dd>
						{typeof run.stdout_bytes === "number" ? bytesSaid(run.stdout_bytes) : "—"}
						<Show when={lines !== null}>
							<span class="muted">{lines!.toLocaleString("en")} lines</span>
						</Show>
					</dd>
				</div>
			</dl>

			<Show when={service}>
				{(s) => (
					<section class="rn-sec">
						<h2>Service</h2>
						<ul class="rn-kv">
							<li>
								<span class="muted">name</span>
								<span>{String(s().name)}</span>
							</li>
							<For each={Object.entries((s().inputs ?? {}) as Loose)}>
								{([k, v]) => (
									<li>
										<span class="muted">inputs.{k}</span>
										<span>{scalar(v)}</span>
									</li>
								)}
							</For>
							<Show when={Array.isArray(s().secret_inputs) && s().secret_inputs.length > 0}>
								<li>
									<span class="muted">secret inputs</span>
									<span>
										{(s().secret_inputs as string[]).join(", ")} <span class="muted">(their values are written nowhere)</span>
									</span>
								</li>
							</Show>
						</ul>
					</section>
				)}
			</Show>

			<section class="rn-sec">
				<h2>Parameters</h2>
				<Show when={params.length > 0} fallback={<p class="muted">None: the binary was given no LM_PARAM_ variable.</p>}>
					<ul class="rn-kv rn-params">
						<For each={params}>
							{([k, v]) => (
								<li>
									<span class="muted">{k}</span>
									<span>= {scalar(v)}</span>
								</li>
							)}
						</For>
					</ul>
				</Show>
			</section>

			<section class="rn-sec">
				<h2>Binary &amp; build</h2>
				<ul class="rn-kv">
					<li>
						<span class="muted">compiler</span>
						<span>{String(binary.compiler ?? "—")}</span>
					</li>
					<li>
						<span class="muted">binary</span>
						<BlobLink name={binary.blob} label={String(binary.blob ?? "—")} />
					</li>
					<li>
						<span class="muted">source archive</span>
						<BlobLink name={run.source} label={String(run.source ?? "—")} />
					</li>
					<li>
						<span class="muted">source commit</span>
						<code>{String(run.source_commit ?? "—")}</code>
					</li>
					<li>
						<span class="muted">runner</span>
						<BlobLink name={run.runner} label={String(run.runner ?? "—")} />
					</li>
				</ul>
				<h3>What the build printed</h3>
				<pre class="rn-pre rn-command">{String(binary.command ?? "")}</pre>
				<BlobText name={binary.resolved_flags} summary="Resolved compiler flags" signal={props.signal} />
				<Show when={typeof run.stderr === "string" && run.stderr !== EMPTY_BLOB} fallback={<p class="muted small rn-note">Stderr: empty.</p>}>
					<BlobText name={run.stderr} summary="Stderr" signal={props.signal} />
				</Show>
			</section>

			<section class="rn-sec">
				<h2>Raw files</h2>
				<ul class="rn-downloads">
					<li>
						<a href={props.url} target="_blank" rel="noopener">
							Run JSON
						</a>
					</li>
					<Show when={blobUrl(run.stdout)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Events (stdout)
								</a>
							</li>
						)}
					</Show>
					<Show when={blobUrl(run.environment?.before)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Environment dump, before
								</a>
							</li>
						)}
					</Show>
					<Show when={blobUrl(run.environment?.after)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Environment dump, after
								</a>
							</li>
						)}
					</Show>
					<Show when={blobUrl(run.source)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Source archive
								</a>
							</li>
						)}
					</Show>
					<Show when={blobUrl(binary.blob)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Binary
								</a>
							</li>
						)}
					</Show>
					<Show when={blobUrl(run.stderr)}>
						{(u) => (
							<li>
								<a href={u()} target="_blank" rel="noopener">
									Stderr
								</a>
							</li>
						)}
					</Show>
				</ul>
			</section>

			<Events run={run} signal={props.signal} />
			<Environment run={run} signal={props.signal} />
		</article>
	);
}

/** The boot's summary, dated by the boot's start: looked for on the Run's day, then the two before. */
function BootSummary(props: { boot: unknown; day: string }) {
	const boot = typeof props.boot === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(props.boot) ? props.boot : null;
	const [found, setFound] = createSignal<Got<{ url: string; runs: number | null; startedAt: string | null }>>({ state: "idle" });
	createEffect(
		() => boot,
		(b) => {
			if (!b) return;
			const controller = new AbortController();
			setFound({ state: "loading" });
			firstFound(
				bootDays(props.day).map((d) => bootUrl(d, b)),
				CAPS.index,
				controller.signal,
			).then(
				({ url, json }) => {
					const j = (json ?? {}) as Loose;
					setFound({ state: "ok", value: { url, runs: Array.isArray(j.runs) ? j.runs.length : null, startedAt: typeof j.started_at === "string" ? j.started_at : null } });
				},
				(error: unknown) => !controller.signal.aborted && setFound({ state: "error", message: error instanceof FetchProblem && error.missing ? "no boot summary held" : problemText(error) }),
			);
			return () => controller.abort();
		},
	);
	return (
		<span class="rn-boot">
			{(() => {
				const f = found();
				if (f.state === "ok")
					return (
						<a href={f.value.url} target="_blank" rel="noopener" title={f.value.startedAt ? `Boot started ${momentSaid(f.value.startedAt)}` : undefined}>
							Boot summary{f.value.runs !== null ? ` · ${f.value.runs.toLocaleString("en")} Runs` : ""}
						</a>
					);
				if (f.state === "error") return <span class="muted small">{f.message}</span>;
				if (f.state === "loading") return <span class="muted small">finding its summary…</span>;
				return null;
			})()}
		</span>
	);
}

/** A blob shown as text, fetched when the reader first opens it. */
function BlobText(props: { name: unknown; summary: string; signal: AbortSignal }) {
	const url = blobUrl(props.name);
	const [got, setGot] = createSignal<Got<{ text: string; bytes: number; cut: boolean }>>({ state: "idle" });
	const load = () => {
		if (!url || props.signal.aborted) return;
		setGot({ state: "loading" });
		fetchCapped(url, CAPS.text, props.signal).then(
			(value) => setGot({ state: "ok", value }),
			(error: unknown) => !props.signal.aborted && setGot({ state: "error", message: problemText(error) }),
		);
	};
	return (
		<Show when={url}>
			<details class="rn-details" onToggle={(e) => e.currentTarget.open && got().state === "idle" && load()}>
				<summary>{props.summary}</summary>
				<div class="rn-details-body">
					<Fetched got={got()} retry={load} what={props.summary.toLowerCase()}>
						{(v) => (
							<>
								<pre class="rn-pre">{v.text}</pre>
								<p class="muted small">
									{bytesSaid(v.bytes)}
									{v.cut ? `, the first ${bytesSaid(CAPS.text)} of it` : ""} ·{" "}
									<a href={url!} target="_blank" rel="noopener">
										whole blob
									</a>
								</p>
							</>
						)}
					</Fetched>
				</div>
			</details>
		</Show>
	);
}

/** What a lazy part shows while its file loads, when it fails (with Retry), and once it is there. */
function Fetched<T>(props: { got: Got<T>; retry: () => void; what: string; children: (value: T) => any }) {
	return (
		<>
			{(() => {
				const g = props.got;
				if (g.state === "ok") return props.children(g.value);
				if (g.state === "error")
					return (
						<p class="rn-problem" role="alert">
							The {props.what} could not be loaded: {g.message}.{" "}
							<button type="button" class="pill" onClick={() => props.retry()}>
								Retry
							</button>
						</p>
					);
				if (g.state === "loading") return <p class="muted rn-wait">Loading the {props.what}…</p>;
				return null;
			})()}
		</>
	);
}

// ---------------------------------------------------------------- events: the stdout blob

function Events(props: { run: Loose; signal: AbortSignal }) {
	const url = blobUrl(props.run.stdout);
	const [got, setGot] = createSignal<Got<EventsRead & { bytes: number }>>({ state: "idle" });
	const [only, setOnly] = createSignal(false);
	const [shown, setShown] = createSignal(LINES_SHOWN);
	const load = () => {
		if (!url || props.signal.aborted) return;
		setGot({ state: "loading" });
		fetchCapped(url, CAPS.events, props.signal).then(
			(body) => setGot({ state: "ok", value: { ...readEvents(body.text, body.cut), bytes: body.bytes } }),
			(error: unknown) => !props.signal.aborted && setGot({ state: "error", message: problemText(error) }),
		);
	};
	const size = typeof props.run.stdout_bytes === "number" ? bytesSaid(props.run.stdout_bytes) : null;
	const asked = typeof props.run.samples === "number" ? (props.run.samples as number) : null;
	const eventsError = props.run.events_error as Loose | undefined;
	return (
		<section class="rn-sec rn-events" aria-labelledby="rn-events-h">
			<div class="rn-sec-head">
				<h2 id="rn-events-h">Events</h2>
				<Show when={url}>
					{(u) => (
						<a href={u()} target="_blank" rel="noopener">
							Raw stdout
						</a>
					)}
				</Show>
			</div>
			<p class="muted small">The binary's stdout, each line one event. {size ? `${size}.` : ""}</p>
			<Show when={eventsError}>
				{(e) => (
					<p class="rn-flag-note">
						When it was written, the runner could not read line {String(e().line)}: {String(e().message)}
					</p>
				)}
			</Show>
			<Show when={url} fallback={<p class="muted">This Run names no stdout blob.</p>}>
				<Show when={got().state !== "idle"} fallback={
					<button type="button" class="pill rn-open" onClick={load}>
						Show events
					</button>
				}>
					<Fetched got={got()} retry={load} what="events">
						{(ev) => {
							const counted = ev.samples - ev.warmups;
							const list = () => (only() ? ev.flagged : ev.lines);
							/** How many lines the list stands for: all of them, or every flagged one, of which the page keeps the first. */
							const total = () => (only() ? ev.flaggedCount : ev.count);
							return (
								<>
									<ul class="rn-summary">
										<li>
											<span class="muted">lines</span> {ev.count.toLocaleString("en")}
											{ev.cut ? <span class="muted"> (the first {bytesSaid(ev.bytes)} of the stream)</span> : null}
										</li>
										<li>
											<span class="muted">samples</span> {counted.toLocaleString("en")}
											{asked !== null ? <span class="muted"> of {asked.toLocaleString("en")} asked</span> : null}
											{ev.warmups > 0 ? <span class="muted">, and {ev.warmups.toLocaleString("en")} warmup</span> : null}
										</li>
										<li class={ev.flaggedCount > 0 ? "rn-bad" : undefined}>
											<span class="muted">flagged</span> {ev.flaggedCount.toLocaleString("en")}
										</li>
										<Show when={ev.checksum}>
											<li>
												<span class="muted">verified</span> <code>{ev.checksum}</code>
											</li>
										</Show>
										<Show when={ev.clock}>
											<li>
												<span class="muted">clock</span> {ev.clock}
											</li>
										</Show>
										<Show when={ev.quick}>
											<li class="rn-bad">quick: true (a developer's trial stream; no Method counts it)</li>
										</Show>
									</ul>
									<div class="rn-kinds" aria-label="Event kinds">
										<For each={ev.kinds}>
											{([name, n]) => (
												<span class="badge">
													{name} <span class="muted">×{n.toLocaleString("en")}</span>
												</span>
											)}
										</For>
									</div>
									<Show when={ev.order.length > 0}>
										<p class="rn-flag-note">The stream's order: {ev.order.join("; ")}.</p>
									</Show>
									<Show when={ev.flaggedCount > 0}>
										<div class="rn-flagged" role="region" aria-label="Flagged lines">
											<h3>Flagged lines</h3>
											<ul>
												<For each={ev.flagged.slice(0, 50)}>
													{(l) => (
														<li>
															<span class="rn-ln">{l.n}</span> {l.flag}
														</li>
													)}
												</For>
											</ul>
											<Show when={ev.flaggedCount > 50}>
												<p class="muted small">and {(ev.flaggedCount - 50).toLocaleString("en")} more, under "Flagged only" below.</p>
											</Show>
										</div>
									</Show>
									<div class="rn-lines-head">
										<div class="pills" role="group" aria-label="Lines shown">
											<button type="button" class="pill" aria-pressed={only() ? "false" : "true"} onClick={() => (setOnly(false), setShown(LINES_SHOWN))}>
												All lines
											</button>
											<button type="button" class="pill" aria-pressed={only() ? "true" : "false"} onClick={() => (setOnly(true), setShown(LINES_SHOWN))} disabled={ev.flaggedCount === 0}>
												Flagged only
											</button>
										</div>
										<span class="muted small">
											{Math.min(shown(), list().length).toLocaleString("en")} of {total().toLocaleString("en")} shown
										</span>
									</div>
									<ol class="rn-lines" tabindex="0" aria-label="Stdout lines">
										<For each={list().slice(0, shown())}>{(l) => <Line line={l} />}</For>
									</ol>
									<Show when={list().length > shown()}>
										<button type="button" class="pill rn-more" onClick={() => setShown((n) => n + LINES_SHOWN)}>
											Show {Math.min(LINES_SHOWN, list().length - shown()).toLocaleString("en")} more
										</button>
									</Show>
									<Show when={list().length <= shown() && total() > list().length}>
										<p class="muted small rn-note">
											The page holds the first {list().length.toLocaleString("en")} {only() ? "flagged lines" : "lines"} of {total().toLocaleString("en")}
											{only() ? "" : ` (at most ${LINES_KEPT.toLocaleString("en")})`}; the rest are in the{" "}
											<a href={url!} target="_blank" rel="noopener">
												raw stdout
											</a>
											.
										</p>
									</Show>
								</>
							);
						}}
					</Fetched>
				</Show>
			</Show>
		</section>
	);
}

function Line(props: { line: EventLine }) {
	const l = props.line;
	const more = l.chars - l.text.length;
	return (
		<li class={{ flagged: l.flag !== null }} title={l.flag ?? undefined}>
			<span class="rn-ln">{l.n}</span>
			<code>
				{l.text}
				{more > 0 ? <span class="muted"> … {more.toLocaleString("en")} more characters</span> : null}
			</code>
		</li>
	);
}

// ---------------------------------------------------------------- the environment dumps

type Section = { entries: DumpEntry[]; bytes: number; cut: boolean; raw: string | null };

function Environment(props: { run: Loose; signal: AbortSignal }) {
	const before = blobUrl(props.run.environment?.before);
	const after = blobUrl(props.run.environment?.after);
	const [got, setGot] = createSignal<Got<{ before: DumpIndex; after: DumpIndex }>>({ state: "idle" });
	const [which, setWhich] = createSignal<"before" | "after">("before");
	const [filter, setFilter] = createSignal("");
	const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set());
	const [sections, setSections] = createSignal<Record<string, Got<Section>>>({});
	/** The sections "Expand all" left closed, past EXPAND_ALL.bytes. */
	const [left, setLeft] = createSignal<ReadonlySet<string>>(new Set());
	const aborted = () => props.signal.aborted;
	const load = () => {
		if (!before || !after || aborted()) return;
		setGot({ state: "loading" });
		Promise.all([fetchJson(before, CAPS.index, props.signal), fetchJson(after, CAPS.index, props.signal)]).then(
			([b, a]) => {
				try {
					setGot({ state: "ok", value: { before: readDumpIndex(b), after: readDumpIndex(a) } });
				} catch (error) {
					setGot({ state: "error", message: problemText(error) });
				}
			},
			(error: unknown) => !aborted() && setGot({ state: "error", message: problemText(error) }),
		);
	};
	/** The bytes of the sections held. */
	const held = () => Object.values(sections()).reduce((n, g) => n + (g.state === "ok" ? g.value.bytes : 0), 0);
	/** Fetches a section's blob, once: a section of the same hash is the same bytes, before or after. */
	const ensure = (hash: string): Promise<void> => {
		const url = blobUrl(hash);
		const now = sections()[hash];
		if (!url || aborted() || (now && now.state !== "error")) return Promise.resolve();
		setSections((s) => ({ ...s, [hash]: { state: "loading" } }));
		return fetchCapped(url, CAPS.section, props.signal).then(
			(body) => {
				let value: Section;
				if (body.cut) value = { entries: [], bytes: body.bytes, cut: true, raw: body.text };
				else {
					try {
						value = { entries: readDumpSection(JSON.parse(body.text)), bytes: body.bytes, cut: false, raw: null };
					} catch {
						value = { entries: [], bytes: body.bytes, cut: false, raw: body.text };
					}
				}
				setSections((s) => ({ ...s, [hash]: { state: "ok", value } }));
			},
			(error: unknown) => {
				if (!aborted()) setSections((s) => ({ ...s, [hash]: { state: "error", message: problemText(error) } }));
			},
		);
	};
	// "Expand all": its sections fetched in turn, EXPAND_ALL.concurrent at a time, while the bytes
	// held and a section's cap for each in flight stay within EXPAND_ALL.bytes.
	let queue: [string, string][] = [];
	let queued = new Set<string>();
	let active = 0;
	const pump = () => {
		while (queue.length > 0 && active < EXPAND_ALL.concurrent && !aborted()) {
			const [, hash] = queue[0]!;
			const now = sections()[hash];
			if (now && now.state !== "error") {
				queue.shift();
				queued.delete(hash);
				continue;
			}
			if (held() + (active + 1) * CAPS.section > EXPAND_ALL.bytes) break;
			queue.shift();
			queued.delete(hash);
			active++;
			void ensure(hash).finally(() => {
				active--;
				pump();
			});
		}
		if (queue.length > 0 && active === 0) {
			// The budget is spent: what is left stays closed, each section loaded when it is opened.
			const names = queue.map(([name]) => name);
			queue = [];
			queued = new Set();
			setLeft(new Set(names));
			setOpen((now) => {
				const next = new Set(now);
				for (const name of names) next.delete(name);
				return next;
			});
		}
	};
	const expandAll = (list: readonly [string, string][]) => {
		queue = list.filter(([, hash]) => sections()[hash]?.state !== "ok");
		queued = new Set(queue.map(([, hash]) => hash));
		setLeft(new Set<string>());
		setOpen(new Set(list.map(([name]) => name)));
		pump();
	};
	const collapseAll = () => {
		queue = [];
		queued = new Set();
		setOpen(new Set<string>());
	};
	const toggle = (name: string, hash: string, isOpen: boolean) => {
		// A section "Expand all" queued loads in its turn; one the reader opens, at once.
		if (isOpen && !queued.has(hash)) void ensure(hash);
		if (isOpen && left().has(name))
			setLeft((now) => {
				const next = new Set(now);
				next.delete(name);
				return next;
			});
		setOpen((now) => {
			if (now.has(name) === isOpen) return now;
			const next = new Set(now);
			if (isOpen) next.add(name);
			else next.delete(name);
			return next;
		});
	};

	return (
		<section class="rn-sec rn-env" aria-labelledby="rn-env-h">
			<div class="rn-sec-head">
				<h2 id="rn-env-h">Environment</h2>
				<span class="pv-links">
					<Show when={before}>
						{(u) => (
							<a href={u()} target="_blank" rel="noopener">
								Before (index)
							</a>
						)}
					</Show>
					<Show when={after}>
						{(u) => (
							<a href={u()} target="_blank" rel="noopener">
								After (index)
							</a>
						)}
					</Show>
				</span>
			</div>
			<p class="muted small">The box's environment dump, taken just before the binary was launched and just after it exited: each section a blob of its own, fetched when you open it.</p>
			<Show when={before && after} fallback={<p class="muted">This Run names no environment dump.</p>}>
				<Show when={got().state !== "idle"} fallback={
					<button type="button" class="pill rn-open" onClick={load}>
						Show environment dump
					</button>
				}>
					<Fetched got={got()} retry={load} what="environment dump">
						{(dumps) => {
							const index = () => dumps[which()];
							const other = () => dumps[which() === "before" ? "after" : "before"];
							const changed = (name: string, hash: string) => {
								const o = other().sections.find(([n]) => n === name);
								return !o || o[1] !== hash;
							};
							const needle = () => filter().trim().toLowerCase();
							const visible = () =>
								index().sections.filter(([name, hash]) => {
									const n = needle();
									if (!n) return true;
									if (name.toLowerCase().includes(n)) return true;
									const s = sections()[hash];
									return s?.state === "ok" && (s.value.raw !== null ? s.value.raw.toLowerCase().includes(n) : sectionMentions(s.value.entries, n));
								});
							return (
								<>
									<div class="rn-env-controls">
										<div class="pills" role="group" aria-label="Which dump">
											<button type="button" class="pill" aria-pressed={which() === "before" ? "true" : "false"} onClick={() => setWhich("before")}>
												Before
											</button>
											<button type="button" class="pill" aria-pressed={which() === "after" ? "true" : "false"} onClick={() => setWhich("after")}>
												After
											</button>
										</div>
										<input class="rn-filter" type="search" placeholder="Filter sections" aria-label="Filter sections" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
										<span class="pills">
											<button
												type="button"
												class="pill"
												onClick={() => expandAll(visible())}
											>
												Expand all
											</button>
											<button type="button" class="pill" onClick={collapseAll}>
												Collapse all
											</button>
										</span>
									</div>
									<p class="muted small">
										Taken {momentSaid(index().takenAt)} · {index().sections.length} sections · <span class="rn-tag code">changed</span> marks a section whose bytes differ between the two dumps.
									</p>
									<Show when={left().size > 0}>
										<p class="rn-flag-note rn-left">
											"Expand all" stopped at {bytesSaid(EXPAND_ALL.bytes)} of sections: {left().size.toLocaleString("en")} {left().size === 1 ? "section is" : "sections are"} left closed. Click one to load it, or download its blob.
										</p>
									</Show>
									<div class="rn-dump">
										<For each={visible()} fallback={<p class="muted">No section matches “{filter()}” (a section's text is searched once it is open).</p>}>
											{([name, hash]) => (
												<details class="rn-details rn-section" data-section={name} open={open().has(name)} onToggle={(e) => toggle(name, hash, e.currentTarget.open)}>
													<summary>
														<span class="rn-sec-name">{name}</span>
														<Show when={changed(name, hash)}>
															<span class="rn-tag code">changed</span>
														</Show>
														<Show when={sections()[hash]?.state === "ok" ? (sections()[hash] as { value: Section }).value : null}>{(s) => <span class="muted small">{bytesSaid(s().bytes)}</span>}</Show>
														<Show when={left().has(name) && sections()[hash]?.state !== "ok"}>
															<span class="muted small rn-unloaded">
																click to load ·{" "}
																<a href={blobUrl(hash)!} target="_blank" rel="noopener">
																	download
																</a>
															</span>
														</Show>
													</summary>
													<div class="rn-details-body">
														<Fetched got={sections()[hash] ?? { state: "loading" }} retry={() => void ensure(hash)} what={`section ${name}`}>
															{(s) => <SectionBody section={s} url={blobUrl(hash)!} />}
														</Fetched>
													</div>
												</details>
											)}
										</For>
									</div>
								</>
							);
						}}
					</Fetched>
				</Show>
			</Show>
		</section>
	);
}

function SectionBody(props: { section: Section; url: string }) {
	const s = props.section;
	return (
		<>
			<Show when={s.raw !== null}>
				<p class="muted small">{s.cut ? `The first ${bytesSaid(CAPS.section)} of the section, shown as text.` : "The section is not JSON; shown as text."}</p>
				<pre class="rn-pre">{s.raw}</pre>
			</Show>
			<For each={s.entries}>
				{(e) => (
					<div class="rn-src">
						<p class="rn-src-name">
							<code>{e.source}</code>
							{e.kind === "command" && e.exit !== null && e.exit !== 0 ? <span class="rn-tag code">exit {e.exit}</span> : null}
						</p>
						{e.kind === "text" || e.kind === "json" ? <pre class="rn-pre">{e.text}</pre> : null}
						{e.kind === "unread" ? <p class="muted small">Could not be read.</p> : null}
						{e.kind === "error" ? <p class="rn-flag-note">Could not be run: {e.error}</p> : null}
						{e.kind === "command" ? (
							<>
								<pre class="rn-pre">{e.stdout || " "}</pre>
								{e.stderr ? (
									<>
										<p class="muted small">stderr</p>
										<pre class="rn-pre rn-stderr">{e.stderr}</pre>
									</>
								) : null}
							</>
						) : null}
					</div>
				)}
			</For>
			<p class="muted small">
				<a href={props.url} target="_blank" rel="noopener">
					The section's blob
				</a>
			</p>
		</>
	);
}
