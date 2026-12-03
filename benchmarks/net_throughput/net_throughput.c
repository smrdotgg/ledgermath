/* net_throughput: TCP bytes streamed from this box to a peer, over one or more
 * parallel connections, one fixed transfer per sample.
 *
 *   net_throughput --serve <port> [<bind address>]   the peer: a TCP sink
 *   net_throughput [--quick]                          the benchmark
 *
 * Parameters:
 *   LM_PARAM_SCOPE             where the peer is (same_az, cross_az, loopback,
 *                              ...): part of the Series, checked for shape
 *   LM_PARAM_STREAMS           parallel connections per sample, 1 to 32
 *   LM_PARAM_BYTES_PER_SAMPLE  bytes one sample sends, split across the streams
 *                              (at most 4194304 under --quick)
 *   LM_PARAM_MAX_TOTAL_BYTES   the most the whole Run may send, warmup included;
 *                              a plan over it is refused before any connection
 *   LM_PARAM_CHUNK_BYTES       bytes per send() call, 4096 to 1048576 (default 131072)
 *   LM_PARAM_TIMEOUT_MS        the socket timeout of every connect, send and
 *                              read (default 10000)
 *
 * Service inputs: LM_SERVICE_PEER_HOST and LM_SERVICE_PEER_PORT, as net_rtt
 * reads them. Under --quick with no peer, the binary serves itself on
 * 127.0.0.1, on a thread of its own.
 *
 * Each stream is a new connection, opened before the sample: inside it, the
 * stream writes [u64 magic][u64 bytes] and then its bytes, and reads the
 * sink's reply [u64 bytes received][u64 hash of them]. The sample ends when
 * the last stream has its reply. The bytes are the Fixture pattern
 * (lm_fixture.h) at an offset of the stream's own; the sink hashes what it
 * reads as it reads it (lm_net.h's stream hash, fast enough not to be the
 * bottleneck), and every reply is compared with the hash computed here before
 * the first sample. A mismatch ends the Run with exit 1.
 *
 * A stream whose share is 1 MiB or more records progress points as it sends
 * (lm_progress.h): after each send of a chunk, a point when its payload bytes
 * reach the next step. Each stream's points are written after the sample, in
 * a transfer_progress event, ns from the sample's sample_started.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "net_throughput requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_event.h"
#include "lm_fixture.h"
#include "lm_net.h"
#include "lm_progress.h"

#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define MAGIC 0x31305450544d4c00ULL /* "\0LMTPT01", little-endian */
#define MAX_STREAMS 32U
#define QUICK_MAX_BYTES_PER_SAMPLE 4194304ULL
#define MAX_STREAM_BYTES (1ULL << 40)
#define SINK_BUFFER (256U * 1024U)
#define SINK_IDLE_MS 60000U
#define WARMUP_SAMPLES 1U

static void put_u64(unsigned char *p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (unsigned char)(v >> (8 * i));
}

static uint64_t get_u64(const unsigned char *p) {
    uint64_t v = 0;
    for (int i = 7; i >= 0; i--) v = v << 8 | p[i];
    return v;
}

/* ---- the peer ---- */

