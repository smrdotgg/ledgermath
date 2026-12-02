#include "lm_s3_common.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <linux/tcp.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <openssl/sha.h>

const char *const LM_S3_FAILURE_NAMES[LM_S3_F_COUNT] = {
    "dns", "timeout", "refused", "unreachable", "reset", "eof", "tls", "alert", "verify", "protocol", "system"
};

/* ---- security and clocks ---- */

void lm_s3_protect_memory(void) {
    struct rlimit none = { 0, 0 };
    if (setrlimit(RLIMIT_CORE, &none) != 0) lm_die("setrlimit(RLIMIT_CORE): %s", strerror(errno));
    if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) lm_die("prctl(PR_SET_DUMPABLE): %s", strerror(errno));
}

uint64_t lm_s3_cpu_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

uint64_t lm_s3_monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int cmp_u64(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

uint64_t lm_s3_cpu_clock_read_cost_ns(void) {
    enum { BATCHES = 51, READS = 1000 };
    uint64_t per[BATCHES];
    volatile uint64_t sink = 0;
    for (int b = 0; b < BATCHES; b++) {
        uint64_t t0 = lm_now_ns();
        for (int i = 0; i < READS; i++) sink += lm_s3_cpu_ns();
        per[b] = (lm_now_ns() - t0) / READS;
    }
    (void)sink;
    qsort(per, BATCHES, sizeof(per[0]), cmp_u64);
    return per[BATCHES / 2];
}

uint64_t lm_s3_next_gap_ns(uint64_t *rng, uint64_t gap_mean_ms) {
    uint64_t x = (*rng += 0x9e3779b97f4a7c15ULL);
    x = lm_mix64(x);
    double u = (double)(x >> 11) * (1.0 / 9007199254740992.0);
    return (uint64_t)(-(double)gap_mean_ms * 1e6 * log1p(-u));
}

void lm_s3_sleep_until(uint64_t target_monotonic_ns) {
    struct timespec ts = { (time_t)(target_monotonic_ns / 1000000000ULL), (long)(target_monotonic_ns % 1000000000ULL) };
    while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL) == EINTR) {
    }
}

/* ---- params, service, resolver, fixtures ---- */

lm_s3_auth_mode lm_s3_parse_auth(const char *value) {
    if (strcmp(value, "sigv4") == 0) return LM_S3_AUTH_SIGV4;
    if (strcmp(value, "s3express") == 0) return LM_S3_AUTH_S3EXPRESS;
    if (strcmp(value, "none") == 0) return LM_S3_AUTH_NONE;
    lm_usage("parameter auth must be sigv4, s3express, or none, got \"%s\"", value);
}

const char *lm_s3_auth_service(lm_s3_auth_mode auth) {
    return auth == LM_S3_AUTH_S3EXPRESS ? "s3express" : "s3";
}

const char *lm_s3_auth_token_header(lm_s3_auth_mode auth) {
    return auth == LM_S3_AUTH_S3EXPRESS ? "x-amz-s3session-token" : "x-amz-security-token";
}

uint64_t lm_s3_optional_u64_param(const char *key, uint64_t max_val, bool *is_set) {
    char name[128];
    int n = snprintf(name, sizeof(name), "LM_PARAM_%s", key);
    if (n < 0 || (size_t)n >= sizeof(name)) lm_die("parameter name too long: %s", key);
    for (char *p = name + strlen("LM_PARAM_"); *p; p++) *p = (char)toupper((unsigned char)*p);
    const char *text = getenv(name);
    if (text == NULL) {
        if (is_set != NULL) *is_set = false;
        return 0;
    }
    char *end = NULL;
    errno = 0;
    unsigned long long value = strtoull(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' || text[0] == '-') {
        lm_usage("parameter %s must be a non-negative whole number, got \"%s\"", key, text);
    }
    if ((uint64_t)value > max_val) {
        lm_usage("parameter %s must be at most %" PRIu64 ", got \"%s\"", key, max_val, text);
    }
    if (is_set != NULL) *is_set = true;
    return (uint64_t)value;
}

static const char *env_required(const char *name) {
    const char *value = getenv(name);
    if (value == NULL || value[0] == '\0') lm_usage("%s is not set", name);
    return value;
}

