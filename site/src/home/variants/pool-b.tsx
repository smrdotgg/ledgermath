import type { JSX } from "@solidjs/web";
import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { Footer, Header } from "../../chrome";
import { formatMoment, type PageData, type Subsystem, type TimetableCell, type TimetableRow } from "../../data";
import { NAPKIN_MATH, SITE_ORIGIN } from "../../pages.text";
import { HeadlineArt } from "../art";
import { ago, costSaid, duration, rate, roundCounts, said } from "../format";
import { Napkin } from "../napkin";
import { Timetable } from "../Timetable";

export type HomeVariantProps = {
	data: PageData;
	timetable: readonly TimetableRow[];
	drawers?: string | null;
};

export type HomeVariant = {
	slug: string;
	concept: string;
	render: (props: HomeVariantProps) => JSX.Element;
};

// ---------------------------------------------------------------- shared constants & helpers

const HOST = SITE_ORIGIN.replace(/^https?:\/\//, "");
const ROUNDS_SHOWN = 3;
const TICK = 30_000;
const COPY_RESET_MS = 1_800;

const SUBTITLE = "Open-source benchmarks, run on real cloud machines every day.";

/** Exact top-of-document HTML comment shipped in the site's built pages. */
const HTML_AGENT_COMMENT = `<!-- For agents: ${SITE_ORIGIN}/llms.txt lists this site's documentation as Markdown. Each documentation page is also Markdown at its address with .md added (index.md in it, for an address that ends in /), and at its own address when the request says Accept: text/markdown. -->`;

type CopyState = "idle" | "copied" | "failed";

function useCopy(text: string): { state: () => CopyState; copy: () => void } {
	const [state, setState] = createSignal<CopyState>("idle");
	let timer: ReturnType<typeof setTimeout> | undefined;

	onCleanup(() => {
		if (timer !== undefined) clearTimeout(timer);
	});

	const settle = (next: CopyState) => {
		setState(next);
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(() => setState("idle"), COPY_RESET_MS);
	};

	const copy = () => {
		try {
			if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
				navigator.clipboard.writeText(text).then(
					() => settle("copied"),
					() => settle("failed"),
				);
			} else {
				settle("failed");
			}
		} catch {
			settle("failed");
		}
	};

	return { state, copy };
}

function copyLabel(state: CopyState, idle: string): string {
	if (state === "copied") return "Copied";
	if (state === "failed") return "Copy failed";
	return idle;
}

function isLiveCell(cell: TimetableRow["cells"][number] | undefined): cell is TimetableCell {
	return !!cell && "id" in cell;
}

function LatestList(props: { data: PageData }) {
	const [now, setNow] = createSignal<number | null>(null);
	onSettled(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK);
		return () => clearInterval(timer);
	});

	return (
		<ol>
			<For each={(props.data.rounds ?? []).slice(0, ROUNDS_SHOWN)}>
				{(round) => {
					const at = formatMoment(round.startedAt);
					const counts = roundCounts(round);
					return (
						<li>
							<time datetime={at.iso} title={at.full} aria-label={at.full}>
								{now() === null ? "" : ago(at.value.getTime(), now()!)}
							</time>
							<span title={counts.title}>{counts.text}</span>
						</li>
					);
				}}
			</For>
		</ol>
	);
}

function Latest(props: { data: PageData; headingId: string }) {
	return (
		<section class="latest" aria-labelledby={props.headingId}>
			<h2 id={props.headingId}>Latest runs</h2>
			<LatestList data={props.data} />
		</section>
	);
}

function HeroHeadline() {
	return (
		<h1>
			<span class="line">
				Daily
				<HeadlineArt />
			</span>
			<span class="line">Cloud Benchmarks</span>
		</h1>
	);
}

function NapkinCredit() {
	return (
		<p class="credit">
			Inspired by Simon Eskildsen's{" "}
			<a href={NAPKIN_MATH} target="_blank" rel="noopener">
				Napkin Math
			</a>
			.
		</p>
	);
}

