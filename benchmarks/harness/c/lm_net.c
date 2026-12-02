#include "lm_net.h"

#include "lm.h"
#include "lm_dns.h"

#include <arpa/inet.h>
#include <errno.h>
#include <inttypes.h>
#include <linux/tcp.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

/* ---- stdout ---- */

void lm_net_write(const char *text, size_t len) {
    while (len > 0) {
        ssize_t n = write(STDOUT_FILENO, text, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "error: write to stdout: %s\n", strerror(errno));
            _exit(3);
        }
        text += n;
        len -= (size_t)n;
    }
}

void lm_net_sample(unsigned sample, bool warmup, uint64_t repetitions, uint64_t t0, uint64_t t1) {
    char line[512];
    int n = snprintf(line, sizeof(line),
                     "{\"event\":\"sample_started\",\"t\":%" PRIu64 ",\"sample\":%u,\"warmup\":%s,\"repetitions\":%" PRIu64 "}\n"
                     "{\"event\":\"sample_ended\",\"t\":%" PRIu64 ",\"sample\":%u}\n",
                     t0, sample, warmup ? "true" : "false", repetitions, t1, sample);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    lm_net_write(line, (size_t)n);
}

void lm_net_verified(uint64_t checksum) {
    char line[128];
    int n = snprintf(line, sizeof(line), "{\"event\":\"verified\",\"t\":%" PRIu64 ",\"checksum\":\"0x%016" PRIx64 "\"}\n", lm_now_ns(), checksum);
    if (n < 0 || (size_t)n >= sizeof(line)) lm_die("event line too long");
    lm_net_write(line, (size_t)n);
}

unsigned lm_net_counted_samples(void) {
    const char *text = getenv("LM_SAMPLES");
    if (text == NULL) {
        if (!lm_quick()) lm_usage("LM_SAMPLES is not set");
        return 3;
    }
    char *end = NULL;
    long n = strtol(text, &end, 10);
    if (end == text || *end != '\0' || n < 1 || n > 1000000) lm_usage("LM_SAMPLES must be a whole number of at least 1, got \"%s\"", text);
    return (unsigned)n;
}

/* ---- the histogram ---- */

#define SUB_BINS 64

void lm_net_hist_init(lm_net_hist *h) { memset(h, 0, sizeof(*h)); }

unsigned lm_net_hist_bin(uint64_t ns) {
    if (ns < 2 * SUB_BINS) return (unsigned)ns;
    unsigned e = 63 - (unsigned)__builtin_clzll(ns);
    return SUB_BINS * (e - 5) + (unsigned)(ns >> (e - 6)) - SUB_BINS;
}

uint64_t lm_net_hist_width(unsigned bin) {
    return bin < 2 * SUB_BINS ? 1 : 1ULL << (bin / SUB_BINS - 1);
}

uint64_t lm_net_hist_lower(unsigned bin) {
    if (bin < 2 * SUB_BINS) return bin;
    return (uint64_t)(SUB_BINS + bin % SUB_BINS) * lm_net_hist_width(bin);
}

void lm_net_hist_add(lm_net_hist *h, uint64_t ns) {
    if (h->count == 0 || ns < h->min) h->min = ns;
    if (h->count == 0 || ns > h->max) h->max = ns;
    h->count++;
    h->sum += ns;
    h->bins[lm_net_hist_bin(ns)]++;
}

void lm_net_hist_emit(const lm_net_hist *h, const char *metric, uint64_t t) {
    lm_event e;
    lm_event_begin(&e, "op_histogram", t);
    lm_event_str(&e, "metric", metric);
    lm_event_str(&e, "unit", "ns");
    lm_event_u64(&e, "count", h->count);
    lm_event_u64(&e, "min_ns", h->min);
    lm_event_u64(&e, "max_ns", h->max);
    lm_event_u64(&e, "sum_ns", h->sum);
    lm_event_array(&e, "bins");
    for (unsigned b = 0; b < LM_NET_HIST_BINS; b++) {
        if (h->bins[b] == 0) continue;
        uint64_t lower = lm_net_hist_lower(b);
        uint64_t width = lm_net_hist_width(b);
        uint64_t upper = lower > UINT64_MAX - width ? UINT64_MAX : lower + width;
        lm_event_array(&e, NULL);
        lm_event_u64(&e, NULL, lower);
        lm_event_u64(&e, NULL, upper);
        lm_event_u64(&e, NULL, h->bins[b]);
        lm_event_close(&e);
    }
    lm_event_emit(&e);
}

