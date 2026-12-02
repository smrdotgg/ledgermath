/* http_head: HTTPS HEAD metadata latency to S3, one request per sample.
 *
 * Uses lm_dns, lm_tls, lm_sigv4, lm_http, and lm_lines (via lm_s3_common).
 * Stops reading as soon as LM_HTTP_HEAD completes (HEAD responses carry no
 * message body even when Content-Length > 0) and emits http_op_ended /
 * http_op_failed events rather than response_ended / request_failed.
 */
#include "lm_s3_common.h"

#include <errno.h>
#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "http_head requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-http_head/1"

static struct {
    const char *key;
    uint64_t key_pool_size;
    bool key_pool_size_set;
    lm_s3_conn_mode connection;
    uint64_t gap_mean_ms;
    uint64_t budget_seconds;
    uint64_t timeout_ms;
    const char *ca_file;
    const char *resolv_conf;
    lm_s3_auth_mode auth;
} P;

static lm_s3_service S;
static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static lm_lines g_out;
static lm_s3_cert_cache g_certs;
static unsigned g_next_connection;
static uint64_t g_run_start, g_budget_ns;
static uint64_t g_rng = LM_S3_GAP_SEED;
static unsigned char g_scratch[16384 + 512];

static struct {
    unsigned requests_made;
    unsigned responses;
    unsigned responses_2xx;
    unsigned requests_failed;
    unsigned setups_failed;
    unsigned connections_opened;
    bool any_error;
    unsigned statuses[1000];
    unsigned failures[LM_S3_F_COUNT];
    SHA256_CTX digests;
} R;

static void read_params(void) {
    P.key = lm_param("key", "http_get/v1/4096");
    if (P.key[0] == '\0' || P.key[0] == '/' || strlen(P.key) > 1024) {
        lm_usage("parameter key must be an object key of 1 to 1024 bytes, not starting with /");
    }
    P.key_pool_size = lm_s3_optional_u64_param("key_pool_size", 1000000ULL, &P.key_pool_size_set);
    const char *connection = lm_param("connection", "new");
    if (strcmp(connection, "new") == 0) P.connection = LM_S3_CONN_NEW;
    else if (strcmp(connection, "reused") == 0) P.connection = LM_S3_CONN_REUSED;
    else lm_usage("parameter connection must be new or reused, got \"%s\"", connection);
    P.gap_mean_ms = lm_param_u64("gap_mean_ms", "10");
    if (P.gap_mean_ms > 60000) lm_usage("parameter gap_mean_ms must be at most 60000");
    P.budget_seconds = lm_param_u64("budget_seconds", "60");
    if (P.budget_seconds == 0 || P.budget_seconds > 86400) lm_usage("parameter budget_seconds must be 1 to 86400");
    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms == 0 || P.timeout_ms > 600000) lm_usage("parameter timeout_ms must be 1 to 600000");
    P.ca_file = lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
    P.auth = lm_s3_parse_auth(lm_param("auth", "sigv4"));
    /* Validate base key encoding up front. */
    char check[3 * 1024 + 32];
    lm_s3_encode_key_target(P.key, P.key_pool_size, 0, check, sizeof(check));
}

static unsigned counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) return 3;
    return (unsigned)strtoul(text, NULL, 10);
}

static bool budget_spent(void) {
    return lm_s3_monotonic_ns() - g_run_start >= g_budget_ns;
}

/* ---- request building ---- */

typedef struct {
    char text[16384];
    size_t len;
    char target[3 * 1024 + 32];
    char amz_date[17];
    char credential_scope[128];
    char signed_headers[1024];
} head_request;