static void sink_connection(int fd) {
    struct timeval tv = { SINK_IDLE_MS / 1000, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    unsigned char header[16];
    if (!lm_net_recv_exact(fd, header, sizeof(header))) return;
    if (get_u64(header) != MAGIC) return;
    uint64_t total = get_u64(header + 8);
    if (total > MAX_STREAM_BYTES) return;
    unsigned char *buf = malloc(SINK_BUFFER);
    if (buf == NULL) return;
    lm_net_shash h;
    lm_net_shash_init(&h);
    uint64_t left = total;
    while (left > 0) {
        size_t want = left < SINK_BUFFER ? (size_t)left : SINK_BUFFER;
        ssize_t n = recv(fd, buf, want, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            free(buf);
            return;
        }
        lm_net_shash_update(&h, buf, (size_t)n);
        left -= (uint64_t)n;
    }
    unsigned char reply[16];
    put_u64(reply, total);
    put_u64(reply + 8, lm_net_shash_final(&h));
    if (lm_net_send_all(fd, reply, sizeof(reply))) {
        /* Wait for the client to close first. */
        while (recv(fd, buf, SINK_BUFFER, 0) > 0) {
        }
    }
    free(buf);
}

/* ---- the benchmark ---- */

static struct {
    unsigned streams;
    uint64_t bytes_per_sample;
    uint64_t max_total;
    size_t chunk;
    uint64_t timeout_ms;
} P;

static lm_net_addr g_peer;

typedef struct {
    unsigned index;
    pthread_t thread;
    uint64_t bytes;            /* this stream's share of a sample */
    unsigned char *chunk;      /* the stream's bytes repeat this chunk */
    uint64_t expected;         /* the stream hash of `bytes` bytes of it */
    int fd;
    /* a sample's outcome */
    bool ok;
    const char *phase;
    int error;
    uint64_t got_bytes, got_hash;
    lm_progress progress;      /* the payload's progress points in the sample */
} stream;

static stream g_stream[MAX_STREAMS];
static pthread_barrier_t g_start, g_end;
static volatile bool g_quit;

static void read_params(void) {
    const char *scope = lm_param("scope", "loopback");
    size_t n = strlen(scope);
    if (n == 0 || n > 32) lm_usage("parameter scope must be 1 to 32 characters, got \"%s\"", scope);
    for (const char *p = scope; *p; p++) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) lm_usage("parameter scope must be lower-case letters, digits, _ and -, got \"%s\"", scope);
    }
    uint64_t streams = lm_param_u64("streams", "1");
    if (streams < 1 || streams > MAX_STREAMS) lm_usage("parameter streams must be between 1 and %u, got %llu", MAX_STREAMS, (unsigned long long)streams);
    P.streams = (unsigned)streams;
    P.bytes_per_sample = lm_param_u64("bytes_per_sample", "4194304");
    if (lm_quick() && P.bytes_per_sample > QUICK_MAX_BYTES_PER_SAMPLE) P.bytes_per_sample = QUICK_MAX_BYTES_PER_SAMPLE;
    if (P.bytes_per_sample < P.streams) lm_usage("parameter bytes_per_sample must be at least streams (%u)", P.streams);
    if (P.bytes_per_sample / P.streams + 1 > MAX_STREAM_BYTES) lm_usage("parameter bytes_per_sample gives a stream more than 2^40 bytes");
    P.max_total = lm_param_u64("max_total_bytes", "268435456");
    uint64_t chunk = lm_param_u64("chunk_bytes", "131072");
    if (chunk < 4096 || chunk > 1048576) lm_usage("parameter chunk_bytes must be between 4096 and 1048576, got %llu", (unsigned long long)chunk);
    P.chunk = (size_t)chunk;
    P.timeout_ms = lm_param_u64("timeout_ms", "10000");
    if (P.timeout_ms < 1 || P.timeout_ms > 600000) lm_usage("parameter timeout_ms must be between 1 and 600000");
}

