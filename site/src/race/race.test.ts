// The race charts (./math.ts, ./lanes.ts): constant speed with no easing, twice as fast twice the
// crossings, the freeze-frame, clean scales, a live tail's draws, the layout, and which sections and
// pages race what.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { compareData, SHOWDOWNS } from "../data/compare";
import { siteData } from "../data/index";
import { opBenchmarks, opData, type OpRow } from "../data/ops";
import { readTree } from "../data/tree";
import { sectionRace } from "../compare/said";
import type { TimetableCell } from "../data/timetable";
import { regionRace } from "../regions/race";
import { PCTS, type Pct, VIEWS } from "../regions/said";
import { colorOf, figureOf, latencyLane, liveNote, MAX_SPREAD, opRace, opRaceKind, type Race, raceCaption, raceTexts, raceTiming, rateLane, REAL_TIME, SPEED_HOME, tallyOf } from "./lanes";
import {
	advance,
	BALL_R,
	ballX,
	BLUR_S,
	blurs,
	chunkFor,
	chunkSaid,
	clean,
	crossings,
	FASTEST_S,
	isTail,
	MAX_CHUNK,
	MIN_CHUNK,
	mulberry32,
	NARROW_PX,
	offersRealTime,
	raceLayout,
	runner,
	sampler,
	SLOWEST_S,
	slowMotion,
	snapSpeedPos,
	SPEED_POS,
	SPEED_STOPS,
	speedAt,
	speedPos,
	speedSaid,
	staticPosition,
	stepSpeedPos,
	tempoSaid,
	triangle,
} from "./math";

const close = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);

describe("a ball crosses at a constant speed", () => {
	test("a triangle wave from wall A to wall B and back, linear in time, every ball at wall A at t = 0", () => {
		expect(triangle(0, 2)).toBe(0);
		close(triangle(1, 2), 0.5);
		close(triangle(2, 2), 1);
		close(triangle(3, 2), 0.5);
		close(triangle(4, 2), 0);
		close(triangle(5, 2), 0.5);
		// No easing: equal steps of time are equal steps of the track, within a crossing.
		const steps = Array.from({ length: 11 }, (_, i) => triangle(i * 0.1, 1));
		for (let i = 1; i < steps.length; i++) close(steps[i]! - steps[i - 1]!, 0.1, 1e-9);
		expect(triangle(1, 0)).toBe(0);
	});

	test("a lane twice as fast makes twice the crossings in the same time", () => {
		for (const t of [1, 3.7, 10, 100]) expect(crossings(t, 0.5)).toBe(2 * crossings(t, 1) + (Math.floor(t / 0.5) % 2));
		expect(crossings(10, 0.5)).toBe(20);
		expect(crossings(10, 1)).toBe(10);
		expect(crossings(0, 1)).toBe(0);
	});

	test("the freeze-frame: where each ball is the instant the fastest first reaches wall B", () => {
		expect(staticPosition(1, 1)).toBe(1);
		expect(staticPosition(2, 1)).toBe(0.5);
		expect(staticPosition(4, 1)).toBe(0.25);
		// It is the triangle wave at that instant.
		for (const p of [1, 1.5, 3, 10]) close(staticPosition(p, 1), triangle(1, p));
		expect(staticPosition(0, 1)).toBe(0);
	});

	test("a runner at constant speed is the triangle wave, its crossings counted, and the wall it reached said", () => {
		const r = runner(0, () => ({ dur: 0.8, tail: false }));
		for (const t of [0, 0.2, 0.8, 1.1, 1.6, 2.5, 17.3]) {
			const { pos } = advance(r, t, () => ({ dur: 0.8, tail: false }), true);
			close(pos, triangle(t, 0.8), 1e-9);
			expect(r.n).toBe(crossings(t, 0.8));
		}
		const s = runner(0, () => ({ dur: 1, tail: false }));
		expect(advance(s, 0.5, () => ({ dur: 1, tail: false }), true).hit).toBeNull();
		expect(advance(s, 1.01, () => ({ dur: 1, tail: false }), true).hit).toBe(1);
		expect(advance(s, 2.01, () => ({ dur: 1, tail: false }), true).hit).toBe(0);
	});

	test("a runner of draws takes each crossing at its own draw's time, and gives up stepping a draw at a time past a frame's worth", () => {
		const durs = [1, 2, 0.5, 4];
		let k = 0;
		const draw = () => ({ dur: durs[k++ % durs.length]!, tail: k % 2 === 0 });
		const r = runner(0, draw);
		close(advance(r, 0.5, draw).pos, 0.5);
		expect(advance(r, 1.5, draw)).toEqual({ pos: 0.75, hit: 1 });
		expect(r.n).toBe(1);
		// The second crossing took its own draw, 2 s: it ends at 3, and the third (0.5 s) is half done at 3.25.
		close(advance(r, 3.25, draw).pos, 0.5);
		expect(r.n).toBe(2);
		advance(r, 3.6, draw);
		expect(r.n).toBe(3);
		// A million crossings due at once: counted, without stepping each.
		const fast = runner(0, () => ({ dur: 1e-6, tail: false }));
		advance(fast, 1, () => ({ dur: 1e-6, tail: false }));
		expect(fast.n).toBeGreaterThan(900_000);
	});
});

