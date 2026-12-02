/**
 * Operation-First "Speed of Light" Timetable.
 *
 * Displays ~33 curated real operations grouped across 6 hardware/cloud
 * subsystems (CPU & Memory, Operating System, Local NVMe SSD, Networked Disk
 * (EBS), Network, Object Storage (S3)) with:
 *  - Slice picker (Reference Stack default, or pinned to any single EC2 type)
 *  - Raw / $/perf toggle (Unit Cost verbatim from economics_v1, zero layout shift)
 *  - Subsystem filter pills
 *  - Strictly factual <StateBadge /> pills (ADR-0004)
 *  - Wide-tail P99/P50 >= 2x highlighting
 *  - Inline progressive-disclosure <RowInspector /> drawer fetching live Series JSON
 */

import { createMemo, For, Show } from "solid-js";
import {
	formatCount,
	type PageMachine,
	type SubsystemId,
	type TimetableCell,
	type TimetableData,
	type TimetableRow,
} from "../data";
import {
	formatRateOrIops,
	formatUnitCost,
	hourlyPrice,
	methodLabel,
	showDuration,
	tailMultiplier,
} from "./format";
import { RowInspector } from "./RowInspector";

export type SliceId = "reference" | string;
export type FilterId = "all" | SubsystemId;

function StateBadge(props: { text: string }) {
	return <span class="state-badge">{props.text}</span>;
}

function p50Tooltip(row: TimetableRow, cell: TimetableCell): string {
	if (cell.p50Ns === null) return cell.absentReason ?? row.pendingReason;
	const per = cell.method === "runs_v1" ? row.per : undefined;
	const p50 = showDuration(cell.p50Ns, per, 6);
	const parts: string[] = [
		`P50: ${p50.full} ${p50.unit} (${methodLabel(cell.method)})`,
		row.repetition,
	];
	if (cell.opCount !== null) {
		parts.push(`${formatCount(cell.opCount).full} timed ops across ${formatCount(cell.countedRuns).full} Runs.`);
	} else {
		const p5 = cell.p5Ns !== null ? showDuration(cell.p5Ns, per, 4) : null;
		const p95 = cell.p95Ns !== null ? showDuration(cell.p95Ns, per, 4) : null;
		if (p5 && p95) parts.push(`Cross-Run P5 ${p5.full} ${p5.unit}, P95 ${p95.full} ${p95.unit}.`);
		parts.push(`${formatCount(cell.countedRuns).full} counted Runs.`);
	}
	return parts.join("\n");
}

function p99Tooltip(row: TimetableRow, cell: TimetableCell | null, mult: { label: string; ratio: number } | null): string {
	if (!cell) return row.pendingReason;
	if (cell.p99Ns === null) {
		if (cell.method === "runs_v1") {
			return "Loop benchmark: runs v1 publishes cross-Run medians, not per-operation tail percentiles.";
		}
		if (cell.p50Ns === null) return cell.absentReason ?? row.pendingReason;
		return "Fewer than 100 timed operations in pool (support rule requires >= 100 for P99).";
	}
	const p99 = showDuration(cell.p99Ns, undefined, 6);
	const lines = [`P99: ${p99.full} ${p99.unit} (${methodLabel(cell.method)})`];
	if (mult) lines.push(`Tail spread: P99 / P50 = ${mult.ratio.toFixed(2)}×`);
	if (cell.opCount !== null) lines.push(`${formatCount(cell.opCount).full} pooled operations.`);
	return lines.join("\n");
}

function hostTooltip(instanceType: string, machine: PageMachine | undefined): string {
	if (!machine) return instanceType;
	return `${machine.instanceType}: ${machine.vcpu} vCPU, ${machine.memory}, ${machine.processor}. ${machine.price.description}.`;
}

