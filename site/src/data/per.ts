/**
 * What one repetition of a benchmark that times a loop (runs v1) is, from a Series' own params,
 * for a benchmark whose repetition changes with them: a 16 GiB pass is not a 1 GiB pass, and a
 * timed net_throughput sample counts bytes, not samples. The operation pages (./ops.ts) and the
 * home timetable's cells (./timetable.ts) both say a P50 "per" what this returns; null for a
 * benchmark whose repetition its params do not change (the page's own `per` then stands).
 */
import { formatBytes } from "./figures";

type Scalar = string | number | boolean;

/** BYTES as a reader says a size: "64 B", "1 MiB", "16 GiB"; null when it is not a positive number. */
function size(bytes: Scalar | undefined): string | null {
	if (typeof bytes !== "number" || !(bytes > 0)) return null;
	const b = formatBytes(bytes);
	return `${b.full} ${b.unit}`;
}

/** BENCHMARK's repetition for a Series with PARAMS ("16 GiB pass", "byte"); null where the benchmark's page says it once. */
export function perOfParams(benchmark: string, params: Readonly<Record<string, Scalar>>): string | null {
	switch (benchmark) {
		case "hash": {
			const s = size(params.size_bytes);
			return s ? `${s} hash` : "hash";
		}
		case "memory_read":
		case "memory_read_random":
		case "memory_write": {
			const s = size(params.size_bytes);
			return s ? `${s} pass` : "pass";
		}
		case "sort": {
			const s = size(params.size_bytes);
			return s ? `${s} sort` : "sort";
		}
		case "net_throughput": {
			// Timed mode (duration_ms > 0) sets repetitions to the bytes moved: its time per repetition is per byte.
			if (typeof params.duration_ms === "number" && params.duration_ms > 0) return "byte";
			const s = size(params.bytes_per_sample);
			return s ? `${s} sample` : "sample";
		}
		default:
			return null;
	}
}
