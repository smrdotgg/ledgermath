/* net_region_mesh: the round-trip time from this box to an AWS Region's
 * endpoint, measured twice per sample (the TCP handshake and the TLS
 * handshake), with no payload: nothing is sent after the handshake but
 * close_notify, so a probe costs a few kilobytes and no transfer to speak of.
 *
 * Each sample, alone: resolve the endpoint's name (one UDP query to the box's
 * resolver), connect (SYN out, SYN-ACK back: one round trip), complete a TLS
 * handshake with AWS-LC (TLS 1.3: one more round trip, plus the server's
 * signing), read TCP_INFO, send close_notify and close. The sample ends at
 * the end of the handshake; everything after it is outside.
 *
 * Parameters:
 *   LM_PARAM_TARGET_REGION   the Region probed (us-east-1, eu-west-1, ...)
 *   LM_PARAM_ENDPOINT        optional: https://<host>[:<port>] instead of
 *                            https://s3.<target_region>.amazonaws.com
 *   LM_PARAM_GAP_MEAN_MS     the mean of the random pause between samples (50)
 *   LM_PARAM_BUDGET_SECONDS  the Run stops starting samples after this (60)
 *   LM_PARAM_TIMEOUT_MS      the timeout of the DNS reply, connect and each
 *                            TLS read or write (5000)
 *   LM_PARAM_CA_FILE         the CA bundle (PEM)
 *   LM_PARAM_RESOLV_CONF     the resolver file
 *
 * LM_SERVICE_ENDPOINT, when given and LM_PARAM_ENDPOINT is not, replaces the
 * default endpoint (the tests' stand-in).
 *
 * Exit: 0 when every sample's probe succeeded; 4 when the stream is complete
 * but a probe failed or the budget ended the Run early; 1 on a fatal setup
 * error; 2 on a bad parameter; 3 when stdout cannot be written.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "net_region_mesh requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_hist.h"
#include "lm_lines.h"
#include "lm_net.h"
#include "lm_tls.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <linux/tcp.h>
#include <math.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <openssl/sha.h>

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define GAP_SEED 0x6d6573686e657431ULL /* the gaps' fixed seed */
#define WARMUP_SAMPLES 1U
#define MAX_CHAIN 16

static struct {
    const char *region;
    char host[256];
    uint16_t port;
    const char *endpoint_source;
    uint64_t gap_mean_ms;
    uint64_t budget_seconds;
    uint64_t timeout_ms;
    const char *ca_file;
    const char *resolv_conf;
} P;

static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static lm_lines g_out;

static void parse_endpoint(const char *endpoint, const char *what) {
    if (strncmp(endpoint, "https://", 8) != 0) lm_usage("%s must start with https://", what);
    const char *h = endpoint + 8;
    const char *end = h;
    while (*end && *end != ':' && *end != '/') end++;
    size_t n = (size_t)(end - h);
    if (n == 0 || n >= sizeof(P.host) || n > 253) lm_usage("%s has no host, or one longer than 253 bytes", what);
    for (const char *p = h; p < end; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '.')) lm_usage("%s's host must be a DNS name", what);
    }
    memcpy(P.host, h, n);
    P.host[n] = '\0';
    P.port = 443;
    if (*end == ':') {
        char port_text[8];
        const char *q = end + 1;
        size_t k = 0;
        while (q[k] && q[k] != '/' && k < sizeof(port_text) - 1) {
            port_text[k] = q[k];
            k++;
        }
        port_text[k] = '\0';
        if (!lm_net_parse_port(port_text, false, &P.port)) lm_usage("%s has a bad port", what);
        end = q + k;
    }
    if (*end == '/' && end[1] == '\0') end++;
    if (*end != '\0') lm_usage("%s must be https://<host>[:<port>], with no path", what);
}

