// The physics of a race chart (./RaceChart.tsx): one ball per lane, each crossing a shared track
// from wall A to wall B and back at a constant speed, with no easing, so that a lane twice as fast
// makes twice the crossings in the same time. Here: where a ball is at a moment, how many crossings
// it has made, the clean slow-motion factor or chunk that makes a race legible, the freeze-frame a
// page stands on without motion, and the draws of a live tail from a pooled histogram. Pure: no DOM,
// no Solid, so the tests (./race.test.ts) and the build's checks read it as the chart does.
import type { Bar } from "../home/histogram";
import { formatCount } from "../data/figures";

/** The quickest a crossing should take on screen, in seconds, where the slowest lane allows. */
export const FASTEST_S = 0.35;
/** The longest the slowest lane's crossing may take on screen, in seconds. */
export const SLOWEST_S = 8;
/** A crossing quicker than this on screen (seconds) is too fast to follow: the lane draws its streak. */
export const BLUR_S = 0.12;
/** The slowest lane at which "1× real time" is worth offering: a real-time race of quicker lanes is a blur. */
export const REAL_TIME_FLOOR_NS = 25e6;
/** The largest throughput race chunk: 256 GiB. The smallest: 1 KiB. */
export const MIN_CHUNK = 2 ** 10;
export const MAX_CHUNK = 2 ** 38;

// ---------------------------------------------------------------- where a ball is

/**
 * A ball's place on the track at T seconds, crossing in PERIOD seconds: a triangle wave from 0 (wall
 * A) to 1 (wall B) and back, linear in time. At T = 0 every ball is at wall A.
 */
export function triangle(t: number, period: number): number {
	if (!(period > 0) || !(t > 0)) return 0;
	const phase = (t / period) % 2;
	return phase <= 1 ? phase : 2 - phase;
}

/** How many crossings a ball crossing in PERIOD has finished by T. */
export const crossings = (t: number, period: number): number => (period > 0 && t > 0 ? Math.floor(t / period + 1e-9) : 0);

/**
 * The freeze-frame a race stands on without motion (reduced motion, the built page, JavaScript off):
 * where each ball is at the instant the fastest first reaches wall B. The fastest at 1, a lane twice
 * as slow at 0.5, and so on: the picture reads as the race does.
 */
export const staticPosition = (period: number, fastest: number): number => (period > 0 && fastest > 0 ? Math.min(1, fastest / period) : 0);

// ---------------------------------------------------------------- clean scales

/** The 1, 2, 5 × 10^k ladder: the smallest step at or above X (UP) or the largest at or below it. */
export function clean(x: number, up: boolean): number {
	if (!(x > 0) || !Number.isFinite(x)) return 1;
	const e = Math.floor(Math.log10(x));
	const steps = [1, 2, 5, 10].map((m) => Number((m * 10 ** e).toPrecision(12)));
	const eps = 1e-9 * x;
	if (up) return steps.find((s) => s >= x - eps) ?? steps[3]!;
	return [...steps].reverse().find((s) => s <= x + eps) ?? steps[0]!;
}

/**
 * The slow-motion factor of a latency race of DURATIONS (nanoseconds): a clean 1, 2 or 5 × 10^k, at
 * least 1, that brings the fastest crossing to FASTEST_S or more on screen, unless that would take
 * the slowest past SLOWEST_S, in which case the slowest wins and the fastest is quicker (a spread of
 * a thousand times cannot be both lively and legible; the slowest stays legible).
 */
export function slowMotion(durationsNs: readonly number[]): number {
	const vs = durationsNs.filter((v) => v > 0 && Number.isFinite(v));
	if (vs.length === 0) return 1;
	const fast = Math.min(...vs) * 1e-9;
	const slow = Math.max(...vs) * 1e-9;
	const up = clean(FASTEST_S / fast, true);
	const down = clean(SLOWEST_S / slow, false);
	return Math.max(1, Math.min(up, down));
}

