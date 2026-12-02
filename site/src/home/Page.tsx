// The home page: LedgerMath's Live "Speed of Light" Timetable in design v9
// (Geist Pixel Circle in dark mode, Square in light mode, stark black-and-white
// with muted grey and crisp hairline rules). Every figure comes from ../data
// (compiled from the live API tree at build time) or, inside an opened row's
// inspector drawer, directly from https://api.ledgermath.com/v1/series/<id>.json.
import { createSignal } from "solid-js";
import {
	formatCount,
	formatMoment,
	type PageData,
	type TimetableCell,
	type TimetableRow,
} from "../data";
import { Footer, Header } from "../chrome";
import { NAPKIN_MATH } from "../pages.text";
import { HeadlineArt } from "./art";
import { Napkin } from "./napkin";
import { ScaleRuler } from "./ScaleRuler";
import { type FilterId, type SliceId, Timetable } from "./Timetable";

// ---------------------------------------------------------------- the latest rounds

/** How many rounds "Latest runs" lists, newest first. */
const ROUNDS_SHOWN = 3;

/** "19 Nov 2026": the long date with its month cut to three letters. */
const shortDate = (longDate: string) => longDate.replace(/^(\d+ [A-Za-z]{3})[a-z]*/, "$1");

function Latest(props: { data: PageData }) {
	return (
		<section class="latest" aria-labelledby="latest">
			<h2 id="latest">Latest runs</h2>
			<ol>
				{(props.data.rounds ?? []).slice(0, ROUNDS_SHOWN).map((round) => {
					const at = formatMoment(round.startedAt);
					return (
						<li>
							<time datetime={at.iso} title={at.full}>
								{shortDate(at.longDate)}, {at.minute} UTC
							</time>
							<span>
								{formatCount(round.boots).full} machines · {formatCount(round.runs).full} Runs ·{" "}
								{formatCount(round.failedRuns).full} failed
							</span>
						</li>
					);
				})}
			</ol>
		</section>
	);
}

// ---------------------------------------------------------------- the page

export default function HomePage(props: { data: PageData }) {
	const [slice, setSlice] = createSignal<SliceId>("reference");
	const [showCost, setShowCost] = createSignal(false);
	const [filter, setFilter] = createSignal<FilterId>("all");
	const [openRowId, setOpenRowId] = createSignal<string | null>(null);

	const resolveCell = (row: TimetableRow): TimetableCell | null => {
		const current = slice();
		if (current === "reference") {
			return row.referenceHost ? (row.byHost[row.referenceHost] ?? null) : null;
		}
		return row.byHost[current] ?? null;
	};

	const handleSliceChange = (next: SliceId) => {
		setSlice(next);
		// If the currently open row has no Series on the newly pinned host, close it cleanly.
		const open = openRowId();
		if (open) {
			const row = props.data.timetable.rows.find((r) => r.id === open);
			if (!row) {
				setOpenRowId(null);
			} else if (next !== "reference" && !row.byHost[next]) {
				setOpenRowId(null);
			}
		}
	};

	const handleToggleRow = (rowId: string) => {
		setOpenRowId((prev) => (prev === rowId ? null : rowId));
	};

	const handleSelectFromRuler = (rowId: string) => {
		const row = props.data.timetable.rows.find((r) => r.id === rowId);
		if (row && filter() !== "all" && filter() !== row.subsystem) {
			setFilter("all");
		}
		setOpenRowId(rowId);
		if (typeof document !== "undefined") {
			requestAnimationFrame(() => {
				const el = document.getElementById(`row-${rowId}`);
				if (!el) return;
				const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
				el.focus({ preventScroll: true });
			});
		}
	};

	const sliceLabel = () => (slice() === "reference" ? "Reference Stack" : slice());

	return (
		<>
			<Header links={props.data.links} />

			<main class="wrap">
				<div class="hero">
					<div class="claim">
						<h1>
							<span class="line">Continuous Napkin</span>
							<span class="line">
								Math
								<HeadlineArt />
							</span>
						</h1>
						<p class="sub">Open-source benchmarks, run on real cloud machines every day.</p>
						<p class="credit">
							Inspired by Simon Eskildsen's <a href={NAPKIN_MATH}>Napkin Math</a>.
						</p>
					</div>

					{props.data.rounds && <Latest data={props.data} />}
				</div>

				<ScaleRuler
					rows={props.data.timetable.rows}
					resolveCell={resolveCell}
					selectedRowId={openRowId()}
					sliceLabel={sliceLabel()}
					onSelectRow={handleSelectFromRuler}
				/>

				<Timetable
					timetable={props.data.timetable}
					machines={props.data.machines}
					region={props.data.region}
					slice={slice()}
					onSliceChange={handleSliceChange}
					showCost={showCost()}
					onShowCostChange={setShowCost}
					filter={filter()}
					onFilterChange={setFilter}
					openRowId={openRowId()}
					onToggleRow={handleToggleRow}
					onCloseInspector={() => setOpenRowId(null)}
					resolveCell={resolveCell}
				/>

				{/* Behind the flag `napkin` (../pages.text.ts): in the HTML, and shown when the address has ?napkin. */}
				<div class="closing">
					<Napkin />
					<p>
						<span>LedgerMath began as a port of</span>{" "}
						<span>
							Simon Eskildsen's <a href={NAPKIN_MATH}>Napkin Math</a>.
						</span>
					</p>
				</div>
			</main>

			<Footer links={props.data.links} />
		</>
	);
}
