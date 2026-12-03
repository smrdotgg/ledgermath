/* s3_throughput: multi-connection concurrent HTTPS GET streaming benchmark.
 *
 * Spawns `concurrency` worker threads (1..128), each maintaining a kept
 * TLS 1.2/1.3 connection (reopening on server close) and streaming GET bodies
 * through a fixed 64 KiB buffer per thread while computing incremental
 * SHA-256 and verifying every 2xx body against the Fixture digest.
 *
 * Runs 1 warmup sample + LM_SAMPLES counted samples (under --quick, capped to
 * 200 ms and default 2 counted samples). Emits observed (bytes_per_repetition =
 * object_bytes), sample_started/sample_ended (repetitions = verified requests
 * completed in the sample), throughput_sample per sample, and op_histogram for
 * counted per-request latencies, all secret-guarded via lm_lines.
 *
 * A worker starts no request after the sample's duration_ms, and a request in
 * flight then has until the sample's hard deadline, duration_ms + timeout_ms
 * after its start, to finish: each read of a response is bounded by it (its
 * receive timeout cut to what is left), and a response still arriving at the
 * deadline is cut off there, its connection closed, and counted as a failed
 * request (failure "timeout", requests_cut in its throughput_sample). So a
 * server that trickles a response cannot stretch a sample past the deadline.
 *
 * Nor can a reconnect: a worker that has run a request starts no other, and
 * opens no connection, once duration_ms has passed, and none at all starts
 * after the hard deadline. A connection opened late gets only the time left
 * before the hard deadline as its DNS, connect and handshake timeouts, and a
 * per-worker timer, armed for the hard deadline and repeating every
 * DEADLINE_REPEAT_MS until the worker stops, interrupts whatever call the
 * worker is blocked in then (a handshake read at a time, each within its
 * timeout, would otherwise go on). No signal is sent before the hard deadline.
 *
 * With object_bytes of 1 MiB or more, some requests of each sample carry
 * progress points (lm_progress.h), each written as a transfer_progress event
 * inside its sample: at most PROGRESS_TRACES per sample, each worker of the
 * first PROGRESS_TRACES tracing its first PROGRESS_TRACES / min(concurrency,
 * PROGRESS_TRACES) requests of the sample whose header block leaves them in
 * their body (a response that ends at its headers takes no slot). The other
 * workers, and every request after a worker's quota, read no extra clock.
 */
#include "lm_s3_common.h"
#include "lm_hist.h"
#include "lm_progress.h"

#include <errno.h>
#include <inttypes.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "s3_throughput requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-s3_throughput/1"
#define STREAM_BUF_BYTES 65536
#define MAX_CONCURRENCY 128
/* After the hard deadline, the worker's timer signals it this often until it stops. */
#define DEADLINE_REPEAT_MS 5
/* The most requests per sample whose progress points are written (transfer_progress). */
#define PROGRESS_TRACES 16

#ifndef sigev_notify_thread_id
#define sigev_notify_thread_id _sigev_un._tid
#endif

static struct {
    uint64_t object_bytes;
    const char *key;
    unsigned concurrency;
    uint64_t duration_ms;
    uint64_t timeout_ms;
    const char *ca_file;
    const char *resolv_conf;
    lm_s3_auth_mode auth;
} P;

static lm_s3_service S;
static char g_target[3 * 1024 + 32];
static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static unsigned char g_fixture_sha256[32];
static lm_lines g_out;

/* Barrier-coordinated sample state (mutated by main between barriers). */
static pthread_barrier_t g_start_barrier;
static pthread_barrier_t g_end_barrier;
static bool g_shutdown;
static bool g_sample_counted;
static uint64_t g_sample_deadline_ns;      /* no request starts after it */
static uint64_t g_sample_hard_deadline_ns; /* no response is read after it: duration_ms + timeout_ms from the start */
static _Atomic unsigned g_conn_seq;

/* One traced request: its progress and how it ended. The clocks are lm_now_ns(). */
typedef struct {
    uint64_t t0;        /* the request's start: get_latency's own start */
    uint64_t head;      /* its header block parsed */
    uint64_t t1;        /* its body complete, or its failure: get_latency's end */
    uint64_t bytes;     /* body bytes received */
    unsigned status;
    const char *outcome;
    lm_progress progress;
} trace_t;

typedef struct {
    unsigned id;
    pthread_t thread;
    lm_s3_conn conn;
    unsigned char buf[STREAM_BUF_BYTES];
    SHA256_CTX digest_acc;
    lm_hist lat; /* counted requests' times: lm_hist_add allocates nothing */
    uint64_t rcvtimeo_ms; /* the connection's receive timeout as last set */
    timer_t deadline_timer; /* signals the worker at the sample's hard deadline */

    /* Per-sample counters (written by worker during sample, read by main after end_barrier). */
    uint64_t sample_bytes;
    uint64_t sample_ok;
    uint64_t sample_failed;
    uint64_t sample_cut; /* of the failed, those cut off at the hard deadline */
    uint64_t sample_mismatch;
    uint64_t sample_conns_opened;
    unsigned sample_statuses[1000];
    unsigned sample_failures[LM_S3_F_COUNT];

    /* Traced requests of the current sample (written by the worker during the sample,
     * read by main after end_barrier); touched before the first sample. */
    unsigned trace_quota; /* per sample; 0 for an untraced worker */
    unsigned traces;
    trace_t trace[PROGRESS_TRACES];
    lm_progress untraced; /* all zero, so off: what an untraced request notes into */
} worker_t;