static void read_peer(void) {
    const char *host = getenv("LM_SERVICE_PEER_HOST");
    if (host == NULL || host[0] == '\0') {
        if (!lm_quick()) lm_usage("LM_SERVICE_PEER_HOST is not set");
        uint16_t port = lm_net_loopback_server(sink_connection);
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

/* The stream hash of `bytes` bytes of `chunk` repeated: what the sink must
 * reply. Computed once, before any sample. */
static uint64_t expected_hash(const unsigned char *chunk, size_t chunk_len, uint64_t bytes) {
    lm_net_shash h;
    lm_net_shash_init(&h);
    while (bytes > 0) {
        size_t n = bytes < chunk_len ? (size_t)bytes : chunk_len;
        lm_net_shash_update(&h, chunk, n);
        bytes -= n;
    }
    return lm_net_shash_final(&h);
}

/* One stream's part of a sample, inside it: header, bytes, the reply. */
static void transfer(stream *s) {
    s->ok = false;
    s->error = 0;
    unsigned char header[16];
    put_u64(header, MAGIC);
    put_u64(header + 8, s->bytes);
    s->phase = "send";
    if (!lm_net_send_all(s->fd, header, sizeof(header))) {
        s->error = errno;
        return;
    }
    uint64_t left = s->bytes;
    while (left > 0) {
        size_t n = left < P.chunk ? (size_t)left : P.chunk;
        if (!lm_net_send_all(s->fd, s->chunk, n)) {
            s->error = errno;
            return;
        }
        left -= n;
        lm_progress_note(&s->progress, s->bytes - left);
    }
    s->phase = "reply";
    unsigned char reply[16];
    if (!lm_net_recv_exact(s->fd, reply, sizeof(reply))) {
        s->error = errno;
        return;
    }
    s->got_bytes = get_u64(reply);
    s->got_hash = get_u64(reply + 8);
    s->ok = true;
}

static void *worker(void *arg) {
    stream *s = (stream *)arg;
    for (;;) {
        pthread_barrier_wait(&g_start);
        if (g_quit) break;
        transfer(s);
        pthread_barrier_wait(&g_end);
    }
    return NULL;
}

static int connect_stream(unsigned sample, unsigned i) {
    int fd = socket(g_peer.ss.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    lm_net_timeouts(fd, P.timeout_ms);
    if (connect(fd, (struct sockaddr *)&g_peer.ss, g_peer.len) != 0) {
        lm_die("sample %u, stream %u: connect: %s", sample, i, errno == EINPROGRESS ? "not established within timeout_ms" : strerror(errno));
    }
    return fd;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    int served = lm_net_serve_main(argc, argv, "net_throughput", sink_connection);
    if (served >= 0) return served;

    lm_start(argc, argv);
    read_params();
    unsigned counted = lm_net_counted_samples();
    unsigned total = WARMUP_SAMPLES + counted;

    /* The cost cap, before anything touches the network: the whole plan must
     * fit under max_total_bytes, or nothing is sent. */
    uint64_t planned = 0;
    if (__builtin_mul_overflow((uint64_t)total, P.bytes_per_sample, &planned) || planned > P.max_total) {
        lm_usage("the Run would send %u samples x %llu bytes, over max_total_bytes %llu; nothing was sent", total,
                 (unsigned long long)P.bytes_per_sample, (unsigned long long)P.max_total);
    }
    read_peer();

    uint64_t share = P.bytes_per_sample / P.streams;
    uint64_t extra = P.bytes_per_sample % P.streams;
    for (unsigned i = 0; i < P.streams; i++) {
        stream *s = &g_stream[i];
        s->index = i;
        s->bytes = share + (i < extra ? 1 : 0);
        s->chunk = lm_alloc(64, P.chunk);
        uint64_t base = (uint64_t)(i + 1) << 40;
        for (size_t o = 0; o < P.chunk; o += 8) {
            uint64_t word = lm_fixture_word(base + o);
            /* chunk_bytes need not be a multiple of 8: the last word is cut to fit. */
            size_t n = P.chunk - o < 8 ? P.chunk - o : 8;
            for (size_t k = 0; k < n; k++) s->chunk[o + k] = (unsigned char)(word >> (8 * k));
        }
        s->expected = expected_hash(s->chunk, P.chunk, s->bytes);
        s->fd = -1;
        memset(&s->progress, 0, sizeof(s->progress)); /* touched before any sample */
    }
    if (pthread_barrier_init(&g_start, NULL, P.streams + 1) != 0 || pthread_barrier_init(&g_end, NULL, P.streams + 1) != 0) lm_die("pthread_barrier_init failed");
    for (unsigned i = 0; i < P.streams; i++) {
        if (pthread_create(&g_stream[i].thread, NULL, worker, &g_stream[i]) != 0) lm_die("pthread_create failed");
    }

    char peer_text[64];
    lm_net_addr_text((struct sockaddr *)&g_peer.ss, peer_text, sizeof(peer_text));
    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_event_u64(&e, "bytes_per_repetition", P.bytes_per_sample);
    lm_event_u64(&e, "streams", P.streams);
    lm_event_u64(&e, "max_total_bytes", P.max_total);
    lm_event_u64(&e, "planned_total_bytes", planned);
    lm_event_u64(&e, "chunk_bytes", P.chunk);
    lm_event_u64(&e, "warmup_samples", WARMUP_SAMPLES);
    lm_event_str(&e, "peer_address", peer_text);
    lm_event_u64(&e, "peer_port", lm_net_addr_port((struct sockaddr *)&g_peer.ss));
    lm_event_emit(&e);

    uint64_t sent_total = 0;
    uint64_t completed = 0;
    uint64_t checksum = LM_FNV64_OFFSET;
    char local_text[64] = "";
    for (unsigned sample = 0; sample < total; sample++) {
        /* A second guard, for any path the plan above did not foresee. */
        if (sent_total + P.bytes_per_sample > P.max_total) lm_die("sample %u would pass max_total_bytes; stopping", sample);
        for (unsigned i = 0; i < P.streams; i++) g_stream[i].fd = connect_stream(sample, i);
        if (local_text[0] == '\0') lm_net_local_text(g_stream[0].fd, local_text, sizeof(local_text));
        for (unsigned i = 0; i < P.streams; i++) lm_progress_init(&g_stream[i].progress, g_stream[i].bytes);

        uint64_t t0 = lm_now_ns();
        pthread_barrier_wait(&g_start);
        pthread_barrier_wait(&g_end);
        uint64_t t1 = lm_now_ns();

        sent_total += P.bytes_per_sample;
        for (unsigned i = 0; i < P.streams; i++) {
            stream *s = &g_stream[i];
            if (!s->ok) {
                lm_die("sample %u, stream %u: %s: %s", sample, i, s->phase,
                       s->error == 0 ? "the peer closed the connection" : s->error == EAGAIN ? "nothing within timeout_ms" : strerror(s->error));
            }
            if (s->got_bytes != s->bytes || s->got_hash != s->expected) {
                lm_die("sample %u, stream %u: the peer received %llu bytes hashing to %016llx, not the %llu bytes hashing to %016llx sent",
                       sample, i, (unsigned long long)s->got_bytes, (unsigned long long)s->got_hash, (unsigned long long)s->bytes,
                       (unsigned long long)s->expected);
            }
            checksum = lm_fnv1a64_u64(checksum, s->got_hash);
            checksum = lm_fnv1a64_u64(checksum, s->got_bytes);
            completed++;
        }
        lm_net_sample(sample, sample < WARMUP_SAMPLES, 1, t0, t1);

        lm_event_begin(&e, "tcp_info", lm_now_ns());
        lm_event_u64(&e, "sample", sample);
        lm_event_array(&e, "streams");
        for (unsigned i = 0; i < P.streams; i++) lm_net_tcp_info(&e, NULL, g_stream[i].fd);
        lm_event_close(&e);
        lm_event_emit(&e);
        for (unsigned i = 0; i < P.streams; i++) {
            if (!lm_progress_on(&g_stream[i].progress)) continue;
            lm_event_begin(&e, "transfer_progress", lm_now_ns());
            lm_event_u64(&e, "sample", sample);
            lm_event_u64(&e, "stream", i);
            lm_event_u64(&e, "bytes", g_stream[i].bytes);
            lm_progress_event(&e, NULL, &g_stream[i].progress, "sample_started", t0);
            lm_event_emit(&e);
        }
        for (unsigned i = 0; i < P.streams; i++) {
            close(g_stream[i].fd);
            g_stream[i].fd = -1;
        }
    }

    g_quit = true;
    pthread_barrier_wait(&g_start);
    for (unsigned i = 0; i < P.streams; i++) pthread_join(g_stream[i].thread, NULL);

    lm_observed_begin(&e, lm_now_ns());
    lm_event_str(&e, "local_address", local_text);
    lm_event_emit(&e);
    lm_event_begin(&e, "work", lm_now_ns());
    lm_event_u64(&e, "total_bytes_sent", sent_total);
    lm_event_u64(&e, "streams_completed", completed);
    lm_event_emit(&e);
    lm_net_verified(checksum);
    lm_finish();
    return 0;
}
