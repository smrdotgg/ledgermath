#ifndef LEDGERMATH_LM_S3_COMMON_H
#define LEDGERMATH_LM_S3_COMMON_H

/* Shared helpers for S3 HTTPS benchmarks (http_head, http_put, s3_throughput)
 * built on top of lm.h, lm_dns.h, lm_tls.h, lm_http.h, lm_sigv4.h, lm_lines.h,
 * and lm_fixture.h without modifying any existing harness module.
 *
 * All connection/DNS helpers are re-entrant (no static mutable buffers) so
 * multi-threaded benchmarks like s3_throughput can safely call them from
 * worker threads. Event emission (lm_lines) remains main-thread only.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "LedgerMath S3 benchmarks require Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_dns.h"
#include "lm_fixture.h"
#include "lm_http.h"
#include "lm_lines.h"
#include "lm_sigv4.h"
#include "lm_tls.h"

#include <netinet/in.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define LM_S3_EMPTY_SHA256 "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
#define LM_S3_MAX_HEAD (64 * 1024)
#define LM_S3_MAX_PRINTED_HEAD 4096
#define LM_S3_MAX_ERROR_ELEMENTS 64
#define LM_S3_DNS_BUFFER 4096
#define LM_S3_UNREACHABLE_LIMIT 10
#define LM_S3_GAP_SEED 0x6c65646765726d61ULL

/* Secret slots for lm_secret_add() (slots 0..LM_SECRET_SLOTS-1). */
enum {
    LM_S3_SECRET_KEY_ID = 0,
    LM_S3_SECRET_KEY = 1,
    LM_S3_SECRET_TOKEN = 2,
    LM_S3_SECRET_SIGNATURES = 3
};

typedef enum {
    LM_S3_AUTH_NONE = 0,
    LM_S3_AUTH_SIGV4 = 1,
    LM_S3_AUTH_S3EXPRESS = 2
} lm_s3_auth_mode;

typedef enum {
    LM_S3_CONN_NEW = 0,
    LM_S3_CONN_REUSED = 1
} lm_s3_conn_mode;

typedef struct {
    char host[254];
    uint16_t port;
    char host_header[270];
    const char *region;
    const char *key_id;
    const char *secret;
    const char *token; /* NULL when absent */
} lm_s3_service;

/* ---- security and clocks ---- */

void lm_s3_protect_memory(void);
uint64_t lm_s3_cpu_ns(void);
uint64_t lm_s3_monotonic_ns(void);

typedef struct {
    uint64_t t;
    uint64_t cpu;
} lm_s3_mark;

static inline lm_s3_mark lm_s3_now_mark(void) {
    lm_s3_mark m;
    m.t = lm_now_ns();
    m.cpu = lm_s3_cpu_ns();
    return m;
}

uint64_t lm_s3_cpu_clock_read_cost_ns(void);
uint64_t lm_s3_next_gap_ns(uint64_t *rng, uint64_t gap_mean_ms);
void lm_s3_sleep_until(uint64_t target_monotonic_ns);

/* An exchange's absolute deadline, on CLOCK_MONOTONIC (lm_s3_monotonic_ns).
 * A socket's own timeouts bound each read or write, not an exchange: a peer
 * that reads or sends a little at a time restarts them, and can hold a large
 * request open for as long as it likes. Armed for one connection's socket, a
 * one-shot timer signals the calling thread (LM_S3_DEADLINE_SIGNAL) at the
 * deadline, and its handler shuts the socket down both ways, so the call
 * blocked then returns and every later read or write fails at once. No
 * signal is sent before the deadline, and the measured calls are untouched.
 * One deadline at a time, for one thread (the first to arm it); disarm
 * returns whether it fired, in which case the socket is shut down. */
#define LM_S3_DEADLINE_SIGNAL (SIGRTMIN + 1)
void lm_s3_deadline_arm(int fd, uint64_t deadline_ns);
bool lm_s3_deadline_disarm(void);

/* ---- params, service, resolver, fixtures ---- */

lm_s3_auth_mode lm_s3_parse_auth(const char *value);
const char *lm_s3_auth_service(lm_s3_auth_mode auth);
const char *lm_s3_auth_token_header(lm_s3_auth_mode auth);

/* Optional non-negative u64 parameter: sets *is_set = false and returns 0 when
 * unset. Exits 2 via lm_usage on bad syntax or value > max_val. */
uint64_t lm_s3_optional_u64_param(const char *key, uint64_t max_val, bool *is_set);

/* Reads LM_SERVICE_ENDPOINT and (when auth != LM_S3_AUTH_NONE) region and
 * AWS credentials, validating and registering them with lm_secret_add(). */
void lm_s3_read_service(lm_s3_service *s, lm_s3_auth_mode auth);

/* Reads first IPv4 nameserver line from resolv_conf (supports <ip>:<port>). */
void lm_s3_read_resolver(const char *resolv_conf, struct sockaddr_in *out, char *text, size_t text_cap);

/* SHA-256 of a file on disk. */
void lm_s3_sha256_file(const char *path, unsigned char out[32]);

/* Fills `buf` with the first `len` bytes of the Fixture pattern. */
void lm_s3_fixture_fill(unsigned char *buf, uint64_t len);

/* Computes the SHA-256 of the first `len` bytes of the Fixture pattern using a
 * fixed stack buffer (no large allocation required). */
