// The scratchpad (/math): a reader's napkin math on live LedgerMath figures. A catalog of
// operations (src/math/catalog.ts: each a row of the home timetable, its figures the Methods'),
// and a workload the reader composes from them: rows of serial operations, parallel fan-outs and
// data volumes, a request rate, and what they add up to per request and per month
// (src/math/math.ts). The sums are the reader's, not a Derivation of any Method, and the page says
// so first.
//
// Everything is in the page's chunk (scripts/math-page.ts) and prerendered with the first preset.
// A fan-out reads its operation's pooled histogram from the site's drawers pack (same origin,
// ../home/loader.ts), fetched once the page has loaded (or at the reader's first change, for one who
// asks to save data); until it is in, and for an operation with no histogram, the page says the
// analytical bound instead. Nothing is ever fetched from the data API. The workload lives in the
// address's fragment (#rows=…), written with replaceState as the reader changes it, so a link to
// the page opens the same scratchpad.
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { createLoader, savesData } from "../home/loader";
import { SortHead } from "../tables/SortHead";
import { type Order, sortRows } from "../tables/sort";
import {
	ASSUMPTIONS,
	CATALOG_SORTS,
	catalogCells,
	catalogDash,
	type CatalogSort,
	catalogSortValue,
	DEFAULT_WORKLOAD,
	decodeWorkload,
	encodeWorkload,
	estimates,
	EXCLUDED,
	FRAME_LEAD,
	FRAME_TEXT,
	MATH_GROUPS,
	MATH_PATH,
	MAX_N,
	MAX_ROWS,
	type MathOp,
	type Mode,
	MODES,
	modesOf,
	PRESETS,
	type Tally,
	tallyOf,
	type Traffic,
	type TrafficPer,
	trafficValue,
	type VolumeUnit,
	type Workload,
	workloadResult,
	type WorkRow,
} from "./math";

type Row = WorkRow & { id: number };

let nextId = 0;
const withIds = (rows: readonly WorkRow[]): Row[] => rows.map((r) => ({ ...r, id: nextId++ }));

