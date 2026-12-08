// One machine type's profile (/machines/<instance type>): its facts in AWS's words (the newest price
// file), its On-Demand price, what is known of its Spot price, the Availability Zones its Series ran
// in, and every operation of the home timetable on it, grouped by subsystem, each figure said as the
// timetable says it (./said.ts) and each operation linked to its page (/op/<benchmark>) where the
// site has one. Rows the type is not measured on, and not usually, are named under their group;
// a type with no Series yet says so, and every row's dash says why. Then every benchmark with a
// Series on the type. Everything is rendered into the page by the build (its route's chunk,
// scripts/machine-pages.ts); nothing is fetched.
import { createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { isMachineCell, type MachineProfile, MACHINES_PATH, type ProfileRow, tierOf } from "../data/machines";
import { Flags, WindowSwitch } from "../windows";
import { opPath } from "../data/ops";
import { Figure } from "./Figure";
import { SortHead } from "../tables/SortHead";
import { type Order, sortRows } from "../tables/sort";
import { archLabel, pendingNote, PROFILE_SORTS, type ProfileSort, profileCells, profileSortValue, priceFig, probeFig, probeLine, seriesCount, spotCell } from "./said";

export default function MachinePage(props: { data: PageData; profile: MachineProfile }) {
	const data = props.data;
	const p = props.profile;
	const f = p.facts;
	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page mc-page">
				<div class="op-top">
					<a href={MACHINES_PATH}>← All machines</a>
					<span>
						AWS {data.region} · prices {data.priceDate}
					</span>
				</div>
				<h1>{f.instanceType}</h1>
				<WindowSwitch info={data.windows} />
				<p class="op-sub">
					<span>{f.processor}</span> · <span>{archLabel(f)}</span>
				</p>
				<dl class="mc-facts">
					<div data-fact="arch">
						<dt>Architecture</dt>
						<dd>{archLabel(f)}</dd>
					</div>
					<div data-fact="vcpu">
						<dt>vCPU</dt>
						<dd>{f.vcpu}</dd>
					</div>
					<div data-fact="memory">
						<dt>Memory</dt>
						<dd>{f.memory}</dd>
					</div>
					<div data-fact="storage">
						<dt>Local disk</dt>
						<dd>{f.storage}</dd>
					</div>
					<div data-fact="clock">
						<dt>Clock</dt>
						<dd>{f.clockSpeed}</dd>
					</div>
					<div data-fact="network">
						<dt>Network</dt>
						<dd>{f.network}</dd>
					</div>
					<div data-fact="price">
						<dt>On-Demand</dt>
						<dd>
							<Figure cell={priceFig(f)} />
						</dd>
					</div>
					<div data-fact="spot">
						<dt>Spot</dt>
						<dd>
							<Figure cell={spotCell(f.instanceType, p.spot)} />
							<For each={p.spot.probes}>
								{(probe) => (
									<span class="mc-probe" data-probe={probe.id}>
										<span>{probeLine(probe)}</span> <Figure cell={probeFig(probe)} /> <a href={opPath("ec2_launch_probe")}>ec2_launch_probe</a>
									</span>
								)}
							</For>
						</dd>
					</div>
					<div data-fact="zones">
						<dt>Zones</dt>
						<dd>
							<Show when={f.zones.length > 0} fallback={<span class="muted">none yet</span>}>
								<For each={f.zones}>
									{(z) => (
										<span class="mc-zone">
											<span class="muted">{z.region}</span>
											<For each={z.azs}>{(az) => <span>{az}</span>}</For>
										</span>
									)}
								</For>
							</Show>
						</dd>
					</div>
					<div data-fact="series">
						<dt>Series</dt>
						<dd>{seriesCount(f.series)}</dd>
					</div>
				</dl>
				<Show when={f.series === 0}>
					<p class="mc-pending">{pendingNote(f.instanceType)}</p>
				</Show>

				<For each={p.groups}>
					{(group) => (
						<section class="cmp-section" id={group.key} aria-labelledby={`h-${group.key}`}>
							<div class="cmp-section-head">
								<h2 id={`h-${group.key}`}>{group.title}</h2>
							</div>
							<Show when={group.rows.length > 0}>
								<div class="scroll op-scroll" tabindex="0" role="region" aria-label={group.title}>
									<ProfileTable rows={group.rows} />
								</div>
							</Show>
							<Show when={group.elsewhere.length > 0}>
								<p class="mc-elsewhere muted">
									<span>Not measured on this machine:</span> <span>{group.elsewhere.join(" · ")}</span>
								</p>
							</Show>
						</section>
					)}
				</For>

				<Show when={p.benchmarks.length > 0}>
					<section class="cmp-section" id="benchmarks" aria-labelledby="h-benchmarks">
						<div class="cmp-section-head">
							<h2 id="h-benchmarks">Every benchmark on this machine</h2>
							<span class="muted">each one's Series side by side on its own page</span>
						</div>
						<ul class="mc-benchmarks">
							<For each={p.benchmarks}>
								{(b) => (
									<li data-benchmark={b.benchmark}>
										<Show when={b.linked} fallback={<span>{b.benchmark}</span>}>
											<a href={opPath(b.benchmark)}>{b.benchmark}</a>
										</Show>
										<span class="muted">{seriesCount(b.series)}</span>
									</li>
								)}
							</For>
						</ul>
					</section>
				</Show>
			</main>
			<Footer links={data.links} />
		</>
	);
}