static void build_request(head_request *rq, unsigned number) {
    lm_s3_encode_key_target(P.key, P.key_pool_size, number, rq->target, sizeof(rq->target));
    int n;
    if (P.auth == LM_S3_AUTH_NONE) {
        n = snprintf(rq->text, sizeof(rq->text),
                     "HEAD %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n\r\n",
                     rq->target, S.host_header);
        if (n < 0 || (size_t)n >= sizeof(rq->text)) lm_die("the request is too long");
        rq->len = (size_t)n;
        return;
    }
    struct timespec wall;
    clock_gettime(CLOCK_REALTIME, &wall);
    struct tm utc;
    gmtime_r(&wall.tv_sec, &utc);
    strftime(rq->amz_date, sizeof(rq->amz_date), "%Y%m%dT%H%M%SZ", &utc);
    const char *service = lm_s3_auth_service(P.auth);
    const char *token_hdr = lm_s3_auth_token_header(P.auth);
    lm_sigv4_header headers[5] = {
        { "host", S.host_header },
        { "x-amz-checksum-mode", "ENABLED" },
        { "x-amz-content-sha256", LM_S3_EMPTY_SHA256 },
        { "x-amz-date", rq->amz_date },
        { token_hdr, S.token },
    };
    lm_sigv4_request sr = {
        .method = "HEAD",
        .canonical_uri = rq->target,
        .canonical_query = "",
        .headers = headers,
        .header_count = S.token != NULL ? 5 : 4,
        .payload_sha256 = LM_S3_EMPTY_SHA256,
        .amz_date = rq->amz_date,
        .region = S.region,
        .service = service,
        .access_key_id = S.key_id,
        .secret_access_key = S.secret,
    };
    static lm_sigv4_result signed_;
    const char *why = lm_sigv4_sign(&sr, &signed_);
    if (why != NULL) lm_die("cannot sign the request: %s", why);
    if (!lm_secret_add(LM_S3_SECRET_SIGNATURES + (int)(number % (LM_SECRET_SLOTS - LM_S3_SECRET_SIGNATURES)),
                       signed_.signature, strlen(signed_.signature))) {
        lm_die("a signature could be mistaken for the stream's own text");
    }
    snprintf(rq->credential_scope, sizeof(rq->credential_scope), "%s", signed_.credential_scope);
    snprintf(rq->signed_headers, sizeof(rq->signed_headers), "%s", signed_.signed_headers);
    n = snprintf(rq->text, sizeof(rq->text),
                 "HEAD %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nx-amz-checksum-mode: ENABLED\r\n"
                 "x-amz-content-sha256: " LM_S3_EMPTY_SHA256 "\r\nx-amz-date: %s\r\n%s%s%s%sAuthorization: %s\r\n\r\n",
                 rq->target, S.host_header, rq->amz_date,
                 S.token ? token_hdr : "", S.token ? ": " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                 signed_.authorization);
    OPENSSL_cleanse(&signed_, sizeof(signed_));
    if (n < 0 || (size_t)n >= sizeof(rq->text)) lm_die("the request is too long");
    rq->len = (size_t)n;
}

static void request_sent_fields(lm_lines *b, const head_request *rq) {
    lm_lines_str(b, "method", "HEAD");
    lm_lines_str(b, "target", rq->target);
    lm_lines_u64(b, "request_bytes", rq->len);
    lm_lines_array(b, "headers");
    const char *token_hdr = lm_s3_auth_token_header(P.auth);
    const char *names[] = { "Host", "User-Agent", "x-amz-checksum-mode", "x-amz-content-sha256", "x-amz-date", token_hdr, "Authorization" };
    const char *values[] = { S.host_header, USER_AGENT, "ENABLED", LM_S3_EMPTY_SHA256, rq->amz_date, "<withheld>", "<withheld>" };
    for (int i = 0; i < 7; i++) {
        if (P.auth == LM_S3_AUTH_NONE && i >= 3) break;
        if (i == 5 && S.token == NULL) continue;
        lm_lines_array(b, NULL);
        lm_lines_str(b, NULL, names[i]);
        lm_lines_str(b, NULL, values[i]);
        lm_lines_close(b);
    }
    lm_lines_close(b);
    if (P.auth != LM_S3_AUTH_NONE) {
        lm_lines_object(b, "signing");
        lm_lines_str(b, "algorithm", "AWS4-HMAC-SHA256");
        lm_lines_str(b, "credential_scope", rq->credential_scope);
        lm_lines_str(b, "signed_headers", rq->signed_headers);
        lm_lines_close(b);
    }
}

/* ---- HEAD exchange ---- */

typedef enum { DONE_RESPONSE, DONE_FAILED } outcome;

typedef struct {
    lm_s3_mark sent, first, head, end;
    bool wrote, got_first, got_head;
    bool keep_alive;
    lm_http_response resp;
    lm_s3_failure_record f;
    uint64_t surplus;
} head_exchange;