function ClosingNote() {
	return (
		<div class="closing">
			<Napkin />
			<p>
				<span>LedgerMath began as a port of</span>{" "}
				<span>
					Simon Eskildsen's{" "}
					<a href={NAPKIN_MATH} target="_blank" rel="noopener">
						Napkin Math
					</a>
					.
				</span>
			</p>
		</div>
	);
}

// ---------------------------------------------------------------- v17: Single-line borderless editorial statement

function Variant1(props: HomeVariantProps) {
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v17">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<p class="r2b1-line">
							For AI agents, just give them{" "}
							<button type="button" class="r2b1-url" data-state={state()} onClick={copy} title={`Copy ${HOST}`}>
								{HOST}
							</button>
							<span class="r2b1-hint" aria-live="polite">
								{state() === "copied" ? " (copied)" : state() === "failed" ? " (select to copy)" : ""}
							</span>
							{" — no install, no key; it finds "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							{" and the "}
							<a href={props.data.links.index} target="_blank" rel="noopener">
								JSON API
							</a>
							.
						</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v17" />
					</Show>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v13: Same-height tabbed right rail

function Variant2(props: HomeVariantProps) {
	const [tab, setTab] = createSignal<"agents" | "runs">("agents");
	const { state, copy } = useCopy(HOST);
	const hasRounds = () => (props.data.rounds?.length ?? 0) > 0;

	return (
		<div class="av-root av-v13">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<NapkinCredit />
					</div>

					<section class="latest r2b2-rail" aria-label="Agent access and latest runs">
						<div class="r2b2-tabs" role="tablist" aria-label="Status panel">
							<button
								type="button"
								id="r2b2-tab-agents"
								role="tab"
								aria-selected={tab() === "agents" ? "true" : "false"}
								aria-controls="r2b2-panel-agents"
								onClick={() => setTab("agents")}
							>
								For agents
							</button>
							<Show when={hasRounds()}>
								<button
									type="button"
									id="r2b2-tab-runs"
									role="tab"
									aria-selected={tab() === "runs" ? "true" : "false"}
									aria-controls="r2b2-panel-runs"
									onClick={() => setTab("runs")}
								>
									Latest runs
								</button>
							</Show>
						</div>

						<Show
							when={tab() === "runs" && hasRounds()}
							fallback={
								<div id="r2b2-panel-agents" role="tabpanel" aria-labelledby="r2b2-tab-agents" class="r2b2-panel">
									<ol class="r2b2-list">
										<li>
											<div class="r2b2-row-top">
												<span class="r2b2-host">{HOST}</span>
												<button type="button" class="r2b2-copy" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
													{copyLabel(state(), "Copy")}
												</button>
											</div>
											<span>Give this URL to any AI agent</span>
										</li>
										<li>
											<span class="r2b2-val">Zero setup</span>
											<span>No install · no API key · no account</span>
										</li>
										<li>
											<span class="r2b2-links">
												<a href="/llms.txt" target="_self">
													/llms.txt
												</a>
												{" · "}
												<a href="/docs/">.md docs</a>
												{" · "}
												<a href={props.data.links.index} target="_blank" rel="noopener">
													JSON API
												</a>
											</span>
											<span>Self-discovered from the root URL</span>
										</li>
									</ol>
								</div>
							}
						>
							<div id="r2b2-panel-runs" role="tabpanel" aria-labelledby="r2b2-tab-runs" class="r2b2-panel">
								<LatestList data={props.data} />
							</div>
						</Show>
					</section>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v21: Live HTML comment bar + X-ray source inspection

function Variant3(props: HomeVariantProps) {
	const [xray, setXray] = createSignal(false);
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v21" data-xray={xray() ? "on" : "off"}>
			<Header links={props.data.links} />

			<main class="wrap">
				<aside class="r2b3-wire" aria-label="HTML source agent hint">
					<div class="r2b3-bar">
						<p class="r2b3-comment">
							<span class="r2b3-punct">&lt;!--</span>
							{" For agents: give yours "}
							<button type="button" class="r2b3-host" data-state={state()} onClick={copy} title={`Copy ${HOST}`}>
								{HOST}
							</button>
							{" — no install, no key; starts at "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>{" "}
							<span class="r2b3-punct">--&gt;</span>
						</p>
						<div class="r2b3-actions">
							<button type="button" class="r2b3-btn" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
								{copyLabel(state(), "Copy URL")}
							</button>
							<button
								type="button"
								class="r2b3-btn r2b3-toggle"
								aria-expanded={xray() ? "true" : "false"}
								aria-controls="r2b3-source"
								onClick={() => setXray((v) => !v)}
							>
								{xray() ? "Hide HTML" : "Inspect HTML"}
							</button>
						</div>
					</div>

					<Show when={xray()}>
						<div id="r2b3-source" class="r2b3-source" role="region" aria-label="Document head markup read by agents">
							<ol class="r2b3-lines">
								<li>
									<span class="r2b3-ln">01</span>
									<code>&lt;!DOCTYPE html&gt;</code>
								</li>
								<li class="r2b3-hi">
									<span class="r2b3-ln">02</span>
									<code>{HTML_AGENT_COMMENT}</code>
								</li>
								<li>
									<span class="r2b3-ln">03</span>
									<code>&lt;link rel="describedby" href="/llms.txt"&gt;</code>
								</li>
								<li>
									<span class="r2b3-ln">04</span>
									<code>{`<!-- Data API: ${props.data.links.index} (static JSON, no auth, no MCP) -->`}</code>
								</li>
							</ol>
							<div class="r2b3-foot">
								<span>Every page carries this comment at byte 16 so an agent needs only the root URL.</span>
								<span class="r2b3-links">
									<a href="/llms.txt" target="_self">
										/llms.txt
									</a>
									{" · "}
									<a href="/docs/from-a-question-to-a-number" target="_self">
										Guide (.md)
									</a>
									{" · "}
									<a href="/docs/api/">API docs</a>
									{" · "}
									<a href={props.data.links.index} target="_blank" rel="noopener">
										v1/index.json
									</a>
								</span>
							</div>
						</div>
					</Show>
				</aside>

				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v21" />
					</Show>
				</div>

				<Show when={xray()}>
					<div class="r2b3-seam" aria-hidden="true">
						<span>/* human timetable below · agents read /llms.txt → /docs/*.md → v1/index.json */</span>
					</div>
				</Show>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v07: Timetable header dock (hero untouched)

function Variant4(props: HomeVariantProps) {
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v07">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v07" />
					</Show>
				</div>

				<div class="r2b4-stage">
					<aside class="r2b4-dock" aria-label="Query with an AI agent">
						<div class="r2b4-row">
							<span class="r2b4-label">For agents</span>
							<div class="r2b4-token">
								<code>{HOST}</code>
								<button type="button" class="r2b4-copy" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
									{copyLabel(state(), "Copy")}
								</button>
							</div>
						</div>
						<p class="r2b4-meta">
							No install, no key ·{" "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							{" · "}
							<a href="/docs/">.md</a>
							{" · "}
							<a href={props.data.links.index} target="_blank" rel="noopener">
								JSON API
							</a>
						</p>
					</aside>

					<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				</div>

				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v10: Live-data estimate preview strip

type LiveSample = {
	label: string;
	primary: string;
	cost: string | null;
	host: string | null;
};

type ScenarioDef = {
	id: string;
	tab: string;
	question: string;
	picks: readonly { key: string; subsystem: Subsystem; shortLabel: string; preferRate?: boolean }[];
};

const SCENARIOS: readonly [ScenarioDef, ...ScenarioDef[]] = [
	{
		id: "s3",
		tab: "S3 reads",
		question: "Latency & cost for 4 KiB S3 reads vs bulk GET throughput?",
		picks: [
			{ key: "s3-get", subsystem: "s3", shortLabel: "S3 Standard GET 4 KiB" },
			{ key: "s3-throughput-64", subsystem: "s3", shortLabel: "S3 GET throughput (64 conns)", preferRate: true },
		],
	},
	{
		id: "disk",
		tab: "NVMe vs EBS",
		question: "Local NVMe or networked EBS for random 4 KiB reads?",
		picks: [
			{ key: "nvme-read", subsystem: "nvme", shortLabel: "Local NVMe random read" },
			{ key: "ebs-read", subsystem: "ebs", shortLabel: "EBS random read" },
		],
	},
	{
		id: "net",
		tab: "Cross-region",
		question: "What does crossing AZs or AWS Regions cost in time and rate?",
		picks: [
			{ key: "net-rtt-cross-az", subsystem: "net", shortLabel: "TCP round trip, cross AZ" },
			{ key: "s3-throughput-cross", subsystem: "s3", shortLabel: "S3 GET, cross-region", preferRate: true },
		],
	},
];

function sampleFromTimetable(
	data: PageData,
	timetable: readonly TimetableRow[],
	pick: ScenarioDef["picks"][number],
): LiveSample | null {
	const findRow = () => {
		const exact = timetable.find((r) => r.key === pick.key);
		if (exact && exact.refIndex !== null && isLiveCell(exact.cells[exact.refIndex])) return exact;
		return timetable.find((r) => r.subsystem === pick.subsystem && r.refIndex !== null && isLiveCell(r.cells[r.refIndex]));
	};

	const row = findRow();
	if (!row || row.refIndex === null) return null;
	const cell = row.cells[row.refIndex];
	if (!isLiveCell(cell)) return null;

	const primary =
		pick.preferRate && cell.rate !== null
			? said(rate(cell.rate))
			: cell.p50 !== null
				? `P50 ${said(duration(cell.p50, row))}`
				: cell.rate !== null
					? said(rate(cell.rate))
					: null;
	if (!primary) return null;

	const cost = cell.cost !== null && row.cost ? `${costSaid(row.cost, cell.cost).short}${costSaid(row.cost, cell.cost).unit}` : null;
	const host = data.machines[row.refIndex]?.instanceType ?? null;

	return {
		label: row.key === pick.key ? pick.shortLabel : row.label,
		primary,
		cost,
		host,
	};
}

function Variant5(props: HomeVariantProps) {
	const [active, setActive] = createSignal(0);
	const { state, copy } = useCopy(`use ${HOST}`);

	const current = () => SCENARIOS[active()] ?? SCENARIOS[0];
	const samples = () =>
		current()
			.picks.map((p) => sampleFromTimetable(props.data, props.timetable, p))
			.filter((s): s is LiveSample => s !== null);

	return (
		<div class="av-root av-v10">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v10" />
					</Show>
				</div>

				<section class="r2b5-band" aria-labelledby="r2b5-heading">
					<div class="r2b5-left">
						<h2 id="r2b5-heading" class="r2b5-kicker">
							Ask any AI agent · zero setup
						</h2>
						<p class="r2b5-lead">
							Tell it{" "}
							<button type="button" class="r2b5-token" data-state={state()} onClick={copy} aria-label={`Copy use ${HOST}`}>
								<span>use {HOST}</span>
								<span class="r2b5-tag">{copyLabel(state(), "copy")}</span>
							</button>{" "}
							— no install, no API key, no account.
						</p>
						<p class="r2b5-links">
							Finds{" "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							,{" "}
							<a href="/docs/from-a-question-to-a-number" target="_self">
								the guide (.md)
							</a>
							, and{" "}
							<a href={props.data.links.index} target="_blank" rel="noopener">
								v1/index.json
							</a>{" "}
							on its own.
						</p>
					</div>

					<div class="r2b5-right">
						<div class="r2b5-head">
							<div class="seg" role="group" aria-label="Live lookup examples">
								<For each={SCENARIOS}>
									{(sc, i) => (
										<button type="button" aria-pressed={active() === i() ? "true" : "false"} onClick={() => setActive(i())}>
											{sc.tab}
										</button>
									)}
								</For>
							</div>
							<a class="r2b5-math" href="/math">
								Scratchpad →
							</a>
						</div>
						<p class="r2b5-q">“{current().question}”</p>
						<Show
							when={samples().length > 0}
							fallback={
								<p class="r2b5-fallback">
									Live Series &amp; daily AWS prices via{" "}
									<a href={props.data.links.index} target="_blank" rel="noopener">
										v1/index.json
									</a>
									.
								</p>
							}
						>
							<ul class="r2b5-nums">
								<For each={samples()}>
									{(s) => (
										<li>
											<span class="r2b5-op">{s.label}</span>
											<span class="r2b5-val">{s.primary}</span>
											<span class="r2b5-meta">{[s.cost, s.host].filter(Boolean).join(" · ")}</span>
										</li>
									)}
								</For>
							</ul>
						</Show>
					</div>
				</section>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v06: Floating corner pill + expandable drawer

function Variant6(props: HomeVariantProps) {
	const [open, setOpen] = createSignal(false);
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v06">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">{SUBTITLE}</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v06" />
					</Show>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />

			<aside class="r2b6-float" aria-label="Agent access">
				<Show when={open()}>
					<div id="r2b6-drawer" class="r2b6-drawer" role="region" aria-labelledby="r2b6-title">
						<div class="r2b6-drawer-head">
							<h2 id="r2b6-title">Use with any AI agent</h2>
							<button type="button" class="r2b6-close" onClick={() => setOpen(false)} aria-label="Close agent details">
								Close
							</button>
						</div>
						<p class="r2b6-desc">
							Give it <code>{HOST}</code> — no install, no MCP server, no API key, no signup. It discovers the rest from the root URL.
						</p>
						<dl class="r2b6-endpoints">
							<div>
								<dt>
									<a href="/llms.txt" target="_self">
										/llms.txt
									</a>
								</dt>
								<dd>Markdown index</dd>
							</div>
							<div>
								<dt>
									<a href="/docs/">/docs/*.md</a>
								</dt>
								<dd>Plain Markdown docs</dd>
							</div>
							<div>
								<dt>
									<a href={props.data.links.index} target="_blank" rel="noopener">
										v1/index.json
									</a>
								</dt>
								<dd>Static JSON API</dd>
							</div>
						</dl>
						<div class="r2b6-drawer-foot">
							<a href="/docs/from-a-question-to-a-number" target="_self">
								Guide: from a question to a number →
							</a>
						</div>
					</div>
				</Show>

				<div class="r2b6-pill" data-open={open() ? "true" : "false"}>
					<button
						type="button"
						class="r2b6-trigger"
						aria-expanded={open() ? "true" : "false"}
						aria-controls="r2b6-drawer"
						onClick={() => setOpen((v) => !v)}
					>
						<span class="r2b6-dot" aria-hidden="true" />
						<span class="r2b6-text">
							For agents: <strong>{HOST}</strong>
							<span class="r2b6-sub"> · no install</span>
						</span>
						<span class="r2b6-caret" aria-hidden="true">
							{open() ? "−" : "+"}
						</span>
					</button>
					<button type="button" class="r2b6-copy" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
						{copyLabel(state(), "Copy")}
					</button>
				</div>
			</aside>
		</div>
	);
}

// ---------------------------------------------------------------- export catalog

export const VARIANTS: readonly HomeVariant[] = [
	{
		slug: "v17",
		concept: "",
		render: (props) => <Variant1 {...props} />,
	},
	{
		slug: "v13",
		concept: "",
		render: (props) => <Variant2 {...props} />,
	},
	{
		slug: "v21",
		concept: "",
		render: (props) => <Variant3 {...props} />,
	},
	{
		slug: "v07",
		concept: "",
		render: (props) => <Variant4 {...props} />,
	},
	{
		slug: "v10",
		concept: "",
		render: (props) => <Variant5 {...props} />,
	},
	{
		slug: "v06",
		concept: "",
		render: (props) => <Variant6 {...props} />,
	},
];