/* ---- the stream hash ---- */

void lm_net_shash_init(lm_net_shash *s) {
    memset(s, 0, sizeof(*s));
    for (int i = 0; i < 4; i++) s->lane[i] = LM_FNV64_OFFSET + (uint64_t)i;
}

static inline uint64_t load_le64(const unsigned char *p) {
    uint64_t v;
    memcpy(&v, p, 8);
#if __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
    v = __builtin_bswap64(v);
#endif
    return v;
}

static inline void block32(uint64_t lane[4], const unsigned char *p) {
    lane[0] = (lane[0] ^ load_le64(p)) * LM_FNV64_PRIME;
    lane[1] = (lane[1] ^ load_le64(p + 8)) * LM_FNV64_PRIME;
    lane[2] = (lane[2] ^ load_le64(p + 16)) * LM_FNV64_PRIME;
    lane[3] = (lane[3] ^ load_le64(p + 24)) * LM_FNV64_PRIME;
}

void lm_net_shash_update(lm_net_shash *s, const void *data, size_t len) {
    const unsigned char *p = (const unsigned char *)data;
    s->total += len;
    if (s->carry_len > 0) {
        size_t take = 32 - s->carry_len;
        if (take > len) take = len;
        memcpy(s->carry + s->carry_len, p, take);
        s->carry_len += take;
        p += take;
        len -= take;
        if (s->carry_len < 32) return;
        block32(s->lane, s->carry);
        s->carry_len = 0;
    }
    uint64_t lane[4] = { s->lane[0], s->lane[1], s->lane[2], s->lane[3] };
    while (len >= 32) {
        block32(lane, p);
        p += 32;
        len -= 32;
    }
    memcpy(s->lane, lane, sizeof(lane));
    memcpy(s->carry, p, len);
    s->carry_len = len;
}

uint64_t lm_net_shash_final(const lm_net_shash *s) {
    uint64_t lane[4] = { s->lane[0], s->lane[1], s->lane[2], s->lane[3] };
    size_t words = s->carry_len / 8;
    for (size_t w = 0; w < words; w++) lane[w] = (lane[w] ^ load_le64(s->carry + 8 * w)) * LM_FNV64_PRIME;
    lane[0] = lm_fnv1a64(lane[0], s->carry + 8 * words, s->carry_len - 8 * words);
    uint64_t h = LM_FNV64_OFFSET;
    for (int i = 0; i < 4; i++) h = lm_fnv1a64_u64(h, lane[i]);
    return lm_fnv1a64_u64(h, s->total);
}

/* ---- addresses ---- */

bool lm_net_parse_ip(const char *text, uint16_t port, lm_net_addr *out) {
    memset(out, 0, sizeof(*out));
    char buf[INET6_ADDRSTRLEN + 2];
    size_t n = strlen(text);
    if (n >= sizeof(buf)) return false;
    if (n >= 2 && text[0] == '[' && text[n - 1] == ']') {
        memcpy(buf, text + 1, n - 2);
        buf[n - 2] = '\0';
    } else {
        memcpy(buf, text, n + 1);
    }
    struct sockaddr_in *v4 = (struct sockaddr_in *)&out->ss;
    if (inet_pton(AF_INET, buf, &v4->sin_addr) == 1) {
        v4->sin_family = AF_INET;
        v4->sin_port = htons(port);
        out->len = sizeof(*v4);
        return true;
    }
    struct sockaddr_in6 *v6 = (struct sockaddr_in6 *)&out->ss;
    if (inet_pton(AF_INET6, buf, &v6->sin6_addr) == 1) {
        v6->sin6_family = AF_INET6;
        v6->sin6_port = htons(port);
        out->len = sizeof(*v6);
        return true;
    }
    return false;
}

void lm_net_addr_text(const struct sockaddr *sa, char *out, size_t cap) {
    if (cap == 0) return;
    out[0] = '\0';
    if (sa->sa_family == AF_INET) {
        inet_ntop(AF_INET, &((const struct sockaddr_in *)sa)->sin_addr, out, (socklen_t)cap);
    } else if (sa->sa_family == AF_INET6) {
        const struct sockaddr_in6 *v6 = (const struct sockaddr_in6 *)sa;
        /* An IPv4 peer of a dual-stack socket, as the IPv4 address it is. */
        if (IN6_IS_ADDR_V4MAPPED(&v6->sin6_addr)) inet_ntop(AF_INET, &v6->sin6_addr.s6_addr[12], out, (socklen_t)cap);
        else inet_ntop(AF_INET6, &v6->sin6_addr, out, (socklen_t)cap);
    }
}

