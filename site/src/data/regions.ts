/**
 * The /regions page's matrices: one measurement from each of the seven AWS Regions (the row: the
 * Region the EC2 machine ran in, its Availability Zone's) to each of the seven (the column: the
 * Region of the S3 bucket, or of the TCP listener). Each cell is one Series, chosen as the
 * timetable chooses one (./timetable: the most counted Runs, then the newest, then the lowest id),
 * on one machine type, so that a column compares Regions and nothing else; its figures are copied
 * from the Series list as the Methods derived them.
 *
 * Beside the matrices, one card within the home Region: EC2 to EC2 in the same Availability Zone
 * and across two (net_rtt, net_throughput), each figure a cell chosen by the same rule on the first
 * machine type of the peers' that has one, and the transfer price economics v1 gives each.
 */
import { AWS_REGIONS, type Cells, S3_THROUGHPUT_VARIANTS, candidates, cellOf, type RowDef, s3FixturesService, selectCells, type TimetableCell, type TimetableRow } from "./timetable";
import type { SeriesRow } from "./tree";
import type { MatrixCadence } from "./cadence";

/** The primary machine type every matrix targets, and the fallback kept until all 7 Regions have counted Runs on it. */
export const MATRIX_MACHINE = "c8gn.8xlarge";
export const MATRIX_MACHINES = ["c8gn.8xlarge", "c8i.2xlarge"] as const;

const READY_MATRIX_KEYS: readonly MatrixKey[] = ["s3-throughput-16", "s3-throughput-64", "s3-get-reused", "tcp-rtt"];

export type MatrixKey = "s3-throughput-16" | "s3-throughput-64" | "s3-get-reused" | "s3-get-new" | "s3-get-aged-reused" | "s3-get-aged-new" | "tcp-rtt" | "tls-rtt";

type MatrixDef = {
	key: MatrixKey;
	/** The row the cells are cells of: what the drawer reads (label, metric, cost). */
	def: RowDef;
	/** The definition for one origin's cell to DESTINATION. */
	to: (destination: string) => Partial<RowDef>;
};

const S3_THROUGHPUT = (concurrency: number): MatrixDef => ({
	key: `s3-throughput-${concurrency}` as MatrixKey,
	def: {
		key: `regions-s3-throughput-${concurrency}`,
		subsystem: "s3",
		label: `S3 Standard GET throughput, ${concurrency} connections`,
		benchmark: "s3_throughput",
		params: { auth: "sigv4", concurrency, object_bytes: 16777216, duration_ms: 2000 },
		without: S3_THROUGHPUT_VARIANTS,
		metric: "get_latency",
		rate: true,
		cost: "usd_per_gb_s",
		badges: ["Standard", "16 MiB", `${concurrency} conns`],
		ref: [MATRIX_MACHINE],
	},
	to: (destination) => ({ service: s3FixturesService(destination) }),
});

const S3_GET = (connection: "reused" | "new"): MatrixDef => ({
	key: `s3-get-${connection}`,
	def: {
		key: `regions-s3-get-${connection}`,
		subsystem: "s3",
		label: `S3 Standard GET 4 KiB, ${connection} connection`,
		benchmark: "http_get",
		// The home Region's own bucket is measured with requests a mean 200 ms apart, the rest 100 ms.
		params: { auth: "sigv4", connection, object_bytes: 4096, key: "http_get/v1/4096", gap_mean_ms: [100, 200] },
		without: ["aged_days", "key_pool_size"],
		cost: "usd_per_1m_ops",
		badges: ["Standard", connection, "4 KiB"],
		ref: [MATRIX_MACHINE],
	},
	to: (destination) => ({ service: s3FixturesService(destination) }),
});

/** A GET of an object seeded two UTC dates earlier, each key read once. */
const S3_GET_AGED = (connection: "reused" | "new"): MatrixDef => ({
	key: `s3-get-aged-${connection}`,
	def: {
		key: `regions-s3-get-aged-${connection}`,
		subsystem: "s3",
		label: `S3 Standard GET 4 KiB, 2-day-aged object, ${connection} connection`,
		benchmark: "http_get",
		params: { auth: "sigv4", connection, object_bytes: 4096, aged_days: 2 },
		cost: "usd_per_1m_ops",
		badges: ["Standard", connection, "4 KiB", "2-day aged", "read once"],
		ref: [MATRIX_MACHINE],
		pending: "aged Runs count once objects seeded two days earlier exist",
	},
	to: (destination) => ({ service: s3FixturesService(destination) }),
});

