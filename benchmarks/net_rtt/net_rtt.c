/* net_rtt: the round-trip time between this box and a peer, one round trip
 * per sample.
 *
 *   net_rtt --serve <port> [<bind address>]   the peer: a framed TCP echo server
 *   net_rtt [--quick]                          the benchmark
 *
 * Parameters:
 *   LM_PARAM_SCOPE        where the peer is (same_az, cross_az, loopback, ...):
 *                         part of the Series, checked for shape, otherwise unused
 *   LM_PARAM_PROTOCOL     tcp_echo (default): one TCP_NODELAY connection, kept
 *                         open; each sample sends one frame and reads its echo.
 *                         tcp_connect: a new connection per sample; each sample
 *                         is one connect(), SYN out to SYN-ACK back.
 *   LM_PARAM_SIZE_BYTES   payload bytes per echo frame, 1 to 65536 (default 64)
 *   LM_PARAM_TIMEOUT_MS   the socket timeout of every send, read and connect
 *                         (default 5000)
 *   LM_PARAM_GAP_MS       the pause between samples, outside them (default 5)
 *
 * Service inputs: LM_SERVICE_PEER_HOST (an IPv4 or IPv6 literal, or a host
 * name resolved through LM_PARAM_RESOLV_CONF or /etc/resolv.conf) and
 * LM_SERVICE_PEER_PORT. Under --quick with no peer, the binary serves itself
 * on 127.0.0.1, on a thread of its own, so it runs alone in a scratch container.
 *
 * A frame is [u32 length, little-endian][payload]; the server writes back the
 * whole frame as soon as it has read it. Each sample's payload is the Fixture
 * pattern (lm_fixture.h) at an offset of the sample's own, so an echo of an
 * earlier frame, or of other bytes, is caught: every echoed byte is compared
 * with what was sent, outside the sample, and FNV-1a'd into `verified`.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "net_rtt requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_event.h"
#include "lm_fixture.h"
#include "lm_hist.h"
#include "lm_net.h"

#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define MAX_SIZE_BYTES 65536U
#define FRAME_HEADER 4U
#define WARMUP_ECHO 5U       /* the first round trips of a connection: caches, the peer's thread waking */
#define WARMUP_CONNECT 2U
#define SERVER_IDLE_MS 600000U

/* ---- the peer ---- */

static void echo_connection(int fd) {
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    struct timeval tv = { SERVER_IDLE_MS / 1000, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    unsigned char *frame = malloc(FRAME_HEADER + MAX_SIZE_BYTES);
    if (frame == NULL) return;
    for (;;) {
        if (!lm_net_recv_exact(fd, frame, FRAME_HEADER)) break;
        uint32_t len = (uint32_t)frame[0] | (uint32_t)frame[1] << 8 | (uint32_t)frame[2] << 16 | (uint32_t)frame[3] << 24;
        if (len == 0 || len > MAX_SIZE_BYTES) break;
        if (!lm_net_recv_exact(fd, frame + FRAME_HEADER, len)) break;
        if (!lm_net_send_all(fd, frame, FRAME_HEADER + len)) break;
    }
    free(frame);
}

/* ---- the benchmark ---- */

typedef enum { PROTO_ECHO, PROTO_CONNECT } protocol;

static struct {
    protocol proto;
    const char *proto_name;
    size_t size;
    uint64_t timeout_ms;
    uint64_t gap_ms;
} P;

static lm_net_addr g_peer;
static unsigned char *g_send, *g_recv;
static size_t g_frame;

static void read_params(void) {
    const char *scope = lm_param("scope", "loopback");
    size_t n = strlen(scope);
    if (n == 0 || n > 32) lm_usage("parameter scope must be 1 to 32 characters, got \"%s\"", scope);
    for (const char *p = scope; *p; p++) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) lm_usage("parameter scope must be lower-case letters, digits, _ and -, got \"%s\"", scope);
    }
    P.proto_name = lm_param("protocol", "tcp_echo");
    if (strcmp(P.proto_name, "tcp_echo") == 0) P.proto = PROTO_ECHO;
    else if (strcmp(P.proto_name, "tcp_connect") == 0) P.proto = PROTO_CONNECT;
    else lm_usage("parameter protocol must be tcp_echo or tcp_connect, got \"%s\"", P.proto_name);
    uint64_t size = lm_param_u64("size_bytes", "64");
    if (size < 1 || size > MAX_SIZE_BYTES) lm_usage("parameter size_bytes must be between 1 and %u, got %llu", MAX_SIZE_BYTES, (unsigned long long)size);
    P.size = (size_t)size;
    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms < 1 || P.timeout_ms > 600000) lm_usage("parameter timeout_ms must be between 1 and 600000");
    P.gap_ms = lm_param_u64("gap_ms", "5");
    if (P.gap_ms > 60000) lm_usage("parameter gap_ms must be at most 60000");
}