static outcome fail_at(head_exchange *x, lm_s3_mark at, int failure, const char *phase, const char *detail) {
    x->end = at;
    x->f.failure = failure;
    x->f.phase = phase;
    snprintf(x->f.detail, sizeof(x->f.detail), "%s", detail);
    return DONE_FAILED;
}

static outcome do_head_exchange(lm_s3_conn *c, const head_request *rq, head_exchange *x) {
    lm_s3_failure_none(&x->f);
    int e = lm_tls_write(c->tls, rq->text, rq->len);
    if (e != LM_TLS_OK) {
        x->end = lm_s3_now_mark();
        lm_s3_failure_from_tls(&x->f, c->tls, e, "send");
        return DONE_FAILED;
    }
    x->sent = lm_s3_now_mark();
    x->wrote = true;
    lm_http_response *resp = &x->resp;
    for (;;) {
        long n = lm_tls_read(c->tls, g_scratch, sizeof(g_scratch));
        if (n > 0) {
            if (!x->got_first) {
                x->first = lm_s3_now_mark();
                x->got_first = true;
            }
            size_t used = lm_http_feed(resp, g_scratch, (size_t)n);
            if (resp->state == LM_HTTP_ERROR) {
                return fail_at(x, lm_s3_now_mark(), LM_S3_F_PROTOCOL, "headers", resp->error);
            }
            if (resp->state != LM_HTTP_HEAD) {
                /* HEAD response ends right after the header block: never read a body. */
                x->head = lm_s3_now_mark();
                x->got_head = true;
                x->keep_alive = lm_s3_head_keep_alive(resp);
                size_t unread = (size_t)n - used;
                x->surplus = unread + lm_tls_pending(c->tls);
                if (x->surplus > 0) {
                    lm_s3_mark at = lm_s3_now_mark();
                    char detail[96];
                    snprintf(detail, sizeof(detail), "%" PRIu64 " bytes after HEAD response headers", x->surplus);
                    return fail_at(x, at, LM_S3_F_PROTOCOL, "headers", detail);
                }
                x->end = lm_s3_now_mark();
                return DONE_RESPONSE;
            }
            continue;
        }
        if (n == 0) {
            lm_http_eof(resp);
            lm_s3_mark at = lm_s3_now_mark();
            char detail[256];
            snprintf(detail, sizeof(detail), "close_notify: %s", resp->error ? resp->error : "connection closed before headers completed");
            return fail_at(x, at, LM_S3_F_EOF, x->got_first ? "headers" : "first_byte", detail);
        }
        x->end = lm_s3_now_mark();
        lm_s3_failure_from_tls(&x->f, c->tls, (int)-n, x->got_first ? "headers" : "first_byte");
        return DONE_FAILED;
    }
}