/** net_region_mesh's handshakes to the Region's listener: TCP's (connect) and TLS 1.3's after it. */
const MESH = (key: "tcp-rtt" | "tls-rtt"): MatrixDef => ({
	key,
	def: {
		key: `regions-${key}`,
		subsystem: "net",
		label: key === "tcp-rtt" ? "TCP connect" : "TLS 1.3 handshake",
		benchmark: "net_region_mesh",
		params: {},
		metric: key === "tcp-rtt" ? "tcp_rtt" : "tls_rtt",
		cost: null,
		badges: [key === "tcp-rtt" ? "TCP handshake" : "TLS 1.3 handshake"],
		ref: [MATRIX_MACHINE],
	},
	to: (destination) => ({ params: { target_region: destination } }),
});

export const MATRICES: readonly MatrixDef[] = [
	S3_THROUGHPUT(16),
	S3_THROUGHPUT(64),
	S3_GET("reused"),
	S3_GET("new"),
	S3_GET_AGED("reused"),
	S3_GET_AGED("new"),
	MESH("tcp-rtt"),
	MESH("tls-rtt"),
];

export type RegionMatrix = {
	key: MatrixKey;
	/** What the drawer reads of the measurement: its label, metric, cost. No cells of its own. */
	row: TimetableRow;
	/** cells[origin][destination], both in `regions`' order. */
	cells: Cells[];
};

/** Within the home Region, EC2 to EC2: the same Availability Zone and across two. */
export type AzKey = "same" | "cross";

/** One figure of the card: the cell it is of (null for why there is none), and the measurement's own page. */
export type AzFigure = { cell: TimetableCell | null; absent: string | null; machine: string | null };

export type AzCard = {
	region: string;
	rtt: Record<AzKey, AzFigure>;
	/** By streams: one stream and four. */
	throughput: { streams: number; by: Record<AzKey, AzFigure> }[];
};

/** CADENCE: how fast each cell fills on `machine`, from schedule.json (./cadence.ts); siteData gives it. */
export type RegionsData = { regions: readonly string[]; machine: string; matrices: RegionMatrix[]; az: AzCard; cadence?: MatrixCadence };

/** The peers' machine types, in the timetable's order of preference (its net rows' `ref`). */
export const AZ_MACHINES = ["c8g.2xlarge", "c8i.2xlarge"] as const;
/** The card's throughput rows: the stream counts it shows. */
export const AZ_STREAMS = [1, 4] as const;

const SCOPE: Record<AzKey, { scope: string; service: string; words: string }> = {
	same: { scope: "same_az", service: "net_peer_same_az", words: "same AZ" },
	cross: { scope: "cross_az", service: "net_peer_cross_az", words: "cross AZ" },
};

/** The card's RTT row for one scope: a 64 B TCP echo, its ops v1 rtt, and the transfer price. */
export const azRttDef = (at: AzKey): RowDef => ({
	key: `regions-az-rtt-${at}`,
	subsystem: "net",
	label: `TCP round trip, ${SCOPE[at].words}`,
	benchmark: "net_rtt",
	service: SCOPE[at].service,
	params: { scope: SCOPE[at].scope, protocol: "tcp_echo", size_bytes: 64 },
	metric: "rtt",
	cost: "transfer_usd_per_gb",
	badges: [SCOPE[at].words, "64 B"],
	ref: AZ_MACHINES,
});

/** The card's throughput row for one scope and stream count: runs v1's median rate. */
export const azThroughputDef = (at: AzKey, streams: number): RowDef => ({
	key: `regions-az-throughput-${at}-${streams}`,
	subsystem: "net",
	label: `TCP throughput, ${SCOPE[at].words}, ${streams} stream${streams === 1 ? "" : "s"}`,
	benchmark: "net_throughput",
	service: SCOPE[at].service,
	params: { scope: SCOPE[at].scope, streams },
	rate: true,
	cost: "transfer_usd_per_gb",
	badges: [SCOPE[at].words, `${streams} stream${streams === 1 ? "" : "s"}`],
	ref: AZ_MACHINES,
});

/** The cell of DEF on the first of its machine types with a figure (FIGURE says which), else the first with a Series, else why none. */
function azFigure(def: RowDef, series: readonly SeriesRow[], region: string, figure: (c: TimetableCell) => boolean): AzFigure {
	const cells = selectCells(def, series, def.ref, region);
	const at = [cells.findIndex((c) => "id" in c && figure(c)), cells.findIndex((c) => "id" in c)].find((i) => i >= 0);
	if (at === undefined) return { cell: null, absent: (cells[0] as { absent: string }).absent, machine: null };
	return { cell: cells[at] as TimetableCell, absent: null, machine: def.ref[at]! };
}

/** The Same-AZ vs Cross-AZ card, from every Series of the tree, in REGION (the price file's). */
export function azCard(series: readonly SeriesRow[], region: string): AzCard {
	const both = (f: (at: AzKey) => AzFigure): Record<AzKey, AzFigure> => ({ same: f("same"), cross: f("cross") });
	return {
		region,
		rtt: both((at) => azFigure(azRttDef(at), series, region, (c) => c.p50 !== null)),
		throughput: AZ_STREAMS.map((streams) => ({ streams, by: both((at) => azFigure(azThroughputDef(at, streams), series, region, (c) => c.rate !== null)) })),
	};
}