export function Timetable(props: {
	timetable: TimetableData;
	machines: readonly PageMachine[];
	region: string;
	slice: SliceId;
	onSliceChange: (slice: SliceId) => void;
	showCost: boolean;
	onShowCostChange: (show: boolean) => void;
	filter: FilterId;
	onFilterChange: (filter: FilterId) => void;
	openRowId: string | null;
	onToggleRow: (rowId: string) => void;
	onCloseInspector: () => void;
	resolveCell: (row: TimetableRow) => TimetableCell | null;
}) {
	const machineByType = createMemo(() => {
		const map = new Map<string, PageMachine>();
		for (const m of props.machines) map.set(m.instanceType, m);
		return map;
	});

	const pinnedMachine = createMemo(() =>
		props.slice === "reference" ? null : (machineByType().get(props.slice) ?? null),
	);

	const visibleSubsystems = createMemo(() => {
		const f = props.filter;
		return f === "all"
			? props.timetable.subsystems
			: props.timetable.subsystems.filter((s) => s.id === f);
	});

	const countBySubsystem = createMemo(() => {
		const counts = new Map<SubsystemId, number>();
		for (const r of props.timetable.rows) {
			counts.set(r.subsystem, (counts.get(r.subsystem) ?? 0) + 1);
		}
		return counts;
	});

	const colCount = () => (props.showCost ? 6 : 5);

	return (
		<section class="numbers timetable-section" aria-labelledby="numbers">
			<div class="timetable-header">
				<div>
					<h2 id="numbers">Speed of light timetable</h2>
					<p class="note">
						AWS {props.region} · deterministic daily Runs. Click any row to inspect its live histogram and provenance.
					</p>
				</div>

				<div class="controls-right">
					<label class="slice-picker">
						<span class="control-label">Slice</span>
						<select
							aria-label="Select machine slice"
							value={props.slice}
							onChange={(e) => props.onSliceChange(e.currentTarget.value)}
						>
							<option value="reference">Reference Stack</option>
							<For each={props.machines}>
								{(m) => (
									<option value={m.instanceType}>
										{m.instanceType} ({hourlyPrice(m.price.usdPerHour)})
									</option>
								)}
							</For>
						</select>
					</label>

					<div class="seg-toggle" role="group" aria-label="Display mode">
						<button
							type="button"
							class={!props.showCost ? "is-active" : ""}
							aria-pressed={!props.showCost ? "true" : "false"}
							onClick={() => props.onShowCostChange(false)}
						>
							Raw
						</button>
						<button
							type="button"
							class={props.showCost ? "is-active" : ""}
							aria-pressed={props.showCost ? "true" : "false"}
							onClick={() => props.onShowCostChange(true)}
						>
							$/perf
						</button>
					</div>
				</div>
			</div>

			<div class="controls-bar">
				<div class="filter-pills" role="group" aria-label="Filter by subsystem">
					<button
						type="button"
						class={`filter-pill${props.filter === "all" ? " is-active" : ""}`}
						aria-pressed={props.filter === "all" ? "true" : "false"}
						onClick={() => props.onFilterChange("all")}
					>
						All <span class="pill-count">{props.timetable.rows.length}</span>
					</button>
					<For each={props.timetable.subsystems}>
						{(sub) => (
							<button
								type="button"
								class={`filter-pill${props.filter === sub.id ? " is-active" : ""}`}
								aria-pressed={props.filter === sub.id ? "true" : "false"}
								onClick={() => props.onFilterChange(sub.id)}
							>
								{sub.pill} <span class="pill-count">{countBySubsystem().get(sub.id) ?? 0}</span>
							</button>
						)}
					</For>
				</div>

				<Show when={pinnedMachine()}>
					{(m) => (
						<p class="slice-spec muted">
							{m().vcpu} vCPU · {m().memory} · {m().processor} · {hourlyPrice(m().price.usdPerHour)}
						</p>
					)}
				</Show>
			</div>

			<div class="scroll timetable-scroll" tabindex="0" role="region" aria-label="Speed of light benchmark timetable">
				<table class={`timetable${props.showCost ? " with-cost" : ""}`}>
					<thead>
						<tr>
							<th scope="col" class="col-op">
								Operation
							</th>
							<th scope="col" class="col-p50">
								P50
							</th>
							<th scope="col" class="col-p99">
								P99 (Tail)
							</th>
							<th scope="col" class="col-rate">
								Rate / IOPS
							</th>
							<Show when={props.showCost}>
								<th scope="col" class="col-cost">
									Unit Cost
								</th>
							</Show>
							<th scope="col" class="col-host">
								Host
							</th>
						</tr>
					</thead>

					<For each={visibleSubsystems()}>
						{(sub) => {
							const subRows = createMemo(() =>
								props.timetable.rows.filter((r) => r.subsystem === sub.id),
							);
							return (
								<tbody>
									<tr class="section">
										<th scope="rowgroup" colspan={colCount()}>
											<span>{sub.title}</span>
										</th>
									</tr>

									<For each={subRows()}>
										{(row) => {
											const cell = createMemo(() => props.resolveCell(row));
											const isOpen = () => props.openRowId === row.id && cell() !== null;
											const hasData = () => {
												const c = cell();
												return c !== null && c.p50Ns !== null;
											};
											const isInteractive = () => cell() !== null;

											const p50Shown = createMemo(() => {
												const c = cell();
												if (!c || c.p50Ns === null) return null;
												return showDuration(c.p50Ns, c.method === "runs_v1" ? row.per : undefined, 3);
											});

											const p99Shown = createMemo(() => {
												const c = cell();
												if (!c || c.p99Ns === null) return null;
												return showDuration(c.p99Ns, undefined, 3);
											});

											const mult = createMemo(() => {
												const c = cell();
												if (!c) return null;
												return tailMultiplier(c.p50Ns, c.p99Ns);
											});

											const rateShown = createMemo(() => {
												const c = cell();
												return c ? formatRateOrIops(c) : null;
											});

											const costShown = createMemo(() => {
												const c = cell();
												return c?.unitCost ? formatUnitCost(c.unitCost) : null;
											});

											const absentTip = createMemo(() => {
												const c = cell();
												if (c?.absentReason) return c.absentReason;
												if (props.slice !== "reference") {
													return `Not measured on ${props.slice} in this tree. ${row.pendingReason}`;
												}
												return row.pendingReason;
											});

											const allBadges = createMemo(() => {
												const c = cell();
												return c && c.extraBadges.length > 0 ? [...row.badges, ...c.extraBadges] : row.badges;
											});

											const hostLabel = () => {
												const c = cell();
												if (c) return c.instanceType;
												if (props.slice !== "reference") return props.slice;
												return row.expectedHost ?? "—";
											};

											const handleActivate = () => {
												if (!isInteractive()) return;
												props.onToggleRow(row.id);
											};

											return (
												<>
													<tr
														id={`row-${row.id}`}
														class={`tt-row${isInteractive() ? " is-clickable" : ""}${!hasData() ? " is-absent" : ""}${isOpen() ? " is-open" : ""}`}
														tabindex={isInteractive() ? 0 : undefined}
														aria-expanded={isInteractive() ? (isOpen() ? "true" : "false") : undefined}
														onClick={handleActivate}
														onKeyDown={(e) => {
															if (!isInteractive()) return;
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																handleActivate();
															} else if (e.key === "Escape" && isOpen()) {
																e.preventDefault();
																props.onCloseInspector();
															}
														}}
													>
														<th scope="row" class="col-op" title={`${row.what} ${row.repetition}`}>
															<div class="op-cell">
																<span class="op-chevron" aria-hidden="true">
																	{isInteractive() ? (isOpen() ? "▾" : "▸") : "·"}
																</span>
																<span class="op-name">{row.label}</span>
																<span class="op-badges">
																	<For each={allBadges()}>{(b) => <StateBadge text={b} />}</For>
																</span>
															</div>
														</th>

														<td
															class="col-p50"
															title={cell() ? p50Tooltip(row, cell()!) : absentTip()}
														>
															<Show when={p50Shown()} fallback={<span class="dash">—</span>}>
																{(d) => (
																	<span class="num-val">
																		{d().short} <span class="num-unit">{d().unit}</span>
																	</span>
																)}
															</Show>
														</td>

														<td
															class={`col-p99${mult() ? " is-wide-tail" : ""}`}
															title={p99Tooltip(row, cell(), mult())}
														>
															<Show when={p99Shown()} fallback={<span class="dash">—</span>}>
																{(d) => (
																	<span class="p99-wrap">
																		<Show when={mult()}>
																			{(m) => <span class="tail-badge">{m().label}</span>}
																		</Show>
																		<span class="num-val">
																			{d().short} <span class="num-unit">{d().unit}</span>
																		</span>
																	</span>
																)}
															</Show>
														</td>

														<td
															class="col-rate"
															title={rateShown() ? rateShown()!.full : hasData() ? "Not applicable for this operation." : absentTip()}
														>
															<Show when={rateShown()} fallback={<span class="dash">—</span>}>
																{(r) => <span class="num-val">{r().short}</span>}
															</Show>
														</td>

														<Show when={props.showCost}>
															<td
																class="col-cost"
																title={costShown() ? costShown()!.title : hasData() ? "No economics v1 unit-cost ratio defined for this Series." : absentTip()}
															>
																<Show when={costShown()} fallback={<span class="dash">—</span>}>
																	{(c) => (
																		<span class="num-val">
																			{c().short}
																			<span class="num-unit">{c().unit}</span>
																		</span>
																	)}
																</Show>
															</td>
														</Show>

														<td
															class="col-host"
															title={hostTooltip(hostLabel(), machineByType().get(hostLabel()))}
														>
															<span class={`host-name${!hasData() ? " is-dim" : ""}`}>{hostLabel()}</span>
														</td>
													</tr>

													<Show when={isOpen() && cell()}>
														{(activeCell) => (
															<tr class="inspector-row">
																<td colspan={colCount()}>
																	<RowInspector
																		row={row}
																		cell={activeCell()}
																		machine={machineByType().get(activeCell().instanceType) ?? null}
																		isPinnedSlice={props.slice !== "reference"}
																		onPinHost={(host) => props.onSliceChange(host)}
																		onClose={props.onCloseInspector}
																	/>
																</td>
															</tr>
														)}
													</Show>
												</>
											);
										}}
									</For>
								</tbody>
							);
						}}
					</For>
				</table>
			</div>
		</section>
	);
}