static void exchange_events(lm_s3_conn *c, const head_request *rq, head_exchange *x, unsigned req_num, outcome o, lm_s3_mark before) {
    lm_http_response *resp = &x->resp;
    if (x->wrote) {
        lm_lines_begin(&g_out, "request_sent", x->sent.t);
        lm_lines_u64(&g_out, "request", req_num);
        lm_lines_u64(&g_out, "connection", c->number);
        request_sent_fields(&g_out, rq);
        lm_lines_u64(&g_out, "cpu_ns", x->sent.cpu - before.cpu);
        lm_lines_end(&g_out);
    }
    if (x->got_first) {
        lm_lines_begin(&g_out, "first_byte", x->first.t);
        lm_lines_u64(&g_out, "request", req_num);
        lm_lines_u64(&g_out, "cpu_ns", x->first.cpu - x->sent.cpu);
        lm_lines_end(&g_out);
    }
    if (x->got_head) {
        lm_lines_begin(&g_out, "response_headers", x->head.t);
        lm_lines_u64(&g_out, "request", req_num);
        lm_lines_bytes(&g_out, "status_line", resp->head, resp->status_line_len);
        lm_lines_u64(&g_out, "status", resp->status);
        lm_s3_field_pairs(&g_out, "headers", resp->head, resp->header, resp->headers);
        lm_lines_u64(&g_out, "cpu_ns", x->head.cpu - x->first.cpu);
        lm_lines_end(&g_out);
    }

    if (o == DONE_FAILED) {
        R.requests_failed++;
        R.any_error = true;
        R.failures[x->f.failure]++;
        lm_s3_failure_event(&g_out, "http_op_failed", x->end, req_num, &x->f);
        lm_lines_str(&g_out, "method", "HEAD");
        lm_lines_u64(&g_out, "bytes_received", resp->head_len);
        if (x->surplus > 0) lm_lines_u64(&g_out, "surplus_bytes", x->surplus);
        if (x->wrote && !x->got_head && resp->head_len > 0) {
            if (resp->head_len <= LM_S3_MAX_PRINTED_HEAD) {
                lm_lines_bytes(&g_out, "head_received", resp->head, resp->head_len);
            } else {
                lm_lines_object(&g_out, "head_received");
                lm_lines_u64(&g_out, "withheld_bytes", resp->head_len);
                lm_lines_close(&g_out);
            }
        }
        lm_s3_tcp_info_fields(&g_out, c->fd);
        lm_lines_end(&g_out);
        return;
    }

    R.responses++;
    R.statuses[resp->status]++;
    bool ok_status = resp->status >= 200 && resp->status < 300;
    size_t etag_len = 0;
    const unsigned char *etag = lm_http_get(resp, "etag", &etag_len);
    size_t cl_hdr_len = 0;
    const unsigned char *cl_hdr = lm_http_get(resp, "content-length", &cl_hdr_len);

    lm_lines_begin(&g_out, "http_op_ended", x->end.t);
    lm_lines_u64(&g_out, "request", req_num);
    lm_lines_str(&g_out, "method", "HEAD");
    lm_lines_u64(&g_out, "status", resp->status);
    if (resp->framing == LM_HTTP_LENGTH) lm_lines_u64(&g_out, "content_length", resp->content_length);
    if (etag != NULL) lm_lines_bytes(&g_out, "etag", etag, etag_len);
    lm_lines_u64(&g_out, "cpu_ns", x->end.cpu - x->head.cpu);
    lm_s3_tcp_info_fields(&g_out, c->fd);
    lm_lines_end(&g_out);

    if (ok_status) {
        R.responses_2xx++;
        /* Elision guard: SHA-256 over status, Content-Length, and ETag of every 2xx response. */
        char status_buf[16];
        int sn = snprintf(status_buf, sizeof(status_buf), "%u|", resp->status);
        SHA256_Update(&R.digests, status_buf, (size_t)sn);
        if (cl_hdr != NULL) SHA256_Update(&R.digests, cl_hdr, cl_hdr_len);
        SHA256_Update(&R.digests, "|", 1);
        if (etag != NULL) SHA256_Update(&R.digests, etag, etag_len);
        SHA256_Update(&R.digests, "\n", 1);
    } else {
        R.any_error = true;
    }
}

static void sample_started_line(unsigned sample, bool warmup, uint64_t t) {
    lm_lines_begin(&g_out, "sample_started", t);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_bool(&g_out, "warmup", warmup);
    lm_lines_u64(&g_out, "repetitions", 1);
    lm_lines_end(&g_out);
}

static void sample_ended_line(unsigned sample, uint64_t t) {
    lm_lines_begin(&g_out, "sample_ended", t);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_end(&g_out);
}

typedef enum { SAMPLE_NOT_STARTED, SAMPLE_REACHED, SAMPLE_UNREACHED } sample_result;

static sample_result new_connection_sample(lm_s3_conn *conn, const head_request *rq, head_exchange *x,
                                           unsigned sample, bool warmup) {
    lm_s3_dns_query q;
    lm_s3_dns_prepare(&q, &g_resolver, g_resolver_text, S.host, P.timeout_ms);
    lm_s3_prepare_connection(conn, S.host, P.timeout_ms);
    if (budget_spent()) {
        close(q.fd);
        lm_s3_discard_prepared(conn);
        return SAMPLE_NOT_STARTED;
    }
    lm_s3_setup s;
    memset(&s, 0, sizeof(s));
    s.start = lm_s3_now_mark();
    bool ok = lm_s3_open_connection(conn, &q, &s, S.host, S.port, g_next_connection);
    if (conn->open) {
        g_next_connection++;
        R.connections_opened++;
    }
    outcome o = DONE_FAILED;
    if (ok) {
        o = do_head_exchange(conn, rq, x);
        conn->requests++;
    }
    R.requests_made++;
    sample_started_line(sample, warmup, s.start.t);
    lm_s3_setup_events(&g_out, &g_certs, conn, &s, g_resolver_text, S.host, S.port, sample);
    lm_s3_mark end;
    if (ok) {
        exchange_events(conn, rq, x, sample, o, s.tls);
        end = x->end;
    } else {
        R.requests_failed++;
        R.any_error = true;
        R.failures[s.f.failure]++;
        end = lm_s3_setup_failure(&g_out, &g_certs, conn, &s, "http_op_failed", sample);
    }
    sample_ended_line(sample, end.t);
    bool clean = ok && o == DONE_RESPONSE;
    lm_s3_close_connection(&g_out, conn, clean ? "done" : "failed", clean);
    return ok ? SAMPLE_REACHED : SAMPLE_UNREACHED;
}

