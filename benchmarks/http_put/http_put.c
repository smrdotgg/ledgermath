/* http_put: HTTPS PUT and conditional PUT CAS latency to S3.
 *
 * Supports plain PUT (condition=none), create-if-absent (condition=if_none_match
 * with If-None-Match: *), and compare-and-swap (condition=if_match: creates a
 * run-unique object outside timed samples, then sends If-Match: <current_etag>
 * on each timed sample and advances current_etag from each 200 response's ETag).
 *
 * Under if_match every PUT of the one key carries other bytes than the PUT
 * before it, so each write is a new version with its own content-derived ETag
 * (SSE-S3's is the MD5 of the bytes) and the swap is real: the same bytes
 * again would keep the same ETag, and a stale one would still match. PUT k
 * (0 the seed, sample s is s + 1) is the Fixture with its last min(8,
 * object_bytes) bytes XORed with k, little-endian, the same length; its
 * SHA-256 (x-amz-content-sha256, x-amz-checksum-sha256) is finished from the
 * Fixture's state before those bytes, before the sample starts.
 *
 * Each exchange (the request's write, in pieces for a large object, and the
 * response's read) has an absolute deadline, timeout_ms after the request
 * starts, and never more than timeout_ms after the budget ends: the socket's
 * own timeouts bound each read and write, but a peer that reads or sends a
 * little at a time restarts them, so a timer (lm_s3_deadline_arm) shuts the
 * socket down at the deadline and the exchange fails as "timeout". A 16 MiB
 * PUT to a stalled receiver so ends within timeout_ms, its failure recorded,
 * long before the runner's kill.
 *
 * Emits http_op_ended / http_op_failed (never response_ended / request_failed)
 * through lm_lines secret guards.
 */
#include "lm_s3_common.h"
#include "lm_progress.h"

#include <errno.h>
#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "http_put requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-http_put/1"
#define RESP_BODY_CAP (64 * 1024)
#define COMBINED_THRESHOLD (64 * 1024)
#define ETAG_MAX 256

typedef enum { COND_NONE, COND_IF_NONE_MATCH, COND_IF_MATCH } put_condition;

static const char *condition_name(put_condition c) {
    switch (c) {
    case COND_NONE: return "none";
    case COND_IF_NONE_MATCH: return "if_none_match";
    case COND_IF_MATCH: return "if_match";
    }
    return "none";
}

static struct {
    uint64_t object_bytes;
    char key_prefix[516];
    put_condition condition;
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
static char g_run_nonce[17];
static unsigned char *g_payload;
/* The payload's digests, as the next PUT sends them. */
static unsigned char g_payload_sha256[32];
static char g_payload_sha256_hex[65];
static char g_payload_sha256_b64[48];
/* if_match: the Fixture's last bytes, and SHA-256 over the whole 64-byte
 * blocks before them, from which each PUT's digest is finished. */
static unsigned char g_tail[8];
static size_t g_tail_len;
static SHA256_CTX g_prefix_ctx;
static size_t g_prefix_len;
static unsigned char g_resp_body[RESP_BODY_CAP];
static unsigned char g_scratch[16384 + 512];
static unsigned char *g_combined;
static size_t g_combined_cap;
static char g_current_etag[ETAG_MAX];
static lm_lines g_out;
static lm_s3_cert_cache g_certs;
static unsigned g_next_connection;
static uint64_t g_run_start, g_budget_ns;
static uint64_t g_rng = LM_S3_GAP_SEED;

static struct {
    unsigned requests_made;
    unsigned responses;
    unsigned responses_2xx;
    unsigned requests_failed;
    unsigned setups_failed;
    unsigned connections_opened;
    uint64_t bytes_sent_total;
    bool any_error;
    unsigned statuses[1000];
    unsigned failures[LM_S3_F_COUNT];
    SHA256_CTX digests;
} R;

static void read_params(void) {
    P.object_bytes = lm_param_u64("object_bytes", "4096");
    if (P.object_bytes == 0 || P.object_bytes > (1ULL << 30)) {
        lm_usage("parameter object_bytes must be 1 to 1073741824");
    }
    const char *prefix = lm_param("key_prefix", "scratch/http_put/v1");
    size_t plen = strlen(prefix);
    while (plen > 0 && prefix[plen - 1] == '/') plen--;
    if (plen == 0 || prefix[0] == '/' || plen > 512) {
        lm_usage("parameter key_prefix must be 1 to 512 bytes and not start with /");
    }
    memcpy(P.key_prefix, prefix, plen);
    P.key_prefix[plen] = '\0';

    const char *cond = lm_param("condition", "none");
    if (strcmp(cond, "none") == 0) P.condition = COND_NONE;
    else if (strcmp(cond, "if_none_match") == 0) P.condition = COND_IF_NONE_MATCH;
    else if (strcmp(cond, "if_match") == 0) P.condition = COND_IF_MATCH;
    else lm_usage("parameter condition must be none, if_none_match, or if_match, got \"%s\"", cond);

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
}

static void init_run_nonce(void) {
    unsigned char raw[8];
    if (getrandom(raw, sizeof(raw), 0) != (ssize_t)sizeof(raw)) lm_die("getrandom: %s", strerror(errno));
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < sizeof(raw); i++) {
        g_run_nonce[2 * i] = hex[raw[i] >> 4];
        g_run_nonce[2 * i + 1] = hex[raw[i] & 15];
    }
    g_run_nonce[16] = '\0';
}