static void read_params(void) {
    P.region = lm_param("target_region", "us-east-2");
    size_t rn = strlen(P.region);
    if (rn == 0 || rn > 32) lm_usage("parameter target_region must be a Region code such as us-east-2");
    for (const char *p = P.region; *p; p++) {
        if (!(islower((unsigned char)*p) || isdigit((unsigned char)*p) || *p == '-')) lm_usage("parameter target_region must be a Region code such as us-east-2");
    }
    const char *param_endpoint = getenv("LM_PARAM_ENDPOINT");
    const char *service_endpoint = getenv("LM_SERVICE_ENDPOINT");
    if (param_endpoint != NULL && param_endpoint[0] != '\0') {
        parse_endpoint(param_endpoint, "parameter endpoint");
        P.endpoint_source = "parameter";
    } else if (service_endpoint != NULL && service_endpoint[0] != '\0') {
        parse_endpoint(service_endpoint, "LM_SERVICE_ENDPOINT");
        P.endpoint_source = "service";
    } else {
        char def[300];
        snprintf(def, sizeof(def), "https://s3.%s.amazonaws.com", P.region);
        parse_endpoint(def, "the default endpoint");
        P.endpoint_source = "default";
    }
    P.gap_mean_ms = lm_param_u64("gap_mean_ms", "50");
    if (P.gap_mean_ms > 600000) lm_usage("parameter gap_mean_ms must be at most 600000");
    P.budget_seconds = lm_param_u64("budget_seconds", "60");
    if (P.budget_seconds < 1 || P.budget_seconds > 86400) lm_usage("parameter budget_seconds must be between 1 and 86400");
    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms < 1 || P.timeout_ms > 600000) lm_usage("parameter timeout_ms must be between 1 and 600000");
    P.ca_file = lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
}

