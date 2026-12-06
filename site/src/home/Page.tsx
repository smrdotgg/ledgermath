// The home page: design v9, "Semere's whiteboard" (issue #64), in the style of smr.gg (Geist
// Pixel, black and white with one grey: round dots in the dark scheme, squares in the light one):
// a header, the headline with the latest rounds beside it, the timetable (./Timetable.tsx: one
// operation per row, from a mutex to another continent), a footer.
// Every figure comes from ../data, from the tree the site is built from (pageData: what the page
// renders, the same in the build and in the browser); the only arithmetic is a change of unit,
// done by its helpers, and P99 ÷ P50 beside the two percentiles it is made of. The art beside the
// headline: ./art.tsx. The header and footer are shared with the other pages: ../chrome.tsx.
// Under the headline the page credits Napkin Math, the project LedgerMath began from, with the
// site's one link to another site (../pages.text.ts). A closing note under the table says the
// same with a napkin drawn beside it (./napkin.tsx); it is behind a flag, so the page shows it
// only when its address has ?napkin.
//
// What the tree may lack, the page leaves out rather than fill: without recent_rounds there is
// no "Latest runs"; a cell whose Series is missing shows a dash, with why in its title.
import { createSignal, onSettled, Show } from "solid-js";
import { formatMoment, type PageData, type TimetableRow } from "../data";
import { Footer, Header } from "../chrome";
import { NAPKIN_MATH } from "../pages.text";
import { HeadlineArt } from "./art";
import { ago, roundCounts } from "./format";
import { Napkin } from "./napkin";
import { Timetable } from "./Timetable";
import PreviewShell from "./variants/PreviewShell";

// ---------------------------------------------------------------- the latest rounds

/** How many rounds "Latest runs" lists, newest first. */
const ROUNDS_SHOWN = 3;

/** How often the rounds' ages are said again, in milliseconds. */
const TICK = 30_000;

// Each round says when it began as a person would ("4 hours ago"). The page is built once and
// read for a day, so the built page says no age: its <time> is empty, the exact moment in its
// datetime, title and accessible name (aria-label, for a reader that cannot hover, and for one
// without JavaScript), and the stylesheet keeps the line's height (.latest time); the age is said
// once the application has the page, and again every TICK.
function Latest(props: { data: PageData }) {
	const [now, setNow] = createSignal<number | null>(null);
	onSettled(() => {
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK);
		return () => clearInterval(timer);
	});
	return (
		<section class="latest" aria-labelledby="latest">
			<h2 id="latest">Latest runs</h2>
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

// ---------------------------------------------------------------- the page

/** DRAWERS: the address of the site's drawers pack, or null when the build made none (scripts/build.ts). */
export default function HomePage(props: { data: PageData; timetable: readonly TimetableRow[]; drawers?: string | null }) {
	const data = props.data;
	const { links } = data;
	const [mounted, setMounted] = createSignal(false);
	onSettled(() => {
		setMounted(true);
	});

	const baseline = () => (
		<>
			<Header links={links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<h1>
							<span class="line">
								Daily
								<HeadlineArt />
							</span>
							<span class="line">Cloud Benchmarks</span>
						</h1>
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<p class="credit">
							Inspired by Simon Eskildsen's{" "}
							<a href={NAPKIN_MATH} target="_blank" rel="noopener">
								Napkin Math
							</a>
							.
						</p>
					</div>

					{data.rounds && <Latest data={data} />}
				</div>

				<Timetable data={data} timetable={props.timetable} drawers={props.drawers ?? null} />

				{/* Behind the flag `napkin` (../pages.text.ts): in the HTML, and shown when the address has ?napkin. */}
				<div class="closing">
					<Napkin />
					{/* Two lines, each a span: the stylesheet keeps each whole, so the sentence is as wide as its text. */}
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
			</main>

			<Footer links={links} />
		</>
	);

	const staticShell = () => (
		<>
			<div class="pv-bar" aria-hidden="true" />
			<div class="pv-wrap">{baseline()}</div>
		</>
	);

	return (
		<Show when={mounted()} fallback={staticShell()}>
			<PreviewShell data={data} timetable={props.timetable} drawers={props.drawers ?? null} baseline={baseline} />
		</Show>
	);
}