/** Whether a race at slow-motion S, whose slowest lane takes SLOWEST nanoseconds, offers a switch to real time. */
export const offersRealTime = (s: number, slowestNs: number): boolean => s > 1 && slowestNs >= REAL_TIME_FLOOR_NS;

/**
 * The chunk a throughput race moves per crossing, in bytes, for RATES (bytes per second): a power of
 * two from 1 KiB to 256 GiB that brings the fastest lane's crossing to FASTEST_S or more in real
 * time, unless the slowest would then take past SLOWEST_S. Every throughput race runs in real time:
 * the chunk is what scales.
 */
export function chunkFor(ratesBps: readonly number[]): number {
	const vs = ratesBps.filter((v) => v > 0 && Number.isFinite(v));
	if (vs.length === 0) return MIN_CHUNK;
	const fast = Math.max(...vs);
	const slow = Math.min(...vs);
	const pow2 = (x: number, up: boolean) => 2 ** (up ? Math.ceil(Math.log2(x) - 1e-9) : Math.floor(Math.log2(x) + 1e-9));
	const up = pow2(FASTEST_S * fast, true);
	const down = pow2(SLOWEST_S * slow, false);
	return Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.min(up, down)));
}

/** A chunk as its caption says it: "1 KiB", "64 MiB", "4 GiB". */
export function chunkSaid(bytes: number): string {
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let i = 0;
	let v = bytes;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${formatCount(v).full} ${units[i]}`;
}

/** A slow-motion factor as the race says it: "10,000×". */
export const factorSaid = (s: number) => `${formatCount(s).full}×`;

// ---------------------------------------------------------------- the reader's speed

/**
 * The speed slider: a whole-number position from -SPEED_POS to SPEED_POS, SPEED_POS steps to a
 * decade, so that the speed is 10^(pos / SPEED_POS): 0.1× at the left end, 1× (the race's own
 * pace) at the centre, 10× at the right, as far to the left as to the right for slower as for
 * faster. Each step is about 2.3%: a drag changes the pace smoothly.
 */
export const SPEED_POS = 100;
/** The speeds the arrow keys hop between, and which a drag clicks onto when it passes close: 1, 2 and 5 a decade, each side of 1×. */
export const SPEED_STOPS = [0.1, 0.2, 0.5, 1, 2, 5, 10] as const;
/** How near the centre (in positions) a drag snaps to 1×, and how near another stop it snaps to that one. */
const DETENT = 4;
const MAGNET = 2;

/** The speed at slider position POS: 1 at 0, exactly a stop at a stop's position. */
export function speedAt(pos: number): number {
	const p = Math.round(Math.min(SPEED_POS, Math.max(-SPEED_POS, pos)));
	const stop = SPEED_STOPS.find((s) => Math.round(Math.log10(s) * SPEED_POS) === p);
	return stop ?? 10 ** (p / SPEED_POS);
}

/** The slider position of SPEED, the nearest whole step, within the slider's ends. */
export const speedPos = (speed: number): number => (speed > 0 && Number.isFinite(speed) ? Math.min(SPEED_POS, Math.max(-SPEED_POS, Math.round(Math.log10(speed) * SPEED_POS))) : 0);

/** A dragged position POS, snapped: to 1× within DETENT steps of the centre, to another stop within MAGNET of it. */
export function snapSpeedPos(pos: number): number {
	const p = Math.round(Math.min(SPEED_POS, Math.max(-SPEED_POS, pos)));
	if (Math.abs(p) <= DETENT) return 0;
	for (const s of SPEED_STOPS) {
		const at = speedPos(s);
		if (Math.abs(p - at) <= MAGNET) return at;
	}
	return p;
}

/** The position an arrow key moves POS to: the next stop above it (DIR 1) or below it (-1), or the end it is at. */
export function stepSpeedPos(pos: number, dir: 1 | -1): number {
	const stops = SPEED_STOPS.map(speedPos);
	const next = dir > 0 ? stops.find((s) => s > pos) : [...stops].reverse().find((s) => s < pos);
	return next ?? (dir > 0 ? SPEED_POS : -SPEED_POS);
}

/** A number to two significant digits, as plainly as it goes: 0.25, 1.6, 16,000. */
const twoDigits = (x: number) => Number(x.toPrecision(2));

/** A speed as the slider's readout says it: "1×", "0.25×", "3.2×", "10×". */
export const speedSaid = (speed: number): string => `${formatCount(twoDigits(speed)).full}×`;

/**
 * What a race at slow-motion factor S, played at the reader's SPEED, runs at: "real time" where the
 * two cancel (to two digits), "N× slow motion" slower, "N× faster than real time" faster.
 */
export function tempoSaid(s: number, speed = 1): string {
	const e = twoDigits(s / speed);
	if (!(e > 0) || !Number.isFinite(e)) return "real time";
	if (e === 1) return "real time";
	if (e > 1) return `${factorSaid(e)} slow motion`;
	return `${factorSaid(twoDigits(speed / s))} faster than real time`;
}

/** Whether a lane crossing in PERIOD seconds of the race, played at SPEED, is too fast to follow on screen: it draws its streak. */
export const blurs = (period: number, speed = 1): boolean => period / speed < BLUR_S;

// ---------------------------------------------------------------- a live tail: draws from a histogram

/** A seeded generator of uniform draws in [0, 1) (mulberry32): the tests' draws repeat, a page's need not. */
export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * A draw of one observed duration from a pooled histogram's BARS, by its inverse CDF: U in [0, 1)
 * picks the bin whose share of the observations holds it, and a place inside the bin, linearly.
 * Null for a histogram with no observation.
 */
export function sampler(bars: readonly Bar[]): ((u: number) => number) | null {
	const kept = bars.filter((b) => b.count > 0 && b.hi >= b.lo);
	const total = kept.reduce((s, b) => s + b.count, 0);
	if (kept.length === 0 || !(total > 0)) return null;
	const cum: number[] = [];
	let run = 0;
	for (const b of kept) cum.push((run += b.count));
	return (u: number) => {
		const at = Math.min(Math.max(u, 0), 1 - 1e-12) * total;
		let lo = 0;
		let hi = cum.length - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (cum[mid]! > at) hi = mid;
			else lo = mid + 1;
		}
		const b = kept[lo]!;
		const before = lo ? cum[lo - 1]! : 0;
		const within = (at - before) / b.count;
		return b.lo + within * (b.hi - b.lo);
	};
}

/** Whether a draw is of the tail: at least twice the lane's P50. */
export const isTail = (sampleNs: number, p50Ns: number | null | undefined): boolean => !!p50Ns && p50Ns > 0 && sampleNs >= 2 * p50Ns;

// ---------------------------------------------------------------- a ball, crossing by crossing

/**
 * One ball's state: the crossing it is on (N, from 0; even crossings go A → B, odd B → A), when it
 * began (AT, seconds of the race's clock), how long it takes (DUR, seconds) and whether its draw
 * was of the tail.
 */
export type Runner = { at: number; dur: number; n: number; tail: boolean };

/** What the next crossing takes: its seconds on screen and whether it is a tail draw. */
export type Draw = () => { dur: number; tail: boolean };

/** The most crossings a ball finishes one by one in a frame; past it, the rest are counted at the last draw's pace. */
const MAX_STEPS = 512;

/** A ball at wall A at the race's clock T, its first crossing drawn. */
export function runner(t: number, draw: Draw): Runner {
	const d = draw();
	return { at: t, dur: Math.max(d.dur, 1e-6), n: 0, tail: d.tail };
}

/**
 * Moves R on to the race's clock T: every crossing finished by then counted (each next one drawn),
 * and the ball's place on the track now. HIT is the wall the ball last reached in this step (0 for
 * A, 1 for B), or null when it reached none. CONSTANT says every crossing takes the same time, so
 * that any number of them is counted at once.
 */
export function advance(r: Runner, t: number, draw: Draw, constant = false): { pos: number; hit: 0 | 1 | null } {
	let hit: 0 | 1 | null = null;
	if (t >= r.at + r.dur) {
		if (constant) {
			const k = Math.floor((t - r.at) / r.dur + 1e-9);
			r.at += k * r.dur;
			r.n += k;
			hit = r.n % 2 === 1 ? 1 : 0;
		} else {
			let steps = 0;
			while (t >= r.at + r.dur) {
				if (steps++ >= MAX_STEPS) {
					const k = Math.floor((t - r.at) / r.dur);
					r.at += k * r.dur;
					r.n += k;
					break;
				}
				r.at += r.dur;
				r.n += 1;
				const d = draw();
				r.dur = Math.max(d.dur, 1e-6);
				r.tail = d.tail;
			}
			hit = r.n % 2 === 1 ? 1 : 0;
		}
	}
	const frac = Math.min(1, Math.max(0, (t - r.at) / r.dur));
	return { pos: r.n % 2 === 0 ? frac : 1 - frac, hit };
}

// ---------------------------------------------------------------- the chart's layout

/** Narrower than this, a lane takes two lines: its name and figure, then the track the full width. */
export const NARROW_PX = 520;
/** A ball's radius, and a character's width at the chart's 11.5 px Geist Mono (with a little clearance). */
export const BALL_R = 5.5;
export const CH = 7.2;

export type LaneBox = {
	/** The name's start, its baseline and the width it is clipped to. */
	name: { x: number; y: number; w: number };
	/** The figure's end (it is drawn right-aligned) and baseline. */
	fig: { x: number; y: number };
	/** The crossing counter's end (right-aligned) and baseline. */
	count: { x: number; y: number };
	/** The track: from wall A (x0) to wall B (x1), at height y. */
	track: { x0: number; x1: number; y: number };
	/** The lane's band, for its hit area and focus. */
	band: { y: number; h: number };
};

/** The widest a figure gets ("1,234 GB/s"), and the counter ("×9,999"), in characters. */
const FIG_CH = 11;
const COUNT_CH = 6;

/**
 * Where every part of N lanes sits in a chart WIDTH px wide: on a desktop, one line a lane (name,
 * figure, track, counter); narrower than NARROW_PX, two (name, then figure and counter at the right;
 * the track the full width below). The name is clipped (by its clipPath), never cut short in its text.
 */
export function raceLayout(width: number, n: number): { lanes: LaneBox[]; height: number; narrow: boolean } {
	const w = Math.max(200, width);
	const narrow = w < NARROW_PX;
	const lanes: LaneBox[] = [];
	const top = 4;
	if (narrow) {
		const h = 42;
		const countW = COUNT_CH * CH;
		const figW = FIG_CH * CH;
		for (let i = 0; i < n; i++) {
			const y0 = top + i * h;
			const line = y0 + 13;
			lanes.push({
				name: { x: 0, y: line, w: Math.max(40, w - countW - figW - 12) },
				fig: { x: w - countW - 6, y: line },
				count: { x: w, y: line },
				track: { x0: 1, x1: w - 1, y: y0 + 29 },
				band: { y: y0, h },
			});
		}
		return { lanes, height: top + n * h + 2, narrow };
	}
	const h = 28;
	const nameW = Math.round(Math.min(320, Math.max(120, w * 0.28)));
	const figW = FIG_CH * CH;
	const countW = COUNT_CH * CH + 10;
	for (let i = 0; i < n; i++) {
		const y0 = top + i * h;
		const mid = y0 + h / 2;
		lanes.push({
			name: { x: 0, y: mid + 4, w: nameW - 10 },
			fig: { x: nameW + figW, y: mid + 4 },
			count: { x: w, y: mid + 4 },
			track: { x0: nameW + figW + 14, x1: w - countW, y: mid },
			band: { y: y0, h },
		});
	}
	return { lanes, height: top + n * h + 4, narrow };
}

/** A ball's x on its track at POS (0 wall A, 1 wall B): its edge touches each wall. */
export const ballX = (track: LaneBox["track"], pos: number) => track.x0 + BALL_R + Math.min(1, Math.max(0, pos)) * (track.x1 - track.x0 - 2 * BALL_R);