static void read_peer(void) {
    const char *host = getenv("LM_SERVICE_PEER_HOST");
    if (host == NULL || host[0] == '\0') {
        if (!lm_quick()) lm_usage("LM_SERVICE_PEER_HOST is not set");
        uint16_t port = lm_net_loopback_server(echo_connection);
        lm_net_parse_ip("127.0.0.1", port, &g_peer);
        fprintf(stderr, "no LM_SERVICE_PEER_HOST: serving on 127.0.0.1:%u for --quick\n", port);
        return;
    }
    const char *port_text = getenv("LM_SERVICE_PEER_PORT");
    if (port_text == NULL) lm_usage("LM_SERVICE_PEER_PORT is not set");
    uint16_t port = 0;
    if (!lm_net_parse_port(port_text, false, &port)) lm_usage("LM_SERVICE_PEER_PORT must be a port from 1 to 65535, got \"%s\"", port_text);
    lm_net_peer(host, port, P.timeout_ms, &g_peer);
}

static int new_socket(void) {
    int fd = socket(g_peer.ss.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    lm_net_nodelay(fd);
    lm_net_timeouts(fd, P.timeout_ms);
    return fd;
}

static void connect_or_die(int fd) {
    if (connect(fd, (struct sockaddr *)&g_peer.ss, g_peer.len) != 0) {
        char text[64];
        lm_net_addr_text((struct sockaddr *)&g_peer.ss, text, sizeof(text));
        lm_die("connect to %s port %u: %s", text, lm_net_addr_port((struct sockaddr *)&g_peer.ss),
               errno == EINPROGRESS ? "not established within timeout_ms" : strerror(errno));
    }
}

/* The frame of sample `sample`: its length, then the Fixture pattern at an
 * offset that is the sample's own. */
static void fill_frame(unsigned sample) {
    uint32_t len = (uint32_t)P.size;
    for (int i = 0; i < 4; i++) g_send[i] = (unsigned char)(len >> (8 * i));
    uint64_t base = (uint64_t)(sample + 1) << 20;
    for (size_t o = 0; o < P.size; o += 8) {
        uint64_t word = lm_fixture_word(base + o);
        size_t n = P.size - o < 8 ? P.size - o : 8;
        for (size_t i = 0; i < n; i++) g_send[FRAME_HEADER + o + i] = (unsigned char)(word >> (8 * i));
    }
    memset(g_recv, 0, g_frame);
}

static void echo_or_die(int fd) {
    if (!lm_net_send_all(fd, g_send, g_frame)) lm_die("send: %s", errno == 0 ? "the peer closed the connection" : strerror(errno));
    if (!lm_net_recv_exact(fd, g_recv, g_frame)) {
        lm_die("read the echo: %s", errno == 0 ? "the peer closed the connection" : errno == EAGAIN ? "no echo within timeout_ms" : strerror(errno));
    }
}

static void pause_gap(void) {
    if (P.gap_ms == 0) return;
    struct timespec ts = { (time_t)(P.gap_ms / 1000), (long)((P.gap_ms % 1000) * 1000000L) };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    int served = lm_net_serve_main(argc, argv, "net_rtt", echo_connection);
    if (served >= 0) return served;

    lm_start(argc, argv);
    read_params();
    read_peer();
    unsigned counted = lm_net_counted_samples();
    unsigned warmup = P.proto == PROTO_ECHO ? WARMUP_ECHO : WARMUP_CONNECT;

    g_frame = FRAME_HEADER + P.size;
    g_send = lm_alloc(64, g_frame);
    g_recv = lm_alloc(64, g_frame);

    /* Before any sample: one connection and one echo, checked, so a peer that
     * is not a net_rtt server is found before the stream has samples. */
    int fd = new_socket();
    connect_or_die(fd);
    fill_frame(0xffffffffU);
    echo_or_die(fd);
    if (memcmp(g_send, g_recv, g_frame) != 0) lm_die("the peer's echo is not the frame sent: is it a net_rtt --serve?");

    char peer_text[64], local_text[64];
    lm_net_addr_text((struct sockaddr *)&g_peer.ss, peer_text, sizeof(peer_text));
    lm_net_local_text(fd, local_text, sizeof(local_text));
    lm_event obs;
    lm_observed_begin(&obs, lm_now_ns());
    lm_event_str(&obs, "protocol", P.proto_name);
    lm_event_u64(&obs, "size_bytes", P.proto == PROTO_ECHO ? P.size : 0);
    lm_event_str(&obs, "peer_address", peer_text);
    lm_event_u64(&obs, "peer_port", lm_net_addr_port((struct sockaddr *)&g_peer.ss));
    lm_event_str(&obs, "local_address", local_text);
    lm_event_bool(&obs, "nodelay", lm_net_nodelay_set(fd));
    lm_event_u64(&obs, "bytes_per_repetition", P.proto == PROTO_ECHO ? 2 * g_frame : 0);
    lm_event_u64(&obs, "warmup_samples", warmup);
    lm_event_emit(&obs);
    if (P.proto == PROTO_CONNECT) {
        close(fd);
        fd = -1;
    }

    static lm_hist hist;
    lm_hist_init(&hist);
    hist.interval = "counted_samples";
    uint64_t checksum = LM_FNV64_OFFSET;
    unsigned total = warmup + counted;
    for (unsigned sample = 0; sample < total; sample++) {
        bool is_warmup = sample < warmup;
        uint64_t t0, t1;
        if (P.proto == PROTO_ECHO) {
            fill_frame(sample);
            t0 = lm_now_ns();
            bool sent = lm_net_send_all(fd, g_send, g_frame);
            bool read = sent && lm_net_recv_exact(fd, g_recv, g_frame);
            t1 = lm_now_ns();
            if (!read) {
                lm_die("sample %u: %s: %s", sample, sent ? "read the echo" : "send",
                       errno == 0 ? "the peer closed the connection" : errno == EAGAIN ? "nothing within timeout_ms" : strerror(errno));
            }
            if (memcmp(g_send, g_recv, g_frame) != 0) lm_die("sample %u: the echo is not the frame sent", sample);
            checksum = lm_fnv1a64(checksum, g_recv, g_frame);
        } else {
            if (fd >= 0) close(fd);
            fd = new_socket();
            t0 = lm_now_ns();
            int r = connect(fd, (struct sockaddr *)&g_peer.ss, g_peer.len);
            t1 = lm_now_ns();
            if (r != 0) lm_die("sample %u: connect: %s", sample, errno == EINPROGRESS ? "not established within timeout_ms" : strerror(errno));
            struct sockaddr_storage seen;
            socklen_t seen_len = sizeof(seen);
            if (getpeername(fd, (struct sockaddr *)&seen, &seen_len) != 0) lm_die("sample %u: getpeername: %s", sample, strerror(errno));
            checksum = lm_fnv1a64(checksum, &seen, seen_len);
        }
        lm_net_sample(sample, is_warmup, 1, t0, t1);
        if (!is_warmup) lm_hist_add(&hist, t1 - t0);
        if (sample + 1 < total) pause_gap();
    }

    lm_event e;
    lm_event_begin(&e, "tcp_info", lm_now_ns());
    lm_event_str(&e, "connection", P.proto == PROTO_ECHO ? "the one connection" : "the last sample's connection");
    lm_net_tcp_info(&e, "tcp_info", fd);
    lm_event_emit(&e);
    lm_hist_emit_any("rtt", &hist);
    close(fd);
    lm_net_verified(checksum);
    lm_finish();
    return 0;
}