/** A group's rows on the type, in the timetable's order until a head is clicked. */
function ProfileTable(props: { rows: readonly ProfileRow[] }) {
	const [order, setOrder] = createSignal<Order<ProfileSort> | null>(null);
	const shown = createMemo(() => sortRows(props.rows, order(), profileSortValue));
	return (
		<table class="optbl mcprof">
			<thead>
				<tr>
					<For each={PROFILE_SORTS}>
						{(sort) => (
							<SortHead col={sort.key} first={sort.first} order={order} onSort={setOrder} class={sort.key === "variant" ? "variant" : undefined} end={sort.key !== "op" && sort.key !== "variant"}>
								{sort.head}
							</SortHead>
						)}
					</For>
				</tr>
			</thead>
			<tbody>
				<For each={shown()}>
					{(row) => {
						const cells = profileCells(row);
						const tier = tierOf(row.subsystem);
						const p99 = cells.p99;
						return (
							<tr class={{ row: true, dim: !("short" in cells.p50) }} data-row={row.key}>
								<th scope="row" class="lead">
									<Show when={row.linked} fallback={<span>{row.label}</span>}>
										<a href={opPath(row.benchmark)}>{row.label}</a>
									</Show>
								</th>
								<td class="variant">
									<span class="badges">
										<Show when={tier}>
											<span class="badge tier">{tier}</span>
										</Show>
										<For each={row.badges}>{(b) => <span class="badge">{b}</span>}</For>
									</span>
								</td>
								<td class="num">
									{isMachineCell(row.cell) && <Flags flags={row.cell.flags} sid={row.cell.id} context={row.label} />}
									<Figure cell={cells.p50} />
								</td>
								<td class={{ num: true, wide: "short" in p99 && !!p99.wide }}>
									{"short" in p99 ? (
										<span title={p99.title}>
											{p99.short} <span class="u">{p99.unit}</span>
											<Show when={p99.mult}>
												<span class="mult">{p99.mult}</span>
											</Show>
										</span>
									) : (
										<Figure cell={p99} />
									)}
								</td>
								<td class="num">
									<Figure cell={cells.rate} />
								</td>
								<td class="num">
									<Figure cell={cells.cost} />
								</td>
								<td class="num runs-n">
									<Figure cell={cells.runs} />
								</td>
							</tr>
						);
					}}
				</For>
			</tbody>
		</table>
	);
}