uint16_t lm_net_addr_port(const struct sockaddr *sa) {
    if (sa->sa_family == AF_INET) return ntohs(((const struct sockaddr_in *)sa)->sin_port);
    if (sa->sa_family == AF_INET6) return ntohs(((const struct sockaddr_in6 *)sa)->sin6_port);
    return 0;
}

void lm_net_local_text(int fd, char *out, size_t cap) {
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (cap > 0) out[0] = '\0';
    if (getsockname(fd, (struct sockaddr *)&ss, &len) != 0) return;
    lm_net_addr_text((struct sockaddr *)&ss, out, cap);
}

bool lm_net_parse_port(const char *text, bool allow_zero, uint16_t *out) {
    char *end = NULL;
    errno = 0;
    unsigned long v = strtoul(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' || text[0] == '-' || text[0] == '+' || v > 65535 || (v == 0 && !allow_zero)) return false;
    *out = (uint16_t)v;
    return true;
}

bool lm_net_read_resolver(const char *path, struct sockaddr_in *out, char *text, size_t cap) {
    FILE *f = fopen(path, "r");
    if (f == NULL) return false;
    char line[512];
    bool found = false;
    while (!found && fgets(line, sizeof(line), f) != NULL) {
        char word[32], address[128];
        if (sscanf(line, " %31s %127s", word, address) != 2 || strcmp(word, "nameserver") != 0) continue;
        unsigned long port = 53;
        char *colon = strchr(address, ':');
        if (colon != NULL) {
            if (strchr(colon + 1, ':') != NULL) continue; /* IPv6: not used, the query goes over IPv4 */
            char *end = NULL;
            port = strtoul(colon + 1, &end, 10);
            if (end == colon + 1 || *end != '\0' || port == 0 || port > 65535) continue;
            *colon = '\0';
        }
        memset(out, 0, sizeof(*out));
        out->sin_family = AF_INET;
        out->sin_port = htons((uint16_t)port);
        if (inet_pton(AF_INET, address, &out->sin_addr) != 1) continue;
        snprintf(text, cap, "%s:%lu", address, port);
        found = true;
    }
    fclose(f);
    return found;
}

const char *lm_net_resolve_a(const struct sockaddr_in *resolver, const char *host, uint64_t timeout_ms, uint32_t *addr) {
    static char why[160];
    uint8_t query[512];
    uint16_t id = 0;
    if (getrandom(&id, sizeof(id), 0) != sizeof(id)) return "getrandom failed";
    size_t qlen = lm_dns_query(query, sizeof(query), id, host);
    if (qlen == 0) return "the name cannot be put in a DNS query";
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return "socket failed";
    lm_net_timeouts(fd, timeout_ms);
    if (connect(fd, (const struct sockaddr *)resolver, sizeof(*resolver)) != 0 || send(fd, query, qlen, 0) != (ssize_t)qlen) {
        snprintf(why, sizeof(why), "send to the resolver: %s", strerror(errno));
        close(fd);
        return why;
    }
    static uint8_t reply[4096];
    ssize_t got = recv(fd, reply, sizeof(reply), 0);
    int saved = errno;
    close(fd);
    if (got < 0) {
        snprintf(why, sizeof(why), "no reply from the resolver: %s", strerror(saved));
        return why;
    }
    static lm_dns_reply r;
    const char *bad = lm_dns_parse(reply, (size_t)got, &r);
    if (bad != NULL) return bad;
    if (r.id != id) return "the reply's ID is not the query's";
    if (!r.qr) return "the reply is not a response";
    if (!r.has_question || !lm_dns_name_is(reply, (size_t)got, r.qname_at, host) || r.qtype != LM_DNS_TYPE_A) return "the reply's question is not the query's";
    if (r.tc) return "the reply was truncated (TC set)";
    if (r.rcode != 0) return "the reply's rcode is not NOERROR";
    if (!r.has_address) return "the reply has no A record for the name";
    *addr = r.address;
    return NULL;
}

void lm_net_peer(const char *host, uint16_t port, uint64_t timeout_ms, lm_net_addr *out) {
    if (lm_net_parse_ip(host, port, out)) return;
    const char *path = getenv("LM_PARAM_RESOLV_CONF");
    if (path == NULL) path = "/etc/resolv.conf";
    struct sockaddr_in resolver;
    char resolver_text[160];
    if (!lm_net_read_resolver(path, &resolver, resolver_text, sizeof(resolver_text))) lm_die("%s has no IPv4 nameserver line, or cannot be read", path);
    uint32_t a = 0;
    const char *why = lm_net_resolve_a(&resolver, host, timeout_ms, &a);
    if (why != NULL) lm_die("cannot resolve %s through %s: %s", host, resolver_text, why);
    memset(out, 0, sizeof(*out));
    struct sockaddr_in *v4 = (struct sockaddr_in *)&out->ss;
    v4->sin_family = AF_INET;
    v4->sin_port = htons(port);
    v4->sin_addr.s_addr = a;
    out->len = sizeof(*v4);
}

/* ---- sockets ---- */

void lm_net_timeouts(int fd, uint64_t timeout_ms) {
    struct timeval tv = { (time_t)(timeout_ms / 1000), (suseconds_t)((timeout_ms % 1000) * 1000) };
    if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0 || setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) {
        lm_die("socket timeouts: %s", strerror(errno));
    }
}