static unsigned counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) return 3;
    return (unsigned)strtoul(text, NULL, 10);
}

static bool budget_spent(void) {
    return lm_s3_monotonic_ns() - g_run_start >= g_budget_ns;
}

/* ---- the payload of each PUT ---- */

static void payload_digests_from(const unsigned char digest[32]) {
    static const char hex[] = "0123456789abcdef";
    memcpy(g_payload_sha256, digest, 32);
    for (int i = 0; i < 32; i++) {
        g_payload_sha256_hex[2 * i] = hex[digest[i] >> 4];
        g_payload_sha256_hex[2 * i + 1] = hex[digest[i] & 15];
    }
    g_payload_sha256_hex[64] = '\0';
    lm_base64(digest, 32, g_payload_sha256_b64);
}

/* Once, with g_payload the Fixture: what payload_for() starts from. */
static void payload_variants_init(void) {
    g_tail_len = P.object_bytes < sizeof(g_tail) ? (size_t)P.object_bytes : sizeof(g_tail);
    memcpy(g_tail, g_payload + (size_t)P.object_bytes - g_tail_len, g_tail_len);
    g_prefix_len = ((size_t)P.object_bytes - g_tail_len) / 64 * 64;
    SHA256_Init(&g_prefix_ctx);
    SHA256_Update(&g_prefix_ctx, g_payload, g_prefix_len);
}

/* PUT `op`'s bytes into g_payload and its digests into g_payload_sha256*:
 * under if_match, the Fixture with its tail XORed with op (two consecutive
 * PUTs always differ); otherwise the Fixture itself, every time. Outside any
 * sample. */
static void payload_for(uint64_t op) {
    if (P.condition != COND_IF_MATCH) return;
    unsigned char *tail = g_payload + (size_t)P.object_bytes - g_tail_len;
    for (size_t i = 0; i < g_tail_len; i++) tail[i] = g_tail[i] ^ (unsigned char)(op >> (8 * i));
    SHA256_CTX ctx = g_prefix_ctx;
    SHA256_Update(&ctx, g_payload + g_prefix_len, (size_t)P.object_bytes - g_prefix_len);
    unsigned char digest[32];
    SHA256_Final(digest, &ctx);
    payload_digests_from(digest);
}

/* ---- request building ---- */

typedef struct {
    char text[16384];
    size_t head_len;
    char target[3 * 1024 + 32];
    char amz_date[17];
    char content_length_str[32];
    char cond_header_name[32];
    char cond_header_value[ETAG_MAX];
    bool has_cond_header;
    char credential_scope[128];
    char signed_headers[1024];
} put_request;