static void sha256_file(const char *path, unsigned char out[32]) {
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

static uint64_t g_rng = GAP_SEED;

/* An exponential pause with mean gap_mean_ms, from a fixed seed. */
static uint64_t next_gap_ns(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 7;
    g_rng ^= g_rng << 17;
    double u = ((double)(g_rng >> 11) + 0.5) / 9007199254740992.0;
    return (uint64_t)(-log(u) * (double)P.gap_mean_ms * 1e6);
}

static void sleep_until(uint64_t target) {
    for (;;) {
        uint64_t now = lm_now_ns();
        if (now >= target) return;
        uint64_t d = target - now;
        struct timespec ts = { (time_t)(d / 1000000000ULL), (long)(d % 1000000000ULL) };
        nanosleep(&ts, NULL);
    }
}

static const char *tls_failure_name(int e) {
    switch (e) {
    case LM_TLS_TIMEOUT: return "timeout";
    case LM_TLS_RESET: return "reset";
    case LM_TLS_EOF: return "eof";
    case LM_TLS_PROTOCOL: return "protocol";
    case LM_TLS_VERIFY: return "verify";
    case LM_TLS_ALERT: return "alert";
    default: return "system";
    }
}

static const char *errno_failure_name(int e) {
    switch (e) {
    case EAGAIN:
    case EINPROGRESS:
    case ETIMEDOUT: return "timeout";
    case ECONNREFUSED: return "refused";
    case ENETUNREACH:
    case EHOSTUNREACH: return "unreachable";
    case ECONNRESET:
    case EPIPE: return "reset";
    default: return "system";
    }
}

typedef struct {
    uint64_t t0, t_dns, t_tcp, t_tls, t1;
    bool resolved, connected, secured;
    uint32_t address;
    const char *phase, *failure;
    char detail[256];
    char local[64];
    struct tcp_info info;
    socklen_t info_len;
    bool have_info;
    char version[32], cipher[64], group[64], alpn[32];
    bool hello_retry;
    size_t chain;
    unsigned char digest[MAX_CHAIN][32];
} probe;

static void run_probe(probe *p) {
    memset(p, 0, sizeof(*p));
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    lm_net_timeouts(fd, P.timeout_ms);
    lm_net_nodelay(fd);
    lm_tls_conn *tls = lm_tls_new(P.host);
    if (tls == NULL) lm_die("cannot make a TLS connection object");

    p->t0 = lm_now_ns();
    const char *why = lm_net_resolve_a(&g_resolver, P.host, P.timeout_ms, &p->address);
    p->t_dns = lm_now_ns();
    p->t1 = p->t_dns;
    if (why != NULL) {
        p->phase = "dns";
        p->failure = "dns";
        snprintf(p->detail, sizeof(p->detail), "%s", why);
        goto done;
    }
    p->resolved = true;
    struct sockaddr_in peer = { .sin_family = AF_INET, .sin_port = htons(P.port) };
    peer.sin_addr.s_addr = p->address;
    int r = connect(fd, (struct sockaddr *)&peer, sizeof(peer));
    p->t_tcp = lm_now_ns();
    p->t1 = p->t_tcp;
    if (r != 0) {
        int saved = errno;
        p->phase = "connect";
        p->failure = errno_failure_name(saved);
        snprintf(p->detail, sizeof(p->detail), "%s", saved == EINPROGRESS ? "not established within timeout_ms" : strerror(saved));
        goto done;
    }
    p->connected = true;
    int e = lm_tls_handshake(tls, fd);
    p->t_tls = lm_now_ns();
    p->t1 = p->t_tls;
    if (e != LM_TLS_OK) {
        int kind = lm_tls_failure(tls);
        p->phase = "tls";
        p->failure = tls_failure_name(kind);
        snprintf(p->detail, sizeof(p->detail), "%s", lm_tls_error_detail(tls));
        goto done;
    }
    p->secured = true;

done:
    /* Outside the sample from here. */
    if (p->connected) {
        lm_net_local_text(fd, p->local, sizeof(p->local));
        p->info_len = sizeof(p->info);
        p->have_info = getsockopt(fd, IPPROTO_TCP, TCP_INFO, &p->info, &p->info_len) == 0;
    }
    if (p->secured) {
        snprintf(p->version, sizeof(p->version), "%s", lm_tls_version(tls));
        snprintf(p->cipher, sizeof(p->cipher), "%s", lm_tls_cipher(tls));
        snprintf(p->group, sizeof(p->group), "%s", lm_tls_group(tls));
        lm_tls_alpn(tls, p->alpn, sizeof(p->alpn));
        p->hello_retry = lm_tls_hello_retry(tls);
        lm_tls_shutdown(tls);
    }
    if (p->connected) {
        size_t n = lm_tls_peer_chain_count(tls);
        p->chain = n < MAX_CHAIN ? n : MAX_CHAIN;
        for (size_t i = 0; i < p->chain; i++) {
            const unsigned char *der;
            size_t len;
            lm_tls_peer_cert(tls, i, &der, &len);
            SHA256(der, len, p->digest[i]);
        }
    }
    close(fd);
    lm_tls_free(tls);
}

static void address_text(uint32_t a, char *out) {
    struct in_addr in = { .s_addr = a };
    inet_ntop(AF_INET, &in, out, INET_ADDRSTRLEN);
}

/* The sample's lines: sample_started, the phase marks inside it, sample_ended,
 * then region_probe with what was read after it. */
static void probe_lines(const probe *p, unsigned sample, bool warmup) {
    char addr[INET_ADDRSTRLEN] = "";
    if (p->resolved) address_text(p->address, addr);
    lm_lines_begin(&g_out, "sample_started", p->t0);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_bool(&g_out, "warmup", warmup);
    lm_lines_u64(&g_out, "repetitions", 1);
    lm_lines_end(&g_out);
    if (p->resolved) {
        lm_lines_begin(&g_out, "name_resolved", p->t_dns);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_str(&g_out, "name", P.host);
        lm_lines_str(&g_out, "address", addr);
        lm_lines_end(&g_out);
    }
    if (p->connected) {
        lm_lines_begin(&g_out, "connection_opened", p->t_tcp);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_str(&g_out, "address", addr);
        lm_lines_u64(&g_out, "port", P.port);
        lm_lines_str(&g_out, "local", p->local);
        lm_lines_end(&g_out);
    }
    if (p->secured) {
        lm_lines_begin(&g_out, "connection_secured", p->t_tls);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_str(&g_out, "version", p->version);
        lm_lines_str(&g_out, "cipher", p->cipher);
        lm_lines_str(&g_out, "group", p->group);
        lm_lines_str(&g_out, "alpn", p->alpn);
        lm_lines_bool(&g_out, "hello_retry", p->hello_retry);
        lm_lines_end(&g_out);
    }
    lm_lines_begin(&g_out, "sample_ended", p->t1);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_end(&g_out);

    lm_lines_begin(&g_out, "region_probe", lm_now_ns());
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_str(&g_out, "target_region", P.region);
    lm_lines_str(&g_out, "status", p->secured ? "ok" : "failed");
    if (p->resolved) lm_lines_str(&g_out, "address", addr);
    else lm_lines_null(&g_out, "address");
    lm_lines_u64(&g_out, "dns_ns", p->t_dns - p->t0);
    if (p->connected) lm_lines_u64(&g_out, "tcp_rtt_ns", p->t_tcp - p->t_dns);
    else lm_lines_null(&g_out, "tcp_rtt_ns");
    if (p->secured) lm_lines_u64(&g_out, "tls_rtt_ns", p->t_tls - p->t_tcp);
    else lm_lines_null(&g_out, "tls_rtt_ns");
    if (!p->secured) {
        lm_lines_str(&g_out, "phase", p->phase);
        lm_lines_str(&g_out, "failure", p->failure);
        lm_lines_bytes(&g_out, "detail", p->detail, strlen(p->detail));
    }
    if (p->have_info) {
        const struct tcp_info *i = &p->info;
        socklen_t len = p->info_len;
        lm_lines_object(&g_out, "tcp_info");
        lm_lines_u64(&g_out, "rtt_us", i->tcpi_rtt);
        lm_lines_u64(&g_out, "rttvar_us", i->tcpi_rttvar);
        if (len >= offsetof(struct tcp_info, tcpi_min_rtt) + sizeof(i->tcpi_min_rtt)) lm_lines_u64(&g_out, "min_rtt_us", i->tcpi_min_rtt);
        lm_lines_u64(&g_out, "pmtu", i->tcpi_pmtu);
        lm_lines_u64(&g_out, "snd_mss", i->tcpi_snd_mss);
        lm_lines_u64(&g_out, "total_retrans", i->tcpi_total_retrans);
        lm_lines_close(&g_out);
    }
    lm_lines_array(&g_out, "peer_chain_sha256");
    for (size_t c = 0; c < p->chain; c++) lm_lines_hex(&g_out, NULL, p->digest[c], 32);
    lm_lines_close(&g_out);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    lm_start(argc, argv);
    read_params();
    unsigned counted = lm_net_counted_samples();
    unsigned total = WARMUP_SAMPLES + counted;

    if (!lm_net_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text))) {
        lm_die("%s has no IPv4 nameserver line, or cannot be read", P.resolv_conf);
    }
    unsigned char ca_sha256[32];
    sha256_file(P.ca_file, ca_sha256);
    char err[512];
    if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    lm_lines_init(&g_out);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_str(&g_out, "target_region", P.region);
    lm_lines_str(&g_out, "host", P.host);
    lm_lines_u64(&g_out, "port", P.port);
    lm_lines_str(&g_out, "endpoint_source", P.endpoint_source);
    lm_lines_str(&g_out, "tls_library", lm_tls_library());
    lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
    if (!lm_tls_describe_offer(&g_out, P.host, err, sizeof(err))) lm_die("%s", err);
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
    lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
    lm_lines_u64(&g_out, "warmup_samples", WARMUP_SAMPLES);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    static lm_hist tcp_hist, tls_hist;
    lm_hist_init(&tcp_hist);
    lm_hist_init(&tls_hist);
    uint64_t checksum = LM_FNV64_OFFSET;
    unsigned succeeded = 0, failed = 0, sample = 0;
    const char *ended_early = NULL;
    uint64_t start = lm_now_ns();
    uint64_t budget_ns = P.budget_seconds * 1000000000ULL;
    static probe p;

    for (; sample < total; sample++) {
        if (sample > 0) {
            uint64_t target = lm_now_ns() + next_gap_ns();
            if (target - start >= budget_ns) {
                ended_early = "budget";
                break;
            }
            sleep_until(target);
        }
        bool warmup = sample < WARMUP_SAMPLES;
        run_probe(&p);
        probe_lines(&p, sample, warmup);
        if (p.secured) {
            checksum = lm_fnv1a64(checksum, &p.address, sizeof(p.address));
            if (p.chain > 0) checksum = lm_fnv1a64(checksum, p.digest[0], 32);
            checksum = lm_fnv1a64(checksum, p.version, strlen(p.version));
        }
        if (warmup) continue;
        if (p.secured) {
            succeeded++;
            lm_hist_add(&tcp_hist, p.t_tcp - p.t_dns);
            lm_hist_add(&tls_hist, p.t_tls - p.t_tcp);
        } else {
            failed++;
        }
    }

    lm_lines_flush(&g_out);
    lm_hist_emit_any("tcp_rtt", &tcp_hist);
    lm_hist_emit_any("tls_rtt", &tls_hist);
    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "probes_succeeded", succeeded);
    lm_lines_u64(&g_out, "probes_failed", failed);
    lm_lines_u64(&g_out, "probes_not_made", total - sample);
    if (ended_early != NULL) lm_lines_str(&g_out, "ended_early", ended_early);
    else lm_lines_null(&g_out, "ended_early");
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
    /* A probe that never succeeded still verifies something real: how many
     * failed, so an empty Run cannot pass for a successful one. */
    checksum = lm_fnv1a64_u64(checksum, ((uint64_t)succeeded << 32) | failed);
    lm_net_verified(checksum);
    lm_finish();
    return (failed > 0 || ended_early != NULL) ? 4 : 0;
}
