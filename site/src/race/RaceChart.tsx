// A race chart: one ball per lane, each crossing a shared track from wall A to wall B and back at a
// constant speed, so that a lane twice as fast makes twice the crossings in the same time. After
// Ben Dicken's latency balls; LedgerMath's twist is the tail: a latency race runs at its P50 or its
// P99, or in "Live tail", where each crossing is a fresh draw from the Series' pooled histogram and
// a draw of twice the P50 or more rings its ball, so a steady lane ticks while a long-tailed one
// stutters. The physics, scales and draws are ./math.ts; the lanes and words ./lanes.ts.
//
// Motion hygiene: the balls move by direct SVG transform updates in requestAnimationFrame (no Solid
// signal changes 60 times a second). Every race starts paused on its freeze-frame (math.ts's
// staticPosition), with motion allowed or not, which is also what the built page shows with
// JavaScript off; it moves only once the reader presses Play, in the Playback switch beside the
// Figure and Slow motion switches. While it plays, its frames stop when it scrolls off screen and
// start again when it comes back; paused, scrolling starts nothing. The crossing counters are the
// browser's alone: the built page has none.
//
// The speed slider scales the race's clock (each frame moves it on by its time times the speed), so
// a drag speeds the balls up or slows them down where they are: no ball, draw or counter starts
// afresh. The caption says the pace that results, and a lane streaks while it is too fast to follow
// at that pace. Slow-mo and 1× real time each bring the slider back to 1×.
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { Bar } from "../home/histogram";
import { advance, BALL_R, ballX, blurs, type Draw, isTail, raceLayout, runner, type Runner, sampler, snapSpeedPos, SPEED_POS, speedAt, speedSaid, staticPosition, stepSpeedPos } from "./math";
import { figureOf, liveNote, type Race, RACE_CREDIT, raceCaption, type RaceLane, raceTiming, REAL_TIME, SLOW_MO, SPEED } from "./lanes";

/** Where a latency race's live tail comes from: each lane's pooled histogram once held, how to ask for them, and whether they are on their way. */
export type RaceTail = { bins: (key: string) => readonly Bar[] | null | undefined; ask: () => void; waiting: () => boolean };

type Mode = "main" | "alt" | "live";

/** The width of the element given to REF, as it changes; INITIAL until it is measured (the built page's). */
function boxWidth(initial = 720) {
	const [w, setW] = createSignal(initial);
	let ro: ResizeObserver | undefined;
	onCleanup(() => ro?.disconnect());
	const ref = (el: HTMLElement) => {
		if (typeof ResizeObserver === "undefined") return;
		ro = new ResizeObserver((es) => {
			const x = Math.floor(es[0]!.contentRect.width);
			if (x > 0) setW(x);
		});
		ro.observe(el);
	};
	return [ref, w] as const;
}

/** Enter or Space on a focused lane: as a click. */
const keys = (go: () => void) => (e: KeyboardEvent) => {
	if (e.key === "Enter" || e.key === " ") {
		e.preventDefault();
		go();
	}
};

type Parts = { ball: SVGGElement; n: SVGTextElement; a: SVGLineElement; b: SVGLineElement };