describe("clean scales", () => {
	test("the 1, 2, 5 ladder", () => {
		expect(clean(3, true)).toBe(5);
		expect(clean(3, false)).toBe(2);
		expect(clean(5, true)).toBe(5);
		expect(clean(5737, true)).toBe(10000);
		expect(clean(16000, false)).toBe(10000);
		expect(clean(0.3, true)).toBe(0.5);
		expect(clean(7, true)).toBe(10);
	});

	const isClean = (s: number) => /^[125]0*$/.test(String(s));

	test("a latency race's slow-motion: clean, at least 1, the fastest crossing at FASTEST_S or more unless the slowest would pass SLOWEST_S", () => {
		expect(slowMotion([61e3, 500e3])).toBe(10000);
		for (const set of [[61e3, 500e3], [3e6, 40e6], [245e3, 586e3], [30e3, 52e3], [1e6, 200e6], [78e6, 81e6], [5e9, 6e9]]) {
			const s = slowMotion(set);
			const fast = Math.min(...set) * 1e-9 * s;
			const slow = Math.max(...set) * 1e-9 * s;
			expect(s).toBeGreaterThanOrEqual(1);
			expect(isClean(s)).toBe(true);
			if (s > 1) expect(slow).toBeLessThanOrEqual(SLOWEST_S + 1e-9);
			// The fastest reaches FASTEST_S wherever the slowest leaves room: the next clean step up would pass SLOWEST_S.
			if (fast < FASTEST_S && s > 1) expect(Math.max(...set) * 1e-9 * clean(s * 1.01, true)).toBeGreaterThan(SLOWEST_S);
		}
		// A spread of 200 times: the slowest stays legible, the fastest is quick.
		expect(slowMotion([1e6, 200e6])).toBe(20);
		// Already slow: real time.
		expect(slowMotion([5e9, 6e9])).toBe(1);
		expect(slowMotion([])).toBe(1);
	});

	test("real time is offered only where the race is slowed and its slowest lane takes 25 ms or more", () => {
		expect(offersRealTime(50, 40e6)).toBe(true);
		expect(offersRealTime(50, 20e6)).toBe(false);
		expect(offersRealTime(1, 400e6)).toBe(false);
	});

	test("a throughput race's chunk: a power of two from 1 KiB to 256 GiB, in real time, the fastest at FASTEST_S or more unless the slowest would pass SLOWEST_S", () => {
		for (const set of [[549.5e6, 12.29e6, 131.1e6], [99.1e6, 1.852e9], [2.129e9, 907e6], [1e3, 2e3], [1e12, 2e12]]) {
			const c = chunkFor(set);
			expect(Number.isInteger(Math.log2(c))).toBe(true);
			expect(c).toBeGreaterThanOrEqual(MIN_CHUNK);
			expect(c).toBeLessThanOrEqual(MAX_CHUNK);
			const slow = c / Math.min(...set);
			const fast = c / Math.max(...set);
			if (c > MIN_CHUNK) expect(slow).toBeLessThanOrEqual(SLOWEST_S + 1e-9);
			if (fast < FASTEST_S && c < MAX_CHUNK) expect((2 * c) / Math.min(...set)).toBeGreaterThan(SLOWEST_S);
		}
		expect(chunkFor([549.5e6, 12.29e6])).toBe(64 * 2 ** 20);
		expect(chunkSaid(64 * 2 ** 20)).toBe("64 MiB");
		expect(chunkSaid(2 ** 30)).toBe("1 GiB");
		expect(chunkSaid(1024)).toBe("1 KiB");
		expect(chunkSaid(256 * 2 ** 30)).toBe("256 GiB");
	});
});