void lm_net_nodelay(int fd) {
    int one = 1;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) != 0) lm_die("TCP_NODELAY: %s", strerror(errno));
}

bool lm_net_nodelay_set(int fd) {
    int value = 0;
    socklen_t len = sizeof(value);
    return getsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &value, &len) == 0 && value != 0;
}

bool lm_net_send_all(int fd, const void *buf, size_t len) {
    const unsigned char *p = (const unsigned char *)buf;
    while (len > 0) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) {
            errno = 0;
            return false;
        }
        p += n;
        len -= (size_t)n;
    }
    return true;
}

bool lm_net_recv_exact(int fd, void *buf, size_t len) {
    unsigned char *p = (unsigned char *)buf;
    while (len > 0) {
        ssize_t n = recv(fd, p, len, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) {
            errno = 0;
            return false;
        }
        p += n;
        len -= (size_t)n;
    }
    return true;
}

#define HAS(field) (len >= offsetof(struct tcp_info, field) + sizeof(info.field))

void lm_net_tcp_info(lm_event *e, const char *key, int fd) {
    struct tcp_info info;
    memset(&info, 0, sizeof(info));
    socklen_t len = sizeof(info);
    if (getsockopt(fd, IPPROTO_TCP, TCP_INFO, &info, &len) != 0) return;
    lm_event_object(e, key);
    lm_event_u64(e, "rtt_us", info.tcpi_rtt);
    lm_event_u64(e, "rttvar_us", info.tcpi_rttvar);
    if (HAS(tcpi_min_rtt)) lm_event_u64(e, "min_rtt_us", info.tcpi_min_rtt);
    lm_event_u64(e, "pmtu", info.tcpi_pmtu);
    lm_event_u64(e, "snd_cwnd", info.tcpi_snd_cwnd);
    lm_event_u64(e, "snd_mss", info.tcpi_snd_mss);
    lm_event_u64(e, "rcv_mss", info.tcpi_rcv_mss);
    lm_event_u64(e, "retransmits", info.tcpi_retransmits);
    lm_event_u64(e, "total_retrans", info.tcpi_total_retrans);
    lm_event_u64(e, "lost", info.tcpi_lost);
    if (HAS(tcpi_bytes_received)) {
        lm_event_u64(e, "bytes_acked", info.tcpi_bytes_acked);
        lm_event_u64(e, "bytes_received", info.tcpi_bytes_received);
    }
    if (HAS(tcpi_segs_in)) {
        lm_event_u64(e, "segs_out", info.tcpi_segs_out);
        lm_event_u64(e, "segs_in", info.tcpi_segs_in);
    }
    if (HAS(tcpi_delivery_rate)) lm_event_u64(e, "delivery_rate", info.tcpi_delivery_rate);
    lm_event_close(e);
}

/* ---- serving ---- */