void lm_s3_read_service(lm_s3_service *s, lm_s3_auth_mode auth) {
    memset(s, 0, sizeof(*s));
    const char *endpoint = env_required("LM_SERVICE_ENDPOINT");
    if (strncmp(endpoint, "https://", 8) != 0) lm_usage("LM_SERVICE_ENDPOINT must start with https://");
    const char *host = endpoint + 8;
    const char *end = host;
    while (*end && *end != ':' && *end != '/') end++;
    size_t host_len = (size_t)(end - host);
    if (host_len == 0 || host_len >= sizeof(s->host)) lm_usage("LM_SERVICE_ENDPOINT has no host, or one longer than 253 bytes");
    for (const char *p = host; p < end; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '.')) lm_usage("LM_SERVICE_ENDPOINT's host must be a DNS name");
    }
    memcpy(s->host, host, host_len);
    s->host[host_len] = '\0';
    s->port = 443;
    if (*end == ':') {
        char *after = NULL;
        unsigned long port = strtoul(end + 1, &after, 10);
        if (after == end + 1 || port == 0 || port > 65535) lm_usage("LM_SERVICE_ENDPOINT has a bad port");
        s->port = (uint16_t)port;
        end = after;
    }
    if (*end == '/' && end[1] == '\0') end++;
    if (*end != '\0') lm_usage("LM_SERVICE_ENDPOINT must be https://<host>[:<port>], with no path");
    if (s->port == 443) snprintf(s->host_header, sizeof(s->host_header), "%s", s->host);
    else snprintf(s->host_header, sizeof(s->host_header), "%s:%u", s->host, s->port);

    if (auth == LM_S3_AUTH_NONE) return;
    s->region = env_required("LM_SERVICE_REGION");
    for (const char *p = s->region; *p; p++) {
        if (!(islower((unsigned char)*p) || isdigit((unsigned char)*p) || *p == '-')) {
            lm_usage("LM_SERVICE_REGION must be a Region code such as us-east-2");
        }
    }
    s->key_id = env_required("LM_SERVICE_AWS_ACCESS_KEY_ID");
    s->secret = env_required("LM_SERVICE_AWS_SECRET_ACCESS_KEY");
    s->token = getenv("LM_SERVICE_AWS_SESSION_TOKEN");
    if (s->token != NULL && s->token[0] == '\0') s->token = NULL;
    size_t id_len = strlen(s->key_id);
    bool id_ok = id_len >= 16 && id_len <= 128;
    for (const char *p = s->key_id; *p; p++) id_ok = id_ok && (isupper((unsigned char)*p) || isdigit((unsigned char)*p));
    if (!id_ok) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID is not an access key ID (16 to 128 capital letters and digits)");
    if (strlen(s->secret) < 16) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY is shorter than any secret key (16 characters)");
    if (s->token != NULL && strlen(s->token) < 16) lm_usage("LM_SERVICE_AWS_SESSION_TOKEN is shorter than any session token (16 characters)");
    for (const char *p = s->secret; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY holds a character no secret key holds");
    }
    for (const char *p = s->token ? s->token : ""; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SESSION_TOKEN holds a character no session token holds");
    }
    if (!lm_secret_add(LM_S3_SECRET_KEY_ID, s->key_id, id_len)) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID could be mistaken for the stream's own text");
    if (!lm_secret_add(LM_S3_SECRET_KEY, s->secret, strlen(s->secret))) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY could be mistaken for the stream's own text");
    if (s->token != NULL && !lm_secret_add(LM_S3_SECRET_TOKEN, s->token, strlen(s->token))) {
        lm_usage("LM_SERVICE_AWS_SESSION_TOKEN could be mistaken for the stream's own text");
    }
}

void lm_s3_read_resolver(const char *resolv_conf, struct sockaddr_in *out, char *text, size_t text_cap) {
    FILE *f = fopen(resolv_conf, "r");
    if (f == NULL) lm_die("cannot read %s: %s", resolv_conf, strerror(errno));
    char line[512];
    bool found = false;
    while (!found && fgets(line, sizeof(line), f) != NULL) {
        char word[32], address[128];
        if (sscanf(line, " %31s %127s", word, address) != 2 || strcmp(word, "nameserver") != 0) continue;
        unsigned long port = 53;
        char *colon = strchr(address, ':');
        if (colon != NULL) {
            if (strchr(colon + 1, ':') != NULL) continue;
            char *end = NULL;
            port = strtoul(colon + 1, &end, 10);
            if (end == colon + 1 || *end != '\0' || port == 0 || port > 65535) continue;
            *colon = '\0';
        }
        memset(out, 0, sizeof(*out));
        out->sin_family = AF_INET;
        out->sin_port = htons((uint16_t)port);
        if (inet_pton(AF_INET, address, &out->sin_addr) != 1) continue;
        snprintf(text, text_cap, "%s:%lu", address, port);
        found = true;
    }
    fclose(f);
    if (!found) lm_die("%s has no IPv4 nameserver line", resolv_conf);
}

void lm_s3_sha256_file(const char *path, unsigned char out[32]) {
    FILE *f = fopen(path, "rb");
    if (f == NULL) lm_die("cannot read %s: %s", path, strerror(errno));
    SHA256_CTX ctx;
    SHA256_Init(&ctx);
    unsigned char buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) SHA256_Update(&ctx, buf, n);
    if (ferror(f)) lm_die("cannot read %s", path);
    fclose(f);
    SHA256_Final(out, &ctx);
}

void lm_s3_fixture_fill(unsigned char *buf, uint64_t len) {
    for (uint64_t o = 0; o < len; o += 8) {
        uint64_t word = lm_fixture_word(o);
        unsigned char le[8];
        for (int i = 0; i < 8; i++) le[i] = (unsigned char)(word >> (8 * i));
        size_t n = len - o < 8 ? (size_t)(len - o) : 8;
        memcpy(buf + o, le, n);
    }
}