static void build_put_request(put_request *rq, unsigned number, bool is_seed) {
    memset(rq, 0, sizeof(*rq));
    char raw_key[640];
    if (P.condition == COND_IF_MATCH) {
        snprintf(raw_key, sizeof(raw_key), "%s/%s/cas", P.key_prefix, g_run_nonce);
    } else {
        snprintf(raw_key, sizeof(raw_key), "%s/%s/%u", P.key_prefix, g_run_nonce, number);
    }
    if (lm_sigv4_encode_path(raw_key, rq->target + 1, sizeof(rq->target) - 1) == 0) {
        lm_die("encoded PUT key is too long");
    }
    rq->target[0] = '/';
    snprintf(rq->content_length_str, sizeof(rq->content_length_str), "%" PRIu64, P.object_bytes);

    if (!is_seed && P.condition == COND_IF_NONE_MATCH) {
        rq->has_cond_header = true;
        snprintf(rq->cond_header_name, sizeof(rq->cond_header_name), "If-None-Match");
        snprintf(rq->cond_header_value, sizeof(rq->cond_header_value), "*");
    } else if (!is_seed && P.condition == COND_IF_MATCH) {
        rq->has_cond_header = true;
        snprintf(rq->cond_header_name, sizeof(rq->cond_header_name), "If-Match");
        snprintf(rq->cond_header_value, sizeof(rq->cond_header_value), "%s", g_current_etag);
    }

    int n;
    if (P.auth == LM_S3_AUTH_NONE) {
        n = snprintf(rq->text, sizeof(rq->text),
                     "PUT %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\n"
                     "Content-Length: %s\r\nx-amz-content-sha256: %s\r\nx-amz-checksum-sha256: %s\r\n"
                     "%s%s%s%s\r\n",
                     rq->target, S.host_header, rq->content_length_str, g_payload_sha256_hex, g_payload_sha256_b64,
                     rq->has_cond_header ? rq->cond_header_name : "",
                     rq->has_cond_header ? ": " : "",
                     rq->has_cond_header ? rq->cond_header_value : "",
                     rq->has_cond_header ? "\r\n" : "");
        if (n < 0 || (size_t)n >= sizeof(rq->text)) lm_die("the request is too long");
        rq->head_len = (size_t)n;
        return;
    }

    struct timespec wall;
    clock_gettime(CLOCK_REALTIME, &wall);
    struct tm utc;
    gmtime_r(&wall.tv_sec, &utc);
    strftime(rq->amz_date, sizeof(rq->amz_date), "%Y%m%dT%H%M%SZ", &utc);

    const char *service = lm_s3_auth_service(P.auth);
    const char *token_hdr = lm_s3_auth_token_header(P.auth);
    lm_sigv4_header headers[8];
    size_t hc = 0;
    headers[hc++] = (lm_sigv4_header){ "host", S.host_header };
    headers[hc++] = (lm_sigv4_header){ "content-length", rq->content_length_str };
    headers[hc++] = (lm_sigv4_header){ "x-amz-checksum-sha256", g_payload_sha256_b64 };
    headers[hc++] = (lm_sigv4_header){ "x-amz-content-sha256", g_payload_sha256_hex };
    headers[hc++] = (lm_sigv4_header){ "x-amz-date", rq->amz_date };
    if (rq->has_cond_header) {
        headers[hc++] = (lm_sigv4_header){ rq->cond_header_name, rq->cond_header_value };
    }
    if (S.token != NULL) {
        headers[hc++] = (lm_sigv4_header){ token_hdr, S.token };
    }

    lm_sigv4_request sr = {
        .method = "PUT",
        .canonical_uri = rq->target,
        .canonical_query = "",
        .headers = headers,
        .header_count = hc,
        .payload_sha256 = g_payload_sha256_hex,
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
                 "PUT %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\n"
                 "Content-Length: %s\r\nx-amz-content-sha256: %s\r\nx-amz-checksum-sha256: %s\r\n"
                 "x-amz-date: %s\r\n%s%s%s%s%s%s%s%sAuthorization: %s\r\n\r\n",
                 rq->target, S.host_header, rq->content_length_str, g_payload_sha256_hex, g_payload_sha256_b64,
                 rq->amz_date,
                 rq->has_cond_header ? rq->cond_header_name : "",
                 rq->has_cond_header ? ": " : "",
                 rq->has_cond_header ? rq->cond_header_value : "",
                 rq->has_cond_header ? "\r\n" : "",
                 S.token ? token_hdr : "", S.token ? ": " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                 signed_.authorization);
    OPENSSL_cleanse(&signed_, sizeof(signed_));
    if (n < 0 || (size_t)n >= sizeof(rq->text)) lm_die("the request is too long");
    rq->head_len = (size_t)n;
}

