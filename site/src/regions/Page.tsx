// Between Regions: one measurement from each of seven AWS Regions (rows: where the EC2 machine
// ran) to each of the seven (columns: where the S3 bucket or the TCP listener is), on one machine
// type. Every figure is a cell of ../data's regions (src/data/regions.ts says which Series), said
// in another unit at most. A cell's shade is drawing only: its value's place between the matrix's
// least and greatest, on a log scale. A cell opens the same drawer as the timetable's rows.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import { benchmarkDocsUrl, type MatrixKey, type PageData, type RegionsData, type TimetableCell } from "../data";
import { duration, exactly, rate, said } from "../home/format";
import { createLoader, createNearby, Inspector } from "../home/Inspector";

type Metric = "throughput" | "latency" | "rtt";
type Pct = "p50" | "p99";

const isCell = (c: unknown): c is TimetableCell => !!c && typeof c === "object" && "id" in c;

/** Short names for the column heads, where seven Regions must fit across a phone. */
const SHORT: Record<string, string> = {
	"us-east-2": "use2",
	"us-east-1": "use1",
	"us-west-2": "usw2",
	"eu-west-1": "euw1",
	"eu-central-1": "euc1",
	"ap-northeast-1": "apne1",
	"ap-southeast-1": "apse1",
};