void lm_s3_fixture_sha256(uint64_t len, unsigned char out[32]);

/* Formats `/<base_key>` (when pool_size == 0) or `/<base_key>/%04llu` (when
 * pool_size > 0, index = req_index % pool_size), S3-path-encoded. Dies on
 * overflow. */
void lm_s3_encode_key_target(const char *base_key, uint64_t pool_size, uint64_t req_index, char *target, size_t target_cap);

/* Secret filter for lm_lines_set_filter: refuses AKIA/ASIA key IDs and
 * standalone 12-digit AWS account IDs. */
bool lm_s3_may_print(const void *data, size_t len);

/* ---- sockets, failures, DNS/TCP/TLS setup ---- */

enum {
    LM_S3_F_DNS = 0,
    LM_S3_F_TIMEOUT,
    LM_S3_F_REFUSED,
    LM_S3_F_UNREACHABLE,
    LM_S3_F_RESET,
    LM_S3_F_EOF,
    LM_S3_F_TLS,
    LM_S3_F_ALERT,
    LM_S3_F_VERIFY,
    LM_S3_F_PROTOCOL,
    LM_S3_F_SYSTEM,
    LM_S3_F_COUNT
};

extern const char *const LM_S3_FAILURE_NAMES[LM_S3_F_COUNT];

int lm_s3_failure_of_tls(int e);
int lm_s3_failure_of_errno(int e);

typedef struct {
    int failure; /* -1 or LM_S3_F_* */
    const char *phase;
    char detail[256];
    int alert;
    const char *alert_name;
} lm_s3_failure_record;

void lm_s3_failure_none(lm_s3_failure_record *f);
void lm_s3_failure_from_tls(lm_s3_failure_record *f, lm_tls_conn *tls, int e, const char *phase);

typedef struct {
    bool open;
    unsigned number;
    unsigned requests;
    int fd;
    lm_tls_conn *tls;
    uint32_t address;
} lm_s3_conn;

typedef struct {
    int fd;
    uint16_t id;
    uint8_t query[512];
    size_t query_len;
} lm_s3_dns_query;

typedef struct {
    lm_s3_mark start;
    bool dns_replied;
    lm_s3_mark dns;
    size_t reply_bytes;
    size_t reply_read;
    const char *dns_problem;
    lm_s3_mark tcp;
    bool connected;
    lm_s3_mark tls;
    bool secured;
    lm_s3_failure_record f;
    uint8_t dns_buffer[LM_S3_DNS_BUFFER];
    lm_dns_reply reply;
} lm_s3_setup;

int lm_s3_new_tcp_socket(uint64_t timeout_ms);
bool lm_s3_nodelay_set(int fd);
void lm_s3_tcp_info_fields(lm_lines *b, int fd);
void lm_s3_local_address(lm_lines *b, int fd);

void lm_s3_dns_prepare(lm_s3_dns_query *q, const struct sockaddr_in *resolver, const char *resolver_text,
                       const char *host, uint64_t timeout_ms);
void lm_s3_prepare_connection(lm_s3_conn *c, const char *host, uint64_t timeout_ms);
void lm_s3_discard_prepared(lm_s3_conn *c);

/* Resolves DNS, opens TCP, runs TLS handshake. Thread-safe (uses only caller
 * buffers). On failure returns false with s->f filled in. `conn_number` is
 * assigned to c->number once TCP connect is attempted. */
bool lm_s3_open_connection(lm_s3_conn *c, lm_s3_dns_query *q, lm_s3_setup *s,
                           const char *host, uint16_t port, unsigned conn_number);

/* ---- event emission helpers (main thread only) ---- */

typedef struct {
    unsigned char (*digests)[32];
    size_t count;
    size_t cap;
} lm_s3_cert_cache;

void lm_s3_cert_cache_free(lm_s3_cert_cache *cache);

void lm_s3_close_connection(lm_lines *out, lm_s3_conn *c, const char *reason, bool notify);
void lm_s3_setup_events(lm_lines *out, lm_s3_cert_cache *certs, const lm_s3_conn *c, const lm_s3_setup *s,
                        const char *resolver_text, const char *host, uint16_t port, long request);
void lm_s3_failure_event(lm_lines *out, const char *name, lm_s3_mark at, long request, const lm_s3_failure_record *f);
lm_s3_mark lm_s3_setup_failure(lm_lines *out, lm_s3_cert_cache *certs, const lm_s3_conn *c, const lm_s3_setup *s,
                               const char *name, long request);

void lm_s3_xml_field(lm_lines *b, const unsigned char *body, size_t len, const char *name);
void lm_s3_xml_element_names(lm_lines *b, const unsigned char *body, size_t len);
void lm_s3_field_pairs(lm_lines *b, const char *key, const unsigned char *base,
                       const lm_http_header *fields, unsigned count);
bool lm_s3_checksum_matches(const unsigned char *value, size_t len, const unsigned char digest[32]);

/* True when the HTTP response is keep-alive assuming NO response body (HEAD). */
bool lm_s3_head_keep_alive(const lm_http_response *resp);

/* Per-request times go in lm_hist.h's histogram, the harness's one
 * `op_histogram`, in methods/requests v1's bins. */

#endif /* LEDGERMATH_LM_S3_COMMON_H */
