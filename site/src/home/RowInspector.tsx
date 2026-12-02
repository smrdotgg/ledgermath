/**
 * Live Progressive-Disclosure Row Inspector Drawer.
 *
 * When a timetable row is opened in the browser, fetches its live Series JSON
 * directly from `https://api.ledgermath.com/v1/series/<id>.json` (with in-memory
 * caching, loading, and retry states) and renders:
 *  - Real 64-bins-per-doubling <LatencyHistogram /> (for ops_v1 / requests_v1,2)
 *  - Request Phase Breakdown stacked bar + table (for requests_v1,2)
 *  - Cross-Run p5/p50/p95 spread + recent Runs table (for runs_v1-only rows)
 *  - Deterministic economics_v1 formula/citations & findings_v1 summary
 *  - <MethodProvenanceBar /> with Method version, Run counts, groups, copyable
 *    Series JSON URL, benchmark docs link, and newest raw Run JSON evidence link.
 */

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { isServer } from "@solidjs/web";
import {
	formatCount,
	formatDuration,
	formatMoment,
	formatRate,
	type PageMachine,
	type TimetableCell,
	type TimetableRow,
} from "../data";
import { hourlyPrice, methodLabel, showDuration } from "./format";
import { LatencyHistogram, type HistogramPercentiles } from "./LatencyHistogram";

// ---------------------------------------------------------------- live Series JSON types

type LiveOpsMetric = {
	runs: number;
	count: number;
	overflow: number;
	min_ns: number;
	max_ns: number;
	mean_ns: number;
	p50_ns: number | null;
	p90_ns: number | null;
	p95_ns: number | null;
	p99_ns: number | null;
	p99_9_ns: number | null;
	histogram?: Array<[number, number]>;
};

type LiveRequestPhase = {
	count: number;
	min: number;
	max: number;
	p50: number | null;
	p90: number | null;
	p95: number | null;
	p99: number | null;
	"p99.9": number | null;
	histogram?: Array<[number, number]>;
};

type LiveRunPoint = {
	run: string;
	path: string;
	sha256: string;
	evidence: string;
	started_at: string;
	group: string;
	counted: boolean;
	failure: string[] | string | null;
	time_per_repetition_ns: number | null;
	bytes_per_second: number | null;
};

type LiveEconRatio = {
	covered: boolean;
	value: number | null;
	unit: string;
	formula?: string;
	citations?: Array<{
		price_file: string;
		sku: string;
		rate_code: string;
		price_usd: number;
		unit: string;
		rule: string;
	}>;
};

type LiveSeriesFile = {
	id: string;
	url: string;
	benchmark: string;
	params: Record<string, string | number | boolean>;
	service: string | null;
	derivations: {
		runs_v1?: {
			method: { name: string; version: number };
			counted_runs: number;
			failed_runs: number;
			groups?: Array<{ id: string }>;
			percentiles: {
				time_per_repetition_ns: { count: number; p5: number | null; p50: number | null; p95: number | null } | null;
				bytes_per_second: { count: number; p5: number | null; p50: number | null; p95: number | null } | null;
			};
			newest_points?: LiveRunPoint[];
		};
		ops_v1?: {
			method: { name: string; version: number };
			counted_runs: number;
			failed_runs: number;
			groups?: Array<{ id: string }>;
			pool: {
				runs: number;
				metrics: Record<string, LiveOpsMetric>;
			} | null;
		};
		requests_v1?: {
			method: { name: string; version: number };
			counted_runs: number;
			failed_runs: number;
			groups?: Array<{ id: string }>;
			pool: {
				runs: number;
				requests: number;
				failed: number;
				phases: Record<string, LiveRequestPhase>;
			} | null;
		};
		requests_v2?: {
			method: { name: string; version: number };
			counted_runs: number;
			failed_runs: number;
			groups?: Array<{ id: string }>;
			pool: {
				runs: number;
				requests: number;
				failed: number;
				phases: Record<string, LiveRequestPhase>;
			} | null;
		};
		economics_v1?: {
			method: { name: string; version: number };
			covered: boolean;
			reason: string | null;
			group_id?: string | null;
			ratios?: Record<string, LiveEconRatio | null>;
		};
		findings_v1?: {
			method: { name: string; version: number };
			findings?: Array<{ id: string; kind: string; severity: string; summary: string }>;
		};
	};
};