describe("a live tail draws from the pooled histogram", () => {
	const bars = [
		{ lo: 100, hi: 200, count: 80 },
		{ lo: 200, hi: 400, count: 15 },
		{ lo: 1000, hi: 2000, count: 5 },
	];

	test("by its inverse CDF: a draw's quantile picks its bin, and a place in it, linearly", () => {
		const pick = sampler(bars)!;
		close(pick(0), 100);
		close(pick(0.4), 150);
		close(pick(0.8), 200);
		close(pick(0.875), 300);
		close(pick(0.975), 1500);
		expect(pick(1)).toBeLessThan(2000);
		expect(sampler([])).toBeNull();
		expect(sampler([{ lo: 1, hi: 2, count: 0 }])).toBeNull();
	});

	test("many draws fall in each bin in its share of the observations, and the tail is twice the P50 or more", () => {
		const pick = sampler(bars)!;
		const rand = mulberry32(7);
		const n = 20000;
		const counts = [0, 0, 0];
		let tails = 0;
		for (let i = 0; i < n; i++) {
			const v = pick(rand());
			counts[v < 200 ? 0 : v < 1000 ? 1 : 2]! += 1;
			if (isTail(v, 150)) tails++;
		}
		expect(Math.abs(counts[0]! / n - 0.8)).toBeLessThan(0.02);
		expect(Math.abs(counts[1]! / n - 0.15)).toBeLessThan(0.02);
		expect(Math.abs(counts[2]! / n - 0.05)).toBeLessThan(0.01);
		// Twice the P50 (300): half the second bin and all the third.
		expect(Math.abs(tails / n - 0.125)).toBeLessThan(0.015);
		expect(isTail(300, 150)).toBe(true);
		expect(isTail(299, 150)).toBe(false);
		expect(isTail(300, null)).toBe(false);
	});

	test("the tally a Series file pools: ops v1's metric, else the requests Methods' total; none without a histogram", () => {
		const file = { derivations: { ops_v1: { pool: { metrics: { b: { histogram: [[1, 2]] }, a: { histogram: [[3, 4]] } } } }, requests_v2: { pool: { phases: { total: { histogram: [[5, 6]] } } } }, runs_v1: {} } };
		expect(tallyOf("ops_v1", "b", file)!.histogram).toEqual([[1, 2]]);
		expect(tallyOf("ops_v1", null, file)!.histogram).toEqual([[3, 4]]);
		expect(tallyOf("requests_v2", null, file)!.histogram).toEqual([[5, 6]]);
		expect(tallyOf("runs_v1", null, file)).toBeNull();
		expect(tallyOf("ops_v1", "b", null)).toBeNull();
	});
});

describe("the layout", () => {
	test("on a desktop one line a lane, the name clipped short of its figure, the track between the figure and the counter", () => {
		const { lanes, height, narrow } = raceLayout(1200, 5);
		expect(narrow).toBe(false);
		expect(height).toBeGreaterThan(5 * 20);
		for (const [i, l] of lanes.entries()) {
			expect(l.name.x + l.name.w).toBeLessThan(l.fig.x - 11 * 7);
			expect(l.track.x0).toBeGreaterThan(l.fig.x);
			expect(l.track.x1).toBeLessThan(l.count.x - 6 * 7);
			expect(l.track.y).toBeGreaterThan(l.band.y);
			expect(l.track.y).toBeLessThan(l.band.y + l.band.h);
			if (i) expect(l.band.y).toBeGreaterThanOrEqual(lanes[i - 1]!.band.y + lanes[i - 1]!.band.h);
		}
	});

	test("on a 390 px phone two lines a lane: the name and figure, then the track the full width; nothing wider than the chart", () => {
		const w = 390 - 32;
		const { lanes, narrow } = raceLayout(w, 9);
		expect(narrow).toBe(true);
		expect(w).toBeLessThan(NARROW_PX);
		for (const l of lanes) {
			expect(l.name.x + l.name.w).toBeLessThan(l.fig.x - 11 * 7 + 7);
			expect(l.count.x).toBeLessThanOrEqual(w);
			expect(l.track.x0).toBeGreaterThanOrEqual(0);
			expect(l.track.x1).toBeLessThanOrEqual(w);
			expect(l.track.x1 - l.track.x0).toBeGreaterThan(w - 4);
			expect(l.track.y).toBeGreaterThan(l.name.y + 8);
		}
	});

	test("a ball's edge touches wall A at 0 and wall B at 1", () => {
		const track = { x0: 100, x1: 500, y: 0 };
		expect(ballX(track, 0)).toBe(100 + BALL_R);
		expect(ballX(track, 1)).toBe(500 - BALL_R);
		expect(ballX(track, 2)).toBe(500 - BALL_R);
	});
});