void lm_s3_fixture_sha256(uint64_t len, unsigned char out[32]) {
    SHA256_CTX ctx;
    SHA256_Init(&ctx);
    unsigned char chunk[65536];
    for (uint64_t pos = 0; pos < len; ) {
        size_t take = (len - pos) < sizeof(chunk) ? (size_t)(len - pos) : sizeof(chunk);
        for (size_t j = 0; j < take; j += 8) {
            uint64_t word = lm_fixture_word(pos + j);
            unsigned char le[8];
            for (int k = 0; k < 8; k++) le[k] = (unsigned char)(word >> (8 * k));
            size_t n = take - j < 8 ? take - j : 8;
            memcpy(chunk + j, le, n);
        }
        SHA256_Update(&ctx, chunk, take);
        pos += take;
    }
    SHA256_Final(out, &ctx);
}

void lm_s3_encode_key_target(const char *base_key, uint64_t pool_size, uint64_t req_index, char *target, size_t target_cap) {
    char raw[1100];
    const char *key = base_key;
    if (pool_size > 0) {
        int n = snprintf(raw, sizeof(raw), "%s/%04" PRIu64, base_key, req_index % pool_size);
        if (n < 0 || (size_t)n >= sizeof(raw)) lm_die("pooled key is too long");
        key = raw;
    }
    if (target_cap < 2 || lm_sigv4_encode_path(key, target + 1, target_cap - 1) == 0) {
        lm_die("encoded key target is too long");
    }
    target[0] = '/';
}

/* ---- secret filter ---- */

static bool has_key_id_pattern(const unsigned char *p, size_t len) {
    for (size_t i = 0; i + 20 <= len; i++) {
        if (p[i] != 'A' || p[i + 2] != 'I' || p[i + 3] != 'A' || (p[i + 1] != 'K' && p[i + 1] != 'S')) continue;
        size_t k = 4;
        while (k < 20 && (isupper(p[i + k]) || isdigit(p[i + k]))) k++;
        if (k == 20) return true;
    }
    return false;
}

static bool has_account_id(const unsigned char *p, size_t len) {
    size_t i = 0;
    while (i < len) {
        if (!isdigit(p[i])) {
            i++;
            continue;
        }
        size_t start = i;
        while (i < len && isdigit(p[i])) i++;
        bool alone = (start == 0 || !isalpha(p[start - 1])) && (i == len || !isalpha(p[i]));
        if (i - start == 12 && alone) return true;
    }
    return false;
}

bool lm_s3_may_print(const void *data, size_t len) {
    return !has_key_id_pattern(data, len) && !has_account_id(data, len);
}

/* ---- sockets, failures, DNS/TCP/TLS setup ---- */

int lm_s3_failure_of_tls(int e) {
    switch (e) {
    case LM_TLS_TIMEOUT: return LM_S3_F_TIMEOUT;
    case LM_TLS_RESET: return LM_S3_F_RESET;
    case LM_TLS_EOF: return LM_S3_F_EOF;
    case LM_TLS_VERIFY: return LM_S3_F_VERIFY;
    case LM_TLS_PROTOCOL: return LM_S3_F_TLS;
    case LM_TLS_ALERT: return LM_S3_F_ALERT;
    default: return LM_S3_F_SYSTEM;
    }
}

int lm_s3_failure_of_errno(int e) {
    switch (e) {
    case EINPROGRESS: case EAGAIN: case ETIMEDOUT: return LM_S3_F_TIMEOUT;
    case ECONNREFUSED: return LM_S3_F_REFUSED;
    case ENETUNREACH: case EHOSTUNREACH: case ENETDOWN: return LM_S3_F_UNREACHABLE;
    case ECONNRESET: case EPIPE: return LM_S3_F_RESET;
    default: return LM_S3_F_SYSTEM;
    }
}

void lm_s3_failure_none(lm_s3_failure_record *f) {
    f->failure = -1;
    f->phase = "";
    f->detail[0] = '\0';
    f->alert = -1;
    f->alert_name = "";
}

void lm_s3_failure_from_tls(lm_s3_failure_record *f, lm_tls_conn *tls, int e, const char *phase) {
    if (e == LM_TLS_FAILED) e = lm_tls_failure(tls);
    f->failure = lm_s3_failure_of_tls(e);
    f->phase = phase;
    snprintf(f->detail, sizeof(f->detail), "%s", lm_tls_error_detail(tls));
    f->alert = lm_tls_alert(tls);
    f->alert_name = lm_tls_alert_name(tls);
}

int lm_s3_new_tcp_socket(uint64_t timeout_ms) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    int one = 1;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) != 0) lm_die("TCP_NODELAY: %s", strerror(errno));
    struct timeval tv = { (time_t)(timeout_ms / 1000), (suseconds_t)((timeout_ms % 1000) * 1000) };
    if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0 ||
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) {
        lm_die("socket timeouts: %s", strerror(errno));
    }
    return fd;
}