static void request_sent_fields(lm_lines *b, const put_request *rq) {
    lm_lines_str(b, "method", "PUT");
    lm_lines_str(b, "target", rq->target);
    lm_lines_u64(b, "request_bytes", rq->head_len + P.object_bytes);
    lm_lines_array(b, "headers");
    const char *token_hdr = lm_s3_auth_token_header(P.auth);

    /* Always present */
    const char *base_names[] = { "Host", "User-Agent", "Content-Length", "x-amz-content-sha256", "x-amz-checksum-sha256" };
    const char *base_vals[] = { S.host_header, USER_AGENT, rq->content_length_str, g_payload_sha256_hex, g_payload_sha256_b64 };
    for (int i = 0; i < 5; i++) {
        lm_lines_array(b, NULL);
        lm_lines_str(b, NULL, base_names[i]);
        lm_lines_str(b, NULL, base_vals[i]);
        lm_lines_close(b);
    }
    if (P.auth != LM_S3_AUTH_NONE) {
        lm_lines_array(b, NULL);
        lm_lines_str(b, NULL, "x-amz-date");
        lm_lines_str(b, NULL, rq->amz_date);
        lm_lines_close(b);
    }
    if (rq->has_cond_header) {
        lm_lines_array(b, NULL);
        lm_lines_str(b, NULL, rq->cond_header_name);
        lm_lines_bytes(b, NULL, rq->cond_header_value, strlen(rq->cond_header_value));
        lm_lines_close(b);
    }
    if (P.auth != LM_S3_AUTH_NONE) {
        if (S.token != NULL) {
            lm_lines_array(b, NULL);
            lm_lines_str(b, NULL, token_hdr);
            lm_lines_str(b, NULL, "<withheld>");
            lm_lines_close(b);
        }
        lm_lines_array(b, NULL);
        lm_lines_str(b, NULL, "Authorization");
        lm_lines_str(b, NULL, "<withheld>");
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

/* ---- PUT exchange ---- */

typedef enum { DONE_RESPONSE, DONE_FAILED } outcome;

typedef struct {
    lm_s3_mark sent, first, head, end;
    bool wrote, got_first, got_head;
    lm_http_response resp;
    lm_s3_failure_record f;
    uint64_t surplus;
    bool body_started;       /* the request's head was written, so its body began */
    lm_progress progress;    /* the body's progress points (lm_progress.h), when object_bytes is 1 MiB or more */
} put_exchange;

static outcome fail_at(put_exchange *x, lm_s3_mark at, int failure, const char *phase, const char *detail) {
    x->end = at;
    x->f.failure = failure;
    x->f.phase = phase;
    snprintf(x->f.detail, sizeof(x->f.detail), "%s", detail);
    return DONE_FAILED;
}

static const char *phase_now(const put_exchange *x) {
    return !x->got_first ? "first_byte" : !x->got_head ? "headers" : "body";
}

static bool surplus_found(lm_s3_conn *c, put_exchange *x, size_t unread) {
    x->surplus = unread + lm_tls_pending(c->tls);
    if (x->surplus == 0) return false;
    lm_s3_mark at = lm_s3_now_mark();
    char detail[96];
    snprintf(detail, sizeof(detail), "%" PRIu64 " bytes after the end of the response", x->surplus);
    fail_at(x, at, LM_S3_F_PROTOCOL, "body", detail);
    return true;
}

/* Writes the head, then the body in pieces of at most 1 MiB, noting the
 * body's progress after each piece (a body of 1 MiB or more never takes the
 * combined path: COMBINED_THRESHOLD is 64 KiB). */
static int write_put_request(lm_s3_conn *c, const put_request *rq, put_exchange *x) {
    if (g_combined != NULL) {
        return lm_tls_write(c->tls, g_combined, rq->head_len + (size_t)P.object_bytes);
    }
    int e = lm_tls_write(c->tls, rq->text, rq->head_len);
    if (e != LM_TLS_OK) return e;
    x->body_started = true;
    size_t sent = 0;
    while (sent < (size_t)P.object_bytes) {
        size_t chunk = (size_t)P.object_bytes - sent;
        if (chunk > (1024 * 1024)) chunk = 1024 * 1024;
        e = lm_tls_write(c->tls, g_payload + sent, chunk);
        if (e != LM_TLS_OK) return e;
        sent += chunk;
        lm_progress_note(&x->progress, sent);
    }
    return LM_TLS_OK;
}

/* Arms the exchange's absolute deadline: timeout_ms from now, and never later
 * than timeout_ms after the budget ends (a request starts only before then).
 * Called before the request's start mark where the sample starts with the
 * request (a reused connection), and after the handshake where it starts
 * with DNS (a new one); do_put_exchange disarms it. */
static void arm_exchange_deadline(lm_s3_conn *c) {
    uint64_t timeout_ns = P.timeout_ms * 1000000ULL;
    uint64_t deadline = lm_s3_monotonic_ns() + timeout_ns;
    uint64_t latest = g_run_start + g_budget_ns + timeout_ns;
    lm_s3_deadline_arm(c->fd, deadline < latest ? deadline : latest);
}

static outcome put_exchange_io(lm_s3_conn *c, const put_request *rq, put_exchange *x);

/* One PUT and its response, within the deadline arm_exchange_deadline set. */
static outcome do_put_exchange(lm_s3_conn *c, const put_request *rq, put_exchange *x) {
    outcome o = put_exchange_io(c, rq, x);
    if (lm_s3_deadline_disarm()) {
        /* The socket is shut down: a whole response is kept, but not the connection. */
        if (o == DONE_RESPONSE) {
            x->resp.keep_alive = false;
        } else {
            x->f.failure = LM_S3_F_TIMEOUT;
            x->f.alert = -1;
            x->f.alert_name = "";
            snprintf(x->f.detail, sizeof(x->f.detail), "the exchange was not done within timeout_ms (%" PRIu64 ") of its start", P.timeout_ms);
        }
    }
    return o;
}

static outcome put_exchange_io(lm_s3_conn *c, const put_request *rq, put_exchange *x) {
    lm_s3_failure_none(&x->f);
    int e = write_put_request(c, rq, x);
    if (e != LM_TLS_OK) {
        x->end = lm_s3_now_mark();
        lm_s3_failure_from_tls(&x->f, c->tls, e, "send");
        return DONE_FAILED;
    }
    x->sent = lm_s3_now_mark();
    x->wrote = true;
    lm_http_response *resp = &x->resp;
    for (;;) {
        unsigned char *where;
        size_t room;
        bool direct = x->got_head && lm_http_direct(resp, &where, &room);
        if (resp->state == LM_HTTP_ERROR) break;
        long n = direct ? lm_tls_read(c->tls, where, room) : lm_tls_read(c->tls, g_scratch, sizeof(g_scratch));
        if (n > 0) {
            if (!x->got_first) {
                x->first = lm_s3_now_mark();
                x->got_first = true;
            }
            size_t unread = 0;
            if (direct) {
                lm_http_direct_done(resp, (size_t)n);
            } else {
                size_t used = 0;
                if (resp->state == LM_HTTP_HEAD) {
                    used = lm_http_feed(resp, g_scratch, (size_t)n);
                    if (resp->state == LM_HTTP_ERROR) break;
                    if (resp->state != LM_HTTP_HEAD) {
                        x->head = lm_s3_now_mark();
                        x->got_head = true;
                    }
                }
                if (resp->state == LM_HTTP_BODY && used < (size_t)n) {
                    used += lm_http_feed(resp, g_scratch + used, (size_t)n - used);
                    if (resp->state == LM_HTTP_ERROR) break;
                }
                unread = (size_t)n - used;
            }
            if (resp->state == LM_HTTP_DONE) {
                if (surplus_found(c, x, unread)) return DONE_FAILED;
                x->end = lm_s3_now_mark();
                return DONE_RESPONSE;
            }
            continue;
        }
        if (n == 0) {
            lm_http_eof(resp);
            lm_s3_mark at = lm_s3_now_mark();
            if (resp->state == LM_HTTP_DONE) {
                x->end = at;
                return DONE_RESPONSE;
            }
            char detail[256];
            snprintf(detail, sizeof(detail), "close_notify: %s", resp->error ? resp->error : "early close");
            return fail_at(x, at, LM_S3_F_EOF, phase_now(x), detail);
        }
        x->end = lm_s3_now_mark();
        lm_s3_failure_from_tls(&x->f, c->tls, (int)-n, phase_now(x));
        return DONE_FAILED;
    }
    return fail_at(x, lm_s3_now_mark(), LM_S3_F_PROTOCOL, !x->got_head ? "headers" : "body", resp->error);
}

/* The body's progress, ns from `before`: the boundary before the request was
 * written, connection_secured's t on a new connection, sample_started's on a
 * kept one. Present whenever the body began to be written. */
static void progress_field(const put_exchange *x, lm_s3_mark before) {
    if (!lm_progress_on(&x->progress) || !x->body_started) return;
    lm_progress_lines(&g_out, "progress", &x->progress, P.connection == LM_S3_CONN_NEW ? "connection_secured" : "sample_started", before.t);
}

static void exchange_events(lm_s3_conn *c, const put_request *rq, put_exchange *x, unsigned req_num, outcome o, lm_s3_mark before) {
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
        lm_lines_str(&g_out, "method", "PUT");
        lm_lines_str(&g_out, "condition", condition_name(P.condition));
        lm_lines_u64(&g_out, "bytes_sent", x->wrote ? P.object_bytes : 0);
        lm_lines_u64(&g_out, "bytes_received", resp->head_len + resp->wire_bytes);
        if (x->surplus > 0) lm_lines_u64(&g_out, "surplus_bytes", x->surplus);
        progress_field(x, before);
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
    R.bytes_sent_total += P.object_bytes;
    bool ok_status = resp->status >= 200 && resp->status < 300;
    size_t etag_len = 0;
    const unsigned char *etag = lm_http_get(resp, "etag", &etag_len);

    lm_lines_begin(&g_out, "http_op_ended", x->end.t);
    lm_lines_u64(&g_out, "request", req_num);
    lm_lines_str(&g_out, "method", "PUT");
    lm_lines_str(&g_out, "condition", condition_name(P.condition));
    lm_lines_u64(&g_out, "status", resp->status);
    lm_lines_u64(&g_out, "bytes_sent", P.object_bytes);
    if (etag != NULL) lm_lines_bytes(&g_out, "etag", etag, etag_len);
    lm_lines_u64(&g_out, "bytes", resp->body_len);
    lm_lines_u64(&g_out, "cpu_ns", x->end.cpu - x->head.cpu);
    progress_field(x, before);
    lm_s3_tcp_info_fields(&g_out, c->fd);
    if (!ok_status) {
        R.any_error = true;
        lm_lines_object(&g_out, "error_fields");
        lm_s3_xml_field(&g_out, g_resp_body, resp->body_len, "Code");
        lm_s3_xml_field(&g_out, g_resp_body, resp->body_len, "Message");
        lm_s3_xml_field(&g_out, g_resp_body, resp->body_len, "RequestId");
        lm_s3_xml_field(&g_out, g_resp_body, resp->body_len, "HostId");
        lm_lines_close(&g_out);
        lm_s3_xml_element_names(&g_out, g_resp_body, resp->body_len);
    }
    lm_lines_end(&g_out);

    if (ok_status) {
        R.responses_2xx++;
        if (etag != NULL && etag_len > 0) {
            SHA256_Update(&R.digests, etag, etag_len);
            SHA256_Update(&R.digests, "\n", 1);
            if (P.condition == COND_IF_MATCH && etag_len < sizeof(g_current_etag)) {
                memcpy(g_current_etag, etag, etag_len);
                g_current_etag[etag_len] = '\0';
            }
        } else {
            char fallback[64];
            int fn = snprintf(fallback, sizeof(fallback), "%u|", resp->status);
            SHA256_Update(&R.digests, fallback, (size_t)fn);
            size_t rid_len = 0;
            const unsigned char *rid = lm_http_get(resp, "x-amz-request-id", &rid_len);
            if (rid != NULL) SHA256_Update(&R.digests, rid, rid_len);
            SHA256_Update(&R.digests, "\n", 1);
        }
    }
}

static void prepare_combined(const put_request *rq) {
    if (g_combined == NULL) return;
    memcpy(g_combined, rq->text, rq->head_len);
    memcpy(g_combined + rq->head_len, g_payload, (size_t)P.object_bytes);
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

static sample_result new_connection_sample(lm_s3_conn *conn, const put_request *rq, put_exchange *x,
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
        arm_exchange_deadline(conn);
        o = do_put_exchange(conn, rq, x);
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

static void reused_sample(lm_s3_conn *conn, const put_request *rq, put_exchange *x, unsigned sample, bool warmup) {
    arm_exchange_deadline(conn);
    lm_s3_mark start = lm_s3_now_mark();
    outcome o = do_put_exchange(conn, rq, x);
    conn->requests++;
    R.requests_made++;
    sample_started_line(sample, warmup, start.t);
    exchange_events(conn, rq, x, sample, o, start);
    sample_ended_line(sample, x->end.t);
    if (o == DONE_FAILED) lm_s3_close_connection(&g_out, conn, "failed", false);
    else if (!x->resp.keep_alive) lm_s3_close_connection(&g_out, conn, "server_requested", true);
}

/* Creates the initial CAS object outside any timed sample and captures its ETag. */
static bool run_cas_seed(lm_s3_conn *conn) {
    put_request rq;
    payload_for(0);
    build_put_request(&rq, 0, true);
    prepare_combined(&rq);
    put_exchange x;
    memset(&x, 0, sizeof(x));
    lm_http_init(&x.resp, g_resp_body, sizeof(g_resp_body), LM_S3_MAX_HEAD);

    bool ok = conn->open || open_reused(conn);
    bool seed_ok = false;
    unsigned status = 0;
    if (ok) {
        arm_exchange_deadline(conn);
        outcome o = do_put_exchange(conn, &rq, &x);
        conn->requests++;
        if (o == DONE_RESPONSE) {
            status = x.resp.status;
            size_t etag_len = 0;
            const unsigned char *etag = lm_http_get(&x.resp, "etag", &etag_len);
            if (status >= 200 && status < 300 && etag != NULL && etag_len > 0 && etag_len < sizeof(g_current_etag)) {
                memcpy(g_current_etag, etag, etag_len);
                g_current_etag[etag_len] = '\0';
                seed_ok = true;
            }
        }
        lm_lines_begin(&g_out, "seed_put", lm_now_ns());
        lm_lines_str(&g_out, "target", rq.target);
        lm_lines_bool(&g_out, "ok", seed_ok);
        if (o == DONE_RESPONSE) lm_lines_u64(&g_out, "status", status);
        if (seed_ok) lm_lines_bytes(&g_out, "etag", g_current_etag, strlen(g_current_etag));
        lm_lines_end(&g_out);
        if (o == DONE_FAILED) {
            lm_s3_close_connection(&g_out, conn, "failed", false);
        } else if (P.connection == LM_S3_CONN_NEW || !x.resp.keep_alive) {
            lm_s3_close_connection(&g_out, conn, P.connection == LM_S3_CONN_NEW ? "seed_done" : "server_requested", true);
        }
    } else {
        lm_lines_begin(&g_out, "seed_put", lm_now_ns());
        lm_lines_str(&g_out, "target", rq.target);
        lm_lines_bool(&g_out, "ok", false);
        lm_lines_end(&g_out);
    }
    lm_lines_flush(&g_out);
    lm_http_free(&x.resp);
    return seed_ok;
}

int main(int argc, char **argv) {
    lm_s3_protect_memory();
    signal(SIGPIPE, SIG_IGN);
    lm_start(argc, argv);
    read_params();
    lm_s3_read_service(&S, P.auth);
    init_run_nonce();
    unsigned counted = counted_samples();
    unsigned total = counted + 1;

    lm_s3_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text));
    unsigned char ca_sha256[32];
    lm_s3_sha256_file(P.ca_file, ca_sha256);
    char err[512];
    if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);

    g_payload = malloc((size_t)P.object_bytes);
    if (g_payload == NULL) lm_die("cannot allocate %" PRIu64 " bytes for PUT payload", P.object_bytes);
    lm_s3_fixture_fill(g_payload, P.object_bytes);
    unsigned char fixture_sha256[32];
    SHA256(g_payload, (size_t)P.object_bytes, fixture_sha256);
    payload_digests_from(fixture_sha256);
    payload_variants_init();

    if (P.object_bytes <= COMBINED_THRESHOLD) {
        g_combined_cap = 16384 + (size_t)P.object_bytes;
        g_combined = malloc(g_combined_cap);
        if (g_combined == NULL) lm_die("cannot allocate combined send buffer");
    }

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
    lm_lines_hex(&g_out, "fixture_sha256", fixture_sha256, 32);
    lm_lines_str(&g_out, "run_nonce", g_run_nonce);
    lm_lines_str(&g_out, "condition", condition_name(P.condition));
    /* What each PUT sends: the Fixture, or (if_match) the Fixture with its
     * last bytes XORed with the PUT's number; each request_sent names its digests. */
    lm_lines_str(&g_out, "payload_variation", P.condition == COND_IF_MATCH ? "tail_xor_put_number" : "none");
    if (P.condition == COND_IF_MATCH) lm_lines_u64(&g_out, "payload_varied_bytes", g_tail_len);
    lm_lines_u64(&g_out, "cpu_clock_read_ns", lm_s3_cpu_clock_read_cost_ns());
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    lm_s3_conn conn = { 0 };
    unsigned sample = 0;
    unsigned unreachable = 0;
    const char *ended_early = NULL;
    g_run_start = lm_s3_monotonic_ns();
    g_budget_ns = P.budget_seconds * 1000000000ULL;
    bool first = true;

    bool ready = true;
    if (P.condition == COND_IF_MATCH) {
        if (!run_cas_seed(&conn)) {
            R.any_error = true;
            ended_early = "seed_failed";
            ready = false;
        }
    }

    while (ready && sample < total) {
        if (!first) {
            uint64_t target = lm_s3_monotonic_ns() + lm_s3_next_gap_ns(&g_rng, P.gap_mean_ms);
            if (target - g_run_start >= g_budget_ns) {
                ended_early = "budget";
                break;
            }
            lm_s3_sleep_until(target);
        }
        first = false;

        put_request rq;
        payload_for((uint64_t)sample + 1); /* before the sample: its bytes and their digests */
        build_put_request(&rq, sample, false);
        prepare_combined(&rq);
        put_exchange x;
        memset(&x, 0, sizeof(x));
        lm_http_init(&x.resp, g_resp_body, sizeof(g_resp_body), LM_S3_MAX_HEAD);
        lm_progress_init(&x.progress, P.object_bytes);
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
    lm_lines_u64(&g_out, "bytes_sent_total", R.bytes_sent_total);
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
    free(g_combined);
    free(g_payload);
    lm_finish();

    if (R.any_error || not_made > 0) return 4;
    return 0;
}