int lm_net_listen(const char *bind_text, uint16_t port, uint16_t *bound) {
    lm_net_addr a;
    int fd = -1;
    if (bind_text != NULL) {
        if (!lm_net_parse_ip(bind_text, port, &a)) lm_die("the bind address \"%s\" is not an IPv4 or IPv6 literal", bind_text);
        fd = socket(a.ss.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd < 0) lm_die("socket: %s", strerror(errno));
    } else {
        /* Every address: IPv6 and IPv4 together, or IPv4 alone on a box (or a
         * container) without IPv6. */
        memset(&a, 0, sizeof(a));
        fd = socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd >= 0) {
            int zero = 0;
            setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &zero, sizeof(zero));
            struct sockaddr_in6 *v6 = (struct sockaddr_in6 *)&a.ss;
            v6->sin6_family = AF_INET6;
            v6->sin6_addr = in6addr_any;
            v6->sin6_port = htons(port);
            a.len = sizeof(*v6);
        } else {
            fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
            if (fd < 0) lm_die("socket: %s", strerror(errno));
            struct sockaddr_in *v4 = (struct sockaddr_in *)&a.ss;
            v4->sin_family = AF_INET;
            v4->sin_addr.s_addr = htonl(INADDR_ANY);
            v4->sin_port = htons(port);
            a.len = sizeof(*v4);
        }
    }
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    if (bind(fd, (struct sockaddr *)&a.ss, a.len) != 0) lm_die("bind to port %u: %s", port, strerror(errno));
    if (listen(fd, 128) != 0) lm_die("listen: %s", strerror(errno));
    struct sockaddr_storage got;
    socklen_t got_len = sizeof(got);
    if (getsockname(fd, (struct sockaddr *)&got, &got_len) != 0) lm_die("getsockname: %s", strerror(errno));
    *bound = lm_net_addr_port((struct sockaddr *)&got);
    return fd;
}

typedef struct {
    int fd;
    lm_net_conn_fn fn;
} conn_job;

static void *conn_thread(void *arg) {
    conn_job job = *(conn_job *)arg;
    free(arg);
    job.fn(job.fd);
    close(job.fd);
    return NULL;
}

void lm_net_serve_loop(int listen_fd, lm_net_conn_fn fn, const volatile sig_atomic_t *stop) {
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    while (stop == NULL || !*stop) {
        struct pollfd p = { .fd = listen_fd, .events = POLLIN };
        int r = poll(&p, 1, 200);
        if (r < 0) {
            if (errno == EINTR) continue;
            lm_die("poll: %s", strerror(errno));
        }
        if (r == 0) continue;
        int fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EINTR || errno == ECONNABORTED || errno == EAGAIN) continue;
            fprintf(stderr, "accept: %s\n", strerror(errno));
            continue;
        }
        conn_job *job = malloc(sizeof(*job));
        if (job == NULL) {
            close(fd);
            continue;
        }
        job->fd = fd;
        job->fn = fn;
        pthread_t thread;
        if (pthread_create(&thread, &attr, conn_thread, job) != 0) {
            close(fd);
            free(job);
        }
    }
    pthread_attr_destroy(&attr);
}

typedef struct {
    int fd;
    lm_net_conn_fn fn;
} loop_args;

static void *loop_thread(void *arg) {
    loop_args *a = (loop_args *)arg;
    lm_net_serve_loop(a->fd, a->fn, NULL);
    return NULL;
}

uint16_t lm_net_loopback_server(lm_net_conn_fn fn) {
    static loop_args args;
    uint16_t port = 0;
    args.fd = lm_net_listen("127.0.0.1", 0, &port);
    args.fn = fn;
    pthread_t thread;
    if (pthread_create(&thread, NULL, loop_thread, &args) != 0) lm_die("cannot start the loopback server");
    pthread_detach(thread);
    return port;
}

static volatile sig_atomic_t g_stop;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

int lm_net_serve_main(int argc, char **argv, const char *name, lm_net_conn_fn fn) {
    if (argc < 2 || strcmp(argv[1], "--serve") != 0) return -1;
    if (argc < 3 || argc > 4) lm_usage("%s --serve <port> [<bind address>]", name);
    uint16_t port = 0;
    if (!lm_net_parse_port(argv[2], true, &port)) lm_usage("--serve takes a port from 0 to 65535, got \"%s\"", argv[2]);
    const char *bind_text = argc == 4 ? argv[3] : NULL;

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    uint16_t bound = 0;
    int fd = lm_net_listen(bind_text, port, &bound);
    char line[128];
    int n = snprintf(line, sizeof(line), "listening %s %u\n", bind_text != NULL ? bind_text : "*", bound);
    lm_net_write(line, (size_t)n);
    fprintf(stderr, "%s: serving on port %u until SIGTERM or SIGINT\n", name, bound);
    lm_net_serve_loop(fd, fn, &g_stop);
    close(fd);
    fprintf(stderr, "%s: stopped\n", name);
    return 0;
}