export function RaceChart(props: {
	race: () => Race | null;
	/** The panel's heading. */
	title?: string;
	/** The name of the lanes' main figure ("P50", or /regions' percentile) and of their second (ALT). */
	which?: () => string;
	alt?: string;
	/** Whether to offer the lanes' second figure (P50 / P99). */
	percentiles?: boolean;
	tail?: RaceTail;
	/** Whether the live tail is not for the race shown (a throughput race on /regions): its switch keeps its place, unseen. */
	tailHidden?: () => boolean;
	/** Keep every control in its place whatever the race offers, so that nothing below moves (/regions). */
	steady?: boolean;
	/** Each lane opens something (/regions: its pair's drawer); ON says which is open. */
	open?: (lane: RaceLane) => void;
	isOpen?: (lane: RaceLane) => boolean;
	/** Drawn in an operation page's panel (the default), or bare inside a view of its own. */
	panel?: boolean;
	plotClass?: string;
	/** Shown in the plot's place when fewer than two lanes have a figure. */
	fallback?: JSX.Element;
	/** The chart's name for assistive technology. */
	label?: string;
}) {
	const uid = createUniqueId();
	const [ref, width] = boxWidth();
	const [mode, setMode] = createSignal<Mode>("main");
	const [real, setReal] = createSignal(false);
	const [playing, setPlaying] = createSignal(false);
	/** The speed slider's position (math.ts's speedAt: 0 is 1×, the race's own pace). */
	const [pos, setPos] = createSignal(0);
	const speed = () => speedAt(pos());
	const race = createMemo(() => {
		const r = props.race();
		return r && r.lanes.length >= 2 ? r : null;
	});
	const lanes = () => race()?.lanes ?? [];
	const latency = () => race()?.kind === "latency";
	const altOk = () => !!props.percentiles && latency() && lanes().length > 0 && lanes().every((l) => l.alt);
	const tailOk = () => !!props.tail && latency() && !props.tailHidden?.();
	/** The mode in force: the one chosen, where the race shown allows it. */
	const shown = (): Mode => (mode() === "alt" && altOk() ? "alt" : mode() === "live" && tailOk() ? "live" : "main");
	const which = () => props.which?.() ?? "P50";
	const timing = createMemo(() => {
		const r = race();
		return r ? raceTiming(r, shown() === "alt" ? "alt" : "main", real()) : null;
	});
	const layout = createMemo(() => raceLayout(width(), lanes().length));
	const periods = () => timing()?.periods ?? [];
	const fastest = () => Math.min(...periods());
	/** Where each ball stands on the freeze-frame: the instant the fastest first reaches wall B. */
	const still = (i: number) => staticPosition(periods()[i] ?? 0, fastest());
	const caption = () => {
		const r = race();
		const t = timing();
		if (!r || !t) return "";
		return raceCaption(r.kind, { which: shown() === "alt" ? (props.alt ?? "P99") : which(), s: t.s, chunk: t.chunk, live: shown() === "live", speed: speed() });
	};
	const bins = (l: RaceLane) => (shown() === "live" ? (props.tail?.bins(l.key) ?? null) : null);
	const note = () => (shown() === "live" ? liveNote(lanes().filter((l) => bins(l)?.length).length, lanes().length, !!props.tail?.waiting(), which()) : "");
	const offer = () => !!timing()?.offer;

	// ------------------------------------------------------------ the engine: browser only, outside Solid's graph

	/** The race's clock, in seconds of motion; the last frame's time; the frame asked for. */
	let clock = 0;
	let last = 0;
	let raf = 0;
	let visible = true;
	/** Whether the reader has seen the race move: the counters are shown from then on. */
	let started = false;
	let runners: Runner[] = [];
	let draws: Draw[] = [];
	let constant: boolean[] = [];
	let flashed: number[][] = [];
	const parts = new Map<string, Parts>();
	let root: HTMLElement | undefined;

	const flash = (el: SVGLineElement, i: number, w: 0 | 1) => {
		const now = performance.now();
		if (now - (flashed[i]?.[w] ?? 0) < 110 || typeof el.animate !== "function") return;
		(flashed[i] ??= [0, 0])[w] = now;
		el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "linear" });
	};
	const draw = () => {
		const ls = lanes();
		const boxes = layout().lanes;
		ls.forEach((l, i) => {
			const r = runners[i];
			const p = parts.get(l.key);
			const box = boxes[i];
			if (!r || !p || !box) return;
			const { pos, hit } = advance(r, clock, draws[i]!, constant[i]);
			p.ball.setAttribute("transform", `translate(${ballX(box.track, pos).toFixed(2)} ${box.track.y})`);
			p.ball.classList.toggle("tail", shown() === "live" && r.tail);
			if (started) {
				const said = `×${r.n}`;
				if (p.n.textContent !== said) p.n.textContent = said;
				if (hit !== null && playing()) flash(hit ? p.b : p.a, i, hit);
			}
		});
	};
	/** Lane L's (the Ith) crossings: a fresh draw each from its histogram B where it has one, else each its constant period. */
	const drawOf = (l: RaceLane, i: number, b: readonly Bar[] | null | undefined): { draw: Draw; constant: boolean } => {
		const period = periods()[i] ?? 1;
		const s = timing()?.s ?? 1;
		const pick = b?.length ? sampler(b) : null;
		if (!pick) return { draw: () => ({ dur: period, tail: false }), constant: true };
		return {
			draw: () => {
				const ns = pick(Math.random());
				return { dur: ns * 1e-9 * s, tail: isTail(ns, l.median) };
			},
			constant: false,
		};
	};
	/** Every ball from scratch for the race shown: at the freeze-frame, or (AT_A, a reset, a live tail) at wall A. */
	const reinit = (atA: boolean) => {
		const ls = lanes();
		const live = shown() === "live";
		const made = ls.map((l, i) => drawOf(l, i, untrack(() => bins(l))));
		draws = made.map((m) => m.draw);
		constant = made.map((m) => m.constant);
		runners = draws.map((d) => runner(0, d));
		flashed = [];
		clock = atA || live ? 0 : Number.isFinite(fastest()) ? fastest() : 0;
		draw();
	};
	const frame = (now: number) => {
		raf = 0;
		if (!playing() || !visible) return running(false);
		const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
		last = now;
		clock += dt * speed();
		draw();
		raf = requestAnimationFrame(frame);
	};
	/** Says on the chart whether its frames are running (data-running), for the browser checks: off screen, they are not. */
	const running = (on: boolean) => root?.setAttribute("data-running", on ? "true" : "false");
	const kick = () => {
		if (raf || !playing() || !visible || typeof requestAnimationFrame === "undefined") return;
		last = 0;
		raf = requestAnimationFrame(frame);
		running(true);
	};
	const stop = () => {
		if (raf) cancelAnimationFrame(raf);
		raf = 0;
		running(false);
	};
	onCleanup(stop);

	/** What a fresh start depends on: the lanes, their crossings and the mode. A histogram that arrives later starts nothing afresh (below). */
	const signature = createMemo(() => `${shown()}|${periods().map((p) => p.toPrecision(6)).join(",")}|${lanes().map((l) => l.key).join(",")}`);
	createEffect(signature, () => reinit(false));
	/**
	 * Each lane's histogram, as it arrives (late, or one lane at a time): swapped in where the lane
	 * stands, so that its ball keeps its place and its count and draws its next crossing from it.
	 */
	const held = createMemo(() => lanes().map((l) => bins(l) ?? null));
	createEffect(held, (bs) => {
		const ls = untrack(lanes);
		if (bs.length !== ls.length || runners.length !== ls.length) return;
		ls.forEach((l, i) => {
			const m = drawOf(l, i, bs[i]);
			draws[i] = m.draw;
			constant[i] = m.constant;
		});
	});
	createEffect(layout, () => draw());
	createEffect(race, (r) => {
		if (!r) setPlaying(false);
	});
	createEffect(playing, (on) => {
		if (on) {
			started = true;
			draw();
			kick();
		} else stop();
	});

	onSettled(() => {
		if (root && typeof IntersectionObserver !== "undefined") {
			const io = new IntersectionObserver((es) => {
				visible = es.some((e) => e.isIntersecting);
				if (visible) kick();
				else stop();
			});
			io.observe(root);
			onCleanup(() => io.disconnect());
		}
	});
	const reset = () => {
		started = true;
		reinit(true);
	};
	/** The slider, once drawn: moved by hand where the page moves it (a dragged range input's value no longer follows its attribute). */
	let slider: HTMLInputElement | undefined;
	const toPos = (p: number) => {
		if (slider && slider.valueAsNumber !== p) slider.value = String(p);
		setPos(p);
	};
	/** Slow-mo or 1× real time: the switch, and the slider back to 1×, so that 1× real time is just that. */
	const base = (on: boolean) => {
		setReal(on);
		toPos(0);
	};
	/** The slider dragged to P: snapped to 1× near the centre and to a clean stop near one. */
	const slide = (e: InputEvent & { currentTarget: HTMLInputElement }) => {
		toPos(snapSpeedPos(e.currentTarget.valueAsNumber));
	};
	/** The arrow keys hop between the clean stops (0.1×, 0.2×, 0.5×, 1×, 2×, 5×, 10×); Home and End go to the ends, as a slider's do. */
	const hop = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
		const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
		if (!dir) return;
		e.preventDefault();
		toPos(stepSpeedPos(e.currentTarget.valueAsNumber, dir));
	};
	/** A double click on the slider, its name or its readout: back to 1×. */
	const home = () => toPos(0);
	const choose = (m: Mode) => {
		if (m === "live" && mode() !== "live") props.tail?.ask();
		setMode(m);
	};

	// ------------------------------------------------------------ the picture

	const initial = (i: number) => {
		const box = layout().lanes[i];
		return box ? `translate(${ballX(box.track, still(i)).toFixed(2)} ${box.track.y})` : undefined;
	};
	const summary = () => props.label ?? `Race: ${lanes().map((l) => `${l.label} ${figureOf(l, shown() === "alt" ? "alt" : "main").text}`).join("; ")}`;
	const hidden = (when: boolean): JSX.CSSProperties | undefined => (when ? { visibility: "hidden" } : undefined);

	const body = (
		<>
			<Show when={race() || props.steady}>
				<div class="rc-bar">
					<div class="rc-acts">
						<div class="seg" role="group" aria-label="Playback">
							<button type="button" disabled={!race()} aria-pressed={playing() ? "true" : "false"} onClick={() => setPlaying(true)}>
								Play
							</button>
							<button type="button" disabled={!race()} aria-pressed={!playing() ? "true" : "false"} onClick={() => setPlaying(false)}>
								Pause
							</button>
						</div>
						<button type="button" class="rc-btn" disabled={!race()} onClick={reset}>
							Reset
						</button>
					</div>
					<Show when={altOk() || props.tail}>
						<div class="seg" role="group" aria-label="Figure">
							<Show when={altOk()}>
								<button type="button" aria-pressed={shown() === "main" ? "true" : "false"} onClick={() => choose("main")}>
									{which()}
								</button>
								<button type="button" aria-pressed={shown() === "alt" ? "true" : "false"} onClick={() => choose("alt")}>
									{props.alt ?? "P99"}
								</button>
							</Show>
							<Show when={props.tail && (tailOk() || props.steady)}>
								<button
									type="button"
									class="rc-live"
									aria-pressed={shown() === "live" ? "true" : "false"}
									style={hidden(!tailOk())}
									onClick={() => choose(shown() === "live" && !altOk() ? "main" : "live")}
								>
									Live tail
								</button>
							</Show>
						</div>
					</Show>
					<Show when={offer() || props.steady}>
						<div class="seg" role="group" aria-label="Slow motion" style={hidden(!offer())}>
							<button type="button" aria-pressed={!real() ? "true" : "false"} onClick={() => base(false)}>
								{SLOW_MO}
							</button>
							<button type="button" aria-pressed={real() ? "true" : "false"} onClick={() => base(true)}>
								{REAL_TIME}
							</button>
						</div>
					</Show>
					<span class="rc-speed" onDblClick={home}>
						<label for={`${uid}-speed`}>{SPEED}</label>
						<input
							type="range"
							ref={(el: HTMLInputElement) => (slider = el)}
							id={`${uid}-speed`}
							min={-SPEED_POS}
							max={SPEED_POS}
							step={1}
							value={pos()}
							disabled={!race()}
							aria-valuetext={`${speedSaid(speed())} speed`}
							onInput={slide}
							onKeyDown={hop}
						/>
						<output for={`${uid}-speed`} aria-hidden="true">
							{speedSaid(speed())}
						</output>
					</span>
				</div>
				<p class="rc-scale">
					{caption()}
					<Show when={note()}>
						{(n) => (
							<>
								{" · "}
								<span class="rc-note">{n()}</span>
							</>
						)}
					</Show>
				</p>
			</Show>
			<div class={`rc-plot${props.plotClass ? ` ${props.plotClass}` : ""}`} ref={ref}>
				<Show when={race()} fallback={props.fallback}>
					<svg
						width={width()}
						height={layout().height}
						viewBox={`0 0 ${width()} ${layout().height}`}
						role={props.open ? "group" : "img"}
						aria-label={summary()}
						class={{ narrow: layout().narrow }}
					>
						<defs>
							<For each={layout().lanes}>
								{(box, i) => (
									<clipPath id={`${uid}-c${i()}`}>
										<rect x={box.name.x} y={box.band.y} width={box.name.w} height={box.band.h} />
									</clipPath>
								)}
							</For>
						</defs>
						{/* Keyed by each lane's key: a lane whose figure changes (/regions' percentile) keeps its element, and with it the focus Close gives back. */}
						<For each={lanes()} keyed={(l: RaceLane) => l.key}>
							{(lane, i) => {
								const key = untrack(lane).key;
								const box = () => layout().lanes[i()]!;
								const fig = () => figureOf(lane(), shown() === "alt" ? "alt" : "main");
								const go = () => props.open?.(lane());
								const blur = () => blurs(periods()[i()] ?? 1, speed());
								return (
									<g
										class={{ "rc-lane": true, pt: !!props.open, on: !!props.isOpen?.(lane()), fast: blur() }}
										style={{ "--c": lane().color }}
										role={props.open ? "button" : undefined}
										tabindex={props.open ? "0" : undefined}
										data-open={props.open ? "" : undefined}
										aria-label={props.open ? (lane().aria ?? fig().title) : undefined}
										onClick={
											props.open
												? (e: MouseEvent) => {
														(e.currentTarget as SVGGElement).focus();
														go();
													}
												: undefined
										}
										onKeyDown={props.open ? keys(go) : undefined}
									>
										<title>{fig().title}</title>
										<rect class="rc-hit" x={0} y={box().band.y} width={width()} height={box().band.h} />
										<text class="rc-name" x={box().name.x} y={box().name.y} clip-path={`url(#${uid}-c${i()})`}>
											{lane().label}
										</text>
										<text class="rc-fig" x={box().fig.x} y={box().fig.y} text-anchor="end">
											{/* The space keeps the name and the figure two words to whoever reads the lane's text whole; SVG does not draw it. */}
											{` ${fig().text}`}
										</text>
										<line class="rc-track" x1={box().track.x0} x2={box().track.x1} y1={box().track.y} y2={box().track.y} />
										<rect class="rc-streak" x={box().track.x0} y={box().track.y - 2} width={Math.max(0, box().track.x1 - box().track.x0)} height={4} />
										<line class="rc-wall" x1={box().track.x0} x2={box().track.x0} y1={box().track.y - 7} y2={box().track.y + 7} />
										<line class="rc-wall" x1={box().track.x1} x2={box().track.x1} y1={box().track.y - 7} y2={box().track.y + 7} />
										<line
											class="rc-flash"
											ref={(el: SVGLineElement) => {
												const p = (parts.get(key) ?? {}) as Partial<Parts>;
												parts.set(key, { ...p, a: el } as Parts);
											}}
											x1={box().track.x0}
											x2={box().track.x0}
											y1={box().track.y - 9}
											y2={box().track.y + 9}
										/>
										<line
											class="rc-flash"
											ref={(el: SVGLineElement) => {
												const p = (parts.get(key) ?? {}) as Partial<Parts>;
												parts.set(key, { ...p, b: el } as Parts);
											}}
											x1={box().track.x1}
											x2={box().track.x1}
											y1={box().track.y - 9}
											y2={box().track.y + 9}
										/>
										<g
											class="rc-ball"
											transform={untrack(() => initial(i()))}
											ref={(el: SVGGElement) => {
												const p = (parts.get(key) ?? {}) as Partial<Parts>;
												parts.set(key, { ...p, ball: el } as Parts);
											}}
										>
											<rect class="rc-ring" x={-BALL_R - 3.5} y={-BALL_R - 3.5} width={2 * BALL_R + 7} height={2 * BALL_R + 7} rx={BALL_R + 3.5} />
											<rect class="rc-dot" x={-BALL_R} y={-BALL_R} width={2 * BALL_R} height={2 * BALL_R} rx={BALL_R} />
										</g>
										<text
											class="rc-n"
											x={box().count.x}
											y={box().count.y}
											text-anchor="end"
											ref={(el: SVGTextElement) => {
												const p = (parts.get(key) ?? {}) as Partial<Parts>;
												parts.set(key, { ...p, n: el } as Parts);
											}}
										/>
									</g>
								);
							}}
						</For>
					</svg>
				</Show>
			</div>
			<Show when={race()}>
				<p class="rc-credit">{RACE_CREDIT}</p>
			</Show>
		</>
	);

	return props.panel === false ? (
		<div class="rc" ref={(el: HTMLElement) => (root = el)} data-state={playing() ? "playing" : "paused"} data-running="false" data-mode={shown()} data-kind={race()?.kind ?? ""} data-speed={speed()}>
			{body}
		</div>
	) : (
		<section class="op-panel op-wide rc" aria-label="Race" ref={(el: HTMLElement) => (root = el)} data-state={playing() ? "playing" : "paused"} data-running="false" data-mode={shown()} data-kind={race()?.kind ?? ""} data-speed={speed()}>
			<div class="ins-title">
				<h3>{props.title ?? "Race"}</h3>
				<span class="muted small">{race()?.kind === "throughput" ? "one ball per lane, a chunk a crossing" : "one ball per lane, an operation a crossing"}</span>
			</div>
			{body}
		</section>
	);
}
