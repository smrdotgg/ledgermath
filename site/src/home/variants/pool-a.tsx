// Six landing-page variants that tell a person they can hand ledgermath.com to an agent: no
// account, no key, nothing to install. Each keeps the home page as it is (header, headline,
// latest runs, timetable, footer) and says that one way. Each variant's tree is wrapped in
// .av-root.av-pool_a-N; its styles, in the stylesheet beside this file, sit under that class.
import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import { Footer, Header } from "../../chrome";
import { formatMoment, type PageData, type TimetableRow } from "../../data";
import type { TimetableCell } from "../../data/timetable";
import { NAPKIN_MATH, SITE_ORIGIN } from "../../pages.text";
import { HeadlineArt } from "../art";
import { ago, duration, exactly, roundCounts, said } from "../format";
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

// ---------------------------------------------------------------- shared parts

/** The address a person gives an agent: the site's origin without its scheme. */
const HOST = SITE_ORIGIN.replace(/^https?:\/\//, "");
const SUB = "Open-source benchmarks, run on real cloud machines every day.";
const ROUNDS_SHOWN = 3;
const TICK = 30_000;

type CopyState = "idle" | "copied" | "failed";

/** Copies TEXT and says so for a moment; on the server, and where the clipboard refuses, it says "failed". */
function useCopy(text: string) {
	const [state, setState] = createSignal<CopyState>("idle");
	let timer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => clearTimeout(timer));
	const settle = (next: CopyState) => {
		setState(next);
		clearTimeout(timer);
		timer = setTimeout(() => setState("idle"), 1800);
	};
	const copy = () => {
		try {
			if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => settle("copied"), () => settle("failed"));
			else settle("failed");
		} catch {
			settle("failed");
		}
	};
	return [state, copy] as const;
}

const copyWord = (s: CopyState, idle = "copy") => (s === "copied" ? "copied" : s === "failed" ? "select it" : idle);

/** "Latest runs" as the home page has it. ID keeps the heading's id apart; without HEADING, only the list. */
function Latest(props: { data: PageData; id: string; heading?: boolean }) {
	const [now, setNow] = createSignal<number | null>(null);
	onSettled(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK);
		return () => clearInterval(timer);
	});
	const list = (
		<ol>
			{(props.data.rounds ?? []).slice(0, ROUNDS_SHOWN).map((round) => {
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
			})}
		</ol>
	);
	if (props.heading === false) return list;
	return (
		<section class="latest" aria-labelledby={props.id}>
			<h2 id={props.id}>Latest runs</h2>
			{list}
		</section>
	);
}