// Browser-only in-memory cache of fetched Series files (keyed by URL).
const SERIES_CACHE = new Map<string, LiveSeriesFile>();

const PHASE_ORDER = ["dns", "connect", "tls", "send", "first_byte", "headers", "body"] as const;
const PHASE_LABELS: Record<string, string> = {
	dns: "DNS",
	connect: "Connect",
	tls: "TLS",
	send: "Send",
	first_byte: "First byte",
	headers: "Headers",
	body: "Body",
};

function shortDateUtc(iso: string): string {
	const m = formatMoment(iso);
	return `${m.date} ${m.minute}`;
}

// ---------------------------------------------------------------- Request Phase Breakdown

function PhaseBreakdown(props: {
	phases: Record<string, { count: number; min: number; max: number; p50: number | null; p99: number | null }>;
}) {
	const ordered = createMemo(() => {
		const list: Array<{ key: string; label: string; p50: number; p99: number | null }> = [];
		for (const key of PHASE_ORDER) {
			const phase = props.phases[key];
			if (!phase || phase.p50 === null) continue;
			list.push({ key, label: PHASE_LABELS[key] ?? key, p50: phase.p50, p99: phase.p99 });
		}
		return list;
	});

	const sumP50 = createMemo(() => ordered().reduce((acc, p) => acc + Math.max(0, p.p50), 0));

	return (
		<Show when={ordered().length > 0}>
			<div class="phase-box">
				<div class="phase-head">
					<span class="phase-title">Request phase breakdown</span>
					<span class="muted">P50 share across phases</span>
				</div>
				<div class="phase-bar" role="img" aria-label="Stacked bar of median request phases">
					<For each={ordered()}>
						{(p, i) => {
							const pct = () => (sumP50() > 0 ? (p.p50 / sumP50()) * 100 : 0);
							const dur = () => formatDuration(p.p50, { significant: 3 });
							return (
								<div
									class={`phase-seg seg-${i() % 7}`}
									style={{ width: `${Math.max(pct() > 0 ? 1.2 : 0, pct())}%` }}
									title={`${p.label}: P50 ${dur().full} ${dur().unit} (${pct().toFixed(1)}%)`}
								/>
							);
						}}
					</For>
				</div>
				<div class="phase-grid">
					<For each={ordered()}>
						{(p, i) => {
							const p50d = formatDuration(p.p50, { significant: 3 });
							const p99d = p.p99 !== null ? formatDuration(p.p99, { significant: 3 }) : null;
							const share = sumP50() > 0 ? (p.p50 / sumP50()) * 100 : 0;
							return (
								<div class="phase-item">
									<span class={`phase-swatch seg-${i() % 7}`} aria-hidden="true" />
									<span class="phase-name">{p.label}</span>
									<span class="phase-val" title={`${p50d.full} ${p50d.unit}`}>
										{p50d.short} {p50d.unit}
									</span>
									<span class="phase-sub muted">
										{share >= 0.1 ? `${share.toFixed(1)}%` : "<0.1%"}
										{p99d ? ` · P99 ${p99d.short} ${p99d.unit}` : ""}
									</span>
								</div>
							);
						}}
					</For>
				</div>
			</div>
		</Show>
	);
}

// ---------------------------------------------------------------- runs_v1 Spread & Recent Points