export default function RegionsPage(props: { data: PageData; regions: RegionsData }) {
	const data = props.data;
	const { regions, matrices, machine } = props.regions;
	const host = data.machines.find((m) => m.instanceType === machine) ?? data.machines[0]!;
	const loader = createLoader();

	const [metric, setMetric] = createSignal<Metric>("throughput");
	const [conns, setConns] = createSignal<16 | 64>(16);
	const [connection, setConnection] = createSignal<"reused" | "new">("reused");
	const [pct, setPct] = createSignal<Pct>("p50");
	const [picked, setPicked] = createSignal<{ from: number; to: number } | null>(null);

	const key = (): MatrixKey => (metric() === "throughput" ? (conns() === 16 ? "s3-throughput-16" : "s3-throughput-64") : metric() === "latency" ? `s3-get-${connection()}` : "tcp-rtt");
	const matrix = createMemo(() => matrices.find((m) => m.key === key())!);
	const cellAt = (from: number, to: number) => {
		const c = matrix().cells[from]?.[to];
		return isCell(c) ? c : null;
	};
	/** The figure a cell shows: the median rate, or the chosen percentile. */
	const value = (c: TimetableCell | null): number | null => (!c ? null : metric() === "throughput" ? c.rate : pct() === "p50" ? c.p50 : c.p99);
	const said_ = (c: TimetableCell | null) => {
		const v = value(c);
		if (v === null) return null;
		return metric() === "throughput" ? rate(v) : duration(v, matrix().row, 3);
	};
	const range = createMemo(() => {
		const vs = matrix().cells.flatMap((row) => row.map((c) => value(isCell(c) ? c : null))).filter((v): v is number => v !== null && v > 0);
		return vs.length ? { lo: Math.log(Math.min(...vs)), hi: Math.log(Math.max(...vs)) } : null;
	});
	/** Drawing only: 4% to 34% of the text colour, by the value's place on a log scale. */
	const shade = (v: number | null) => {
		const r = range();
		if (v === null || v <= 0 || !r) return undefined;
		const share = r.hi > r.lo ? (Math.log(v) - r.lo) / (r.hi - r.lo) : 1;
		return `color-mix(in srgb, var(--fg) ${(4 + share * 30).toFixed(1)}%, transparent)`;
	};
	const pick = (from: number, to: number) => {
		const now = picked();
		setPicked(now && now.from === from && now.to === to ? null : { from, to });
	};
	// The shown matrix's Series files, fetched ahead once the matrix is near the viewport (and the
	// next matrix's when the measure changes), a hovered or focused cell's first, so that a cell
	// opens at once.
	const nearby = createNearby();
	const [near, setNear] = createSignal(false);
	createEffect(
		() => (near() ? matrix().cells.flatMap((row) => row.flatMap((c) => (isCell(c) ? [c.url] : []))) : []),
		(urls) => loader.prefetch(urls, "low"),
	);
	const soon = (from: number, to: number) => {
		const c = cellAt(from, to);
		if (c) loader.prefetch([c.url], "high");
	};
	const detail = createMemo(() => {
		const p = picked();
		const c = p ? cellAt(p.from, p.to) : null;
		return p && c ? [{ ...p, cell: c, row: matrix().row }] : [];
	});

	return (
		<>
			<Header links={data.links} />
			<main class="wrap regions">
				<div class="rg-top">
					<h1>Between Regions</h1>
					<p class="note">
						From a {machine} in each Region · AWS
					</p>
				</div>

				<div class="controls">
					<div class="control">
						<span class="control-name" id="rg-metric">
							Measure
						</span>
						<div class="pills" role="group" aria-labelledby="rg-metric">
							<button type="button" class="pill" aria-pressed={metric() === "throughput" ? "true" : "false"} onClick={() => setMetric("throughput")}>
								S3 GET throughput
							</button>
							<button type="button" class="pill" aria-pressed={metric() === "latency" ? "true" : "false"} onClick={() => setMetric("latency")}>
								S3 GET latency
							</button>
							<button type="button" class="pill" aria-pressed={metric() === "rtt" ? "true" : "false"} onClick={() => setMetric("rtt")}>
								TCP RTT
							</button>
						</div>
					</div>
					<div class="control">
						<span class="control-name" id="rg-option">
							{metric() === "throughput" ? "Conns" : metric() === "latency" ? "Connection" : "Percentile"}
						</span>
						<div class="pills" role="group" aria-labelledby="rg-option">
							<Show when={metric() === "throughput"}>
								<button type="button" class="pill" aria-pressed={conns() === 16 ? "true" : "false"} onClick={() => setConns(16)}>
									16
								</button>
								<button type="button" class="pill" aria-pressed={conns() === 64 ? "true" : "false"} onClick={() => setConns(64)}>
									64
								</button>
							</Show>
							<Show when={metric() === "latency"}>
								<button type="button" class="pill" aria-pressed={connection() === "reused" ? "true" : "false"} onClick={() => setConnection("reused")}>
									reused
								</button>
								<button type="button" class="pill" aria-pressed={connection() === "new" ? "true" : "false"} onClick={() => setConnection("new")}>
									new
								</button>
							</Show>
							<Show when={metric() !== "throughput"}>
								<button type="button" class="pill" aria-pressed={pct() === "p50" ? "true" : "false"} onClick={() => setPct("p50")}>
									P50
								</button>
								<button type="button" class="pill" aria-pressed={pct() === "p99" ? "true" : "false"} onClick={() => setPct("p99")}>
									P99
								</button>
							</Show>
						</div>
					</div>
				</div>

				<p class="rg-what">
					{matrix().row.label}
					{metric() === "throughput" ? " · 16 MiB objects · median rate" : ` · ${pct().toUpperCase()}`}
				</p>

				<div class="scroll rg-scroll" tabindex="0" role="region" aria-label="From each Region to each">
					<table class="mx" ref={(el: HTMLTableElement) => nearby(el, () => setNear(true))}>
						<thead>
							<tr>
								<th scope="col" class="mx-corner">
									<span>From ↓</span> <span>To →</span>
								</th>
								<For each={regions}>
									{(r) => (
										<th scope="col" title={r}>
											<span class="long">{r}</span>
											<span class="short">{SHORT[r] ?? r}</span>
										</th>
									)}
								</For>
							</tr>
						</thead>
						<tbody>
							<For each={regions}>
								{(from, i) => (
									<tr>
										<th scope="row">{from}</th>
										<For each={regions}>
											{(to, j) => {
												const c = () => cellAt(i(), j());
												const s = () => said_(c());
												const on = () => picked()?.from === i() && picked()?.to === j();
												return (
													<td class={{ same: i() === j() }}>
														<button
															type="button"
															class="mx-cell"
															disabled={!c()}
															aria-pressed={on() ? "true" : "false"}
															style={{ background: shade(value(c())) }}
															title={s() ? `${from} → ${to}: ${exactly(s()!)}` : `${from} → ${to}: ${c() ? "no figure yet" : "not measured"}`}
															onClick={() => pick(i(), j())}
															onPointerEnter={() => soon(i(), j())}
															onFocus={() => soon(i(), j())}
														>
															{s() ? (
																<>
																	{s()!.short} <span class="u">{s()!.unit}</span>
																</>
															) : (
																<span class="dash">—</span>
															)}
														</button>
													</td>
												);
											}}
										</For>
									</tr>
								)}
							</For>
						</tbody>
					</table>
				</div>

				<For each={detail()}>
					{(d) => (
						<section class="rg-detail" aria-label={`${regions[d.from]} → ${regions[d.to]}`}>
							<div class="rg-detail-head">
								<h2>
									{regions[d.from]} → {regions[d.to]}
								</h2>
								<button type="button" class="link" onClick={() => setPicked(null)}>
									Close
								</button>
							</div>
							<Inspector row={d.row} cell={() => d.cell} host={() => host} loader={loader} docs={benchmarkDocsUrl(d.row.benchmark)} />
						</section>
					)}
				</For>
			</main>
			<Footer links={data.links} />
		</>
	);
}