static void read_params(void) {
    P.object_bytes = lm_param_u64("object_bytes", "65536");
    if (P.object_bytes == 0 || P.object_bytes > (1ULL << 30)) {
        lm_usage("parameter object_bytes must be 1 to 1073741824");
    }
    P.key = lm_param("key", "http_get/v1/65536");
    if (P.key[0] == '\0' || P.key[0] == '/' || strlen(P.key) > 1024) {
        lm_usage("parameter key must be an object key of 1 to 1024 bytes, not starting with /");
    }
    uint64_t conc = lm_param_u64("concurrency", "2");
    if (conc == 0 || conc > MAX_CONCURRENCY) {
        lm_usage("parameter concurrency must be 1 to %d, got %" PRIu64, MAX_CONCURRENCY, conc);
    }
    P.concurrency = (unsigned)conc;
    P.duration_ms = lm_param_u64("duration_ms", "200");
    if (P.duration_ms < 10 || P.duration_ms > 600000) {
        lm_usage("parameter duration_ms must be 10 to 600000");
    }
    if (lm_quick() && P.duration_ms > 200) P.duration_ms = 200;

    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms == 0 || P.timeout_ms > 600000) {
        lm_usage("parameter timeout_ms must be 1 to 600000");
    }
    P.ca_file = lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
    P.auth = lm_s3_parse_auth(lm_param("auth", "sigv4"));
    lm_s3_encode_key_target(P.key, 0, 0, g_target, sizeof(g_target));
}

static unsigned counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) return lm_quick() ? 2 : 3;
    return (unsigned)strtoul(text, NULL, 10);
}

/* ---- thread-safe request builder (no global mutable state) ---- */

static size_t build_get_request(char *out, size_t cap) {
    int n;
    if (P.auth == LM_S3_AUTH_NONE) {
        n = snprintf(out, cap,
                     "GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n\r\n",
                     g_target, S.host_header);
        if (n < 0 || (size_t)n >= cap) lm_die("request too long");
        return (size_t)n;
    }
    struct timespec wall;
    clock_gettime(CLOCK_REALTIME, &wall);
    struct tm utc;
    gmtime_r(&wall.tv_sec, &utc);
    char amz_date[17];
    strftime(amz_date, sizeof(amz_date), "%Y%m%dT%H%M%SZ", &utc);

    const char *service = lm_s3_auth_service(P.auth);
    const char *token_hdr = lm_s3_auth_token_header(P.auth);
    lm_sigv4_header headers[5] = {
        { "host", S.host_header },
        { "x-amz-checksum-mode", "ENABLED" },
        { "x-amz-content-sha256", LM_S3_EMPTY_SHA256 },
        { "x-amz-date", amz_date },
        { token_hdr, S.token },
    };
    lm_sigv4_request sr = {
        .method = "GET",
        .canonical_uri = g_target,
        .canonical_query = "",
        .headers = headers,
        .header_count = S.token != NULL ? 5 : 4,
        .payload_sha256 = LM_S3_EMPTY_SHA256,
        .amz_date = amz_date,
        .region = S.region,
        .service = service,
        .access_key_id = S.key_id,
        .secret_access_key = S.secret,
    };
    lm_sigv4_result signed_;
    const char *why = lm_sigv4_sign(&sr, &signed_);
    if (why != NULL) lm_die("cannot sign request: %s", why);
    n = snprintf(out, cap,
                 "GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n"
                 "x-amz-content-sha256: " LM_S3_EMPTY_SHA256 "\r\nx-amz-date: %s\r\n%s%s%s%sAuthorization: %s\r\n\r\n",
                 g_target, S.host_header, amz_date,
                 S.token ? token_hdr : "", S.token ? ": " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                 signed_.authorization);
    OPENSSL_cleanse(&signed_, sizeof(signed_));
    if (n < 0 || (size_t)n >= cap) lm_die("request too long");
    return (size_t)n;
}

/* ---- streaming chunked decoder (fixed memory, incremental SHA-256) ---- */

typedef struct {
    int state; /* 0=size, 1=data, 2=data_crlf, 3=trailer, 4=done, -1=error */
    uint64_t left;
    unsigned char line[1024];
    size_t line_len;
    bool hash_body;
    SHA256_CTX *sha;
    uint64_t body_len;
} stream_chunked;

