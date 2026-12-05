import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Footer, Header } from "../../chrome";
import { formatMoment, type PageData, type TimetableRow } from "../../data";
import { NAPKIN_MATH, SITE_ORIGIN } from "../../pages.text";
import { HeadlineArt } from "../art";
import { ago, roundCounts } from "../format";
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

const HOST = SITE_ORIGIN.replace(/^https?:\/\//, "");
const ROUNDS_SHOWN = 3;
const TICK = 30_000;
const COPY_RESET_MS = 2_000;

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
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			navigator.clipboard.writeText(text).then(
				() => settle("copied"),
				() => settle("failed"),
			);
		} else {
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

function Latest(props: { data: PageData; headingId: string; limit?: number }) {
	const [now, setNow] = createSignal<number | null>(null);
	onSettled(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK);
		return () => clearInterval(timer);
	});
	const rounds = () => (props.data.rounds ?? []).slice(0, props.limit ?? ROUNDS_SHOWN);

	return (
		<section class="latest" aria-labelledby={props.headingId}>
			<h2 id={props.headingId}>Latest runs</h2>
			<ol>
				<For each={rounds()}>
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

// ---------------------------------------------------------------- v14: Inline Hero Dispatch

function Variant1(props: HomeVariantProps) {
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v14">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<div class="r1b1-dispatch" role="region" aria-label="Agent access">
							<div class="r1b1-row">
								<span class="r1b1-label">For agents, pass</span>
								<span class="r1b1-token">
									<code>{HOST}</code>
									<button type="button" class="r1b1-btn" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
										{copyLabel(state(), "Copy")}
									</button>
								</span>
							</div>
							<p class="r1b1-detail">
								No install, no API key, no account — agents discover{" "}
								<a href="/llms.txt" target="_self">
									/llms.txt
								</a>
								, <a href="/docs/">Markdown docs</a>, and the{" "}
								<a href={props.data.links.index} target="_blank" rel="noopener">
									JSON API
								</a>{" "}
								directly from the root URL.
							</p>
						</div>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v14" />
					</Show>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v11: Paired Right-Column Ledger

function Variant2(props: HomeVariantProps) {
	const { state, copy } = useCopy(`use ${HOST}`);

	return (
		<div class="av-root av-v11">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<NapkinCredit />
					</div>

					<div class="r1b2-rail">
						<section class="r1b2-agent" aria-labelledby="agent-v11">
							<div class="r1b2-head">
								<h2 id="agent-v11">For agents</h2>
								<span class="r1b2-zero">zero setup</span>
							</div>
							<ol class="r1b2-list">
								<li>
									<div class="r1b2-top">
										<span class="r1b2-say">
											Say <code>use {HOST}</code>
										</span>
										<button type="button" class="r1b2-btn" data-state={state()} onClick={copy} aria-label={`Copy use ${HOST}`}>
											{copyLabel(state(), "Copy")}
										</button>
									</div>
									<span class="r1b2-sub">No install · no API key · no signup</span>
								</li>
								<li>
									<span class="r1b2-links">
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
									<span class="r1b2-sub">Discovered automatically from {HOST}</span>
								</li>
							</ol>
						</section>

						<Show when={props.data.rounds}>
							<Latest data={props.data} headingId="latest-v11" limit={2} />
						</Show>
					</div>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v05: Full-Width Protocol Datum Strip

function Variant3(props: HomeVariantProps) {
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v05">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v05" />
					</Show>
				</div>

				<section class="r1b3-strip" aria-label="Agent handoff protocol">
					<div class="r1b3-cell">
						<span class="r1b3-kicker">For agents</span>
						<div class="r1b3-handoff">
							<span>Give yours</span>
							<button type="button" class="r1b3-token" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
								<span class="r1b3-host">{HOST}</span>
								<span class="r1b3-state">{copyLabel(state(), "copy")}</span>
							</button>
						</div>
					</div>
					<div class="r1b3-cell">
						<span class="r1b3-kicker">Requirements</span>
						<span class="r1b3-facts">No install · No MCP · No API key · No account</span>
					</div>
					<div class="r1b3-cell">
						<span class="r1b3-kicker">Self-discovery</span>
						<div class="r1b3-links">
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							<a href="/docs/from-a-question-to-a-number">Guide (.md)</a>
							<a href={props.data.links.index} target="_blank" rel="noopener">
								v1/index.json
							</a>
						</div>
					</div>
				</section>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v08: Interactive Human / Agent View Switch

function Variant4(props: HomeVariantProps) {
	const [mode, setMode] = createSignal<"human" | "agent">("human");
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v08">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v08" />
					</Show>
				</div>

				<section class="r1b4-band" aria-label="Human and agent view">
					<div class="r1b4-bar">
						<div class="r1b4-left">
							<div class="seg" role="group" aria-label="View mode">
								<button type="button" aria-pressed={mode() === "human" ? "true" : "false"} onClick={() => setMode("human")}>
									Human
								</button>
								<button type="button" aria-pressed={mode() === "agent" ? "true" : "false"} onClick={() => setMode("agent")} title="See what an agent reads from ledgermath.com">
									Agent
								</button>
							</div>
							<p class="r1b4-line">
								Hand any AI agent <code>{HOST}</code> — no install, no API key, no signup.
							</p>
						</div>
						<div class="r1b4-right">
							<button type="button" class="r1b4-copy" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
								{copyLabel(state(), "Copy URL")}
							</button>
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
						</div>
					</div>

					<Show when={mode() === "agent"}>
						<div class="r1b4-trace" role="region" aria-label="What an agent discovers from ledgermath.com">
							<div class="r1b4-trace-head">
								<span>
									What an agent reads from <code>{SITE_ORIGIN}</code>
								</span>
								<span class="r1b4-trace-meta">Plain HTTP GET · No auth · No MCP · No skill</span>
							</div>
							<ol class="r1b4-steps">
								<li>
									<span class="r1b4-num">01</span>
									<div class="r1b4-step">
										<div class="r1b4-req">
											<span class="r1b4-method">GET</span>
											<code>{SITE_ORIGIN}/</code>
										</div>
										<p class="r1b4-res">
											Top HTML comment and <code>&lt;link rel="describedby" href="/llms.txt"&gt;</code> point straight to the Markdown index.
										</p>
									</div>
								</li>
								<li>
									<span class="r1b4-num">02</span>
									<div class="r1b4-step">
										<div class="r1b4-req">
											<span class="r1b4-method">GET</span>
											<a href="/llms.txt" target="_self">
												<code>{SITE_ORIGIN}/llms.txt</code>
											</a>
										</div>
										<p class="r1b4-res">
											Indexes every doc page as Markdown (<code>.md</code> or <code>Accept: text/markdown</code>), starting with{" "}
											<a href="/docs/from-a-question-to-a-number">from a question to a number</a>.
										</p>
									</div>
								</li>
								<li>
									<span class="r1b4-num">03</span>
									<div class="r1b4-step">
										<div class="r1b4-req">
											<span class="r1b4-method">GET</span>
											<a href={props.data.links.index} target="_blank" rel="noopener">
												<code>{props.data.links.index}</code>
											</a>
										</div>
										<p class="r1b4-res">Open static JSON tree of live Series, Run provenance, and daily AWS On-Demand prices.</p>
									</div>
								</li>
							</ol>
							<div class="r1b4-trace-foot">
								<span>
									Just tell it: <code>use {HOST}</code>
								</span>
								<span class="r1b4-foot-links">
									<a href="/docs/api/">API docs</a>
									{" · "}
									<a href="/docs/">All docs</a>
									{" · "}
									<a href="/math">Scratchpad</a>
								</span>
							</div>
						</div>
					</Show>
				</section>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v01: Specification Margin Note + Expandable Schematic

function Variant5(props: HomeVariantProps) {
	const [open, setOpen] = createSignal(false);
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v01">
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v01" />
					</Show>
				</div>

				<aside class="r1b5-note" aria-label="Agent usage note">
					<div class="r1b5-head">
						<p class="r1b5-text">
							<strong>Using an AI agent?</strong> Just give it <code>{HOST}</code>. Nothing to install, no API key, no account — it reads{" "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							, Markdown docs, and the static JSON API on its own.
						</p>
						<div class="r1b5-actions">
							<button type="button" class="r1b5-btn" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
								{copyLabel(state(), `Copy ${HOST}`)}
							</button>
							<button type="button" class="r1b5-toggle" aria-expanded={open() ? "true" : "false"} onClick={() => setOpen((v) => !v)}>
								<span class="r1b5-chev" aria-hidden="true">
									▸
								</span>
								<span>How it discovers</span>
							</button>
						</div>
					</div>

					<Show when={open()}>
						<div class="r1b5-drawer">
							<div class="r1b5-cols">
								<div class="r1b5-col">
									<div class="r1b5-col-title">
										<span>01</span> Root URL
									</div>
									<p>
										Every page starts with an HTML comment and <code>rel="describedby"</code> pointing to <code>/llms.txt</code>.
									</p>
								</div>
								<div class="r1b5-col">
									<div class="r1b5-col-title">
										<span>02</span> Markdown docs
									</div>
									<p>
										Every doc is served as plain Markdown via <code>.md</code> or <code>Accept: text/markdown</code>. See{" "}
										<a href="/docs/from-a-question-to-a-number">the guide</a>.
									</p>
								</div>
								<div class="r1b5-col">
									<div class="r1b5-col-title">
										<span>03</span> Static JSON API
									</div>
									<p>
										Live Series, Run files, and AWS prices sit at{" "}
										<a href={props.data.links.index} target="_blank" rel="noopener">
											api.ledgermath.com/v1/index.json
										</a>
										.
									</p>
								</div>
							</div>
							<div class="r1b5-curl">
								<span class="r1b5-cmd">
									<span class="r1b5-prompt">$</span> <code>curl -s {SITE_ORIGIN}/llms.txt</code>
								</span>
								<span class="r1b5-curl-links">
									<a href="/llms.txt" target="_self">
										/llms.txt
									</a>
									{" · "}
									<a href="/docs/api/">API reference</a>
								</span>
							</div>
						</div>
					</Show>
				</aside>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- v20: Top Wire Utility Bar + Bottom Endpoint Colophon

function Variant6(props: HomeVariantProps) {
	const { state, copy } = useCopy(HOST);

	return (
		<div class="av-root av-v20">
			<div class="r1b6-wire" role="region" aria-label="Agent quick start">
				<div class="wrap r1b6-wire-in">
					<div class="r1b6-wire-left">
						<span class="r1b6-badge">AGENTS</span>
						<span class="r1b6-msg">
							Give your agent <code>{HOST}</code> — no install, no API key, no signup.
						</span>
					</div>
					<div class="r1b6-wire-right">
						<button type="button" class="r1b6-copy" data-state={state()} onClick={copy} aria-label={`Copy ${HOST}`}>
							{copyLabel(state(), "Copy URL")}
						</button>
						<a href="/llms.txt" target="_self">
							/llms.txt
						</a>
						<a href={props.data.links.index} target="_blank" rel="noopener">
							v1/index.json
						</a>
					</div>
				</div>
			</div>

			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<HeroHeadline />
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<NapkinCredit />
					</div>

					<Show when={props.data.rounds}>
						<Latest data={props.data} headingId="latest-v20" />
					</Show>
				</div>

				<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />

				<section class="r1b6-colophon" aria-labelledby="agent-colophon-v20">
					<div class="r1b6-colo-lead">
						<h2 id="agent-colophon-v20">For agents &amp; scripts</h2>
						<p>
							Pass <code>{HOST}</code> and nothing else. No MCP server, no skill to install, no account.
						</p>
					</div>
					<dl class="r1b6-table">
						<div>
							<dt>Root URL</dt>
							<dd>
								<code>{SITE_ORIGIN}</code>
								<span class="r1b6-hint">
									HTML comment &amp; <code>rel="describedby"</code>
								</span>
							</dd>
						</div>
						<div>
							<dt>Markdown index</dt>
							<dd>
								<a href="/llms.txt" target="_self">
									/llms.txt
								</a>
								<span class="r1b6-hint">
									Docs via <code>.md</code> or <code>Accept: text/markdown</code>
								</span>
							</dd>
						</div>
						<div>
							<dt>Data API</dt>
							<dd>
								<a href={props.data.links.index} target="_blank" rel="noopener">
									api.ledgermath.com/v1/index.json
								</a>
								<span class="r1b6-hint">
									Static JSON · <a href="/docs/api/">reference</a>
								</span>
							</dd>
						</div>
						<div>
							<dt>Estimation guide</dt>
							<dd>
								<a href="/docs/from-a-question-to-a-number">/docs/from-a-question-to-a-number</a>
								<span class="r1b6-hint">
									Citing Runs &amp; prices · <a href="/math">scratchpad</a>
								</span>
							</dd>
						</div>
					</dl>
				</section>

				<ClosingNote />
			</main>

			<Footer links={props.data.links} />
		</div>
	);
}

export const VARIANTS: readonly HomeVariant[] = [
	{
		slug: "v14",
		concept: "",
		render: (props) => <Variant1 {...props} />,
	},
	{
		slug: "v11",
		concept: "",
		render: (props) => <Variant2 {...props} />,
	},
	{
		slug: "v05",
		concept: "",
		render: (props) => <Variant3 {...props} />,
	},
	{
		slug: "v08",
		concept: "",
		render: (props) => <Variant4 {...props} />,
	},
	{
		slug: "v01",
		concept: "",
		render: (props) => <Variant5 {...props} />,
	},
	{
		slug: "v20",
		concept: "",
		render: (props) => <Variant6 {...props} />,
	},
];
