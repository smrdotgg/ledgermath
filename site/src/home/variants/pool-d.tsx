// Six landing-page variants that tell a person they can hand ledgermath.com to an agent: no
// account, no key, nothing to install. Each keeps the page as it is (header, headline, latest
// runs, timetable, footer) and adds one way of saying that. Each variant's tree is wrapped in
// .av-root.av-pool_d-N; its styles are in ./batch-pool_d.css, every selector under that class.
import type { JSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import { formatMoment, type PageData, type TimetableRow } from "../../data";
import { Footer, Header } from "../../chrome";
import { API_ORIGIN, HOME, NAPKIN_MATH, SITE_ORIGIN } from "../../pages.text";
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

// ---------------------------------------------------------------- shared parts

/** The address a person gives an agent: the site's origin without its scheme. */
const ADDRESS = SITE_ORIGIN.replace(/^https?:\/\//, "");
/** The API's table of contents, without its scheme, for display. */
const API_SHOWN = `${API_ORIGIN.replace(/^https?:\/\//, "")}v1/index.json`;

const ROUNDS_SHOWN = 3;
const TICK = 30_000;

/** "Latest runs", as the home page has it; ID keeps its heading's id apart from another variant's. */
function Latest(props: { data: PageData; id: string; children?: JSX.Element }) {
	const [now, setNow] = createSignal<number | null>(null);
	onSettled(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK);
		return () => clearInterval(timer);
	});
	return (
		<section class="latest" aria-labelledby={props.id}>
			<h2 id={props.id}>Latest runs</h2>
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
		</section>
	);
}

