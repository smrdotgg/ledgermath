// A panel in the corner of every page, in the dark scheme only (site.css), for choosing the dark
// scheme's text colours by eye: plain white or a softer grey, the grey itself, and whether the hero
// headline (and its dot art) follows it or has a grey of its own. The choice is kept in the
// browser (localStorage) and put on the page as a stylesheet of its own (./tune.ts).
//
// Rendered only once the application has taken the page over, so the build's HTML, and what
// `bun run check` reads of it, holds none of it. src/entry-client.tsx puts a kept choice on the
// page before that, so a page load does not first show the defaults.
import { createSignal, onSettled, Show } from "solid-js";
import { apply, contrastOnBlack, DEFAULTS, forget, hex, load, MAX, MIN, save, type Tuning } from "./tune";

const ratio = (v: number) => `${contrastOnBlack(v).toFixed(1)}:1`;

export default function DarkColorTuner() {
	const [mounted, setMounted] = createSignal(false);
	// The setting as a plain object, read and written at once; the signal is what the panel shows.
	let state: Tuning = { ...DEFAULTS };
	const [view, setView] = createSignal<Tuning>(state);

	const set = (change: Partial<Tuning>, keep = true) => {
		state = { ...state, ...change };
		setView(state);
		apply(state);
		if (keep) save(state);
	};

	onSettled(() => {
		state = load() ?? { ...DEFAULTS };
		setView(state);
		apply(state);
		setMounted(true);
	});

	const reset = () => {
		state = { ...DEFAULTS };
		setView(state);
		forget();
		apply(null);
	};

	const shownFg = () => (view().soft ? view().fg : MAX);
	const shownHero = () => (!view().soft ? MAX : view().heroOwn ? view().hero : view().fg);
	const pressed = (on: boolean) => (on ? "true" : "false");

	return (
		<Show when={mounted()}>
			<Show
				when={view().open}
				fallback={
					<button type="button" class="fg-tuner fg-tuner-chip" aria-expanded="false" aria-label="Open the dark text colour tuner" onClick={() => set({ open: true })}>
						<span class="fg-tuner-swatch" style={{ background: hex(shownFg()) }} />
						{hex(shownFg())}
					</button>
				}
			>
				<section class="fg-tuner" aria-label="Dark text colour">
					<div class="fg-tuner-head">
						<span>Dark text</span>
						<button type="button" class="rc-btn" aria-expanded="true" aria-label="Fold the tuner away" onClick={() => set({ open: false })}>
							–
						</button>
					</div>

					<div class="seg" role="group" aria-label="Text">
						<button type="button" aria-pressed={pressed(view().soft)} onClick={() => set({ soft: true })}>
							Soft
						</button>
						<button type="button" aria-pressed={pressed(!view().soft)} onClick={() => set({ soft: false })}>
							White #fff
						</button>
					</div>

					<label class="rc-speed fg-tuner-row">
						<span>Text</span>
						<input
							type="range"
							min={MIN}
							max={MAX}
							step={1}
							value={view().fg}
							aria-valuetext={`${hex(view().fg)}, ${ratio(view().fg)} on black`}
							onInput={(e) => set({ fg: e.currentTarget.valueAsNumber, soft: true })}
						/>
						<output>{hex(shownFg())}</output>
						<output>{ratio(shownFg())}</output>
					</label>

					<div class="fg-tuner-row">
						<span class="fg-tuner-label">Hero</span>
						<div class="seg" role="group" aria-label="Hero headline">
							<button type="button" aria-pressed={pressed(view().heroOwn)} onClick={() => set({ heroOwn: true })}>
								Own
							</button>
							<button type="button" aria-pressed={pressed(!view().heroOwn)} onClick={() => set({ heroOwn: false })}>
								Match text
							</button>
						</div>
					</div>

					<Show when={view().heroOwn}>
						<label class="rc-speed fg-tuner-row">
							<span>Hero</span>
							<input
								type="range"
								min={MIN}
								max={MAX}
								step={1}
								value={view().hero}
								aria-valuetext={`${hex(view().hero)}, ${ratio(view().hero)} on black`}
								onInput={(e) => set({ hero: e.currentTarget.valueAsNumber, soft: true })}
							/>
							<output>{hex(shownHero())}</output>
							<output>{ratio(shownHero())}</output>
						</label>
					</Show>

					<button type="button" class="rc-btn fg-tuner-reset" onClick={reset}>
						Reset
					</button>
				</section>
			</Show>
		</Show>
	);
}