/** DRAWERS: the address of the site's drawers pack, or null when the build made none (scripts/build.ts). */
export default function MathPage(props: { data: PageData; catalog: readonly MathOp[]; drawers?: string | null }) {
	const data = props.data;
	const ops = props.catalog;
	const byKey = new Map(ops.map((o) => [o.key, o]));
	const loader = createLoader(props.drawers);

	const [rows, setRows] = createSignal<Row[]>(withIds(DEFAULT_WORKLOAD.rows));
	const [traffic, setTraffic] = createSignal<Traffic>({ ...DEFAULT_WORKLOAD.traffic });
	const [preset, setPreset] = createSignal<string | null>(PRESETS[0]!.id);
	const [copied, setCopied] = createSignal("");
	// Whether the reader has changed anything: only then does the address say the workload.
	let dirty = false;

	const workload = (): Workload => ({ rows: rows().map(({ id: _id, ...r }) => r), traffic: traffic() });
	const tallies = (op: MathOp): Tally | null => {
		if (!op.url || !op.tally) return null;
		const held = loader.files()[op.url];
		return held?.state === "ok" ? tallyOf(held.file, op.tally) : null;
	};
	const result = createMemo(() => workloadResult(workload(), ops, tallies));
	const est = createMemo(() => estimates(workload(), result()));
	const link = createMemo(() => `${MATH_PATH}#${encodeWorkload(workload())}`);

	const write = () => {
		if (!dirty || typeof window === "undefined") return;
		history.replaceState(history.state, "", link());
	};
	const changed = () => {
		dirty = true;
		setCopied("");
		void loader.warm();
		queueMicrotask(write);
	};
	const update = (id: number, change: Partial<WorkRow>) => {
		setRows((now) =>
			now.map((r) => {
				if (r.id !== id) return r;
				const next = { ...r, ...change };
				const op = byKey.get(next.op);
				if (op && !modesOf(op).includes(next.mode)) next.mode = "serial";
				if (next.n > MAX_N[next.mode]) next.n = MAX_N[next.mode];
				return next;
			}),
		);
		setPreset(null);
		changed();
	};
	const remove = (id: number) => {
		setRows((now) => now.filter((r) => r.id !== id));
		setPreset(null);
		changed();
	};
	const add = () => {
		if (rows().length >= MAX_ROWS) return;
		setRows((now) => [...now, ...withIds([{ op: "s3-get", mode: "serial", n: 1, unit: "MiB" }])]);
		setPreset(null);
		changed();
	};
	const choose = (id: string) => {
		const p = PRESETS.find((x) => x.id === id);
		if (!p) return;
		setRows(withIds(p.workload.rows));
		setTraffic({ ...p.workload.traffic });
		setPreset(p.id);
		changed();
	};
	const count = (text: string, max: number): number | null => {
		if (!/^\d+$/.test(text.trim())) return null;
		const n = Number(text);
		return n >= 1 ? Math.min(n, max) : null;
	};

	onSettled(() => {
		// The address's workload, if it says one this page reads (anything else is ignored).
		const shared = decodeWorkload(window.location.hash, ops);
		if (shared) {
			setRows(withIds(shared.rows));
			setTraffic(shared.traffic);
			setPreset(PRESETS.find((p) => encodeWorkload(p.workload) === encodeWorkload(shared))?.id ?? null);
		}
		if (!savesData()) void loader.warm();
	});

	const copy = () => {
		const url = `${window.location.origin}${link()}`;
		const done = () => setCopied("Link copied");
		const failed = () => setCopied(url);
		if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(done, failed);
		else failed();
	};

	const opOptions = (selected: string) => (
		<For each={MATH_GROUPS}>
			{(group) => (
				<optgroup label={group}>
					<For each={ops.filter((o) => o.group === group)}>
						{(o) => (
							<option value={o.key} selected={o.key === selected}>
								{o.label}
							</option>
						)}
					</For>
				</optgroup>
			)}
		</For>
	);

	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page nm-page">
				<h1>Math</h1>
				<p class="op-sub">A napkin-math scratchpad: compose a request from live operations, and see what it adds up to in time and in dollars.</p>
				<p class="nm-frame">
					<strong>{FRAME_LEAD}</strong> {FRAME_TEXT}
				</p>

				<section class="nm-section" aria-labelledby="nm-presets">
					<h2 id="nm-presets">Presets</h2>
					<div class="pills nm-presets">
						<For each={PRESETS}>
							{(p) => (
								<button type="button" class="pill" data-preset={p.id} aria-pressed={preset() === p.id ? "true" : "false"} title={p.note} onClick={() => choose(p.id)}>
									{p.title}
								</button>
							)}
						</For>
					</div>
				</section>

				<section class="nm-section" aria-labelledby="nm-workload">
					<h2 id="nm-workload">Workload</h2>
					<p class="nm-hint">Each row is one step of a request; steps run one after another, and their percentiles are added, a rough heuristic rather than a bound.</p>
					<ol class="nm-rows">
						<For each={rows()} keyed={(r: Row) => r.id}>
							{(row, index) => {
								const op = () => byKey.get(row().op);
								const i = () => index();
								return (
									<li class="nm-row" data-row={row().op} data-mode={row().mode}>
										<div class="nm-inputs">
											<label class="nm-field nm-op">
												<span class="nm-name">Operation</span>
												<select class="fd-select" onChange={(e) => update(row().id, { op: e.currentTarget.value })}>
													{opOptions(row().op)}
												</select>
											</label>
											<label class="nm-field">
												<span class="nm-name">Mode</span>
												<select class="fd-select" onChange={(e) => update(row().id, { mode: e.currentTarget.value as Mode })}>
													<For each={MODES.filter((m) => !op() || modesOf(op()!).includes(m.mode))}>
														{(m) => (
															<option value={m.mode} selected={m.mode === row().mode}>
																{m.label}
															</option>
														)}
													</For>
												</select>
											</label>
											<label class="nm-field nm-qty">
												<span class="nm-name">{MODES.find((m) => m.mode === row().mode)!.noun}</span>
												<input
													type="number"
													inputmode="numeric"
													min="1"
													max={String(MAX_N[row().mode])}
													step="1"
													value={String(row().n)}
													onInput={(e) => {
														const n = count(e.currentTarget.value, MAX_N[row().mode]);
														if (n !== null) update(row().id, { n });
													}}
													onBlur={(e) => {
														// What was typed and not taken (blank, 0, out of bounds) gives way to the quantity the estimate uses.
														e.currentTarget.value = String(row().n);
													}}
												/>
											</label>
											<Show when={row().mode === "volume"}>
												<label class="nm-field">
													<span class="nm-name">Unit</span>
													<select class="fd-select" onChange={(e) => update(row().id, { unit: e.currentTarget.value as VolumeUnit })}>
														<option value="MiB" selected={row().unit === "MiB"}>
															MiB
														</option>
														<option value="GiB" selected={row().unit === "GiB"}>
															GiB
														</option>
													</select>
												</label>
											</Show>
											<button type="button" class="pill nm-remove" aria-label="Remove this row" onClick={() => remove(row().id)}>
												Remove
											</button>
										</div>
										<dl class="nm-out">
											<div>
												<dt>P50</dt>
												<dd data-est={`r${i()}-p50`}>{est()[`r${i()}-p50`]}</dd>
											</div>
											<div>
												<dt>P99</dt>
												<dd data-est={`r${i()}-p99`}>{est()[`r${i()}-p99`]}</dd>
											</div>
											<div>
												<dt>Per request</dt>
												<dd data-est={`r${i()}-cost`}>{est()[`r${i()}-cost`]}</dd>
											</div>
										</dl>
										<p class="nm-how" data-est={`r${i()}-how`}>
											{est()[`r${i()}-how`]}
										</p>
										<p class="nm-how" data-est={`r${i()}-costhow`}>
											{est()[`r${i()}-costhow`]}
										</p>
									</li>
								);
							}}
						</For>
					</ol>
					<Show when={rows().length === 0}>
						<p class="nm-hint">No rows: add one, or pick a preset.</p>
					</Show>
					<button type="button" class="pill nm-add" disabled={rows().length >= MAX_ROWS} onClick={add}>
						Add a row
					</button>
				</section>

				<section class="nm-section" aria-labelledby="nm-traffic">
					<h2 id="nm-traffic">Traffic</h2>
					<div class="nm-inputs">
						<label class="nm-field nm-qty">
							<span class="nm-name">Requests</span>
							<input
								type="number"
								min="0"
								step="any"
								value={String(traffic().value)}
								onInput={(e) => {
									const v = e.currentTarget.value.trim() === "" ? null : trafficValue(Number(e.currentTarget.value));
									if (v === null) return;
									setTraffic((t) => ({ ...t, value: v }));
									setPreset(null);
									changed();
								}}
								onBlur={(e) => {
									e.currentTarget.value = String(traffic().value);
								}}
							/>
						</label>
						<label class="nm-field">
							<span class="nm-name">Per</span>
							<select
								class="fd-select"
								onChange={(e) => {
									setTraffic((t) => ({ ...t, per: e.currentTarget.value as TrafficPer }));
									setPreset(null);
									changed();
								}}
							>
								<option value="s" selected={traffic().per === "s"}>
									second
								</option>
								<option value="month" selected={traffic().per === "month"}>
									month
								</option>
							</select>
						</label>
					</div>
				</section>

				<section class="nm-section nm-totals" aria-labelledby="nm-totals">
					<h2 id="nm-totals">Per request, and per month</h2>
					<dl class="nm-sum">
						<div>
							<dt>Sum of P50s</dt>
							<dd data-est="p50">{est().p50}</dd>
						</div>
						<div>
							<dt>Sum of P99s</dt>
							<dd data-est="p99">{est().p99}</dd>
						</div>
						<div>
							<dt>Cost per request</dt>
							<dd data-est="cost">{est().cost}</dd>
						</div>
						<div>
							<dt>Requests per month</dt>
							<dd data-est="requests">{est().requests}</dd>
						</div>
						<div>
							<dt>Monthly AWS cost</dt>
							<dd data-est="monthly">{est().monthly}</dd>
						</div>
					</dl>
					<p class="nm-hint" data-est="costed">
						{est().costed}
					</p>
					<Show when={rows().length > 0}>
						<ul class="nm-bill">
							<For each={rows()} keyed={(r: Row) => r.id}>
								{(row, index) => (
									<li>
										<span class="nm-bill-op">{byKey.get(row().op)?.label ?? row().op}</span>
										<span data-est={`r${index()}-month`}>{est()[`r${index()}-month`]}</span>
									</li>
								)}
							</For>
						</ul>
					</Show>
					<div class="nm-share">
						<button type="button" class="pill" onClick={copy}>
							Copy a link to this scratchpad
						</button>
						<Show when={copied()}>
							<span class="nm-copied" role="status">
								{copied()}
							</span>
						</Show>
					</div>
				</section>

				<section class="nm-section" aria-labelledby="nm-assume">
					<h2 id="nm-assume">What the totals assume</h2>
					<ul class="nm-list">
						<For each={ASSUMPTIONS}>{(a) => <li>{a}</li>}</For>
					</ul>
					<h2 class="nm-sub">What they leave out</h2>
					<ul class="nm-list">
						<For each={EXCLUDED}>{(a) => <li>{a}</li>}</For>
					</ul>
				</section>

				<section class="nm-section" aria-labelledby="nm-catalog">
					<h2 id="nm-catalog">Operations</h2>
					<p class="nm-hint">Each is one row of the home timetable, on the machine its Reference stack names: the figures are the Series', as the Methods derived them.</p>
					<For each={MATH_GROUPS}>
						{(group) => (
							<div class="nm-group">
								<h3>{group}</h3>
								<CatalogTable group={group} ops={ops.filter((o) => o.group === group)} />
							</div>
						)}
					</For>
				</section>
			</main>
			<Footer links={data.links} />
		</>
	);
}