static int hex_digit(unsigned char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static bool chunked_line_byte(stream_chunked *sc, unsigned char c) {
    if (sc->line_len > 0 && sc->line[sc->line_len - 1] == '\r') {
        if (c != '\n') {
            sc->state = -1;
            return false;
        }
        sc->line_len--;
        return true;
    }
    if (c == '\n' || sc->line_len == sizeof(sc->line)) {
        sc->state = -1;
        return false;
    }
    sc->line[sc->line_len++] = c;
    return false;
}

static size_t stream_chunked_feed(stream_chunked *sc, const unsigned char *data, size_t len) {
    size_t used = 0;
    while (used < len && sc->state >= 0 && sc->state < 4) {
        if (sc->state == 1) {
            size_t take = len - used;
            if (take > sc->left) take = (size_t)sc->left;
            if (sc->hash_body && take > 0) SHA256_Update(sc->sha, data + used, take);
            sc->body_len += take;
            sc->left -= take;
            used += take;
            if (sc->left == 0) {
                sc->state = 2;
                sc->line_len = 0;
            }
            continue;
        }
        unsigned char c = data[used++];
        if (!chunked_line_byte(sc, c)) continue;
        size_t n = sc->line_len;
        sc->line_len = 0;
        if (sc->state == 0) {
            size_t i = 0;
            uint64_t sz = 0;
            while (i < n) {
                int d = hex_digit(sc->line[i]);
                if (d < 0) break;
                if (sz > (UINT64_C(1) << 56)) {
                    sc->state = -1;
                    return used;
                }
                sz = sz * 16 + (uint64_t)d;
                i++;
            }
            if (i == 0) {
                sc->state = -1;
                return used;
            }
            if (sz == 0) sc->state = 3;
            else {
                sc->left = sz;
                sc->state = 1;
            }
        } else if (sc->state == 2) {
            if (n != 0) {
                sc->state = -1;
                return used;
            }
            sc->state = 0;
        } else if (sc->state == 3) {
            if (n == 0) sc->state = 4;
        }
    }
    return used;
}

/* ---- worker connection & request execution ---- */

static void worker_close_conn(worker_t *w, bool notify) {
    if (!w->conn.open) return;
    if (notify && w->conn.tls != NULL) lm_tls_shutdown(w->conn.tls);
    close(w->conn.fd);
    w->conn.fd = -1;
    lm_tls_free(w->conn.tls);
    w->conn.tls = NULL;
    w->conn.open = false;
}

static void set_sndtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_SNDTIMEO: %s", strerror(errno));
}

/* The time left before the sample's hard deadline, in whole milliseconds
 * rounded up, at most timeout_ms; 0 once it has passed. */
static uint64_t ms_before_hard_deadline(void) {
    uint64_t now = lm_s3_monotonic_ns();
    if (now >= g_sample_hard_deadline_ns) return 0;
    uint64_t left_ms = (g_sample_hard_deadline_ns - now + 999999) / 1000000;
    return left_ms < P.timeout_ms ? left_ms : P.timeout_ms;
}

/* Opens the worker's connection. In a sample (in_sample), its DNS, connect
 * and handshake timeouts are what is left before the hard deadline, and none
 * is opened once it has passed (*out_fail_kind timeout). */
static bool worker_open_conn(worker_t *w, int *out_fail_kind, bool in_sample) {
    uint64_t timeout_ms = in_sample ? ms_before_hard_deadline() : P.timeout_ms;
    if (timeout_ms == 0) {
        if (out_fail_kind != NULL) *out_fail_kind = LM_S3_F_TIMEOUT;
        return false;
    }
    lm_s3_dns_query q;
    lm_s3_dns_prepare(&q, &g_resolver, g_resolver_text, S.host, timeout_ms);
    lm_s3_prepare_connection(&w->conn, S.host, timeout_ms);
    lm_s3_setup s;
    memset(&s, 0, sizeof(s));
    s.start = lm_s3_now_mark();
    unsigned num = atomic_fetch_add_explicit(&g_conn_seq, 1, memory_order_relaxed);
    bool ok = lm_s3_open_connection(&w->conn, &q, &s, S.host, S.port, num);
    if (w->conn.open) w->sample_conns_opened++;
    if (!ok) {
        if (out_fail_kind != NULL) *out_fail_kind = s.f.failure >= 0 ? s.f.failure : LM_S3_F_SYSTEM;
        worker_close_conn(w, false);
        return false;
    }
    w->rcvtimeo_ms = timeout_ms; /* as lm_s3_prepare_connection set it; bounded_read cuts it further */
    /* Writes get the connection's own timeout again: after the duration the timer bounds them. */
    if (timeout_ms != P.timeout_ms) set_sndtimeo(w, P.timeout_ms);
    return true;
}