static void check_idle(lm_s3_conn *conn) {
    const char *why = NULL;
    switch (lm_tls_check_idle(conn->tls, conn->fd)) {
    case LM_TLS_IDLE: return;
    case LM_TLS_IDLE_EOF: why = "eof_while_idle"; break;
    case LM_TLS_IDLE_CLOSE_NOTIFY: why = "close_notify_while_idle"; break;
    case LM_TLS_IDLE_DATA: why = "data_while_idle"; break;
    case LM_TLS_IDLE_ERROR: why = "error_while_idle"; break;
    }
    lm_s3_close_connection(&g_out, conn, why, false);
    lm_lines_flush(&g_out);
}

static bool open_reused(lm_s3_conn *conn) {
    lm_s3_dns_query q;
    lm_s3_dns_prepare(&q, &g_resolver, g_resolver_text, S.host, P.timeout_ms);
    lm_s3_prepare_connection(conn, S.host, P.timeout_ms);
    lm_s3_setup s;
    memset(&s, 0, sizeof(s));
    s.start = lm_s3_now_mark();
    bool ok = lm_s3_open_connection(conn, &q, &s, S.host, S.port, g_next_connection);
    if (conn->open) {
        g_next_connection++;
        R.connections_opened++;
    }
    lm_s3_setup_events(&g_out, &g_certs, conn, &s, g_resolver_text, S.host, S.port, -1);
    if (!ok) {
        R.setups_failed++;
        R.any_error = true;
        R.failures[s.f.failure]++;
        lm_s3_setup_failure(&g_out, &g_certs, conn, &s, "connection_failed", -1);
        lm_s3_close_connection(&g_out, conn, "failed", false);
    }
    lm_lines_flush(&g_out);
    return ok;
}

static void reused_sample(lm_s3_conn *conn, const head_request *rq, head_exchange *x, unsigned sample, bool warmup) {
    lm_s3_mark start = lm_s3_now_mark();
    outcome o = do_head_exchange(conn, rq, x);
    conn->requests++;
    R.requests_made++;
    sample_started_line(sample, warmup, start.t);
    exchange_events(conn, rq, x, sample, o, start);
    sample_ended_line(sample, x->end.t);
    if (o == DONE_FAILED) lm_s3_close_connection(&g_out, conn, "failed", false);
    else if (!x->keep_alive) lm_s3_close_connection(&g_out, conn, "server_requested", true);
}