function RunsSpreadPanel(props: {
	row: TimetableRow;
	runs: NonNullable<LiveSeriesFile["derivations"]["runs_v1"]>;
}) {
	const timeP = () => props.runs.percentiles.time_per_repetition_ns;
	const rateP = () => props.runs.percentiles.bytes_per_second;

	const recentPoints = createMemo(() => {
		const pts = props.runs.newest_points ?? [];
		return [...pts].sort((a, b) => (a.started_at < b.started_at ? 1 : -1)).slice(0, 8);
	});

	const spreadBar = createMemo(() => {
		const t = timeP();
		if (!t || t.p5 === null || t.p50 === null || t.p95 === null) return null;
		const min = Math.min(t.p5, t.p50);
		const max = Math.max(t.p95, t.p50);
		const span = Math.max(1e-9, max - min);
		const p50Pct = ((t.p50 - min) / span) * 100;
		return {
			p5: showDuration(t.p5, props.row.per, 4),
			p50: showDuration(t.p50, props.row.per, 4),
			p95: showDuration(t.p95, props.row.per, 4),
			p50Pct: Number.isFinite(p50Pct) ? Math.max(4, Math.min(96, p50Pct)) : 50,
		};
	});

	return (
		<div class="runs-panel">
			<div class="runs-spread-box">
				<div class="runs-head">
					<span class="hist-title">Cross-Run distribution (runs v1)</span>
					<span class="muted">
						Loop benchmark — percentiles across {formatCount(props.runs.counted_runs).full} counted Runs
					</span>
				</div>

				<Show when={spreadBar()}>
					{(sb) => (
						<div class="spread-vis">
							<div class="spread-track" aria-hidden="true">
								<span class="spread-cap left" />
								<span class="spread-line" />
								<span class="spread-median" style={{ left: `${sb().p50Pct}%` }} />
								<span class="spread-cap right" />
							</div>
							<dl class="hist-stats spread-stats">
								<div>
									<dt>P5 (fast Run)</dt>
									<dd title={`${sb().p5.full} ${sb().p5.unit}`}>
										{sb().p5.short} {sb().p5.unit}
									</dd>
								</div>
								<div>
									<dt>P50 (median Run)</dt>
									<dd title={`${sb().p50.full} ${sb().p50.unit}`}>
										{sb().p50.short} {sb().p50.unit}
									</dd>
								</div>
								<div>
									<dt>P95 (slow Run)</dt>
									<dd title={`${sb().p95.full} ${sb().p95.unit}`}>
										{sb().p95.short} {sb().p95.unit}
									</dd>
								</div>
								<Show when={rateP()?.p50}>
									{(r50Val) => {
										const r50 = () => formatRate(r50Val(), { significant: 4 });
										return (
											<div>
												<dt>Median rate</dt>
												<dd title={`${r50().full} ${r50().unit}`}>
													{r50().short} {r50().unit}
												</dd>
											</div>
										);
									}}
								</Show>
							</dl>
						</div>
					)}
				</Show>
			</div>

			<Show when={recentPoints().length > 0}>
				<div class="recent-runs-box">
					<div class="runs-head">
						<span class="phase-title">Recent Runs</span>
						<span class="muted">Newest {recentPoints().length} of {formatCount(props.runs.counted_runs + props.runs.failed_runs).full}</span>
					</div>
					<div class="recent-runs-list">
						<For each={recentPoints()}>
							{(pt) => {
								const dur = pt.time_per_repetition_ns !== null ? showDuration(pt.time_per_repetition_ns, props.row.per, 4) : null;
								const rate = pt.bytes_per_second !== null ? formatRate(pt.bytes_per_second, { significant: 4 }) : null;
								return (
									<div class={`recent-run-row${pt.counted ? "" : " is-failed"}`}>
										<time datetime={pt.started_at} title={formatMoment(pt.started_at).full}>
											{shortDateUtc(pt.started_at)} UTC
										</time>
										<span class="run-group">grp {pt.group}</span>
										<span class="run-val">
											{pt.counted
												? dur
													? `${dur.short} ${dur.unit}`
													: "—"
												: "failed"}
										</span>
										<span class="run-rate muted">
											{pt.counted && rate ? `${rate.short} ${rate.unit}` : ""}
										</span>
										<a href={pt.evidence} target="_blank" rel="noopener noreferrer">
											Run JSON
										</a>
									</div>
								);
							}}
						</For>
					</div>
				</div>
			</Show>
		</div>
	);
}

// ---------------------------------------------------------------- MethodProvenanceBar

