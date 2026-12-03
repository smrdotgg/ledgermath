// The measured code a drawer's Provenance shows: lines copied verbatim from the benchmark's C
// source, with gaps where lines are left out. src/home/excerpts.test.ts holds every line to the
// file, so an excerpt cannot drift from the code it quotes.

export type ExcerptLine = { line: number; text: string } | { gap: true };

export type Excerpt = {
	/** The file, from the repository's root. */
	path: string;
	/** The first and last line of the range the excerpt is taken from (and links to). */
	from: number;
	to: number;
	lines: readonly ExcerptLine[];
};

const REPOSITORY = "https://github.com/smrdotgg/ledgermath/blob/main";

export const githubUrl = (e: Excerpt) => `${REPOSITORY}/${e.path}#L${e.from}-L${e.to}`;

const GAP = { gap: true } as const;

/** s3_throughput's timed request: from t0 to t1, reading 64 KiB at a time into SHA-256, then the digest's check and the histogram. */
export const S3_THROUGHPUT_HOT_LOOP: Excerpt = {
	path: "benchmarks/s3_throughput/s3_throughput.c",
	from: 414,
	to: 565,
	lines: [
		{ line: 414, text: "    uint64_t t0 = lm_now_ns();" },
		{ line: 415, text: "    int we = lm_tls_write(w->conn.tls, req_buf, req_len);" },
		GAP,
		{ line: 434, text: "    while (resp.state == LM_HTTP_HEAD) {" },
		{ line: 435, text: "        long n = bounded_read(w, w->buf, sizeof(w->buf), &late);" },
		{ line: 437, text: "            size_t used = lm_http_feed(&resp, w->buf, (size_t)n);" },
		GAP,
		{ line: 483, text: "        while (fail_kind < 0 && remaining > 0) {" },
		{ line: 484, text: "            size_t want = remaining < sizeof(w->buf) ? (size_t)remaining : sizeof(w->buf);" },
		{ line: 485, text: "            long n = bounded_read(w, w->buf, want, &late);" },
		{ line: 487, text: "                if (ok_status) SHA256_Update(&sha, w->buf, (size_t)n);" },
		GAP,
		{ line: 539, text: "    uint64_t t1 = lm_now_ns();" },
		GAP,
		{ line: 555, text: "        SHA256_Final(digest, &sha);" },
		{ line: 556, text: "        bool fixture_ok = (body_len == P.object_bytes && memcmp(digest, g_fixture_sha256, 32) == 0);" },
		GAP,
		{ line: 564, text: "            if (g_sample_counted) lm_hist_add(&w->lat, t1 >= t0 ? t1 - t0 : 0);" },
	],
};

/** The excerpt each benchmark's drawer shows, where one is written. */
export const EXCERPTS: Readonly<Record<string, Excerpt>> = { s3_throughput: S3_THROUGHPUT_HOT_LOOP };
