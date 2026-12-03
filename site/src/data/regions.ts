/**
 * The /regions page's matrices: one measurement from each of the seven AWS Regions (the row: the
 * Region the EC2 machine ran in, its Availability Zone's) to each of the seven (the column: the
 * Region of the S3 bucket, or of the TCP listener). Each cell is one Series, chosen as the
 * timetable chooses one (./timetable: the most counted Runs, then the newest, then the lowest id),
 * on one machine type, so that a column compares Regions and nothing else; its figures are copied
 * from the Series list as the Methods derived them.
 */
import { AWS_REGIONS, type Cells, candidates, cellOf, type RowDef, s3FixturesService, type TimetableRow } from "./timetable";
import type { SeriesRow } from "./tree";

/** The one machine type every matrix is measured on: the remote Regions run only it. */
export const MATRIX_MACHINE = "c8i.2xlarge";

export type MatrixKey = "s3-throughput-16" | "s3-throughput-64" | "s3-get-reused" | "s3-get-new" | "tcp-rtt";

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

export const MATRICES: readonly MatrixDef[] = [
	S3_THROUGHPUT(16),
	S3_THROUGHPUT(64),
	S3_GET("reused"),
	S3_GET("new"),
	{
		key: "tcp-rtt",
		def: {
			key: "regions-tcp-rtt",
			subsystem: "net",
			label: "TCP connect",
			benchmark: "net_region_mesh",
			params: {},
			metric: "tcp_rtt",
			cost: null,
			badges: ["TCP handshake"],
			ref: [MATRIX_MACHINE],
		},
		to: (destination) => ({ params: { target_region: destination } }),
	},
];

export type RegionMatrix = {
	key: MatrixKey;
	/** What the drawer reads of the measurement: its label, metric, cost. No cells of its own. */
	row: TimetableRow;
	/** cells[origin][destination], both in `regions`' order. */
	cells: Cells[];
};

export type RegionsData = { regions: readonly string[]; machine: string; matrices: RegionMatrix[] };

/** Every matrix, from every Series of the tree. */
export function regionMatrices(series: readonly SeriesRow[]): RegionsData {
	const matrices = MATRICES.map(({ key, def, to }): RegionMatrix => {
		const { params: _p, without: _w, build: _b, service: _s, pending: _n, destinations: _d, ...shown } = def;
		const cells = AWS_REGIONS.map((origin) =>
			AWS_REGIONS.map((destination) => {
				const at = { ...def, ...to(destination) };
				at.params = { ...def.params, ...(to(destination).params ?? {}) };
				const found = candidates(at, series, MATRIX_MACHINE, origin);
				return found.length ? cellOf(at, found[0]!) : { absent: `not measured from ${origin} to ${destination}` };
			}),
		);
		return { key, row: { ...shown, cells: [], refIndex: null }, cells };
	});
	return { regions: AWS_REGIONS, machine: MATRIX_MACHINE, matrices };
}