function MethodProvenanceBar(props: {
	row: TimetableRow;
	cell: TimetableCell;
	live: LiveSeriesFile | null;
}) {
	const [copied, setCopied] = createSignal(false);

	const methods = createMemo(() => {
		const live = props.live;
		if (!live) return [methodLabel(props.cell.method)];
		const out: string[] = [];
		const d = live.derivations;
		if (d.ops_v1) out.push(`${d.ops_v1.method.name} v${d.ops_v1.method.version}`);
		if (d.requests_v2) out.push(`${d.requests_v2.method.name} v${d.requests_v2.method.version}`);
		if (d.requests_v1) out.push(`${d.requests_v1.method.name} v${d.requests_v1.method.version}`);
		if (d.runs_v1) out.push(`${d.runs_v1.method.name} v${d.runs_v1.method.version}`);
		if (d.economics_v1) out.push(`${d.economics_v1.method.name} v${d.economics_v1.method.version}`);
		return out;
	});

	const newestEvidenceUrl = createMemo(() => {
		const pts = props.live?.derivations.runs_v1?.newest_points;
		if (!pts || pts.length === 0) return null;
		let newest = pts[0]!;
		for (const pt of pts) if (pt.started_at > newest.started_at) newest = pt;
		return newest.evidence;
	});

	const copyUrl = () => {
		if (typeof navigator === "undefined" || !navigator.clipboard) return;
		navigator.clipboard.writeText(props.cell.seriesUrl).then(
			() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1800);
			},
			() => {},
		);
	};

	const groupsCount = () => {
		const liveGroups = props.live?.derivations.runs_v1?.groups?.length;
		return liveGroups ?? props.cell.groups;
	};

	return (
		<div class="provenance-bar">
			<div class="prov-facts">
				<span class="prov-methods">
					<For each={methods()}>{(m) => <span class="prov-pill">{m}</span>}</For>
				</span>
				<span class="prov-stat">
					{formatCount(props.cell.countedRuns).full} counted · {formatCount(props.cell.failedRuns).full} failed
				</span>
				<span class="prov-stat">
					{groupsCount()} split-fact {groupsCount() === 1 ? "group" : "groups"}
				</span>
			</div>
			<div class="prov-links">
				<button type="button" class="prov-btn" onClick={copyUrl} title={props.cell.seriesUrl}>
					{copied() ? "Copied Series URL" : "Copy Series JSON URL"}
				</button>
				<a href={props.cell.seriesUrl} target="_blank" rel="noopener noreferrer">
					Series JSON
				</a>
				<a href={props.row.docsUrl}>Benchmark docs</a>
				<Show when={newestEvidenceUrl()}>
					{(url) => (
						<a href={url()} target="_blank" rel="noopener noreferrer">
							Newest Run JSON
						</a>
					)}
				</Show>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------- RowInspector

export function RowInspector(props: {
	row: TimetableRow;
	cell: TimetableCell;
	machine: PageMachine | null;
	isPinnedSlice: boolean;
	onPinHost: (instanceType: string) => void;
	onClose: () => void;
}) {
	const [live, setLive] = createSignal<LiveSeriesFile | null>(null);
	const [status, setStatus] = createSignal<"loading" | "ready" | "error">("loading");
	const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
	const [retryToken, setRetryToken] = createSignal(0);
	const [activeOpsMetric, setActiveOpsMetric] = createSignal<string | null>(null);

	createEffect(
		() => [props.cell.seriesUrl, retryToken()] as const,
		([url]) => {
			if (isServer) return;
			setActiveOpsMetric(props.cell.metricName);

			const cached = SERIES_CACHE.get(url);
			if (cached) {
				setLive(cached);
				setStatus("ready");
				setErrorMsg(null);
				return;
			}

			const controller = new AbortController();
			setStatus("loading");
			setErrorMsg(null);
			setLive(null);

			fetch(url, { signal: controller.signal })
				.then((res) => {
					if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
					return res.json() as Promise<LiveSeriesFile>;
				})
				.then((json) => {
					SERIES_CACHE.set(url, json);
					setLive(json);
					setStatus("ready");
				})
				.catch((err) => {
					if (controller.signal.aborted) return;
					setStatus("error");
					setErrorMsg(err instanceof Error ? err.message : String(err));
				});

			return () => controller.abort();
		},
	);

	const opsMetrics = createMemo(() => {
		const m = live()?.derivations.ops_v1?.pool?.metrics;
		return m ? Object.keys(m) : [];
	});

	const selectedOpsMetricKey = createMemo(() => {
		const keys = opsMetrics();
		if (keys.length === 0) return null;
		const wanted = activeOpsMetric();
		if (wanted && keys.includes(wanted)) return wanted;
		if (props.cell.metricName && keys.includes(props.cell.metricName)) return props.cell.metricName;
		return keys[0]!;
	});

	const histogramPayload = createMemo<{
		title: string;
		histogram: readonly [number, number][];
		stats: HistogramPercentiles;
		phases: Record<string, LiveRequestPhase> | null;
	} | null>(() => {
		const data = live();
		if (!data) return null;

		const req = data.derivations.requests_v2 ?? data.derivations.requests_v1;
		if (req?.pool?.phases?.total?.histogram && req.pool.phases.total.histogram.length > 0) {
			const t = req.pool.phases.total;
			return {
				title: `Total request latency (${req.method.name} v${req.method.version})`,
				histogram: t.histogram!,
				stats: {
					count: t.count,
					min: t.min,
					max: t.max,
					p50: t.p50,
					p90: t.p90,
					p95: t.p95,
					p99: t.p99,
					p99_9: t["p99.9"],
				},
				phases: req.pool.phases,
			};
		}

		const ops = data.derivations.ops_v1;
		const key = selectedOpsMetricKey();
		if (ops?.pool?.metrics && key) {
			const m = ops.pool.metrics[key];
			if (m?.histogram && m.histogram.length > 0) {
				return {
					title: `${key.replace(/_/g, " ")} (${ops.method.name} v${ops.method.version})`,
					histogram: m.histogram,
					stats: {
						count: m.count,
						overflow: m.overflow,
						min: m.min_ns,
						max: m.max_ns,
						mean: m.mean_ns,
						p50: m.p50_ns,
						p90: m.p90_ns,
						p95: m.p95_ns,
						p99: m.p99_ns,
						p99_9: m.p99_9_ns,
					},
					phases: null,
				};
			}
		}

		return null;
	});

	const failedReasonNote = createMemo(() => {
		const pts = live()?.derivations.runs_v1?.newest_points;
		if (!pts || pts.length === 0) return null;
		const newest = pts[pts.length - 1]!;
		if (newest.counted || !newest.failure) return null;
		return Array.isArray(newest.failure) ? newest.failure.slice(0, 2).join(" ") : String(newest.failure);
	});

	const econCitationLine = createMemo(() => {
		const econ = live()?.derivations.economics_v1;
		if (!econ?.covered || !econ.ratios) return null;
		const key = props.cell.unitCost?.key;
		const ratio = (key && econ.ratios[key]) || econ.ratios.total_usd_per_hour;
		if (!ratio?.covered) return null;
		const cite = ratio.citations?.[0];
		return {
			formula: ratio.formula ?? null,
			cite: cite ? `${cite.price_file} · SKU ${cite.sku} (${cite.rate_code})` : null,
		};
	});

	const findings = createMemo(() => live()?.derivations.findings_v1?.findings ?? []);

	return (
		<div class="inspector" role="region" aria-label={`Inspector for ${props.row.label}`}>
			<div class="inspector-head">
				<div class="inspector-desc">
					<p class="inspector-what">{props.row.what}</p>
					<p class="inspector-host-meta muted">
						Series <code>{props.cell.seriesId}</code> · {props.cell.instanceType}
						<Show when={props.cell.availabilityZoneId}>{(az) => <> ({az()})</>}</Show>
						<Show when={props.machine}>
							{(m) => (
								<>
									{" "}
									· {m().vcpu} vCPU · {m().memory} · {hourlyPrice(m().price.usdPerHour)}
								</>
							)}
						</Show>
					</p>
				</div>
				<div class="inspector-actions">
					<Show when={!props.isPinnedSlice}>
						<button
							type="button"
							class="prov-btn"
							onClick={() => props.onPinHost(props.cell.instanceType)}
						>
							Pin to {props.cell.instanceType}
						</button>
					</Show>
					<button type="button" class="inspector-close" onClick={props.onClose} aria-label="Close inspector">
						×
					</button>
				</div>
			</div>

			<Show when={status() === "loading"}>
				<div class="inspector-state muted">
					Loading live Series histogram from <code>api.ledgermath.com/v1/series/{props.cell.seriesId}.json</code>…
				</div>
			</Show>

			<Show when={status() === "error"}>
				<div class="inspector-body">
					<div class="inspector-state is-error">
						<span>
							Live Series JSON fetch blocked or unavailable ({errorMsg()}) — showing build-time Method summaries.
						</span>
						<div class="inspector-actions">
							<button type="button" class="prov-btn" onClick={() => setRetryToken((n) => n + 1)}>
								Retry
							</button>
							<a class="prov-btn" href={props.cell.seriesUrl} target="_blank" rel="noopener noreferrer">
								Open Series JSON
							</a>
						</div>
					</div>

					<Show when={props.cell.summaryStats}>
						{(st) => {
							const d = (ns: number) => {
								const s = formatDuration(ns, { significant: 3 });
								return `${s.short} ${s.unit}`;
							};
							return (
								<div class="hist-box">
									<div class="hist-top">
										<div class="hist-heading">
											<span class="hist-title">
												Pooled latency percentiles ({methodLabel(props.cell.method)})
											</span>
											<span class="hist-count">
												{formatCount(st().count).full} timed ops · min {d(st().min)} · max {d(st().max)}
											</span>
										</div>
									</div>
									<dl class="hist-stats">
										<div>
											<dt>P50</dt>
											<dd>{st().p50 !== null ? d(st().p50!) : "—"}</dd>
										</div>
										<div>
											<dt>P90</dt>
											<dd>{st().p90 !== null ? d(st().p90!) : "—"}</dd>
										</div>
										<div>
											<dt>P95</dt>
											<dd>{st().p95 !== null ? d(st().p95!) : "—"}</dd>
										</div>
										<div>
											<dt>P99</dt>
											<dd>{st().p99 !== null ? d(st().p99!) : "—"}</dd>
										</div>
										<div>
											<dt>P99.9</dt>
											<dd>{st().p99_9 !== null ? d(st().p99_9!) : "—"}</dd>
										</div>
									</dl>
								</div>
							);
						}}
					</Show>

					<Show when={props.cell.summaryPhases}>
						{(phases) => <PhaseBreakdown phases={phases()} />}
					</Show>

					<Show when={!props.cell.summaryStats && props.cell.p50Ns !== null}>
						<RunsSpreadPanel
							row={props.row}
							runs={{
								method: { name: "runs", version: 1 },
								counted_runs: props.cell.countedRuns,
								failed_runs: props.cell.failedRuns,
								percentiles: {
									time_per_repetition_ns: {
										count: props.cell.countedRuns,
										p5: props.cell.p5Ns,
										p50: props.cell.p50Ns,
										p95: props.cell.p95Ns,
									},
									bytes_per_second:
										props.cell.bytesPerSecond !== null
											? {
													count: props.cell.countedRuns,
													p5: null,
													p50: props.cell.bytesPerSecond,
													p95: null,
												}
											: null,
								},
							}}
						/>
					</Show>
				</div>
			</Show>

			<Show when={status() === "ready" && live()}>
				{(loaded) => (
					<div class="inspector-body">
						<Show when={opsMetrics().length > 1}>
							<div class="metric-switcher" role="group" aria-label="Select ops_v1 metric">
								<span class="muted">Metric:</span>
								<For each={opsMetrics()}>
									{(k) => (
										<button
											type="button"
											class={`metric-pill${selectedOpsMetricKey() === k ? " is-active" : ""}`}
											aria-pressed={selectedOpsMetricKey() === k ? "true" : "false"}
											onClick={() => setActiveOpsMetric(k)}
										>
											{k}
										</button>
									)}
								</For>
							</div>
						</Show>

						<Show
							when={histogramPayload()}
							fallback={
								<Show
									when={loaded().derivations.runs_v1}
									fallback={
										<p class="inspector-state muted">
											{props.cell.absentReason ?? "No pooled histogram or counted Runs available for this Series yet."}
										</p>
									}
								>
									{(runs) => (
										<>
											<Show when={failedReasonNote()}>
												{(reason) => (
													<p class="inspector-note">
														<strong>0 counted Runs yet:</strong> {reason()}
													</p>
												)}
											</Show>
											<RunsSpreadPanel row={props.row} runs={runs()} />
										</>
									)}
								</Show>
							}
						>
							{(hist) => (
								<>
									<LatencyHistogram
										title={hist().title}
										histogram={hist().histogram}
										stats={hist().stats}
									/>
									<Show when={hist().phases}>
										{(phases) => <PhaseBreakdown phases={phases()} />}
									</Show>
								</>
							)}
						</Show>

						<Show when={econCitationLine()}>
							{(ec) => (
								<div class="inspector-econ">
									<span class="prov-pill">economics v1</span>
									<span class="inspector-econ-text">
										{ec().formula}
										<Show when={ec().cite}>{(c) => <span class="muted"> · {c()}</span>}</Show>
									</span>
								</div>
							)}
						</Show>

						<Show when={findings().length > 0}>
							<div class="inspector-findings">
								<For each={findings().slice(0, 2)}>
									{(f) => (
										<div class="finding-line">
											<span class="prov-pill">{f.kind}</span>
											<span>{f.summary}</span>
										</div>
									)}
								</For>
							</div>
						</Show>
					</div>
				)}
			</Show>

			<MethodProvenanceBar row={props.row} cell={props.cell} live={live()} />
		</div>
	);
}