const row = (over: Partial<OpRow>): OpRow => ({ id: "x", url: "u", type: "c8i.2xlarge", region: "us-east-2", az: null, service: null, build: "static", p: {}, method: "ops_v1", counted: 3, failed: 0, q: null, n: null, metric: null, runs: null, rate: null, cost: null, phases: null, newest: null, ...over });

describe("lanes and races", () => {
	const op = { benchmark: "http_get", kind: "service" as const, perCount: null };

	test("a latency lane: the row's P50, and its P99, said as the page says them, every digit in the title", () => {
		const lane = latencyLane(op, row({ q: [22937600, 1, 2, 38535168, 3] }), "0", "Standard GET", colorOf(0))!;
		expect(lane.main).toEqual({ v: 22937600, text: "22.9 ms", title: "Standard GET: P50 22.9376 ms (the data: 22937600 ns)" });
		expect(lane.alt!.text).toBe("38.5 ms");
		expect(lane.median).toBe(22937600);
		expect(lane.color).toBe("var(--mc-0)");
		expect(latencyLane(op, row({ q: null }), "0", "x", "c")).toBeNull();
		expect(figureOf(lane, "alt")).toBe(lane.alt!);
		expect(figureOf({ ...lane, alt: undefined }, "alt")).toBe(lane.main);
	});

	test("a throughput lane: the row's median rate", () => {
		const lane = rateLane(row({ rate: 1820062359.5 }), "0", "c8g.2xlarge", colorOf(1))!;
		expect(lane.main.text).toBe("1.820 GB/s");
		expect(lane.main.title).toBe("c8g.2xlarge: median 1.8200623595 GB/s (the data: 1820062359.5 B/s)");
		expect(rateLane(row({ rate: null }), "0", "x", "c")).toBeNull();
	});

	test("which operation pages race: Service and sweep pages and an idle disk's; throughput on net_throughput and a sweep with every rate", () => {
		const withRate = [row({ rate: 1 }), row({ rate: 2 })];
		expect(opRaceKind({ benchmark: "s3_throughput", kind: "sweep" }, withRate)).toBe("throughput");
		expect(opRaceKind({ benchmark: "disk_read_io_uring", kind: "sweep" }, [row({ rate: 1 }), row({ rate: null })])).toBe("latency");
		expect(opRaceKind({ benchmark: "net_throughput", kind: "service" }, [])).toBe("throughput");
		expect(opRaceKind({ benchmark: "http_get", kind: "service" }, [])).toBe("latency");
		expect(opRaceKind({ benchmark: "disk_read_latency", kind: "machine" }, [])).toBe("latency");
		expect(opRaceKind({ benchmark: "disk_write_latency", kind: "machine" }, [])).toBe("latency");
		expect(opRaceKind({ benchmark: "hash", kind: "machine" }, [])).toBeNull();
		expect(opRaceKind({ benchmark: "net_rtt", kind: "service" }, [])).toBe("latency");
	});

	test("an operation page races two rows or more with a positive figure, within MAX_SPREAD", () => {
		const r = (id: string, p50: number) => row({ id, q: [p50, null, null, null, null] });
		const label = (x: OpRow) => x.id;
		const color = () => "c";
		expect(opRace(op, [r("a", 1e6), r("b", 2e6)], label, color)!.lanes.map((l) => l.key)).toEqual(["a", "b"]);
		expect(opRace(op, [r("a", 1e6)], label, color)).toBeNull();
		expect(opRace(op, [r("a", 1e6), row({ id: "b" })], label, color)).toBeNull();
		expect(opRace(op, [r("a", 1e6), r("b", MAX_SPREAD * 1e6)], label, color)).not.toBeNull();
		expect(opRace(op, [r("a", 1e6), r("b", (MAX_SPREAD + 1) * 1e6)], label, color)).toBeNull();
		expect(opRace({ benchmark: "hash", kind: "machine", perCount: null }, [r("a", 1e6), r("b", 2e6)], label, color)).toBeNull();
	});

	const race: Race = {
		kind: "latency",
		lanes: [
			{ key: "0", label: "a", color: "c", main: { v: 10e6, text: "10 ms", title: "a: 10" }, alt: { v: 30e6, text: "30 ms", title: "a: 30" } },
			{ key: "1", label: "b", color: "c", main: { v: 40e6, text: "40 ms", title: "b: 40" }, alt: { v: 80e6, text: "80 ms", title: "b: 80" } },
		],
	};

	test("one slow-motion for both percentiles, so a race at P99 is visibly slower than at P50; real time where offered", () => {
		const p50 = raceTiming(race, "main", false);
		const p99 = raceTiming(race, "alt", false);
		expect(p50.s).toBe(p99.s);
		expect(p50.s).toBe(slowMotion([10e6, 30e6, 40e6, 80e6]));
		close(p99.periods[0]! / p50.periods[0]!, 3);
		expect(p50.offer).toBe(true);
		const real = raceTiming(race, "main", true);
		expect(real.s).toBe(1);
		close(real.periods[1]!, 0.04);
	});

	test("a live tail's note names the figure lanes without a histogram race at: the P50, or /regions' percentile", () => {
		expect(liveNote(3, 3, false, "P99")).toBe("");
		expect(liveNote(0, 3, true, "P99")).toBe("loading the histograms…");
		expect(liveNote(0, 3, false, "P50")).toBe("no histogram held yet: every lane at its P50");
		expect(liveNote(0, 3, false, "P99")).toBe("no histogram held yet: every lane at its P99");
		expect(liveNote(1, 3, false, "P99.9")).toBe("lanes without a histogram at their P99.9");
	});

	test("a race's span joins its slow-motion: one factor for every figure behind a switch outside the chart", () => {
		const spanned: Race = { ...race, span: [2e9] };
		expect(raceTiming(spanned, "main", false).s).toBe(slowMotion([10e6, 30e6, 40e6, 80e6, 2e9]));
		expect(raceTiming(spanned, "main", false).s).toBeLessThan(raceTiming(race, "main", false).s);
		expect(raceTiming({ ...race, span: [0, Number.NaN] }, "main", false).s).toBe(raceTiming(race, "main", false).s);
	});

	test("a throughput race moves one clean chunk a crossing, in real time", () => {
		const t = raceTiming({ kind: "throughput", lanes: [{ key: "0", label: "a", color: "c", main: { v: 1e9, text: "", title: "" } }, { key: "1", label: "b", color: "c", main: { v: 1e8, text: "", title: "" } }] }, "main", false);
		expect(t.s).toBe(1);
		expect(t.chunk).toBe(chunkFor([1e9, 1e8]));
		close(t.periods[1]! / t.periods[0]!, 10);
		expect(t.offer).toBe(false);
	});

	test("the captions, and every word with a digit a race may show", () => {
		expect(raceCaption("throughput", { which: "P50", s: 1, chunk: 2 ** 30, live: false })).toBe("1 GiB per crossing · real time");
		expect(raceCaption("latency", { which: "P50", s: 10000, chunk: 0, live: false })).toBe("each crossing one operation at its P50 · 10,000× slow motion");
		expect(raceCaption("latency", { which: "P99", s: 1, chunk: 0, live: false })).toBe("each crossing one operation at its P99 · real time");
		expect(raceCaption("latency", { which: "P50", s: 50, chunk: 0, live: true })).toBe("each crossing one operation drawn from the pooled histogram · 50× slow motion");
		const texts = raceTexts(race);
		for (const want of [REAL_TIME, SPEED_HOME, "a", "10 ms", "a: 30", "80 ms", raceCaption("latency", { which: "P99", s: raceTiming(race, "alt", false).s, chunk: 0, live: false }), raceCaption("latency", { which: "P50", s: 1, chunk: 0, live: true })]) expect(texts).toContain(want);
	});
});