/** Copies TEXT; says so for a moment, or shows the text selected when the clipboard refuses. */
function useCopy(text: string) {
	const [state, setState] = createSignal<"idle" | "copied" | "failed">("idle");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settle = (s: "copied" | "failed") => {
		setState(s);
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

const SUB = "Open-source benchmarks, run on real cloud machines every day.";

/** The page under the hero, as the home page has it: the timetable and the closing note. */
function Rest(props: HomeVariantProps) {
	return (
		<>
			<Timetable data={props.data} timetable={props.timetable} drawers={props.drawers ?? null} />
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
		</>
	);
}

/** The whole page: header, MAIN's content, the rest, footer, in the variant's wrapper. */
function Shell(props: HomeVariantProps & { slug: string; children: JSX.Element; after?: JSX.Element }) {
	return (
		<div class={`av-root av-${props.slug}`}>
			<Header links={props.data.links} />
			<main class="wrap">
				{props.children}
				{props.after}
				<Rest {...props} />
			</main>
			<Footer links={props.data.links} />
		</div>
	);
}

// ---------------------------------------------------------------- 1: the address in the sentence

function V1(props: HomeVariantProps) {
	const [state, copy] = useCopy(ADDRESS);
	return (
		<Shell {...props} slug="v09">
			<div class="hero">
				<div class="claim">
					<Headline />
					<p class="sub">{SUB}</p>
					<p class="sub av-hand">
						Give your agent{" "}
						<span class="av-w">
							<button type="button" class="av-addr" onClick={copy} title={`Copy ${ADDRESS}`}>
								{ADDRESS}
							</button>
							<span class="av-said" aria-live="polite">
								{state() === "copied" ? "copied" : ""}
							</span>
						</span>
						; it reads the rest.
					</p>
					<p class="av-fine">No account, no key, nothing to install.</p>
					<Credit />
				</div>
				{props.data.rounds && <Latest data={props.data} id="latest-v09" />}
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- 2: a stub above the latest runs

function V2(props: HomeVariantProps) {
	const [state, copy] = useCopy(ADDRESS);
	return (
		<Shell {...props} slug="v16">
			<div class="hero">
				<div class="claim">
					<Headline />
					<p class="sub">{SUB}</p>
					<Credit />
				</div>
				<div class="av-col">
					<section class="av-stub" aria-labelledby="av-stub-v16">
						<h2 id="av-stub-v16">For your agent</h2>
						<div class="av-box">
							<span class="av-big">{ADDRESS}</span>
							<button type="button" onClick={copy} aria-label={`Copy ${ADDRESS}`}>
								{state() === "copied" ? "Copied" : state() === "failed" ? "Select it" : "Copy"}
							</button>
						</div>
						<p>
							Nothing to install, no key. From the address it finds{" "}
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>{" "}
							and the{" "}
							<a href={props.data.links.index} target="_blank" rel="noopener">
								API
							</a>{" "}
							on its own.
						</p>
					</section>
					{props.data.rounds && <Latest data={props.data} id="latest-v16" />}
				</div>
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- 3: the route an agent takes

function V3(props: HomeVariantProps) {
	const steps: { label: string; href: string; ext?: boolean; note: string }[] = [
		{ label: ADDRESS, href: "/", note: "what you give it" },
		{ label: "/llms.txt", href: "/llms.txt", note: "the index it reads" },
		{ label: "/docs/*.md", href: "/docs/", note: "every page as Markdown" },
		{ label: "/v1/index.json", href: props.data.links.index, ext: true, note: "the numbers as JSON" },
	];
	return (
		<Shell
			{...props}
			slug="v12"
			after={
				<section class="av-route" aria-labelledby="av-route-v12">
					<h2 id="av-route-v12">
						One address for an agent <span>No account, key or install</span>
					</h2>
					<ol>
						{steps.map((s) => (
							<li>
								{s.ext ? (
									<a href={s.href} target="_blank" rel="noopener">
										{s.label}
									</a>
								) : s.href === "/" ? (
									<span class="av-here">{s.label}</span>
								) : (
									<a href={s.href} target="_self">
										{s.label}
									</a>
								)}
								<small>{s.note}</small>
							</li>
						))}
					</ol>
				</section>
			}
		>
			<div class="hero">
				<div class="claim">
					<Headline />
					<p class="sub">{SUB}</p>
					<Credit />
				</div>
				{props.data.rounds && <Latest data={props.data} id="latest-v12" />}
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- 4: read as a person or an agent

/** The first lines of /llms.txt, made as the build makes them (scripts/docs.ts, llmsTxt). */
const LLMS_HEAD = `# LedgerMath\n\n> ${HOME.description}\n\nThe numbers are a data API of static JSON files, starting at ${API_ORIGIN}v1/index.json.`;

function V4(props: HomeVariantProps) {
	const [mode, setMode] = createSignal<"person" | "agent">("person");
	return (
		<Shell {...props} slug="v24">
			<div class="hero">
				<div class="claim">
					<Headline />
					<div class="av-seg" role="group" aria-label="Read this site as">
						<span>Read as</span>
						<div class="seg">
							<button type="button" aria-pressed={mode() === "person" ? "true" : "false"} onClick={() => setMode("person")}>
								Person
							</button>
							<button type="button" aria-pressed={mode() === "agent" ? "true" : "false"} onClick={() => setMode("agent")}>
								Agent
							</button>
						</div>
					</div>
					<Show
						when={mode() === "agent"}
						fallback={
							<>
								<p class="sub">{SUB}</p>
								<Credit />
							</>
						}
					>
						<div class="av-peek">
							<p class="av-cap">
								Give an agent <b>{ADDRESS}</b>. It starts at{" "}
								<a href="/llms.txt" target="_self">
									/llms.txt
								</a>
								:
							</p>
							<pre>{LLMS_HEAD}</pre>
							<p class="av-cap">No account, no key, nothing to install.</p>
						</div>
					</Show>
				</div>
				{props.data.rounds && <Latest data={props.data} id="latest-v24" />}
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- 5: a transcript

function V5(props: HomeVariantProps) {
	const said = `use ${ADDRESS}`;
	const [state, copy] = useCopy(said);
	return (
		<Shell {...props} slug="v18">
			<div class="hero">
				<div class="claim">
					<Headline />
					<p class="sub">{SUB}</p>
					<Credit />
					<figure class="av-log">
						<ol>
							<li class="av-you">
								<span class="av-who">you</span>
								<button type="button" onClick={copy} title={`Copy “${said}”`}>
									{said}
								</button>
								<span class="av-st" aria-live="polite">
									{state() === "copied" ? "copied" : "copy"}
								</span>
							</li>
							<li>
								<span class="av-who">agent</span>
								<a href="/llms.txt" target="_self">
									GET /llms.txt
								</a>
								<span class="av-st">markdown</span>
							</li>
							<li>
								<span class="av-who">agent</span>
								<a href={props.data.links.index} target="_blank" rel="noopener">
									GET /v1/index.json
								</a>
								<span class="av-st">json</span>
							</li>
						</ol>
						<figcaption>No account, no key, no install: the address is enough.</figcaption>
					</figure>
				</div>
				{props.data.rounds && <Latest data={props.data} id="latest-v18" />}
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- 6: a spec sheet

function V6(props: HomeVariantProps) {
	const [state, copy] = useCopy(ADDRESS);
	return (
		<Shell {...props} slug="v19">
			<div class="hero">
				<div class="claim">
					<Headline />
					<p class="sub">{SUB}</p>
					<dl class="av-spec">
						<dt>Agents</dt>
						<dd>
							<button type="button" onClick={copy} title={`Copy ${ADDRESS}`}>
								{ADDRESS}
							</button>
							<span aria-live="polite">{state() === "copied" ? " copied" : ""}</span>
						</dd>
						<dt>Install</dt>
						<dd>nothing, no key, no account</dd>
						<dt>Docs</dt>
						<dd>
							<a href="/llms.txt" target="_self">
								/llms.txt
							</a>
							, every page as .md
						</dd>
						<dt>Data</dt>
						<dd>
							<a href={props.data.links.index} target="_blank" rel="noopener">
								{API_SHOWN}
							</a>
						</dd>
					</dl>
					<Credit />
				</div>
				{props.data.rounds && <Latest data={props.data} id="latest-v19" />}
			</div>
		</Shell>
	);
}

// ---------------------------------------------------------------- the variants

export const VARIANTS: readonly HomeVariant[] = [
	{
		slug: "v09",
		concept: "",
		render: (props) => <V1 {...props} />,
	},
	{
		slug: "v16",
		concept: "",
		render: (props) => <V2 {...props} />,
	},
	{
		slug: "v12",
		concept: "",
		render: (props) => <V3 {...props} />,
	},
	{
		slug: "v24",
		concept: "",
		render: (props) => <V4 {...props} />,
	},
	{
		slug: "v18",
		concept: "",
		render: (props) => <V5 {...props} />,
	},
	{
		slug: "v19",
		concept: "",
		render: (props) => <V6 {...props} />,
	},
];
