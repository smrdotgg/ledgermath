// The machine directory (/machines): one row per instance type the newest price file names, its
// facts in AWS's words, its On-Demand price, and three figures of the home timetable on it (memory,
// local NVMe, S3), each said as the timetable says it (./said.ts). Filters by architecture and by
// instance store, and an order by any column, all on the page: everything is rendered into it by
// the build (its route's chunk, scripts/machine-pages.ts); nothing is fetched. Each row leads to
// the type's profile (/machines/<instance type>).
import { useNavigate } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { type Arch, DIRECTORY_FIGURES, type DirectoryEntry, type DirectoryFigure, machinePath } from "../data/machines";
import { Figure } from "./Figure";
import { archLabel, DIRECTORY_CAPTION, directoryCell, priceFig, sortValue, spotWhy } from "./said";

type Order = "name" | "price" | DirectoryFigure;
const ORDERS: readonly { key: Order; label: string }[] = [
	{ key: "name", label: "Name" },
	{ key: "price", label: "$/hr" },
	...DIRECTORY_FIGURES.map((f) => ({ key: f.key, label: f.head })),
];

export default function MachinesIndex(props: { data: PageData; entries: readonly DirectoryEntry[] }) {
	const data = props.data;
	const navigate = useNavigate();
	const [arch, setArch] = createSignal<Arch | "all">("all");
	const [disk, setDisk] = createSignal<"all" | "nvme">("all");
	const [order, setOrder] = createSignal<Order>("price");
	const shown = createMemo(() => {
		const rows = props.entries.filter((e) => (arch() === "all" || e.facts.arch === arch()) && (disk() === "all" || e.facts.localDisk));
		const by = order();
		if (by === "name") return [...rows].sort((a, b) => a.facts.instanceType.localeCompare(b.facts.instanceType));
		// The page's order (cheapest first) breaks ties, and a dash sorts last.
		return rows
			.map((e, i) => ({ e, i, v: sortValue(e, by) }))
			.sort((a, b) => (a.v === null ? (b.v === null ? a.i - b.i : 1) : b.v === null ? -1 : a.v - b.v || a.i - b.i))
			.map((x) => x.e);
	});
	const pill = <T,>(value: T, now: () => T, set: (v: T) => void, label: string) => (
		<button type="button" class="pill" aria-pressed={now() === value ? "true" : "false"} onClick={() => set(value)}>
			{label}
		</button>
	);

	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page mc-page">
				<h1>Machines</h1>
				<p class="op-sub">Every machine type LedgerMath runs on: AWS's facts and On-Demand price from the newest price file, and three figures of the timetable on each · AWS {data.region} · prices {data.priceDate}</p>
				<div class="controls op-controls">
					<div class="control">
						<span class="control-name" id="f-arch">
							Arch
						</span>
						<div class="pills" role="group" aria-labelledby="f-arch">
							{pill<Arch | "all">("all", arch, setArch, "All")}
							{pill<Arch | "all">("x86_64", arch, setArch, "x86_64")}
							{pill<Arch | "all">("arm64", arch, setArch, "arm64")}
						</div>
					</div>
					<div class="control">
						<span class="control-name" id="f-disk">
							Local NVMe
						</span>
						<div class="pills" role="group" aria-labelledby="f-disk">
							{pill<"all" | "nvme">("all", disk, setDisk, "All")}
							{pill<"all" | "nvme">("nvme", disk, setDisk, "With NVMe")}
						</div>
					</div>
					<div class="control">
						<span class="control-name" id="f-order">
							Sort
						</span>
						<div class="pills" role="group" aria-labelledby="f-order">
							<For each={ORDERS}>{(o) => pill<Order>(o.key, order, setOrder, o.label)}</For>
						</div>
					</div>
				</div>
				<div class="scroll op-scroll" tabindex="0" role="region" aria-label="Machines">
					<table class="optbl mctbl">
						<thead>
							<tr>
								<th scope="col" aria-sort={order() === "name" ? "ascending" : undefined}>
									Machine
								</th>
								<th scope="col" class="variant">
									Arch
								</th>
								<th scope="col">vCPU</th>
								<th scope="col">RAM</th>
								<th scope="col" class="variant">
									Local disk
								</th>
								<th scope="col" aria-sort={order() === "price" ? "ascending" : undefined}>
									$/hr
								</th>
								<th scope="col">Spot</th>
								<For each={DIRECTORY_FIGURES}>
									{(f) => (
										<th scope="col" aria-sort={order() === f.key ? (f.key === "memory" ? "descending" : "ascending") : undefined}>
											{f.head}
										</th>
									)}
								</For>
							</tr>
						</thead>
						<tbody>
							<For each={shown()}>
								{(e) => {
									const f = e.facts;
									return (
										<tr
											class="row can"
											data-machine={f.instanceType}
											onClick={(event) => {
												if (!(event.target as Element).closest("a")) navigate(machinePath(f.instanceType));
											}}
										>
											<th scope="row" class="lead">
												<a href={machinePath(f.instanceType)}>{f.instanceType}</a>
											</th>
											<td class="variant">{archLabel(f)}</td>
											<td class="num">{f.vcpu}</td>
											<td class="num">{f.memory}</td>
											<td class="variant">
												<span class={f.localDisk ? undefined : "muted"}>{f.storage}</span>
											</td>
											<td class="num">
												<Figure cell={priceFig(f)} />
											</td>
											<td class="num">
												<Figure cell={{ why: spotWhy(f.instanceType, e.spot) }} />
											</td>
											<For each={DIRECTORY_FIGURES}>
												{(fig) => (
													<td class="num">
														<Figure cell={directoryCell(e, fig.key)} />
													</td>
												)}
											</For>
										</tr>
									);
								}}
							</For>
						</tbody>
					</table>
				</div>
				<Show when={shown().length === 0}>
					<p class="op-empty muted">No machine type matches these filters.</p>
				</Show>
				<p class="mc-caption muted">{DIRECTORY_CAPTION}</p>
			</main>
			<Footer links={data.links} />
		</>
	);
}