static void set_rcvtimeo(worker_t *w, uint64_t ms) {
    struct timeval tv = { (time_t)(ms / 1000), (suseconds_t)((ms % 1000) * 1000) };
    if (setsockopt(w->conn.fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_RCVTIMEO: %s", strerror(errno));
    w->rcvtimeo_ms = ms;
}

/* One read of a response, bounded by the sample's hard deadline: what
 * lm_tls_read returns, or -1 with *late set when the deadline has passed
 * (before the read, or during it). Until the sample's duration ends at least
 * timeout_ms is left, so the receive timeout is the connection's own and
 * nothing is set; after, it is cut to what is left before each read. */
static long bounded_read(worker_t *w, void *buf, size_t cap, bool *late) {
    uint64_t now = lm_s3_monotonic_ns();
    if (now >= g_sample_hard_deadline_ns) {
        *late = true;
        return -1;
    }
    uint64_t left_ms = (g_sample_hard_deadline_ns - now + 999999) / 1000000;
    uint64_t want = left_ms < P.timeout_ms ? left_ms : P.timeout_ms;
    if (want != w->rcvtimeo_ms) set_rcvtimeo(w, want);
    long n = lm_tls_read(w->conn.tls, buf, cap);
    if (n < 0 && lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) *late = true;
    return n;
}

/* The failure of a read that returned n < 0 (bounded_read). */
static int read_failure(const worker_t *w, long n, bool late) {
    if (late) return LM_S3_F_TIMEOUT;
    int e = (int)-n;
    return lm_s3_failure_of_tls(e == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : e);
}

/* Runs one GET over w->conn, streaming body through w->buf (64 KiB) with
 * incremental SHA-256 verification. Returns true if the request completed
 * (whether 2xx or non-2xx) and updates worker counters. Every read is
 * bounded by the sample's hard deadline (bounded_read). */
static bool worker_one_request(worker_t *w, bool *server_answered) {
    *server_answered = false;
    if (w->conn.open) {
        if (lm_tls_check_idle(w->conn.tls, w->conn.fd) != LM_TLS_IDLE) {
            worker_close_conn(w, false);
        }
    }
    if (!w->conn.open) {
        int fk = LM_S3_F_SYSTEM;
        if (!worker_open_conn(w, &fk, true)) {
            /* Ended by the hard deadline (its timeouts, or the timer's signal): cut there. */
            if (lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) {
                fk = LM_S3_F_TIMEOUT;
                w->sample_cut++;
            }
            w->sample_failed++;
            w->sample_failures[fk]++;
            return false;
        }
    }

    char req_buf[16384];
    size_t req_len = build_get_request(req_buf, sizeof(req_buf));

    lm_http_response resp;
    lm_http_init(&resp, NULL, 0, LM_S3_MAX_HEAD);

    /* A traced request takes the next slot; it is kept (w->traces counts it) only if its
     * header block leaves it in its body (LM_HTTP_BODY): a response that ends at its
     * headers (a 503 with Content-Length: 0, a 204) or fails before them gives the slot
     * back to the worker's next request. */
    trace_t *tr = w->traces < w->trace_quota ? &w->trace[w->traces] : NULL;
    lm_progress *pg = &w->untraced;
    if (tr != NULL) {
        lm_progress_init(&tr->progress, P.object_bytes);
        pg = &tr->progress;
    }

    uint64_t t0 = lm_now_ns();
    int we = lm_tls_write(w->conn.tls, req_buf, req_len);
    OPENSSL_cleanse(req_buf, req_len);
    if (we != LM_TLS_OK) {
        int fk = lm_s3_failure_of_tls(we == LM_TLS_FAILED ? lm_tls_failure(w->conn.tls) : we);
        if (lm_s3_monotonic_ns() >= g_sample_hard_deadline_ns) {
            fk = LM_S3_F_TIMEOUT;
            w->sample_cut++;
        }
        w->sample_failed++;
        w->sample_failures[fk]++;
        worker_close_conn(w, false);
        lm_http_free(&resp);
        return false;
    }

    /* Phase 1: read and parse HTTP response headers via lm_http_feed. */
    size_t leftover_off = 0, leftover_len = 0;
    int fail_kind = -1;
    bool late = false;
    while (resp.state == LM_HTTP_HEAD) {
        long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
        if (n > 0) {
            size_t used = lm_http_feed(&resp, w->buf, (size_t)n);
            if (resp.state == LM_HTTP_ERROR) {
                fail_kind = LM_S3_F_PROTOCOL;
                break;
            }
            if (resp.state != LM_HTTP_HEAD) {
                if (tr != NULL && resp.state == LM_HTTP_BODY) tr->head = lm_now_ns();
                leftover_off = used;
                leftover_len = (size_t)n - used;
            }
        } else if (n == 0) {
            fail_kind = LM_S3_F_EOF;
            break;
        } else {
            fail_kind = read_failure(w, n, late);
            break;
        }
    }

    if (fail_kind >= 0) {
        w->sample_failed++;
        if (late) w->sample_cut++;
        w->sample_failures[fail_kind]++;
        worker_close_conn(w, false);
        lm_http_free(&resp);
        return false;
    }

    /* No body: the slot stays free, and the request reads no clock of its own. */
    if (resp.state != LM_HTTP_BODY) tr = NULL;

    bool ok_status = resp.status >= 200 && resp.status < 300;
    SHA256_CTX sha;
    if (ok_status) SHA256_Init(&sha);
    uint64_t body_len = 0;

    /* Phase 2: stream body through w->buf (64 KiB) with incremental SHA-256. */
    if (resp.state == LM_HTTP_DONE || resp.framing == LM_HTTP_NONE) {
        if (leftover_len > 0 || lm_tls_pending(w->conn.tls) > 0) fail_kind = LM_S3_F_PROTOCOL;
    } else if (resp.framing == LM_HTTP_LENGTH) {
        uint64_t remaining = resp.content_length;
        if (leftover_len > 0) {
            if (leftover_len > remaining) {
                fail_kind = LM_S3_F_PROTOCOL;
            } else {
                if (ok_status) SHA256_Update(&sha, w->buf + leftover_off, leftover_len);
                body_len += leftover_len;
                remaining -= leftover_len;
                lm_progress_note(pg, body_len);
            }
        }
        while (fail_kind < 0 && remaining > 0) {
            size_t want = remaining < sizeof(w->buf) ? (size_t)remaining : sizeof(w->buf);
            long n = bounded_read(w, w->buf, want, &late);
            if (n > 0) {
                if (ok_status) SHA256_Update(&sha, w->buf, (size_t)n);
                body_len += (uint64_t)n;
                remaining -= (uint64_t)n;
                lm_progress_note(pg, body_len);
            } else if (n == 0) {
                fail_kind = LM_S3_F_EOF;
            } else {
                fail_kind = read_failure(w, n, late);
            }
        }
        if (fail_kind < 0 && lm_tls_pending(w->conn.tls) > 0) fail_kind = LM_S3_F_PROTOCOL;
    } else if (resp.framing == LM_HTTP_CHUNKED) {
        stream_chunked sc;
        memset(&sc, 0, sizeof(sc));
        sc.hash_body = ok_status;
        sc.sha = &sha;
        if (leftover_len > 0) {
            size_t used = stream_chunked_feed(&sc, w->buf + leftover_off, leftover_len);
            if (sc.state < 0) fail_kind = LM_S3_F_PROTOCOL;
            else if (sc.state == 4 && used < leftover_len) fail_kind = LM_S3_F_PROTOCOL;
            lm_progress_note(pg, sc.body_len);
        }
        while (fail_kind < 0 && sc.state < 4) {
            long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
            if (n > 0) {
                size_t used = stream_chunked_feed(&sc, w->buf, (size_t)n);
                if (sc.state < 0) fail_kind = LM_S3_F_PROTOCOL;
                else if (sc.state == 4 && used < (size_t)n) fail_kind = LM_S3_F_PROTOCOL;
                lm_progress_note(pg, sc.body_len);
            } else if (n == 0) {
                fail_kind = LM_S3_F_EOF;
            } else {
                fail_kind = read_failure(w, n, late);
            }
        }
        body_len = sc.body_len;
        if (fail_kind < 0 && lm_tls_pending(w->conn.tls) > 0) fail_kind = LM_S3_F_PROTOCOL;
    } else { /* LM_HTTP_CLOSE */
        if (leftover_len > 0) {
            if (ok_status) SHA256_Update(&sha, w->buf + leftover_off, leftover_len);
            body_len += leftover_len;
            lm_progress_note(pg, body_len);
        }
        while (fail_kind < 0) {
            long n = bounded_read(w, w->buf, sizeof(w->buf), &late);
            if (n > 0) {
                if (ok_status) SHA256_Update(&sha, w->buf, (size_t)n);
                body_len += (uint64_t)n;
                lm_progress_note(pg, body_len);
            } else if (n == 0) {
                break;
            } else {
                fail_kind = read_failure(w, n, late);
            }
        }
    }

    uint64_t t1 = lm_now_ns();
    w->conn.requests++;
    if (tr != NULL) {
        tr->t0 = t0;
        tr->t1 = t1;
        tr->bytes = body_len;
        tr->status = resp.status;
        tr->outcome = fail_kind < 0 ? "complete" : late ? "cut" : LM_S3_FAILURE_NAMES[fail_kind];
        w->traces++;
    }

    if (fail_kind >= 0) {
        w->sample_failed++;
        if (late) w->sample_cut++;
        w->sample_failures[fail_kind]++;
        worker_close_conn(w, false);
        lm_http_free(&resp);
        return false;
    }

    *server_answered = true;
    w->sample_statuses[resp.status]++;
    if (ok_status) {
        unsigned char digest[32];
        SHA256_Final(digest, &sha);
        bool fixture_ok = (body_len == P.object_bytes && memcmp(digest, g_fixture_sha256, 32) == 0);
        size_t csum_len = 0;
        const unsigned char *csum = lm_http_get(&resp, "x-amz-checksum-sha256", &csum_len);
        bool csum_ok = (csum == NULL) || lm_s3_checksum_matches(csum, csum_len, digest);
        if (tr != NULL) tr->outcome = fixture_ok && csum_ok ? "verified" : "mismatch";
        if (fixture_ok && csum_ok) {
            w->sample_ok++;
            w->sample_bytes += body_len;
            SHA256_Update(&w->digest_acc, digest, 32);
            if (g_sample_counted) lm_hist_add(&w->lat, t1 >= t0 ? t1 - t0 : 0);
        } else {
            w->sample_mismatch++;
            w->sample_failed++;
        }
    } else {
        w->sample_failed++;
    }

    if (!resp.keep_alive) worker_close_conn(w, true);
    lm_http_free(&resp);
    return true;
}

static void on_deadline_signal(int sig) { (void)sig; }

/* Arms (at the hard deadline, then every DEADLINE_REPEAT_MS) or, with at_ns 0, disarms the worker's timer. */
static void arm_deadline_timer(worker_t *w, uint64_t at_ns) {
    struct itimerspec when;
    memset(&when, 0, sizeof(when));
    if (at_ns != 0) {
        when.it_value.tv_sec = (time_t)(at_ns / 1000000000ULL);
        when.it_value.tv_nsec = (long)(at_ns % 1000000000ULL);
        when.it_interval.tv_nsec = DEADLINE_REPEAT_MS * 1000000L;
    }
    if (timer_settime(w->deadline_timer, at_ns != 0 ? TIMER_ABSTIME : 0, &when, NULL) != 0) lm_die("timer_settime: %s", strerror(errno));
}

static void *worker_main(void *arg) {
    worker_t *w = (worker_t *)arg;
    struct sigevent ev;
    memset(&ev, 0, sizeof(ev));
    ev.sigev_notify = SIGEV_THREAD_ID;
    ev.sigev_signo = SIGRTMIN;
    ev.sigev_notify_thread_id = (pid_t)syscall(SYS_gettid);
    if (timer_create(CLOCK_MONOTONIC, &ev, &w->deadline_timer) != 0) lm_die("timer_create: %s", strerror(errno));
    /* Pre-open initial TLS connection before sample 0. */
    (void)worker_open_conn(w, NULL, false);

    for (;;) {
        /* Between samples: a receive timeout cut in the last one's drain is the connection's own again. */
        if (w->conn.open && w->rcvtimeo_ms != P.timeout_ms) set_rcvtimeo(w, P.timeout_ms);
        pthread_barrier_wait(&g_start_barrier);
        if (g_shutdown) break;

        w->sample_bytes = 0;
        w->sample_ok = 0;
        w->sample_failed = 0;
        w->sample_cut = 0;
        w->sample_mismatch = 0;
        w->sample_conns_opened = 0;
        memset(w->sample_statuses, 0, sizeof(w->sample_statuses));
        memset(w->sample_failures, 0, sizeof(w->sample_failures));
        w->traces = 0;

        arm_deadline_timer(w, g_sample_hard_deadline_ns);
        unsigned consec_fail = 0;
        uint64_t my_done = 0;
        for (;;) {
            /* After the duration, a worker that has run a request starts no
             * other (nor its reconnect), whatever the others have done; after
             * the hard deadline, none starts at all. */
            uint64_t now = lm_s3_monotonic_ns();
            if (now >= g_sample_hard_deadline_ns) break;
            if (my_done > 0 && now >= g_sample_deadline_ns) break;
            if (consec_fail >= LM_S3_UNREACHABLE_LIMIT) break;
            bool answered = false;
            worker_one_request(w, &answered);
            if (answered) consec_fail = 0;
            else consec_fail++;
            my_done++;
        }
        arm_deadline_timer(w, 0);

        pthread_barrier_wait(&g_end_barrier);
    }

    worker_close_conn(w, true);
    timer_delete(w->deadline_timer);
    return NULL;
}

/* The sample's traced requests, in the order they started, as transfer_progress events. */
static void progress_lines(const worker_t *workers, unsigned tracers, unsigned sample) {
    struct {
        const trace_t *tr;
        unsigned worker;
    } all[PROGRESS_TRACES];
    unsigned n = 0;
    for (unsigned i = 0; i < tracers; i++) {
        for (unsigned k = 0; k < workers[i].traces && n < PROGRESS_TRACES; k++) {
            all[n].tr = &workers[i].trace[k];
            all[n].worker = i;
            n++;
        }
    }
    for (unsigned i = 1; i < n; i++) { /* insertion sort by start; at most 16 */
        for (unsigned j = i; j > 0 && all[j].tr->t0 < all[j - 1].tr->t0; j--) {
            const trace_t *tr = all[j].tr;
            unsigned w = all[j].worker;
            all[j] = all[j - 1];
            all[j - 1].tr = tr;
            all[j - 1].worker = w;
        }
    }
    for (unsigned i = 0; i < n; i++) {
        const trace_t *tr = all[i].tr;
        lm_lines_begin(&g_out, "transfer_progress", tr->t0);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_u64(&g_out, "worker", all[i].worker);
        lm_lines_u64(&g_out, "status", tr->status);
        lm_lines_str(&g_out, "outcome", tr->outcome);
        lm_lines_u64(&g_out, "bytes", tr->bytes);
        lm_lines_u64(&g_out, "head_ns", tr->head - tr->t0);
        lm_lines_u64(&g_out, "end_ns", tr->t1 - tr->t0);
        lm_progress_lines(&g_out, NULL, &tr->progress, "request_start", tr->t0);
        lm_lines_end(&g_out);
    }
}

int main(int argc, char **argv) {
    lm_s3_protect_memory();
    signal(SIGPIPE, SIG_IGN);
    /* The workers' deadline timers' signal: it only interrupts, never restarts, the call it lands in. */
    struct sigaction deadline_action;
    memset(&deadline_action, 0, sizeof(deadline_action));
    deadline_action.sa_handler = on_deadline_signal;
    sigemptyset(&deadline_action.sa_mask);
    if (sigaction(SIGRTMIN, &deadline_action, NULL) != 0) lm_die("sigaction: %s", strerror(errno));
    lm_start(argc, argv);
    read_params();
    lm_s3_read_service(&S, P.auth);
    unsigned counted = counted_samples();
    unsigned total_samples = counted + 1; /* sample 0 = warmup */

    lm_s3_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text));
    unsigned char ca_sha256[32];
    lm_s3_sha256_file(P.ca_file, ca_sha256);
    char err[512];
    if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    lm_s3_fixture_sha256(P.object_bytes, g_fixture_sha256);

    lm_lines_init(&g_out);
    lm_lines_set_filter(lm_s3_may_print);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "bytes_per_repetition", P.object_bytes);
    lm_lines_u64(&g_out, "concurrency", P.concurrency);
    lm_lines_u64(&g_out, "duration_ms", P.duration_ms);
    /* A request in flight at duration_ms has this long more, then it is cut off. */
    lm_lines_u64(&g_out, "drain_limit_ms", P.timeout_ms);
    lm_lines_str(&g_out, "tls_library", lm_tls_library());
    lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
    if (!lm_tls_describe_offer(&g_out, S.host, err, sizeof(err))) lm_die("%s", err);
    lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
    lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
    lm_lines_u64(&g_out, "ca_certificates_rejected", lm_tls_ca_rejected());
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    lm_lines_hex(&g_out, "fixture_sha256", g_fixture_sha256, 32);
    lm_lines_u64(&g_out, "stream_buffer_bytes", STREAM_BUF_BYTES);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    worker_t *workers = calloc(P.concurrency, sizeof(worker_t));
    if (workers == NULL) lm_die("cannot allocate %u workers", P.concurrency);

    if (pthread_barrier_init(&g_start_barrier, NULL, P.concurrency + 1) != 0 ||
        pthread_barrier_init(&g_end_barrier, NULL, P.concurrency + 1) != 0) {
        lm_die("pthread_barrier_init failed");
    }

    /* Progress traces: PROGRESS_TRACES per sample at most, shared by the first
     * min(concurrency, PROGRESS_TRACES) workers; their slots are touched now, so
     * no page of them is first touched inside a sample. */
    unsigned tracers = P.object_bytes >= LM_PROGRESS_MIN_BYTES ? (P.concurrency < PROGRESS_TRACES ? P.concurrency : PROGRESS_TRACES) : 0;
    for (unsigned i = 0; i < tracers; i++) {
        workers[i].trace_quota = PROGRESS_TRACES / tracers;
        memset(workers[i].trace, 0, sizeof(workers[i].trace));
    }

    for (unsigned i = 0; i < P.concurrency; i++) {
        workers[i].id = i;
        workers[i].conn.fd = -1;
        SHA256_Init(&workers[i].digest_acc);
        lm_hist_init(&workers[i].lat);
        if (pthread_create(&workers[i].thread, NULL, worker_main, &workers[i]) != 0) {
            lm_die("pthread_create failed for worker %u", i);
        }
    }

    uint64_t total_ok = 0, total_failed = 0, total_cut = 0, total_bytes = 0, total_conns = 0;
    bool body_mismatch = false, any_error = false;
    unsigned statuses[1000] = { 0 };
    unsigned failures[LM_S3_F_COUNT] = { 0 };
    uint64_t pre_conns = 0;

    for (unsigned s = 0; s < total_samples; s++) {
        bool warmup = (s == 0);
        g_sample_counted = !warmup;
        g_sample_deadline_ns = lm_s3_monotonic_ns() + P.duration_ms * 1000000ULL;
        g_sample_hard_deadline_ns = g_sample_deadline_ns + P.timeout_ms * 1000000ULL;

        uint64_t t_start = lm_now_ns();
        pthread_barrier_wait(&g_start_barrier);
        pthread_barrier_wait(&g_end_barrier);
        uint64_t t_end = lm_now_ns();

        uint64_t s_bytes = 0, s_ok = 0, s_failed = 0, s_cut = 0, s_mismatch = 0, s_conns = 0;
        for (unsigned i = 0; i < P.concurrency; i++) {
            s_bytes += workers[i].sample_bytes;
            s_ok += workers[i].sample_ok;
            s_failed += workers[i].sample_failed;
            s_cut += workers[i].sample_cut;
            s_mismatch += workers[i].sample_mismatch;
            s_conns += workers[i].sample_conns_opened;
            for (unsigned c = 0; c < 1000; c++) statuses[c] += workers[i].sample_statuses[c];
            for (int f = 0; f < LM_S3_F_COUNT; f++) failures[f] += workers[i].sample_failures[f];
        }
        total_ok += s_ok;
        total_failed += s_failed;
        total_cut += s_cut;
        total_bytes += s_bytes;
        total_conns += s_conns;
        if (s_mismatch > 0) body_mismatch = true;
        if (s_failed > 0 || s_ok == 0) any_error = true;

        uint64_t duration_ns = t_end > t_start ? (t_end - t_start) : 1;
        uint64_t throughput_bps = (uint64_t)(((__uint128_t)s_bytes * 1000000000ULL) / duration_ns);
        uint64_t reps = s_ok > 0 ? s_ok : 1;

        lm_lines_begin(&g_out, "sample_started", t_start);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_bool(&g_out, "warmup", warmup);
        lm_lines_u64(&g_out, "repetitions", reps);
        lm_lines_end(&g_out);
        progress_lines(workers, tracers, s);

        lm_lines_begin(&g_out, "throughput_sample", t_end);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_bool(&g_out, "warmup", warmup);
        lm_lines_u64(&g_out, "bytes", s_bytes);
        lm_lines_u64(&g_out, "requests_ok", s_ok);
        lm_lines_u64(&g_out, "requests_failed", s_failed);
        lm_lines_u64(&g_out, "requests_cut", s_cut);
        lm_lines_u64(&g_out, "duration_ns", duration_ns);
        lm_lines_u64(&g_out, "throughput_bps", throughput_bps);
        lm_lines_end(&g_out);

        lm_lines_begin(&g_out, "sample_ended", t_end);
        lm_lines_u64(&g_out, "sample", s);
        lm_lines_end(&g_out);
        lm_lines_flush(&g_out);
    }

    /* Shut down workers cleanly. */
    g_shutdown = true;
    pthread_barrier_wait(&g_start_barrier);
    for (unsigned i = 0; i < P.concurrency; i++) {
        pthread_join(workers[i].thread, NULL);
    }
    pre_conns = atomic_load_explicit(&g_conn_seq, memory_order_relaxed);
    if (pre_conns > total_conns) total_conns = pre_conns;

    /* Merge per-worker latency histograms for counted requests and emit op_histogram. */
    static lm_hist merged;
    lm_hist_init(&merged);
    merged.interval = "counted_samples";
    SHA256_CTX final_guard;
    SHA256_Init(&final_guard);
    for (unsigned i = 0; i < P.concurrency; i++) {
        lm_hist_merge(&merged, &workers[i].lat);
        unsigned char wd[32];
        SHA256_Final(wd, &workers[i].digest_acc);
        SHA256_Update(&final_guard, wd, 32);
    }

    /* lm_hist writes stdout itself; what g_out holds goes first. The event
     * holds numbers and the metric's name, nothing the secret filter guards. */
    lm_lines_flush(&g_out);
    lm_hist_emit_any("get_latency", &merged);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "requests_ok", total_ok);
    lm_lines_u64(&g_out, "requests_failed", total_failed);
    lm_lines_u64(&g_out, "requests_cut_at_deadline", total_cut);
    lm_lines_u64(&g_out, "total_bytes", total_bytes);
    lm_lines_bool(&g_out, "body_mismatch", body_mismatch);
    lm_lines_u64(&g_out, "connections_opened", total_conns);
    lm_lines_object(&g_out, "statuses");
    for (unsigned c = 0; c < 1000; c++) {
        if (statuses[c] == 0) continue;
        char code[8];
        snprintf(code, sizeof(code), "%u", c);
        lm_lines_u64(&g_out, code, statuses[c]);
    }
    lm_lines_close(&g_out);
    lm_lines_object(&g_out, "failures");
    for (int f = 0; f < LM_S3_F_COUNT; f++) {
        if (failures[f] > 0) lm_lines_u64(&g_out, LM_S3_FAILURE_NAMES[f], failures[f]);
    }
    lm_lines_close(&g_out);
    lm_lines_u64(&g_out, "fields_withheld", lm_lines_withheld_fields());
    lm_lines_u64(&g_out, "lines_withheld", lm_lines_withheld_lines());
    lm_lines_end(&g_out);

    unsigned char guard[32];
    SHA256_Final(guard, &final_guard);
    uint64_t checksum = 0;
    for (int i = 0; i < 8; i++) checksum = (checksum << 8) | guard[i];
    lm_lines_begin(&g_out, "verified", lm_now_ns());
    char text[24];
    snprintf(text, sizeof(text), "0x%016" PRIx64, checksum);
    lm_lines_str(&g_out, "checksum", text);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    pthread_barrier_destroy(&g_start_barrier);
    pthread_barrier_destroy(&g_end_barrier);
    free(workers);
    lm_lines_free(&g_out);
    lm_finish();

    if (body_mismatch) return 1;
    if (any_error) return 4;
    return 0;
}