/** A group's operations, in the catalog's order until a head is clicked. On a phone the rows are cards, and the heads a row of buttons above them that sort them alike. */
function CatalogTable(props: { group: string; ops: readonly MathOp[] }) {
	const [order, setOrder] = createSignal<Order<CatalogSort> | null>(null);
	const shown = createMemo(() => sortRows(props.ops, order(), catalogSortValue));
	return (
		<div class="nm-scroll" tabindex="0" role="region" aria-label={props.group}>
			<table class="nm-cat">
				<thead>
					<tr>
						<For each={CATALOG_SORTS}>
							{(sort) => (
								<SortHead col={sort.key} first={sort.first} order={order} onSort={setOrder} end={sort.key !== "op"} class={`c-${sort.key}`}>
									{sort.head}
								</SortHead>
							)}
						</For>
					</tr>
				</thead>
				<tbody>
					<For each={shown()}>
						{(o) => {
							const c = catalogCells(o);
							const dash = catalogDash(o);
							return (
								<tr data-op={o.key}>
									<th scope="row" data-label="Operation">
										<Show when={o.seriesId} fallback={<span>{o.label}</span>}>
											<a href={`/op/${o.benchmark}`}>{o.label}</a>
										</Show>
										<Show when={o.per}>{(p) => <span class="nm-per"> per {p()}</span>}</Show>
									</th>
									<td data-label="Machine">{o.machine ?? "—"}</td>
									<td data-label="P50" title={c.p50?.title ?? dash.p50}>
										{c.p50?.text ?? "—"}
									</td>
									<td data-label="P99" title={c.p99?.title ?? dash.p99}>
										{c.p99?.text ?? "—"}
									</td>
									<td data-label="P99/P50" title={c.tail?.title ?? dash.tail}>
										{c.tail?.text ?? "—"}
									</td>
									<td data-label="Rate" title={c.rate?.title ?? dash.rate}>
										{c.rate?.text ?? "—"}
									</td>
									<td data-label="Unit cost" title={c.cost?.title ?? dash.cost}>
										{c.cost?.text ?? "—"}
									</td>
								</tr>
							);
						}}
					</For>
				</tbody>
			</table>
		</div>
	);
}