function matrixDefAt(def: RowDef, to: (destination: string) => Partial<RowDef>, destination: string): RowDef {
	const at = { ...def, ...to(destination) };
	at.params = { ...def.params, ...(to(destination).params ?? {}) };
	return at;
}

function isCountedMatrixCell(def: RowDef, to: (destination: string) => Partial<RowDef>, series: readonly SeriesRow[], machine: string, origin: string, destination: string): boolean {
	const at = matrixDefAt(def, to, destination);
	const found = candidates(at, series, machine, origin);
	if (found.length === 0) return false;
	const cell = cellOf(at, found[0]!);
	return cell.counted > 0 && cell.absent === null;
}

/** Majority of origin Regions required before the preferred matrix machine takes over from the fallback (4 of 7). */
const READY_ORIGINS = Math.ceil(AWS_REGIONS.length / 2);

/**
 * Picks the machine type for `/regions` matrices so switching hardware rolls out cleanly even when
 * one or more Regions lack capacity:
 * 1. The first candidate in `MATRIX_MACHINES` that has counted cells (`counted > 0 && absent === null`)
 *    for all 7 destinations from at least a majority of origin Regions (`READY_ORIGINS`, 4 of 7) across
 *    every core non-aged matrix (`READY_MATRIX_KEYS`: `s3-throughput-16`, `s3-throughput-64`,
 *    `s3-get-reused`, `tcp-rtt`). Missing origin Regions render as dashes (`—`) until they run.
 * 2. Otherwise (e.g. early rollout or small unit-test fixtures), the candidate in `MATRIX_MACHINES`
 *    with the most counted cells across `READY_MATRIX_KEYS`, breaking ties by total matched cells
 *    across `MATRICES`, then by `MATRIX_MACHINES` preference order.
 * 3. Otherwise (no candidate matches any matrix Series), `MATRIX_MACHINE`.
 */
export function pickMatrixMachine(series: readonly SeriesRow[]): string {
	const ready = MATRICES.filter((m) => READY_MATRIX_KEYS.includes(m.key));
	for (const machine of MATRIX_MACHINES) {
		let completeOrigins = 0;
		for (const origin of AWS_REGIONS) {
			const originReady = ready.every(({ def, to }) =>
				AWS_REGIONS.every((destination) => isCountedMatrixCell(def, to, series, machine, origin, destination)),
			);
			if (originReady) completeOrigins++;
		}
		if (completeOrigins >= READY_ORIGINS) return machine;
	}
	let best: { machine: string; counted: number; matched: number } | null = null;
	for (const machine of MATRIX_MACHINES) {
		let counted = 0;
		for (const { def, to } of ready) {
			for (const origin of AWS_REGIONS) {
				for (const destination of AWS_REGIONS) {
					if (isCountedMatrixCell(def, to, series, machine, origin, destination)) counted++;
				}
			}
		}
		let matched = 0;
		for (const { def, to } of MATRICES) {
			for (const origin of AWS_REGIONS) {
				for (const destination of AWS_REGIONS) {
					if (candidates(matrixDefAt(def, to, destination), series, machine, origin).length > 0) matched++;
				}
			}
		}
		if (counted === 0 && matched === 0) continue;
		if (best === null || counted > best.counted || (counted === best.counted && matched > best.matched)) {
			best = { machine, counted, matched };
		}
	}
	return best?.machine ?? MATRIX_MACHINE;
}

/** Every matrix, from every Series of the tree, and the card within REGION (the home one by default). */
export function regionMatrices(series: readonly SeriesRow[], region: string = AWS_REGIONS[0]): RegionsData {
	const machine = pickMatrixMachine(series);
	const matrices = MATRICES.map(({ key, def, to }): RegionMatrix => {
		const { params: _p, without: _w, build: _b, service: _s, pending: _n, destinations: _d, ...shown } = def;
		const cells = AWS_REGIONS.map((origin) =>
			AWS_REGIONS.map((destination) => {
				const at = matrixDefAt(def, to, destination);
				const found = candidates(at, series, machine, origin);
				if (!found.length) return { absent: `not measured from ${origin} to ${destination}` };
				const cell = cellOf(at, found[0]!);
				if (cell.absent && def.pending) cell.absent = `${cell.absent}: ${def.pending}`;
				return cell;
			}),
		);
		return { key, row: { ...shown, ref: [machine], cells: [], refIndex: null }, cells };
	});
	return { regions: AWS_REGIONS, machine, matrices, az: azCard(series, region) };
}