describe("the reader's speed", () => {
	test("a logarithmic slider: 1× at the centre, 0.1× and 10× at its ends, as far to slower as to faster", () => {
		expect(speedAt(0)).toBe(1);
		expect(speedAt(-SPEED_POS)).toBe(0.1);
		expect(speedAt(SPEED_POS)).toBe(10);
		expect(speedAt(-SPEED_POS * 5)).toBe(0.1);
		expect(speedAt(SPEED_POS * 5)).toBe(10);
		// Symmetric: a position to the left slows by the factor the same position to the right speeds by.
		for (const p of [1, 13, 30, 50, 77, 100]) close(speedAt(p) * speedAt(-p), 1, 1e-12);
		// Smooth: each step changes the speed by the same small ratio (10^(1/100), about 2.3%).
		for (const p of [-99, -40, 0, 41, 99]) close(speedAt(p) / speedAt(p - 1), 10 ** (1 / SPEED_POS), 1e-9);
		// Every stop is exact at its position, and a position read back from a speed is the same.
		for (const s of SPEED_STOPS) expect(speedAt(speedPos(s))).toBe(s);
		for (const p of [-100, -63, -1, 0, 1, 37, 100]) expect(speedPos(speedAt(p))).toBe(p);
		expect(speedPos(0)).toBe(0);
		expect(speedPos(1000)).toBe(SPEED_POS);
	});

	test("a drag clicks onto 1× near the centre and onto a clean stop near one; elsewhere it moves step by step", () => {
		for (const p of [-4, -1, 0, 3, 4]) expect(snapSpeedPos(p)).toBe(0);
		expect(snapSpeedPos(5)).toBe(5);
		expect(snapSpeedPos(-5)).toBe(-5);
		expect(snapSpeedPos(29)).toBe(speedPos(2));
		expect(snapSpeedPos(-71)).toBe(speedPos(0.2));
		expect(snapSpeedPos(98)).toBe(SPEED_POS);
		expect(snapSpeedPos(50)).toBe(50);
		expect(snapSpeedPos(250)).toBe(SPEED_POS);
	});

	test("the arrow keys hop between the stops, and stop at the ends", () => {
		const seen = [speedAt(0)];
		for (let p = 0; p < SPEED_POS; ) seen.push(speedAt((p = stepSpeedPos(p, 1))));
		expect(seen).toEqual([1, 2, 5, 10]);
		const down = [speedAt(0)];
		for (let p = 0; p > -SPEED_POS; ) down.push(speedAt((p = stepSpeedPos(p, -1))));
		expect(down).toEqual([1, 0.5, 0.2, 0.1]);
		expect(stepSpeedPos(SPEED_POS, 1)).toBe(SPEED_POS);
		expect(stepSpeedPos(-SPEED_POS, -1)).toBe(-SPEED_POS);
		// From between two stops, the next one in that direction.
		expect(speedAt(stepSpeedPos(50, 1))).toBe(5);
		expect(speedAt(stepSpeedPos(50, -1))).toBe(2);
	});

	test("the readout: two significant digits, plainly", () => {
		expect(SPEED_HOME).toBe("1×");
		expect(speedSaid(1)).toBe("1×");
		expect(speedSaid(0.1)).toBe("0.1×");
		expect(speedSaid(0.25)).toBe("0.25×");
		expect(speedSaid(10)).toBe("10×");
		expect(speedSaid(speedAt(50))).toBe("3.2×");
		expect(speedSaid(speedAt(-60))).toBe("0.25×");
		expect(speedSaid(speedAt(1))).toBe("1×");
		for (let p = -SPEED_POS; p <= SPEED_POS; p++) expect(speedSaid(speedAt(p))).toMatch(/^\d+(\.\d+)?×$/);
	});

	test("the caption says the pace the balls truly run at: the race's slow motion over the reader's speed", () => {
		expect(tempoSaid(10000)).toBe("10,000× slow motion");
		expect(tempoSaid(10000, 1)).toBe("10,000× slow motion");
		expect(tempoSaid(10000, 5)).toBe("2,000× slow motion");
		expect(tempoSaid(10000, 0.1)).toBe("100,000× slow motion");
		expect(tempoSaid(10000, speedAt(-37))).toBe("23,000× slow motion");
		expect(tempoSaid(1)).toBe("real time");
		expect(tempoSaid(1, 2)).toBe("2× faster than real time");
		expect(tempoSaid(1, 0.25)).toBe("4× slow motion");
		expect(tempoSaid(10, 10)).toBe("real time");
		expect(tempoSaid(2, speedAt(30))).toBe("real time");
		expect(tempoSaid(5, 10)).toBe("2× faster than real time");
		// The default speed leaves every caption as it was.
		for (const s of [1, 2, 5, 50, 10000, 2e6]) expect(raceCaption("latency", { which: "P50", s, chunk: 0, live: false, speed: 1 })).toBe(raceCaption("latency", { which: "P50", s, chunk: 0, live: false }));
		expect(raceCaption("latency", { which: "P50", s: 10000, chunk: 0, live: false, speed: 4 })).toBe("each crossing one operation at its P50 · 2,500× slow motion");
		expect(raceCaption("latency", { which: "P50", s: 50, chunk: 0, live: true, speed: 0.5 })).toBe("each crossing one operation drawn from the pooled histogram · 100× slow motion");
		expect(raceCaption("throughput", { which: "P50", s: 1, chunk: 2 ** 30, live: false, speed: 2 })).toBe("1 GiB per crossing · 2× faster than real time");
		expect(raceCaption("throughput", { which: "P50", s: 1, chunk: 2 ** 30, live: false, speed: 0.5 })).toBe("1 GiB per crossing · 2× slow motion");
	});

	test("a lane streaks when it is too fast to follow at the reader's speed, and stops when slowed", () => {
		expect(blurs(0.05)).toBe(true);
		expect(blurs(0.05, 0.25)).toBe(false);
		expect(blurs(0.5)).toBe(false);
		expect(blurs(0.5, 10)).toBe(true);
		expect(blurs(BLUR_S * 2, 2)).toBe(false);
		expect(blurs(BLUR_S * 2, 2.01)).toBe(true);
	});

	test("the speed scales the race's clock: a ball moved on by the frames at speed V crosses V times as often, and a change of speed keeps its place and count", () => {
		const run = (speeds: number[]) => {
			const r = runner(0, () => ({ dur: 0.5, tail: false }));
			let clock = 0;
			const counts: number[] = [];
			for (const v of speeds) {
				for (let f = 0; f < 60; f++) {
					clock += (1 / 60) * v;
					advance(r, clock, () => ({ dur: 0.5, tail: false }), true);
				}
				counts.push(r.n);
			}
			return counts;
		};
		expect(run([1])[0]).toBe(2);
		expect(run([4])[0]).toBe(8);
		// One second at 1×, then one at 4×: the counter goes on from 2, never back.
		expect(run([1, 4])).toEqual([2, 10]);
		expect(run([4, 0.5])).toEqual([8, 9]);
	});
});