int main(int argc, char **argv) {
    lm_s3_protect_memory();
    signal(SIGPIPE, SIG_IGN);
    lm_start(argc, argv);
    read_params();
    lm_s3_read_service(&S, P.auth);
    unsigned counted = counted_samples();
    unsigned total = counted + 1;

    lm_s3_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text));
    unsigned char ca_sha256[32];
    lm_s3_sha256_file(P.ca_file, ca_sha256);
    char err[512];
    if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    SHA256_Init(&R.digests);
    lm_lines_init(&g_out);
    lm_lines_set_filter(lm_s3_may_print);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_str(&g_out, "tls_library", lm_tls_library());
    lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
    if (!lm_tls_describe_offer(&g_out, S.host, err, sizeof(err))) lm_die("%s", err);
    lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
    lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
    lm_lines_u64(&g_out, "ca_certificates_rejected", lm_tls_ca_rejected());
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    lm_lines_u64(&g_out, "cpu_clock_read_ns", lm_s3_cpu_clock_read_cost_ns());
    if (P.key_pool_size_set) lm_lines_u64(&g_out, "key_pool_size", P.key_pool_size);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    lm_s3_conn conn = { 0 };
    unsigned sample = 0;
    unsigned unreachable = 0;
    const char *ended_early = NULL;
    g_run_start = lm_s3_monotonic_ns();
    g_budget_ns = P.budget_seconds * 1000000000ULL;
    bool first = true;

    while (sample < total) {
        if (!first) {
            uint64_t target = lm_s3_monotonic_ns() + lm_s3_next_gap_ns(&g_rng, P.gap_mean_ms);
            if (target - g_run_start >= g_budget_ns) {
                ended_early = "budget";
                break;
            }
            lm_s3_sleep_until(target);
        }
        first = false;

        head_request rq;
        build_request(&rq, sample);
        head_exchange x;
        memset(&x, 0, sizeof(x));
        lm_http_init(&x.resp, NULL, 0, LM_S3_MAX_HEAD);
        bool warmup = sample == 0;
        bool reached = false, stop = false;
        if (P.connection == LM_S3_CONN_NEW) {
            sample_result result = new_connection_sample(&conn, &rq, &x, sample, warmup);
            if (result == SAMPLE_NOT_STARTED) {
                stop = true;
            } else {
                reached = result == SAMPLE_REACHED;
                sample++;
            }
        } else {
            if (conn.open) check_idle(&conn);
            if (conn.open || open_reused(&conn)) {
                if (budget_spent()) {
                    stop = true;
                } else {
                    reused_sample(&conn, &rq, &x, sample, warmup);
                    reached = true;
                    sample++;
                }
            }
        }
        lm_lines_flush(&g_out);
        lm_http_free(&x.resp);
        if (stop) {
            ended_early = "budget";
            break;
        }
        if (reached) {
            unreachable = 0;
        } else if (++unreachable >= LM_S3_UNREACHABLE_LIMIT) {
            ended_early = "unreachable";
            break;
        }
    }
    if (conn.open) {
        lm_s3_close_connection(&g_out, &conn, "end_of_run", true);
        lm_lines_flush(&g_out);
    }

    unsigned not_made = sample < total ? total - sample : 0;
    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "requests_made", R.requests_made);
    lm_lines_u64(&g_out, "requests_not_made", not_made);
    if (ended_early != NULL) lm_lines_str(&g_out, "ended_early", ended_early);
    else lm_lines_null(&g_out, "ended_early");
    lm_lines_u64(&g_out, "connections_opened", R.connections_opened);
    lm_lines_u64(&g_out, "connection_setups_failed", R.setups_failed);
    lm_lines_u64(&g_out, "responses", R.responses);
    lm_lines_u64(&g_out, "responses_2xx", R.responses_2xx);
    lm_lines_u64(&g_out, "requests_failed", R.requests_failed);
    lm_lines_object(&g_out, "statuses");
    for (unsigned s = 0; s < 1000; s++) {
        if (R.statuses[s] == 0) continue;
        char code[8];
        snprintf(code, sizeof(code), "%u", s);
        lm_lines_u64(&g_out, code, R.statuses[s]);
    }
    lm_lines_close(&g_out);
    lm_lines_object(&g_out, "failures");
    for (int f = 0; f < LM_S3_F_COUNT; f++) {
        if (R.failures[f] > 0) lm_lines_u64(&g_out, LM_S3_FAILURE_NAMES[f], R.failures[f]);
    }
    lm_lines_close(&g_out);
    lm_lines_u64(&g_out, "fields_withheld", lm_lines_withheld_fields());
    lm_lines_u64(&g_out, "lines_withheld", lm_lines_withheld_lines());
    lm_lines_end(&g_out);

    unsigned char guard[32];
    SHA256_Final(guard, &R.digests);
    uint64_t checksum = 0;
    for (int i = 0; i < 8; i++) checksum = (checksum << 8) | guard[i];
    lm_lines_begin(&g_out, "verified", lm_now_ns());
    char text[24];
    snprintf(text, sizeof(text), "0x%016" PRIx64, checksum);
    lm_lines_str(&g_out, "checksum", text);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
    lm_s3_cert_cache_free(&g_certs);
    lm_lines_free(&g_out);
    lm_finish();

    if (R.any_error || not_made > 0) return 4;
    return 0;
}