function Headline() {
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

function Credit() {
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

function Table(props: HomeVariantProps) {
	return <Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />;
}

function Closing() {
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

/** The page around a variant's hero: header, MAIN, timetable, closing note, footer, in the variant's wrapper. */
function Page(props: HomeVariantProps & { slug: string; hero: JSX.Element; top?: JSX.Element; after?: JSX.Element }) {
	return (
		<div class={`av-root av-${props.slug}`}>
			{props.top}
			<Header links={props.data.links} />
			<main class="wrap">
				{props.hero}
				<Table {...props} />
				<Closing />
			</main>
			<Footer links={props.data.links} />
			{props.after}
		</div>
	);
}

// ---------------------------------------------------------------- 1: the source's first line, set as the eyebrow

function V1(props: HomeVariantProps) {
	return (
		<Page
			{...props}
			slug="v23"
			hero={
				<div class="hero">
					<div class="claim">
						<p class="r1-src">
							<code>
								<span class="r1-d">&lt;!--</span> For agents:{" "}
								<a href="/llms.txt" target="_self">
									{HOST}/llms.txt
								</a>{" "}
								<span class="r1-d">--&gt;</span>
							</code>
							<span class="r1-gloss">
								The first line of this page. Your agent needs only <b>{HOST}</b>: no account, no key, nothing to install.
							</span>
						</p>
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
					</div>
					{props.data.rounds && <Latest data={props.data} id="latest-v23" />}
				</div>
			}
		/>
	);
}

// ---------------------------------------------------------------- 2: a corner tab that opens a small drawer

function V2(props: HomeVariantProps) {
	const [open, setOpen] = createSignal(false);
	const [state, copy] = useCopy(HOST);
	return (
		<Page
			{...props}
			slug="v04"
			hero={
				<div class="hero">
					<div class="claim">
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
					</div>
					{props.data.rounds && <Latest data={props.data} id="latest-v04" />}
				</div>
			}
			after={
				<aside class="r2-dock" aria-label="For agents" onKeyDown={(e: KeyboardEvent) => e.key === "Escape" && setOpen(false)}>
					<Show when={open()}>
						<div class="r2-panel" id="v04-panel">
							<div class="r2-addr">
								<span>{HOST}</span>
								<button type="button" onClick={copy} aria-label={`Copy ${HOST}`}>
									{copyWord(state())}
								</button>
							</div>
							<p>That address is all an agent needs. No account, no API key, nothing to install.</p>
							<dl>
								<dt>
									<a href="/llms.txt" target="_self">
										/llms.txt
									</a>
								</dt>
								<dd>the index it reads first</dd>
								<dt>
									<a href="/docs/" target="_self">
										/docs/*.md
									</a>
								</dt>
								<dd>every page, as Markdown</dd>
								<dt>
									<a href={props.data.links.index} target="_blank" rel="noopener">
										v1/index.json
									</a>
								</dt>
								<dd>every number, as JSON</dd>
							</dl>
						</div>
					</Show>
					<button type="button" class="r2-tab" aria-expanded={open() ? "true" : "false"} aria-controls="v04-panel" onClick={() => setOpen((v) => !v)}>
						<span class="r2-k">For agents</span>
						<span class="r2-v">{HOST}</span>
						<span class="r2-x" aria-hidden="true">
							{open() ? "×" : "+"}
						</span>
					</button>
				</aside>
			}
		/>
	);
}

// ---------------------------------------------------------------- 3: the right column, tabbed

function V3(props: HomeVariantProps) {
	const hasRounds = !!props.data.rounds;
	const [tab, setTab] = createSignal<"runs" | "agents">(hasRounds ? "runs" : "agents");
	const [state, copy] = useCopy(HOST);
	const tabBtn = (key: "runs" | "agents", label: string) => (
		<button type="button" role="tab" id={`v02-tab-${key}`} aria-selected={tab() === key ? "true" : "false"} aria-controls={`v02-panel-${key}`} onClick={() => setTab(key)}>
			{label}
		</button>
	);
	return (
		<Page
			{...props}
			slug="v02"
			hero={
				<div class="hero">
					<div class="claim">
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
					</div>
					<section class="latest r3-col">
						<div class="r3-tabs" role="tablist" aria-label="Beside the headline">
							{hasRounds && tabBtn("runs", "Latest runs")}
							{tabBtn("agents", "For agents")}
						</div>
						<div class="r3-panels">
							{hasRounds && (
								<div role="tabpanel" id="v02-panel-runs" aria-labelledby="v02-tab-runs" hidden={tab() !== "runs"}>
									<Latest data={props.data} id="latest-v02" heading={false} />
								</div>
							)}
							<div role="tabpanel" id="v02-panel-agents" aria-labelledby="v02-tab-agents" hidden={tab() !== "agents"}>
								<ol>
									<li>
										<span class="r3-addr">
											<b>{HOST}</b>
											<button type="button" onClick={copy} aria-label={`Copy ${HOST}`}>
												{copyWord(state())}
											</button>
										</span>
										<span>the one thing to give your agent</span>
									</li>
									<li>
										<span class="r3-fg">No account, no key</span>
										<span>nothing to install, no MCP server</span>
									</li>
									<li>
										<span class="r3-fg">
											<a href="/llms.txt" target="_self">
												/llms.txt
											</a>
											{" · "}
											<a href="/docs/" target="_self">
												.md
											</a>
											{" · "}
											<a href={props.data.links.index} target="_blank" rel="noopener">
												JSON
											</a>
										</span>
										<span>it finds these on its own</span>
									</li>
								</ol>
							</div>
						</div>
					</section>
				</div>
			}
		/>
	);
}

// ---------------------------------------------------------------- 4: a question, answered from today's numbers

/** Rows whose question reads well, in the order they are offered. */
const ASK_KEYS = ["net-region-eu-west-1", "s3-get", "nvme-read", "hash-sha256", "net-rtt-cross-az", "s3-put-16mib"];

type Ask = { q: string; a: string; title: string };

/** Up to six questions with today's answer: a row's label on its Reference machine, and its P50. */
function asks(props: HomeVariantProps): Ask[] {
	const out: Ask[] = [];
	for (const key of ASK_KEYS) {
		const row = props.timetable.find((r) => r.key === key);
		if (!row || row.refIndex === null) continue;
		const cell = row.cells[row.refIndex] as TimetableCell | { absent: string } | undefined;
		const machine = props.data.machines[row.refIndex];
		if (!cell || !("p50" in cell) || cell.p50 === null || !machine) continue;
		const s = duration(cell.p50, row);
		out.push({ q: `${row.label}, on ${machine.instanceType}?`, a: `${said(s)} P50`, title: exactly(s) });
	}
	return out;
}

function V4(props: HomeVariantProps) {
	const list = asks(props);
	const [i, setI] = createSignal(0);
	const ask = () => list[i() % Math.max(list.length, 1)];
	return (
		<Page
			{...props}
			slug="v22"
			hero={
				<div class="hero">
					<div class="claim">
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
						<div class="r4-ask">
							<p class="r4-lead">
								Give your agent <b>{HOST}</b> and ask it anything this page measures. No account, no key, no install.
							</p>
							<Show when={list.length > 0}>
								<p class="r4-qa" aria-live="polite">
									<span class="r4-q">{ask()!.q}</span>
									<span class="r4-a" title={ask()!.title}>
										{ask()!.a}
									</span>
									<Show when={list.length > 1}>
										<button type="button" onClick={() => setI((n) => n + 1)}>
											another
										</button>
									</Show>
								</p>
							</Show>
						</div>
					</div>
					{props.data.rounds && <Latest data={props.data} id="latest-v22" />}
				</div>
			}
		/>
	);
}

// ---------------------------------------------------------------- 5: a footnote

function V5(props: HomeVariantProps) {
	const [state, copy] = useCopy(HOST);
	return (
		<Page
			{...props}
			slug="v15"
			hero={
				<div class="hero">
					<div class="claim">
						<Headline />
						<p class="sub">
							Open-source benchmarks, run on real cloud machines every day, for you and your agent.
							<sup aria-hidden="true">1</sup>
						</p>
						<Credit />
						<p class="r5-fn" id="v15-fn">
							<sup>1</sup>
							<span>
								Give it{" "}
								<button type="button" onClick={copy} title={`Copy ${HOST}`}>
									{HOST}
								</button>
								<span class="r5-said" aria-live="polite">
									{state() === "idle" ? "" : copyWord(state())}
								</span>
								. No account, no key, nothing to install: it reads{" "}
								<a href="/llms.txt" target="_self">
									/llms.txt
								</a>
								, the docs and the{" "}
								<a href={props.data.links.index} target="_blank" rel="noopener">
									JSON API
								</a>{" "}
								on its own.
							</span>
						</p>
					</div>
					{props.data.rounds && <Latest data={props.data} id="latest-v15" />}
				</div>
			}
		/>
	);
}

// ---------------------------------------------------------------- 6: the page under an inspector

function V6(props: HomeVariantProps) {
	const [on, setOn] = createSignal(false);
	const zone = (tag: JSX.Element, body: JSX.Element) => (
		<div class="r6-zone">
			<span class="r6-tag">{tag}</span>
			{body}
		</div>
	);
	return (
		<div class="av-root av-v03" data-xray={on() ? "on" : "off"}>
			{zone(
				<>
					GET {HOST}/ <i>&lt;!-- For agents: /llms.txt --&gt;</i>
				</>,
				<Header links={props.data.links} />,
			)}
			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
						<p class="r6-line">
							<span>
								An agent needs only <b>{HOST}</b>.
							</span>
							<button type="button" aria-pressed={on() ? "true" : "false"} onClick={() => setOn((v) => !v)}>
								{on() ? "Hide what it reads" : "Show what it reads"}
							</button>
						</p>
					</div>
					{props.data.rounds &&
						zone(
							<>
								GET{" "}
								<a href="/llms.txt" target="_self">
									/llms.txt
								</a>{" "}
								<i>docs, as Markdown</i>
							</>,
							<Latest data={props.data} id="latest-v03" />,
						)}
				</div>
				{zone(
					<>
						GET{" "}
						<a href={props.data.links.index} target="_blank" rel="noopener">
							api.{HOST}/v1/index.json
						</a>{" "}
						<i>this table, as JSON</i>
					</>,
					<Table {...props} />,
				)}
				<Closing />
			</main>
			<Footer links={props.data.links} />
		</div>
	);
}

function V25(props: HomeVariantProps) {
	return (
		<Page
			{...props}
			slug="v25"
			hero={
				<div class="hero">
					<div class="claim">
						<p class="r25-line">
							Give your agent <b>{HOST}</b> — no install, no API key, no signup.
						</p>
						<Headline />
						<p class="sub">{SUB}</p>
						<Credit />
					</div>
					{props.data.rounds && <Latest data={props.data} id="latest-v25" />}
				</div>
			}
		/>
	);
}

// ---------------------------------------------------------------- the variants

export const VARIANTS: readonly HomeVariant[] = [
	{
		slug: "v25",
		concept: "",
		render: (props) => <V25 {...props} />,
	},
	{
		slug: "v23",
		concept: "",
		render: (props) => <V1 {...props} />,
	},
	{
		slug: "v04",
		concept: "",
		render: (props) => <V2 {...props} />,
	},
	{
		slug: "v02",
		concept: "",
		render: (props) => <V3 {...props} />,
	},
	{
		slug: "v22",
		concept: "",
		render: (props) => <V4 {...props} />,
	},
	{
		slug: "v15",
		concept: "",
		render: (props) => <V5 {...props} />,
	},
	{
		slug: "v03",
		concept: "",
		render: (props) => <V6 {...props} />,
	},
];