describe("where the races are", () => {
	const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
	const data = siteData(tree);
	const shows = compareData(data.series, data.region, data.machines.map((m) => m.instanceType));

	test("the showdowns race the sections agreed, and none of x86 against Graviton or the network's round trips", () => {
		const raced = Object.fromEntries(SHOWDOWNS.map((s) => [s.slug, s.sections.filter((x) => x.race).map((x) => `${x.key}:${x.race}`)]));
		expect(raced).toEqual({
			"nvme-vs-ebs": ["read-idle:latency", "read-qd64:throughput", "write-idle:latency", "write-qd64:throughput"],
			s3: ["small:latency", "connection:latency", "throughput:throughput", "get-put:throughput", "large-object:throughput", "key-pool:throughput", "small-rps:throughput"],
			network: ["throughput:throughput"],
			"x86-vs-arm": [],
			"flagship-96-vcpu": [],
			"local-nvme": ["read-idle:latency", "write-idle:latency", "write-qd64:throughput", "read-qd64:throughput", "sequential:throughput", "sequential-256k:throughput"],
			"network-optimized": ["peer-throughput:throughput", "rtt:latency", "s3-regions:throughput"],
		});
		for (const show of shows) for (const section of show.sections) expect(section.race).toBe(SHOWDOWNS.find((s) => s.slug === show.slug)!.sections.find((s) => s.key === section.key)!.race ?? null);
	});

	test("a section's lanes are its entries with the figure, each keyed and coloured by its place in the section, as its row's swatch", () => {
		let lanes = 0;
		for (const show of shows)
			for (const section of show.sections) {
				const race = sectionRace(show, section);
				if (!section.race) {
					expect(race).toBeNull();
					continue;
				}
				if (!race) continue;
				expect(race.kind).toBe(section.race);
				expect(race.lanes.length).toBeGreaterThanOrEqual(2);
				for (const lane of race.lanes) {
					const i = Number(lane.key);
					expect(lane.label).toBe(section.entries[i]!.label);
					expect(lane.color).toBe(colorOf(i));
					lanes++;
				}
			}
		expect(lanes).toBeGreaterThan(0);
	});

	test("the operation pages race their checked rows only where they may", () => {
		for (const b of opBenchmarks(data.series)) {
			const op = opData(b, data.series, data.region, data.machines.map((m) => m.instanceType));
			const rows = op.checked.map((id) => op.rows.find((r) => r.id === id)!);
			const race = opRace(op, rows, (r) => r.id, () => "c");
			if (opRaceKind(op, rows) === null) expect(race).toBeNull();
			if (race) {
				expect(race.lanes.length).toBeGreaterThanOrEqual(2);
				const vs = race.lanes.map((l) => l.main.v);
				expect(Math.max(...vs) / Math.min(...vs)).toBeLessThanOrEqual(MAX_SPREAD);
			}
		}
	});

	test("/regions races one slow-motion factor for P50, P99 and P99.9, so a higher percentile is always slower on screen", () => {
		// S3 Aged Read-once GET from us-east-2, as the page once raced it at 20× (P50) and 5× (P99).
		const regions = ["us-east-2", "us-east-1", "eu-west-1"];
		const figs: [number, number, number | null][] = [
			[18e6, 40e6, 70e6],
			[33.49e6, 93.99e6, 160e6],
			[90e6, 210e6, null],
		];
		const cells = figs.map(([p50, p99, p99_9], j) => ({ id: `s${j}`, url: `u${j}`, method: "ops_v1", p50, p99, p99_9, rate: [1e9, 2e8, 5e8][j] }) as unknown as TimetableCell);
		const at = (pct: Pct) => {
			const r = regionRace({ measure: "aged", row: {}, regions, grid: [cells.map((c) => c[pct])], pct, from: 0, cell: (_f, j) => cells[j] ?? null })!;
			return { r, t: raceTiming(r, "main", false) };
		};
		const [p50, p99, p999] = PCTS.map((p) => at(p.id));
		expect(p50!.t.s).toBe(slowMotion(figs.flat().filter((v): v is number => v !== null)));
		expect(p99!.t.s).toBe(p50!.t.s);
		expect(p999!.t.s).toBe(p50!.t.s);
		expect(p50!.t.offer).toBe(p99!.t.offer);
		// Lane by lane, each higher percentile takes longer on screen; P99.9 races only the lanes that have one.
		expect(p50!.r.lanes.map((l) => l.key)).toEqual(["0", "1", "2"]);
		expect(p999!.r.lanes.map((l) => l.key)).toEqual(["0", "1"]);
		p50!.r.lanes.forEach((_, i) => expect(p99!.t.periods[i]!).toBeGreaterThan(p50!.t.periods[i]!));
		p999!.r.lanes.forEach((_, i) => expect(p999!.t.periods[i]!).toBeGreaterThan(p99!.t.periods[i]!));
		close(p99!.t.periods[1]! / p50!.t.periods[1]!, 93.99 / 33.49);
		// A throughput race keeps a chunk a crossing, and no span.
		const tp = regionRace({ measure: "throughput", row: {}, regions, grid: [[1e9, 2e8, 5e8]], pct: "p99", from: 0, cell: (_f, j) => cells[j] ?? null })!;
		expect(tp.kind).toBe("throughput");
		expect(tp.span).toBeUndefined();
	});

	test("/regions offers the race as a view", () => {
		expect(VIEWS.map((v) => v.id)).toContain("race");
		expect(VIEWS.find((v) => v.id === "race")!.pill).toBe("Race");
	});
});