bool lm_s3_nodelay_set(int fd) {
    int value = 0;
    socklen_t len = sizeof(value);
    return getsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &value, &len) == 0 && value != 0;
}

void lm_s3_tcp_info_fields(lm_lines *b, int fd) {
    struct tcp_info info;
    memset(&info, 0, sizeof(info));
    socklen_t len = sizeof(info);
    if (getsockopt(fd, IPPROTO_TCP, TCP_INFO, &info, &len) != 0) return;
    lm_lines_object(b, "tcp_info");
    lm_lines_u64(b, "rtt_us", info.tcpi_rtt);
    lm_lines_u64(b, "rttvar_us", info.tcpi_rttvar);
    if (len >= offsetof(struct tcp_info, tcpi_min_rtt) + sizeof(info.tcpi_min_rtt)) lm_lines_u64(b, "min_rtt_us", info.tcpi_min_rtt);
    lm_lines_u64(b, "rcv_rtt_us", info.tcpi_rcv_rtt);
    lm_lines_u64(b, "rcv_space", info.tcpi_rcv_space);
    lm_lines_u64(b, "rcv_mss", info.tcpi_rcv_mss);
    lm_lines_u64(b, "snd_mss", info.tcpi_snd_mss);
    lm_lines_u64(b, "pmtu", info.tcpi_pmtu);
    lm_lines_u64(b, "snd_cwnd", info.tcpi_snd_cwnd);
    lm_lines_u64(b, "total_retrans", info.tcpi_total_retrans);
    if (len >= offsetof(struct tcp_info, tcpi_segs_in) + sizeof(info.tcpi_segs_in)) {
        lm_lines_u64(b, "bytes_acked", info.tcpi_bytes_acked);
        lm_lines_u64(b, "bytes_received", info.tcpi_bytes_received);
        lm_lines_u64(b, "segs_out", info.tcpi_segs_out);
        lm_lines_u64(b, "segs_in", info.tcpi_segs_in);
    }
    lm_lines_close(b);
}

void lm_s3_local_address(lm_lines *b, int fd) {
    struct sockaddr_in local;
    socklen_t len = sizeof(local);
    if (getsockname(fd, (struct sockaddr *)&local, &len) != 0 || local.sin_family != AF_INET) return;
    char text[INET_ADDRSTRLEN + 8];
    inet_ntop(AF_INET, &local.sin_addr, text, INET_ADDRSTRLEN);
    snprintf(text + strlen(text), 8, ":%u", ntohs(local.sin_port));
    lm_lines_str(b, "local", text);
}

void lm_s3_dns_prepare(lm_s3_dns_query *q, const struct sockaddr_in *resolver, const char *resolver_text,
                       const char *host, uint64_t timeout_ms) {
    q->fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (q->fd < 0) lm_die("socket: %s", strerror(errno));
    struct timeval tv = { (time_t)(timeout_ms / 1000), (suseconds_t)((timeout_ms % 1000) * 1000) };
    if (setsockopt(q->fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0) lm_die("SO_RCVTIMEO: %s", strerror(errno));
    if (connect(q->fd, (const struct sockaddr *)resolver, sizeof(*resolver)) != 0) {
        lm_die("connect to the resolver %s: %s", resolver_text, strerror(errno));
    }
    if (getrandom(&q->id, sizeof(q->id), 0) != sizeof(q->id)) lm_die("getrandom: %s", strerror(errno));
    q->query_len = lm_dns_query(q->query, sizeof(q->query), q->id, host);
    if (q->query_len == 0) lm_die("the endpoint's host cannot be put in a DNS query");
}

void lm_s3_prepare_connection(lm_s3_conn *c, const char *host, uint64_t timeout_ms) {
    c->fd = lm_s3_new_tcp_socket(timeout_ms);
    c->tls = lm_tls_new(host);
    if (c->tls == NULL) lm_die("cannot make a TLS connection object");
}

void lm_s3_discard_prepared(lm_s3_conn *c) {
    close(c->fd);
    c->fd = -1;
    lm_tls_free(c->tls);
    c->tls = NULL;
}

bool lm_s3_open_connection(lm_s3_conn *c, lm_s3_dns_query *q, lm_s3_setup *s,
                           const char *host, uint16_t port, unsigned conn_number) {
    lm_s3_failure_none(&s->f);
    ssize_t sent = send(q->fd, q->query, q->query_len, 0);
    if (sent != (ssize_t)q->query_len) {
        s->dns = lm_s3_now_mark();
        int saved = errno;
        close(q->fd);
        s->f.failure = lm_s3_failure_of_errno(saved);
        s->f.phase = "dns";
        snprintf(s->f.detail, sizeof(s->f.detail), "send to the resolver: %s", strerror(saved));
        lm_s3_discard_prepared(c);
        return false;
    }
    ssize_t got = recv(q->fd, s->dns_buffer, sizeof(s->dns_buffer), MSG_TRUNC);
    if (got < 0) {
        s->dns = lm_s3_now_mark();
        int saved = errno;
        close(q->fd);
        s->f.failure = lm_s3_failure_of_errno(saved);
        s->f.phase = "dns";
        snprintf(s->f.detail, sizeof(s->f.detail), "no reply from the resolver: %s", strerror(saved));
        lm_s3_discard_prepared(c);
        return false;
    }
    s->dns_replied = true;
    s->reply_bytes = (size_t)got;
    s->reply_read = s->reply_bytes < sizeof(s->dns_buffer) ? s->reply_bytes : sizeof(s->dns_buffer);
    const char *why = lm_dns_parse(s->dns_buffer, s->reply_read, &s->reply);
    if (why == NULL) {
        if (s->reply.id != q->id) why = "the reply's ID is not the query's";
        else if (!s->reply.qr) why = "the reply is not a response";
        else if (!s->reply.has_question || !lm_dns_name_is(s->dns_buffer, s->reply_read, s->reply.qname_at, host) || s->reply.qtype != LM_DNS_TYPE_A) {
            why = "the reply's question is not the query's";
        } else if (s->reply.tc) why = "the reply was truncated (TC set)";
        else if (s->reply.rcode != 0) why = "the reply's rcode is not NOERROR";
        else if (!s->reply.has_address) why = "the reply has no A record for the name";
    }
    s->dns = lm_s3_now_mark();
    close(q->fd);
    if (why != NULL) {
        s->dns_problem = why;
        s->f.failure = LM_S3_F_DNS;
        s->f.phase = "dns";
        snprintf(s->f.detail, sizeof(s->f.detail), "%s", why);
        lm_s3_discard_prepared(c);
        return false;
    }

    c->address = s->reply.address;
    struct sockaddr_in peer = { .sin_family = AF_INET, .sin_port = htons(port) };
    peer.sin_addr.s_addr = c->address;
    c->number = conn_number;
    c->requests = 0;
    c->open = true;

    int r = connect(c->fd, (struct sockaddr *)&peer, sizeof(peer));
    s->tcp = lm_s3_now_mark();
    if (r != 0) {
        int saved = errno;
        s->f.failure = lm_s3_failure_of_errno(saved);
        s->f.phase = "connect";
        snprintf(s->f.detail, sizeof(s->f.detail), "%s",
                 saved == EINPROGRESS ? "the connection was not established within timeout_ms" : strerror(saved));
        return false;
    }
    s->connected = true;
    int e = lm_tls_handshake(c->tls, c->fd);
    s->tls = lm_s3_now_mark();
    if (e != LM_TLS_OK) {
        lm_s3_failure_from_tls(&s->f, c->tls, e, "tls");
        return false;
    }
    s->secured = true;
    return true;
}

/* ---- event emission helpers ---- */

void lm_s3_cert_cache_free(lm_s3_cert_cache *cache) {
    free(cache->digests);
    cache->digests = NULL;
    cache->count = 0;
    cache->cap = 0;
}

typedef struct {
    size_t count;
    unsigned char (*digest)[32];
} chain_digests;

static chain_digests chain_of(lm_tls_conn *tls) {
    chain_digests d = { lm_tls_peer_chain_count(tls), NULL };
    if (d.count == 0) return d;
    d.digest = malloc(d.count * 32);
    if (d.digest == NULL) lm_die("cannot allocate the chain's digests");
    for (size_t i = 0; i < d.count; i++) {
        const unsigned char *der;
        size_t len;
        lm_tls_peer_cert(tls, i, &der, &len);
        SHA256(der, len, d.digest[i]);
    }
    return d;
}

static void chain_field(lm_lines *b, const chain_digests *d) {
    lm_lines_array(b, "peer_chain_sha256");
    for (size_t i = 0; i < d->count; i++) lm_lines_hex(b, NULL, d->digest[i], 32);
    lm_lines_close(b);
}

static void certificate_events(lm_lines *out, lm_s3_cert_cache *certs, lm_tls_conn *tls, const chain_digests *d, uint64_t t) {
    for (size_t i = 0; i < d->count; i++) {
        bool seen = false;
        for (size_t k = 0; k < certs->count && !seen; k++) seen = memcmp(certs->digests[k], d->digest[i], 32) == 0;
        if (seen) continue;
        if (certs->count == certs->cap) {
            size_t cap = certs->cap ? 2 * certs->cap : 16;
            unsigned char (*grown)[32] = realloc(certs->digests, cap * 32);
            if (grown == NULL) lm_die("cannot remember the Run's certificates");
            certs->digests = grown;
            certs->cap = cap;
        }
        memcpy(certs->digests[certs->count++], d->digest[i], 32);
        const unsigned char *der;
        size_t len;
        lm_tls_peer_cert(tls, i, &der, &len);
        lm_lines_begin(out, "certificate", t);
        lm_lines_hex(out, "sha256", d->digest[i], 32);
        lm_lines_base64(out, "der_base64", der, len);
        lm_lines_end(out);
    }
}

static void dns_records(lm_lines *b, const char *key, const uint8_t *dns_buf,
                        const lm_dns_record *records, unsigned count, size_t reply_len) {
    lm_lines_array(b, key);
    for (unsigned i = 0; i < count; i++) {
        char *text = lm_dns_record_text(dns_buf, reply_len, &records[i]);
        lm_lines_bytes(b, NULL, text, strlen(text));
        free(text);
    }
    lm_lines_close(b);
}

void lm_s3_close_connection(lm_lines *out, lm_s3_conn *c, const char *reason, bool notify) {
    if (!c->open) return;
    if (notify && c->tls != NULL) lm_tls_shutdown(c->tls);
    unsigned tickets = c->tls != NULL ? lm_tls_tickets(c->tls) : 0;
    unsigned sessions = c->tls != NULL ? lm_tls_sessions(c->tls) : 0;
    close(c->fd);
    c->fd = -1;
    uint64_t t = lm_now_ns();
    lm_tls_free(c->tls);
    c->tls = NULL;
    c->open = false;
    lm_lines_begin(out, "connection_closed", t);
    lm_lines_u64(out, "connection", c->number);
    lm_lines_str(out, "reason", reason);
    lm_lines_u64(out, "requests", c->requests);
    lm_lines_u64(out, "sessions_received", sessions);
    lm_lines_u64(out, "session_tickets_received", tickets);
    lm_lines_end(out);
}

void lm_s3_setup_events(lm_lines *out, lm_s3_cert_cache *certs, const lm_s3_conn *c, const lm_s3_setup *s,
                        const char *resolver_text, const char *host, uint16_t port, long request) {
    if (s->dns_replied) {
        const lm_dns_reply *r = &s->reply;
        lm_lines_begin(out, "name_resolved", s->dns.t);
        if (request >= 0) lm_lines_u64(out, "request", (uint64_t)request);
        lm_lines_str(out, "server", resolver_text);
        lm_lines_str(out, "name", host);
        lm_lines_u64(out, "reply_bytes", s->reply_bytes);
        if (s->reply_read < s->reply_bytes) lm_lines_u64(out, "reply_bytes_read", s->reply_read);
        lm_lines_u64(out, "rcode", r->rcode);
        lm_lines_bool(out, "truncated", r->tc);
        dns_records(out, "answers", s->dns_buffer, r->answer, r->answers, s->reply_read);
        if (r->authorities > 0) dns_records(out, "authority", s->dns_buffer, r->authority, r->authorities, s->reply_read);
        if (r->additionals > 0) dns_records(out, "additional", s->dns_buffer, r->additional, r->additionals, s->reply_read);
        if (r->end > 0 && r->end < s->reply_read) lm_lines_u64(out, "trailing_bytes", s->reply_read - r->end);
        if (s->dns_problem == NULL) {
            char text[INET_ADDRSTRLEN];
            inet_ntop(AF_INET, &r->address, text, sizeof(text));
            lm_lines_str(out, "address", text);
        }
        lm_lines_u64(out, "cpu_ns", s->dns.cpu - s->start.cpu);
        lm_lines_end(out);
    }
    if (s->dns_problem != NULL || !s->dns_replied) return;

    char address[INET_ADDRSTRLEN];
    inet_ntop(AF_INET, &c->address, address, sizeof(address));
    lm_lines_begin(out, "connection_opened", s->tcp.t);
    lm_lines_u64(out, "connection", c->number);
    if (request >= 0) lm_lines_u64(out, "request", (uint64_t)request);
    lm_lines_str(out, "address", address);
    lm_lines_u64(out, "port", port);
    if (s->connected) {
        lm_lines_bool(out, "nodelay", lm_s3_nodelay_set(c->fd));
        lm_s3_local_address(out, c->fd);
    }
    lm_lines_u64(out, "cpu_ns", s->tcp.cpu - s->dns.cpu);
    lm_lines_end(out);
    if (!s->connected || !s->secured) return;

    chain_digests chain = chain_of(c->tls);
    char alpn[64];
    lm_tls_alpn(c->tls, alpn, sizeof(alpn));
    lm_lines_begin(out, "connection_secured", s->tls.t);
    lm_lines_u64(out, "connection", c->number);
    lm_lines_str(out, "tls", lm_tls_version(c->tls));
    lm_lines_str(out, "cipher", lm_tls_cipher(c->tls));
    lm_lines_str(out, "group", lm_tls_group(c->tls));
    lm_lines_str(out, "peer_signature", lm_tls_peer_signature(c->tls));
    lm_lines_str(out, "alpn", alpn);
    lm_lines_bool(out, "hello_retry", lm_tls_hello_retry(c->tls));
    lm_lines_bool(out, "resumed", lm_tls_resumed(c->tls));
    lm_lines_str(out, "verify", lm_tls_verify_result(c->tls));
    chain_field(out, &chain);
    lm_lines_u64(out, "cpu_ns", s->tls.cpu - s->tcp.cpu);
    lm_lines_end(out);
    certificate_events(out, certs, c->tls, &chain, s->tls.t);
    free(chain.digest);
}

void lm_s3_failure_event(lm_lines *out, const char *name, lm_s3_mark at, long request, const lm_s3_failure_record *f) {
    lm_lines_begin(out, name, at.t);
    if (request >= 0) lm_lines_u64(out, "request", (uint64_t)request);
    lm_lines_str(out, "phase", f->phase);
    lm_lines_str(out, "error", LM_S3_FAILURE_NAMES[f->failure]);
    lm_lines_str(out, "detail", f->detail);
    if (f->failure == LM_S3_F_ALERT) {
        lm_lines_u64(out, "alert", (uint64_t)f->alert);
        lm_lines_str(out, "alert_name", f->alert_name);
    }
}

lm_s3_mark lm_s3_setup_failure(lm_lines *out, lm_s3_cert_cache *certs, const lm_s3_conn *c, const lm_s3_setup *s,
                               const char *name, long request) {
    lm_s3_mark end = s->connected ? s->tls : c->open ? s->tcp : s->dns;
    chain_digests chain = { 0, NULL };
    if (s->connected && c->tls != NULL) chain = chain_of(c->tls);
    if (chain.count > 0) certificate_events(out, certs, c->tls, &chain, end.t);
    lm_s3_failure_event(out, name, end, request, &s->f);
    if (request >= 0) lm_lines_u64(out, "bytes_received", 0);
    if (chain.count > 0) chain_field(out, &chain);
    lm_lines_end(out);
    free(chain.digest);
    return end;
}

void lm_s3_xml_field(lm_lines *b, const unsigned char *body, size_t len, const char *name) {
    char open[64], close_[64];
    snprintf(open, sizeof(open), "<%s>", name);
    snprintf(close_, sizeof(close_), "</%s>", name);
    const unsigned char *start = memmem(body, len, open, strlen(open));
    if (start == NULL) return;
    start += strlen(open);
    const unsigned char *end = memmem(start, len - (size_t)(start - body), close_, strlen(close_));
    if (end == NULL) return;
    lm_lines_bytes(b, name, start, (size_t)(end - start));
}

void lm_s3_xml_element_names(lm_lines *b, const unsigned char *body, size_t len) {
    unsigned count = 0;
    lm_lines_array(b, "error_elements");
    for (size_t i = 0; i + 1 < len; i++) {
        if (body[i] != '<' || body[i + 1] == '/' || body[i + 1] == '?' || body[i + 1] == '!') continue;
        size_t start = i + 1, end = start;
        while (end < len && body[end] != '>' && body[end] != '/' && body[end] != ' ' && body[end] != '\t' &&
               body[end] != '\r' && body[end] != '\n' && body[end] != '<') {
            end++;
        }
        if (end == start || end == len || body[end] == '<') continue;
        if (count < LM_S3_MAX_ERROR_ELEMENTS) lm_lines_bytes(b, NULL, body + start, end - start);
        count++;
        i = end - 1;
    }
    lm_lines_close(b);
    if (count > LM_S3_MAX_ERROR_ELEMENTS) lm_lines_u64(b, "error_elements_total", count);
}

void lm_s3_field_pairs(lm_lines *b, const char *key, const unsigned char *base,
                       const lm_http_header *fields, unsigned count) {
    lm_lines_array(b, key);
    for (unsigned i = 0; i < count; i++) {
        lm_lines_array(b, NULL);
        lm_lines_bytes(b, NULL, base + fields[i].name, fields[i].name_len);
        lm_lines_bytes(b, NULL, base + fields[i].value, fields[i].value_len);
        lm_lines_close(b);
    }
    lm_lines_close(b);
}

bool lm_s3_checksum_matches(const unsigned char *value, size_t len, const unsigned char digest[32]) {
    char expected[48];
    if (lm_base64(digest, 32, expected) != 44) return false;
    return len == 44 && memcmp(value, expected, 44) == 0;
}

static bool same_ci_bytes(const unsigned char *a, size_t alen, const char *b) {
    size_t blen = strlen(b);
    if (alen != blen) return false;
    for (size_t i = 0; i < alen; i++) {
        unsigned char ca = a[i];
        unsigned char cb = (unsigned char)b[i];
        if (ca >= 'A' && ca <= 'Z') ca = (unsigned char)(ca + 32);
        if (cb >= 'A' && cb <= 'Z') cb = (unsigned char)(cb + 32);
        if (ca != cb) return false;
    }
    return true;
}

static bool list_has_token(const unsigned char *v, size_t len, const char *token) {
    size_t i = 0;
    while (i < len) {
        while (i < len && (v[i] == ' ' || v[i] == '\t' || v[i] == ',')) i++;
        size_t start = i;
        while (i < len && v[i] != ',') i++;
        size_t end = i;
        while (end > start && (v[end - 1] == ' ' || v[end - 1] == '\t')) end--;
        if (end > start && same_ci_bytes(v + start, end - start, token)) return true;
    }
    return false;
}

bool lm_s3_head_keep_alive(const lm_http_response *resp) {
    size_t clen = 0;
    const unsigned char *conn = lm_http_get(resp, "connection", &clen);
    if (resp->version_minor >= 1) return conn == NULL || !list_has_token(conn, clen, "close");
    return conn != NULL && list_has_token(conn, clen, "keep-alive");
}

/* ---- latency histogram ---- */

void lm_s3_lat_hist_init(lm_s3_lat_hist *h) {
    memset(h, 0, sizeof(*h));
    h->min_ns = UINT64_MAX;
}

void lm_s3_lat_hist_free(lm_s3_lat_hist *h) {
    free(h->values);
    h->values = NULL;
    h->count = 0;
    h->cap = 0;
}

void lm_s3_lat_hist_add(lm_s3_lat_hist *h, uint64_t ns) {
    if (h->count == h->cap) {
        size_t ncap = h->cap ? h->cap * 2 : 256;
        uint64_t *grown = realloc(h->values, ncap * sizeof(uint64_t));
        if (grown == NULL) lm_die("out of memory recording latencies");
        h->values = grown;
        h->cap = ncap;
    }
    h->values[h->count++] = ns;
    if (ns < h->min_ns) h->min_ns = ns;
    if (ns > h->max_ns) h->max_ns = ns;
    h->sum_ns += ns;
}

void lm_s3_lat_hist_merge(lm_s3_lat_hist *dst, const lm_s3_lat_hist *src) {
    if (src->count == 0) return;
    if (dst->count + src->count > dst->cap) {
        size_t ncap = dst->cap ? dst->cap : 256;
        while (ncap < dst->count + src->count) ncap *= 2;
        uint64_t *grown = realloc(dst->values, ncap * sizeof(uint64_t));
        if (grown == NULL) lm_die("out of memory merging latencies");
        dst->values = grown;
        dst->cap = ncap;
    }
    memcpy(dst->values + dst->count, src->values, src->count * sizeof(uint64_t));
    dst->count += src->count;
    if (src->min_ns < dst->min_ns) dst->min_ns = src->min_ns;
    if (src->max_ns > dst->max_ns) dst->max_ns = src->max_ns;
    dst->sum_ns += src->sum_ns;
}

static uint64_t percentile_sorted(const uint64_t *vals, size_t n, double p) {
    if (n == 0) return 0;
    size_t idx = (size_t)ceil((p / 100.0) * (double)n);
    if (idx == 0) idx = 1;
    if (idx > n) idx = n;
    return vals[idx - 1];
}

void lm_s3_lat_hist_emit(lm_lines *out, lm_s3_lat_hist *h, uint64_t t, const char *op) {
    lm_lines_begin(out, "op_histogram", t);
    lm_lines_str(out, "op", op);
    lm_lines_u64(out, "count", h->count);
    if (h->count > 0) {
        qsort(h->values, h->count, sizeof(uint64_t), cmp_u64);
        lm_lines_u64(out, "min_ns", h->values[0]);
        lm_lines_u64(out, "p50_ns", percentile_sorted(h->values, h->count, 50.0));
        lm_lines_u64(out, "p90_ns", percentile_sorted(h->values, h->count, 90.0));
        lm_lines_u64(out, "p95_ns", percentile_sorted(h->values, h->count, 95.0));
        lm_lines_u64(out, "p99_ns", percentile_sorted(h->values, h->count, 99.0));
        lm_lines_u64(out, "p999_ns", percentile_sorted(h->values, h->count, 99.9));
        lm_lines_u64(out, "max_ns", h->values[h->count - 1]);
        lm_lines_u64(out, "mean_ns", (uint64_t)(h->sum_ns / h->count));
        /* Power-of-two upper-bound buckets [upper_ns, count], non-empty only. */
        uint64_t buckets[64];
        memset(buckets, 0, sizeof(buckets));
        for (size_t i = 0; i < h->count; i++) {
            uint64_t v = h->values[i];
            unsigned b = 0;
            if (v > 0) {
                b = 64 - (unsigned)__builtin_clzll(v);
                if (b >= 64) b = 63;
            }
            buckets[b]++;
        }
        lm_lines_array(out, "buckets");
        for (unsigned b = 0; b < 64; b++) {
            if (buckets[b] == 0) continue;
            uint64_t upper = (b == 63) ? UINT64_MAX : (UINT64_C(1) << b);
            lm_lines_array(out, NULL);
            lm_lines_u64(out, NULL, upper);
            lm_lines_u64(out, NULL, buckets[b]);
            lm_lines_close(out);
        }
        lm_lines_close(out);
    } else {
        lm_lines_array(out, "buckets");
        lm_lines_close(out);
    }
    lm_lines_end(out);
}
