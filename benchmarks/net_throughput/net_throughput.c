/* net_throughput: TCP throughput from this box to a peer, over one or more
 * parallel connections, in either legacy fixed-byte mode or sustained timed
 * window mode, unidirectional (send) or full-duplex bidirectional (bidi),
 * plaintext or TLS 1.3 (statically linked AWS-LC).
 *
 *   net_throughput --serve <port> [<bind address>]   the peer
 *   net_throughput [--quick]                         the benchmark
 *
 * Parameters:
 *   LM_PARAM_SCOPE             where the peer is (same_az, cross_az, loopback,
 *                              ...): part of the Series, checked for shape
 *   LM_PARAM_STREAMS           parallel connections per sample, 1 to 64
 *   LM_PARAM_DURATION_MS       optional (default 0): 0 = legacy fixed-byte
 *                              mode; 100 to 400000 = sustained timed window
 *                              in milliseconds (capped at 200 under --quick)
 *   LM_PARAM_WARMUP_MS         optional (default 500 when duration_ms > 0):
 *                              brief slow-start ramp on the open streams
 *                              before the timed window, 0 to 10000 (capped at
 *                              50 under --quick)
 *   LM_PARAM_DIRECTION         optional (default "send"): "send" (client ->
 *                              peer) or "bidi" (full-duplex on every stream)
 *   LM_PARAM_TLS               optional (default "off"): "off" (plaintext TCP)
 *                              or "on" (TLS 1.3 via AWS-LC with an ephemeral
 *                              self-signed peer certificate)
 *   LM_PARAM_BYTES_PER_SAMPLE  required when duration_ms == 0: bytes one
 *                              sample sends per direction (capped at 4194304
 *                              under --quick)
 *   LM_PARAM_MAX_TOTAL_BYTES   hard cap on total bytes transferred by the Run,
 *                              warmup included
 *   LM_PARAM_CHUNK_BYTES       bytes per send/frame, 4096 to 1048576 (default
 *                              131072)
 *   LM_PARAM_TIMEOUT_MS        socket timeout of every connect, send, read and
 *                              TLS handshake (default 10000)
 *
 * Service inputs: LM_SERVICE_PEER_HOST and LM_SERVICE_PEER_PORT, as net_rtt
 * reads them. Under --quick with no peer, the binary serves itself on
 * 127.0.0.1, on a thread of its own.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "net_throughput requires Linux on x86_64 or aarch64"
#endif

#if !defined(LM_AWS_LC_VERSION)
#error "LM_AWS_LC_VERSION must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#include "lm.h"
#include "lm_event.h"
#include "lm_fixture.h"
#include "lm_net.h"
#include "lm_progress.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include <openssl/asn1.h>
#include <openssl/base.h>
#include <openssl/ec_key.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/obj_mac.h>
#include <openssl/sha.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

#define MAGIC_V1 0x31305450544d4c00ULL /* "\0LMTPT01", little-endian */
#define MAGIC_V2 0x32305450544d4c00ULL /* "\0LMTPT02", little-endian */
#define FLAG_TIMED 0x01U
#define FLAG_BIDI  0x02U

#define MAX_STREAMS 64U
#define MAX_BUCKETS 400U
#define MAX_DURATION_MS 400000ULL
#define MIN_DURATION_MS 100ULL
#define MAX_WARMUP_MS 10000ULL
#define DEFAULT_WARMUP_MS 500ULL
#define QUICK_MAX_BYTES_PER_SAMPLE 4194304ULL
#define QUICK_MAX_DURATION_MS 200ULL
#define QUICK_MAX_WARMUP_MS 50ULL
#define MAX_STREAM_BYTES (1ULL << 40)
#define MAX_CHUNK_BYTES 1048576U
#define MIN_CHUNK_BYTES 4096U
#define SINK_BUFFER (256U * 1024U)
#define SINK_IDLE_MS 60000U
#define LEGACY_WARMUP_SAMPLES 1U
#define PEER_CERT_CN "ledgermath-peer"

static const char kTls13Suites[] = "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256";

static void put_u32(unsigned char *p, uint32_t v) {
    for (int i = 0; i < 4; i++) p[i] = (unsigned char)(v >> (8 * i));
}

static uint32_t get_u32(const unsigned char *p) {
    uint32_t v = 0;
    for (int i = 3; i >= 0; i--) v = (v << 8) | p[i];
    return v;
}

static void put_u64(unsigned char *p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (unsigned char)(v >> (8 * i));
}

static uint64_t get_u64(const unsigned char *p) {
    uint64_t v = 0;
    for (int i = 7; i >= 0; i--) v = (v << 8) | p[i];
    return v;
}

static uint64_t tv_to_ns(struct timeval tv) {
    if (tv.tv_sec < 0) return 0;
    return (uint64_t)tv.tv_sec * 1000000000ULL + (uint64_t)tv.tv_usec * 1000ULL;
}

static void fill_fixture_chunk(unsigned char *buf, size_t len, uint64_t base) {
    for (size_t o = 0; o < len; o += 8) {
        uint64_t word = lm_fixture_word(base + o);
        /* chunk_bytes need not be a multiple of 8: the last word is cut to fit. */
        size_t n = len - o < 8 ? len - o : 8;
        for (size_t k = 0; k < n; k++) buf[o + k] = (unsigned char)(word >> (8 * k));
    }
}

/* The stream hash of `bytes` bytes of `chunk` repeated. */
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

static void hex_encode(const unsigned char *in, size_t len, char *out) {
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[2 * i] = hex[in[i] >> 4];
        out[2 * i + 1] = hex[in[i] & 0x0f];
    }
    out[2 * len] = '\0';
}

/* ---- transport I/O (plaintext TCP or TLS 1.3) ---- */

typedef struct {
    int fd;
    SSL *ssl;
} net_io;

enum {
    NB_WANT_READ = -1,
    NB_WANT_WRITE = -2,
    NB_ERR = -3,
};

static bool set_nonblock(int fd, bool enable) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return false;
    int next = enable ? (flags | O_NONBLOCK) : (flags & ~O_NONBLOCK);
    return fcntl(fd, F_SETFL, next) == 0;
}

static bool io_send_all(net_io *io, const void *buf, size_t len) {
    if (io->ssl == NULL) return lm_net_send_all(io->fd, buf, len);
    const unsigned char *p = (const unsigned char *)buf;
    while (len > 0) {
        int want = len > 0x40000000 ? 0x40000000 : (int)len;
        ERR_clear_error();
        errno = 0;
        int r = SSL_write(io->ssl, p, want);
        if (r > 0) {
            p += r;
            len -= (size_t)r;
            continue;
        }
        int e = SSL_get_error(io->ssl, r);
        if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) {
            errno = EAGAIN;
            return false;
        }
        if (e == SSL_ERROR_SYSCALL && errno == EINTR) continue;
        if (errno == 0) errno = EIO;
        return false;
    }
    return true;
}

static bool io_recv_exact(net_io *io, void *buf, size_t len) {
    if (io->ssl == NULL) return lm_net_recv_exact(io->fd, buf, len);
    unsigned char *p = (unsigned char *)buf;
    while (len > 0) {
        int want = len > 0x40000000 ? 0x40000000 : (int)len;
        ERR_clear_error();
        errno = 0;
        int r = SSL_read(io->ssl, p, want);
        if (r > 0) {
            p += r;
            len -= (size_t)r;
            continue;
        }
        int e = SSL_get_error(io->ssl, r);
        if (e == SSL_ERROR_ZERO_RETURN) {
            errno = 0;
            return false;
        }
        if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) {
            errno = EAGAIN;
            return false;
        }
        if (e == SSL_ERROR_SYSCALL && errno == EINTR) continue;
        if (e == SSL_ERROR_SYSCALL && errno == 0) {
            errno = 0;
            return false;
        }
        if (errno == 0) errno = EIO;
        return false;
    }
    return true;
}

static ssize_t io_recv_some(net_io *io, void *buf, size_t len) {
    if (io->ssl == NULL) {
        for (;;) {
            ssize_t n = recv(io->fd, buf, len, 0);
            if (n < 0 && errno == EINTR) continue;
            return n;
        }
    }
    int want = len > 0x40000000 ? 0x40000000 : (int)len;
    for (;;) {
        ERR_clear_error();
        errno = 0;
        int r = SSL_read(io->ssl, buf, want);
        if (r > 0) return r;
        int e = SSL_get_error(io->ssl, r);
        if (e == SSL_ERROR_ZERO_RETURN) {
            errno = 0;
            return 0;
        }
        if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) {
            errno = EAGAIN;
            return -1;
        }
        if (e == SSL_ERROR_SYSCALL && errno == EINTR) continue;
        if (e == SSL_ERROR_SYSCALL && errno == 0) {
            errno = 0;
            return 0;
        }
        if (errno == 0) errno = EIO;
        return -1;
    }
}

static ssize_t io_nb_write(net_io *io, const void *buf, size_t len) {
    if (io->ssl != NULL) {
        int want = len > 0x40000000 ? 0x40000000 : (int)len;
        ERR_clear_error();
        errno = 0;
        int r = SSL_write(io->ssl, buf, want);
        if (r > 0) return r;
        int e = SSL_get_error(io->ssl, r);
        if (e == SSL_ERROR_WANT_READ) return NB_WANT_READ;
        if (e == SSL_ERROR_WANT_WRITE) return NB_WANT_WRITE;
        if (e == SSL_ERROR_SYSCALL && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return NB_WANT_WRITE;
        if (errno == 0) errno = EIO;
        return NB_ERR;
    }
    for (;;) {
        ssize_t n = send(io->fd, buf, len, MSG_NOSIGNAL);
        if (n > 0) return n;
        if (n == 0) {
            errno = 0;
            return 0;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return NB_WANT_WRITE;
        return NB_ERR;
    }
}

static ssize_t io_nb_read(net_io *io, void *buf, size_t len) {
    if (io->ssl != NULL) {
        int want = len > 0x40000000 ? 0x40000000 : (int)len;
        ERR_clear_error();
        errno = 0;
        int r = SSL_read(io->ssl, buf, want);
        if (r > 0) return r;
        int e = SSL_get_error(io->ssl, r);
        if (e == SSL_ERROR_ZERO_RETURN) return 0;
        if (e == SSL_ERROR_WANT_READ) return NB_WANT_READ;
        if (e == SSL_ERROR_WANT_WRITE) return NB_WANT_WRITE;
        if (e == SSL_ERROR_SYSCALL && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return NB_WANT_READ;
        if (e == SSL_ERROR_SYSCALL && errno == 0) return 0;
        if (errno == 0) errno = EIO;
        return NB_ERR;
    }
    for (;;) {
        ssize_t n = recv(io->fd, buf, len, 0);
        if (n >= 0) return n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return NB_WANT_READ;
        return NB_ERR;
    }
}

/* ---- buffered reader for framed protocols (never loses bytes after EOF frame) ---- */

typedef struct {
    unsigned char *buf;
    size_t cap;
    size_t head;
    size_t tail;
} rx_buffer;

static bool rx_read_exact_blocking(net_io *io, rx_buffer *rb, void *dst, size_t len) {
    unsigned char *p = (unsigned char *)dst;
    size_t avail = rb->tail - rb->head;
    if (avail > 0) {
        size_t take = avail < len ? avail : len;
        memcpy(p, rb->buf + rb->head, take);
        rb->head += take;
        p += take;
        len -= take;
    }
    if (len == 0) return true;
    return io_recv_exact(io, p, len);
}

/* ---- TLS 1.3 context setup (ephemeral self-signed ECDSA P-256 on peer) ---- */

static pthread_once_t g_server_tls_once = PTHREAD_ONCE_INIT;
static SSL_CTX *g_server_ctx;

static void init_server_tls(void) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    if (ctx == NULL) return;
    if (!SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_max_proto_version(ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_ciphersuites(ctx, kTls13Suites)) {
        SSL_CTX_free(ctx);
        return;
    }
    SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET);
    SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_mode(ctx, SSL_MODE_ENABLE_PARTIAL_WRITE | SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);

    EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    EVP_PKEY *pkey = EVP_PKEY_new();
    X509 *cert = X509_new();
    bool ok = false;
    if (ec != NULL && pkey != NULL && cert != NULL && EC_KEY_generate_key(ec) == 1 && EVP_PKEY_assign_EC_KEY(pkey, ec) == 1) {
        ec = NULL; /* owned by pkey */
        X509_NAME *name = X509_get_subject_name(cert);
        if (X509_set_version(cert, 2) == 1 &&
            ASN1_INTEGER_set(X509_get_serialNumber(cert), 1) == 1 &&
            X509_gmtime_adj(X509_get_notBefore(cert), -3600) != NULL &&
            X509_gmtime_adj(X509_get_notAfter(cert), 86400L * 7) != NULL &&
            X509_set_pubkey(cert, pkey) == 1 &&
            name != NULL &&
            X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC, (const unsigned char *)PEER_CERT_CN, -1, -1, 0) == 1 &&
            X509_set_issuer_name(cert, name) == 1 &&
            X509_sign(cert, pkey, EVP_sha256()) > 0 &&
            SSL_CTX_use_certificate(ctx, cert) == 1 &&
            SSL_CTX_use_PrivateKey(ctx, pkey) == 1 &&
            SSL_CTX_check_private_key(ctx) == 1) {
            ok = true;
        }
    }
    if (ec != NULL) EC_KEY_free(ec);
    if (pkey != NULL) EVP_PKEY_free(pkey);
    if (cert != NULL) X509_free(cert);
    ERR_clear_error();
    if (!ok) {
        SSL_CTX_free(ctx);
        return;
    }
    g_server_ctx = ctx;
}

static SSL_CTX *make_client_tls_ctx(void) {
    if (strcmp(AWSLC_VERSION_NUMBER_STRING, LM_AWS_LC_VERSION) != 0) {
        lm_die("compiled against AWS-LC %s, but aws-lc.lock pins %s", AWSLC_VERSION_NUMBER_STRING, LM_AWS_LC_VERSION);
    }
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (ctx == NULL) lm_die("SSL_CTX_new failed");
    if (!SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_max_proto_version(ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_ciphersuites(ctx, kTls13Suites)) {
        lm_die("TLS 1.3 client configuration failed");
    }
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
    SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_mode(ctx, SSL_MODE_ENABLE_PARTIAL_WRITE | SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    return ctx;
}

static void ssl_close_clean(SSL *ssl, int fd) {
    /* Ensure blocking mode with a short timeout so close_notify completes
     * cleanly without stalling if the peer already vanished. */
    set_nonblock(fd, false);
    struct timeval tv = { 1, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    int sent_close = 0;
    for (int tries = 0; tries < 4; tries++) {
        ERR_clear_error();
        errno = 0;
        int r = SSL_shutdown(ssl);
        if (r == 1) break;
        if (r == 0) {
            if (sent_close) break;
            sent_close = 1;
            continue;
        }
        int e = SSL_get_error(ssl, r);
        if (e == SSL_ERROR_SYSCALL && errno == EINTR) continue;
        break;
    }
    SSL_free(ssl);
    ERR_clear_error();
}

/* ---- full-duplex bidirectional streaming engines (shared by client & peer) ---- */

typedef size_t (*budget_fn)(uint64_t want_bytes);

typedef struct {
    bool is_client;
    uint64_t timeout_ms;
    size_t chunk_bytes;
    unsigned char *tx_frame;       /* [u32 frame_len][payload] */
    const volatile atomic_bool *stop_flag; /* client only */
    budget_fn try_budget;          /* client only, optional */
    bool has_tx_cap;               /* peer only: enforce exact tx_cap */
    uint64_t tx_cap;               /* peer only: max payload bytes to send */
    atomic_uint_fast64_t *tx_counter; /* client live counter (payload bytes) */
    atomic_uint_fast64_t *rx_counter; /* client live counter (payload bytes) */
    /* outputs */
    uint64_t tx_bytes;
    uint64_t rx_bytes;
    uint64_t rx_hash;
} bidi_timed_ctx;

/* Full-duplex framed streaming over a single socket/SSL* on one thread using
 * non-blocking I/O + poll(). Client stops sending when *stop_flag is set (or
 * try_budget returns 0) by queuing [u32 0], and keeps draining peer frames
 * until peer's [u32 0]. Peer stops sending once it receives client's [u32 0]
 * or reaches tx_cap, finishes any in-flight frame, and sends [u32 0]. Any
 * trailing bytes after the EOF frame remain in `rb` for the caller to read
 * the 32-byte receipt. */
static bool run_bidi_timed(net_io *io, rx_buffer *rb, bidi_timed_ctx *c) {
    if (!set_nonblock(io->fd, true)) return false;

    lm_net_shash rx_h;
    lm_net_shash_init(&rx_h);

    unsigned char eof_frame[4] = { 0, 0, 0, 0 };
    const unsigned char *tx_ptr = NULL;
    size_t tx_pos = 0, tx_len = 0;
    bool tx_is_eof = false;
    bool tx_eof_queued = false;
    bool tx_done = false;
    uint64_t tx_queued = 0;

    unsigned char hdr_buf[4];
    size_t hdr_pos = 0;
    uint32_t rx_rem = 0;
    bool rx_in_body = false;
    bool rx_done = false;

    uint64_t tx_payload = 0;
    uint64_t rx_payload = 0;
    uint64_t timeout_ns = c->timeout_ms * 1000000ULL;
    uint64_t last_progress = lm_now_ns();
    short tx_want = 0, rx_want = 0;
    bool have_poll = false;
    short ready_events = 0;
    bool ok = false;
    int saved_err = 0;

    while (!tx_done || !rx_done) {
        bool progressed = false;
        bool try_tx = !tx_done && (!have_poll || tx_want == 0 || (ready_events & (tx_want | POLLERR | POLLHUP)) != 0);
        bool try_rx = !rx_done && (!have_poll || rx_want == 0 || (ready_events & (rx_want | POLLERR | POLLHUP)) != 0 ||
                                   rb->head < rb->tail || (io->ssl != NULL && SSL_pending(io->ssl) > 0));

        /* Write burst (up to 4 writes so rx is never starved). */
        for (int burst = 0; try_tx && !tx_done && burst < 4; burst++) {
            if (tx_pos == tx_len) {
                bool should_stop = false;
                size_t flen = c->chunk_bytes;
                if (c->is_client) {
                    should_stop = atomic_load_explicit(c->stop_flag, memory_order_acquire);
                    if (!should_stop && c->try_budget != NULL) {
                        flen = c->try_budget((uint64_t)c->chunk_bytes);
                        if (flen == 0) should_stop = true;
                    }
                } else {
                    should_stop = rx_done;
                    if (!should_stop && c->has_tx_cap) {
                        if (tx_queued >= c->tx_cap) {
                            should_stop = true;
                        } else {
                            uint64_t rem = c->tx_cap - tx_queued;
                            flen = rem < c->chunk_bytes ? (size_t)rem : c->chunk_bytes;
                        }
                    }
                }
                if (should_stop) {
                    if (!tx_eof_queued) {
                        tx_ptr = eof_frame;
                        tx_pos = 0;
                        tx_len = 4;
                        tx_is_eof = true;
                        tx_eof_queued = true;
                    }
                } else {
                    put_u32(c->tx_frame, (uint32_t)flen);
                    tx_ptr = c->tx_frame;
                    tx_pos = 0;
                    tx_len = 4 + flen;
                    tx_is_eof = false;
                    tx_queued += (uint64_t)flen;
                }
            }
            ssize_t n = io_nb_write(io, tx_ptr + tx_pos, tx_len - tx_pos);
            if (n > 0) {
                tx_want = 0;
                if (io->ssl != NULL && rx_want == POLLOUT) rx_want = 0;
                size_t prev = tx_pos;
                tx_pos += (size_t)n;
                if (!tx_is_eof && tx_pos > 4) {
                    size_t pstart = prev > 4 ? prev : 4;
                    tx_payload += (uint64_t)(tx_pos - pstart);
                    if (c->tx_counter != NULL) atomic_store_explicit(c->tx_counter, tx_payload, memory_order_relaxed);
                }
                progressed = true;
                if (tx_pos == tx_len && tx_is_eof) {
                    tx_done = true;
                    break;
                }
            } else if (n == NB_WANT_WRITE) {
                tx_want = POLLOUT;
                break;
            } else if (n == NB_WANT_READ) {
                tx_want = POLLIN;
                break;
            } else {
                saved_err = (n == 0) ? 0 : errno;
                goto done;
            }
        }

        /* Read burst (up to 4 reads so tx is never starved). */
        for (int burst = 0; try_rx && !rx_done && burst < 4; burst++) {
            if (rb->head == rb->tail) {
                ssize_t n = io_nb_read(io, rb->buf, rb->cap);
                if (n > 0) {
                    rx_want = 0;
                    if (io->ssl != NULL && tx_want == POLLIN) tx_want = 0;
                    rb->head = 0;
                    rb->tail = (size_t)n;
                    progressed = true;
                } else if (n == NB_WANT_READ) {
                    rx_want = POLLIN;
                    break;
                } else if (n == NB_WANT_WRITE) {
                    rx_want = POLLOUT;
                    break;
                } else {
                    saved_err = (n == 0) ? 0 : errno;
                    goto done;
                }
            }
            while (rb->head < rb->tail && !rx_done) {
                if (!rx_in_body) {
                    size_t need = 4 - hdr_pos;
                    size_t avail = rb->tail - rb->head;
                    size_t take = avail < need ? avail : need;
                    memcpy(hdr_buf + hdr_pos, rb->buf + rb->head, take);
                    rb->head += take;
                    hdr_pos += take;
                    if (hdr_pos == 4) {
                        uint32_t flen = get_u32(hdr_buf);
                        hdr_pos = 0;
                        if (flen == 0) {
                            rx_done = true;
                            break;
                        }
                        if (flen > MAX_CHUNK_BYTES) {
                            saved_err = EPROTO;
                            goto done;
                        }
                        rx_rem = flen;
                        rx_in_body = true;
                    }
                } else {
                    size_t avail = rb->tail - rb->head;
                    size_t take = avail < rx_rem ? avail : (size_t)rx_rem;
                    lm_net_shash_update(&rx_h, rb->buf + rb->head, take);
                    rb->head += take;
                    rx_rem -= (uint32_t)take;
                    rx_payload += (uint64_t)take;
                    if (c->rx_counter != NULL) atomic_store_explicit(c->rx_counter, rx_payload, memory_order_relaxed);
                    if (rx_rem == 0) rx_in_body = false;
                }
            }
        }

        if (tx_done && rx_done) {
            ok = true;
            break;
        }
        if (progressed) {
            last_progress = lm_now_ns();
            have_poll = false;
            ready_events = 0;
            continue;
        }
        if (io->ssl != NULL && !rx_done && SSL_pending(io->ssl) > 0) {
            have_poll = false;
            ready_events = 0;
            continue;
        }
        if (lm_now_ns() - last_progress > timeout_ns) {
            saved_err = EAGAIN;
            goto done;
        }
        short want_events = 0;
        if (!tx_done) want_events |= (short)(tx_want != 0 ? tx_want : POLLOUT);
        if (!rx_done) want_events |= (short)(rx_want != 0 ? rx_want : POLLIN);
        struct pollfd pfd = { .fd = io->fd, .events = want_events, .revents = 0 };
        int pr = poll(&pfd, 1, 20);
        if (pr < 0) {
            if (errno == EINTR) {
                have_poll = true;
                ready_events = 0;
                continue;
            }
            saved_err = errno;
            goto done;
        }
        if (pr > 0 && (pfd.revents & POLLNVAL) != 0) {
            saved_err = EBADF;
            goto done;
        }
        have_poll = true;
        ready_events = pfd.revents;
    }

done:
    set_nonblock(io->fd, false);
    c->tx_bytes = tx_payload;
    c->rx_bytes = rx_payload;
    c->rx_hash = lm_net_shash_final(&rx_h);
    if (!ok) errno = saved_err;
    return ok;
}

/* Full-duplex fixed-byte transfer over a single socket/SSL* on one thread. */
static bool run_bidi_fixed(net_io *io, const unsigned char *tx_chunk, size_t chunk_len, uint64_t total_bytes,
                           uint64_t timeout_ms, unsigned char *rx_buf, size_t rx_cap, uint64_t *rx_hash_out) {
    if (!set_nonblock(io->fd, true)) return false;

    lm_net_shash rx_h;
    lm_net_shash_init(&rx_h);

    uint64_t tx_left = total_bytes;
    uint64_t rx_left = total_bytes;
    size_t tx_off = 0, tx_cur_len = 0;
    uint64_t timeout_ns = timeout_ms * 1000000ULL;
    uint64_t last_progress = lm_now_ns();
    short tx_want = 0, rx_want = 0;
    bool have_poll = false;
    short ready_events = 0;
    bool ok = false;
    int saved_err = 0;

    while (tx_left > 0 || rx_left > 0) {
        bool progressed = false;
        bool try_tx = tx_left > 0 && (!have_poll || tx_want == 0 || (ready_events & (tx_want | POLLERR | POLLHUP)) != 0);
        bool try_rx = rx_left > 0 && (!have_poll || rx_want == 0 || (ready_events & (rx_want | POLLERR | POLLHUP)) != 0 ||
                                      (io->ssl != NULL && SSL_pending(io->ssl) > 0));

        for (int burst = 0; try_tx && tx_left > 0 && burst < 4; burst++) {
            if (tx_off == tx_cur_len) {
                tx_off = 0;
                tx_cur_len = tx_left < chunk_len ? (size_t)tx_left : chunk_len;
            }
            ssize_t n = io_nb_write(io, tx_chunk + tx_off, tx_cur_len - tx_off);
            if (n > 0) {
                tx_want = 0;
                if (io->ssl != NULL && rx_want == POLLOUT) rx_want = 0;
                tx_off += (size_t)n;
                tx_left -= (uint64_t)n;
                progressed = true;
            } else if (n == NB_WANT_WRITE) {
                tx_want = POLLOUT;
                break;
            } else if (n == NB_WANT_READ) {
                tx_want = POLLIN;
                break;
            } else {
                saved_err = (n == 0) ? 0 : errno;
                goto done;
            }
        }

        for (int burst = 0; try_rx && rx_left > 0 && burst < 4; burst++) {
            size_t want = rx_left < rx_cap ? (size_t)rx_left : rx_cap;
            ssize_t n = io_nb_read(io, rx_buf, want);
            if (n > 0) {
                rx_want = 0;
                if (io->ssl != NULL && tx_want == POLLIN) tx_want = 0;
                lm_net_shash_update(&rx_h, rx_buf, (size_t)n);
                rx_left -= (uint64_t)n;
                progressed = true;
            } else if (n == NB_WANT_READ) {
                rx_want = POLLIN;
                break;
            } else if (n == NB_WANT_WRITE) {
                rx_want = POLLOUT;
                break;
            } else {
                saved_err = (n == 0) ? 0 : errno;
                goto done;
            }
        }

        if (tx_left == 0 && rx_left == 0) {
            ok = true;
            break;
        }
        if (progressed) {
            last_progress = lm_now_ns();
            have_poll = false;
            ready_events = 0;
            continue;
        }
        if (io->ssl != NULL && rx_left > 0 && SSL_pending(io->ssl) > 0) {
            have_poll = false;
            ready_events = 0;
            continue;
        }
        if (lm_now_ns() - last_progress > timeout_ns) {
            saved_err = EAGAIN;
            goto done;
        }
        short want_events = 0;
        if (tx_left > 0) want_events |= (short)(tx_want != 0 ? tx_want : POLLOUT);
        if (rx_left > 0) want_events |= (short)(rx_want != 0 ? rx_want : POLLIN);
        struct pollfd pfd = { .fd = io->fd, .events = want_events, .revents = 0 };
        int pr = poll(&pfd, 1, 20);
        if (pr < 0) {
            if (errno == EINTR) {
                have_poll = true;
                ready_events = 0;
                continue;
            }
            saved_err = errno;
            goto done;
        }
        if (pr > 0 && (pfd.revents & POLLNVAL) != 0) {
            saved_err = EBADF;
            goto done;
        }
        have_poll = true;
        ready_events = pfd.revents;
    }

done:
    set_nonblock(io->fd, false);
    *rx_hash_out = lm_net_shash_final(&rx_h);
    if (!ok) errno = saved_err;
    return ok;
}

/* ---- the peer ---- */

static void sink_v1(net_io *io, uint64_t total) {
    if (total > MAX_STREAM_BYTES) return;
    unsigned char *buf = malloc(SINK_BUFFER);
    if (buf == NULL) return;
    lm_net_shash h;
    lm_net_shash_init(&h);
    uint64_t left = total;
    while (left > 0) {
        size_t want = left < SINK_BUFFER ? (size_t)left : SINK_BUFFER;
        ssize_t n = io_recv_some(io, buf, want);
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
    if (io_send_all(io, reply, sizeof(reply))) {
        /* Wait for the client to close first. */
        while (io_recv_some(io, buf, SINK_BUFFER) > 0) {
        }
    }
    free(buf);
}

static void sink_v2_timed_send(net_io *io) {
    unsigned char *buf = malloc(SINK_BUFFER);
    if (buf == NULL) return;
    lm_net_shash h;
    lm_net_shash_init(&h);
    uint64_t rx_bytes = 0;

    unsigned char hdr[4];
    size_t hdr_pos = 0;
    uint32_t rem = 0;
    bool in_body = false;
    bool eof = false;

    while (!eof) {
        ssize_t n = io_recv_some(io, buf, SINK_BUFFER);
        if (n <= 0) {
            free(buf);
            return;
        }
        size_t head = 0, tail = (size_t)n;
        while (head < tail && !eof) {
            if (!in_body) {
                size_t need = 4 - hdr_pos;
                size_t take = (tail - head) < need ? (tail - head) : need;
                memcpy(hdr + hdr_pos, buf + head, take);
                head += take;
                hdr_pos += take;
                if (hdr_pos == 4) {
                    uint32_t flen = get_u32(hdr);
                    hdr_pos = 0;
                    if (flen == 0) {
                        eof = true;
                        break;
                    }
                    if (flen > MAX_CHUNK_BYTES) {
                        free(buf);
                        return;
                    }
                    rem = flen;
                    in_body = true;
                }
            } else {
                size_t take = (tail - head) < rem ? (tail - head) : (size_t)rem;
                lm_net_shash_update(&h, buf + head, take);
                head += take;
                rem -= (uint32_t)take;
                rx_bytes += (uint64_t)take;
                if (rem == 0) in_body = false;
            }
        }
    }
    unsigned char reply[32];
    put_u64(reply, rx_bytes);
    put_u64(reply + 8, lm_net_shash_final(&h));
    put_u64(reply + 16, 0);
    put_u64(reply + 24, 0);
    if (io_send_all(io, reply, sizeof(reply))) {
        while (io_recv_some(io, buf, SINK_BUFFER) > 0) {
        }
    }
    free(buf);
}

static void sink_v2_timed_bidi(net_io *io, uint32_t stream_idx, size_t chunk_bytes, uint64_t peer_tx_cap) {
    unsigned char *tx_frame = malloc(4 + chunk_bytes);
    unsigned char *rx_raw = malloc(SINK_BUFFER);
    if (tx_frame == NULL || rx_raw == NULL) {
        free(tx_frame);
        free(rx_raw);
        return;
    }
    put_u32(tx_frame, (uint32_t)chunk_bytes);
    uint64_t base = (((uint64_t)(stream_idx + 1)) << 40) | (1ULL << 62);
    fill_fixture_chunk(tx_frame + 4, chunk_bytes, base);

    rx_buffer rb = { .buf = rx_raw, .cap = SINK_BUFFER, .head = 0, .tail = 0 };
    bidi_timed_ctx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.is_client = false;
    ctx.timeout_ms = SINK_IDLE_MS;
    ctx.chunk_bytes = chunk_bytes;
    ctx.tx_frame = tx_frame;
    ctx.has_tx_cap = true;
    ctx.tx_cap = peer_tx_cap;

    if (run_bidi_timed(io, &rb, &ctx)) {
        uint64_t tx_hash = expected_hash(tx_frame + 4, chunk_bytes, ctx.tx_bytes);
        unsigned char reply[32];
        put_u64(reply, ctx.rx_bytes);
        put_u64(reply + 8, ctx.rx_hash);
        put_u64(reply + 16, ctx.tx_bytes);
        put_u64(reply + 24, tx_hash);
        if (io_send_all(io, reply, sizeof(reply))) {
            while (io_recv_some(io, rx_raw, SINK_BUFFER) > 0) {
            }
        }
    }
    free(tx_frame);
    free(rx_raw);
}

static void sink_v2_fixed_bidi(net_io *io, uint32_t stream_idx, uint64_t total_bytes) {
    if (total_bytes > MAX_STREAM_BYTES) return;
    size_t chunk_bytes = 131072;
    unsigned char *tx_chunk = malloc(chunk_bytes);
    unsigned char *rx_raw = malloc(SINK_BUFFER);
    if (tx_chunk == NULL || rx_raw == NULL) {
        free(tx_chunk);
        free(rx_raw);
        return;
    }
    uint64_t base = (((uint64_t)(stream_idx + 1)) << 40) | (1ULL << 62);
    fill_fixture_chunk(tx_chunk, chunk_bytes, base);
    uint64_t rx_hash = 0;
    if (run_bidi_fixed(io, tx_chunk, chunk_bytes, total_bytes, SINK_IDLE_MS, rx_raw, SINK_BUFFER, &rx_hash)) {
        uint64_t tx_hash = expected_hash(tx_chunk, chunk_bytes, total_bytes);
        unsigned char reply[32];
        put_u64(reply, total_bytes);
        put_u64(reply + 8, rx_hash);
        put_u64(reply + 16, total_bytes);
        put_u64(reply + 24, tx_hash);
        if (io_send_all(io, reply, sizeof(reply))) {
            while (io_recv_some(io, rx_raw, SINK_BUFFER) > 0) {
            }
        }
    }
    free(tx_chunk);
    free(rx_raw);
}

static void sink_connection(int fd) {
    struct timeval tv = { SINK_IDLE_MS / 1000, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    /* Peek 1 byte to multiplex plaintext (0x00) and TLS 1.3 (0x16) on one port. */
    unsigned char first = 0;
    ssize_t peeked;
    do {
        peeked = recv(fd, &first, 1, MSG_PEEK);
    } while (peeked < 0 && errno == EINTR);
    if (peeked != 1) return;

    net_io io = { .fd = fd, .ssl = NULL };
    if (first == 0x16) {
        pthread_once(&g_server_tls_once, init_server_tls);
        if (g_server_ctx == NULL) return;
        io.ssl = SSL_new(g_server_ctx);
        if (io.ssl == NULL) return;
        if (SSL_set_fd(io.ssl, fd) != 1 || SSL_accept(io.ssl) != 1) {
            SSL_free(io.ssl);
            ERR_clear_error();
            return;
        }
    }

    unsigned char header[16];
    if (!io_recv_exact(&io, header, sizeof(header))) goto cleanup;
    uint64_t magic = get_u64(header);
    if (magic == MAGIC_V1) {
        sink_v1(&io, get_u64(header + 8));
    } else if (magic == MAGIC_V2) {
        unsigned char ext[8];
        if (!io_recv_exact(&io, ext, sizeof(ext))) goto cleanup;
        uint8_t flags = header[8];
        uint32_t stream_idx = get_u32(header + 12);
        uint64_t arg = get_u64(ext);
        bool timed = (flags & FLAG_TIMED) != 0;
        bool bidi = (flags & FLAG_BIDI) != 0;
        if (timed) {
            if (arg < MIN_CHUNK_BYTES || arg > MAX_CHUNK_BYTES) goto cleanup;
            if (bidi) {
                unsigned char cap_buf[8];
                if (!io_recv_exact(&io, cap_buf, sizeof(cap_buf))) goto cleanup;
                uint64_t peer_tx_cap = get_u64(cap_buf);
                if (peer_tx_cap > MAX_STREAM_BYTES) goto cleanup;
                sink_v2_timed_bidi(&io, stream_idx, (size_t)arg, peer_tx_cap);
            } else {
                sink_v2_timed_send(&io);
            }
        } else {
            if (bidi) sink_v2_fixed_bidi(&io, stream_idx, arg);
            else sink_v1(&io, arg);
        }
    }

cleanup:
    if (io.ssl != NULL) ssl_close_clean(io.ssl, fd);
}

/* ---- the benchmark ---- */

static struct {
    unsigned streams;
    uint64_t duration_ms;
    uint64_t warmup_ms;
    bool bidi;
    bool tls;
    uint64_t bytes_per_sample;
    uint64_t max_total;
    size_t chunk;
    uint64_t timeout_ms;
} P;

static lm_net_addr g_peer;
static SSL_CTX *g_client_ctx;

typedef struct {
    unsigned index;
    pthread_t thread;
    uint64_t bytes;            /* fixed-byte mode: this stream's share per direction */
    uint64_t peer_tx_cap;      /* timed bidi mode: exact max payload bytes peer may send */
    unsigned char *chunk;      /* fixed-byte mode: payload buffer */
    unsigned char *tx_frame;   /* timed mode: [u32 chunk_bytes][payload] */
    unsigned char *rx_buf;     /* bidi mode: receive scratch buffer */
    uint64_t expected;         /* fixed-byte mode: expected send hash */
    int fd;
    SSL *ssl;
    char tls_version[32];
    char tls_cipher[64];
    char peer_cert_sha256[65];
    /* per-stream live byte counters (cache-line aligned, single writer) */
    _Alignas(64) atomic_uint_fast64_t live_tx_bytes;
    _Alignas(64) atomic_uint_fast64_t live_rx_bytes;
    /* a sample's outcome */
    bool ok;
    const char *phase;
    int error;
    char tls_detail[160];
    uint64_t tx_total_bytes;
    uint64_t rx_total_bytes;
    uint64_t tx_expected_hash;
    uint64_t rx_actual_hash;
    uint64_t got_peer_rx_bytes, got_peer_rx_hash;
    uint64_t got_peer_tx_bytes, got_peer_tx_hash;
    lm_progress progress;      /* fixed-byte send mode progress points */
} stream;

static stream g_stream[MAX_STREAMS];
static pthread_barrier_t g_start, g_end;
static volatile bool g_quit;
static atomic_bool g_stop_streaming;
static atomic_bool g_abort;
static atomic_uint_fast64_t g_sample_tx_used;
static atomic_uint_fast64_t g_sample_tx_limit;
static atomic_uint g_streams_finished;
static atomic_uint_fast64_t g_all_done_ns;

/* Atomically reserves up to `want` payload bytes from the current sample's
 * client-TX budget without ever mutating g_sample_tx_used on rejection. */
static size_t budget_take_up_to(uint64_t want) {
    uint64_t limit = atomic_load_explicit(&g_sample_tx_limit, memory_order_acquire);
    uint64_t cur = atomic_load_explicit(&g_sample_tx_used, memory_order_relaxed);
    for (;;) {
        if (cur >= limit) return 0;
        uint64_t avail = limit - cur;
        uint64_t take = avail < want ? avail : want;
        if (atomic_compare_exchange_weak_explicit(
                &g_sample_tx_used, &cur, cur + take,
                memory_order_acq_rel, memory_order_relaxed)) {
            return (size_t)take;
        }
    }
}

static void note_stream_finished(void) {
    if (atomic_fetch_add_explicit(&g_streams_finished, 1, memory_order_acq_rel) + 1 == P.streams) {
        atomic_store_explicit(&g_all_done_ns, lm_now_ns(), memory_order_release);
    }
}

static const char *opt_param_str(const char *env_name, const char *fallback) {
    const char *val = getenv(env_name);
    if (val == NULL || val[0] == '\0') return fallback;
    return val;
}

static uint64_t opt_param_u64(const char *env_name, uint64_t fallback) {
    const char *val = getenv(env_name);
    if (val == NULL || val[0] == '\0') return fallback;
    char *end = NULL;
    errno = 0;
    unsigned long long parsed = strtoull(val, &end, 10);
    if (errno != 0 || end == val || *end != '\0' || val[0] == '-' || val[0] == '+') {
        lm_usage("%s must be a non-negative integer, got \"%s\"", env_name, val);
    }
    return (uint64_t)parsed;
}

static void read_params(void) {
    const char *scope = lm_param("scope", "loopback");
    size_t n = strlen(scope);
    if (n == 0 || n > 32) lm_usage("parameter scope must be 1 to 32 characters, got \"%s\"", scope);
    for (const char *p = scope; *p; p++) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) {
            lm_usage("parameter scope must be lower-case letters, digits, _ and -, got \"%s\"", scope);
        }
    }

    uint64_t streams = lm_param_u64("streams", "1");
    if (streams < 1 || streams > MAX_STREAMS) {
        lm_usage("parameter streams must be between 1 and %u, got %llu", MAX_STREAMS, (unsigned long long)streams);
    }
    P.streams = (unsigned)streams;

    const char *direction = opt_param_str("LM_PARAM_DIRECTION", "send");
    if (strcmp(direction, "send") == 0) P.bidi = false;
    else if (strcmp(direction, "bidi") == 0) P.bidi = true;
    else lm_usage("parameter direction must be \"send\" or \"bidi\", got \"%s\"", direction);

    const char *tls = opt_param_str("LM_PARAM_TLS", "off");
    if (strcmp(tls, "off") == 0) P.tls = false;
    else if (strcmp(tls, "on") == 0) P.tls = true;
    else lm_usage("parameter tls must be \"off\" or \"on\", got \"%s\"", tls);

    P.duration_ms = opt_param_u64("LM_PARAM_DURATION_MS", 0);
    if (P.duration_ms > 0) {
        if (P.duration_ms < MIN_DURATION_MS || P.duration_ms > MAX_DURATION_MS) {
            lm_usage("parameter duration_ms must be 0 or between %llu and %llu, got %llu",
                     (unsigned long long)MIN_DURATION_MS, (unsigned long long)MAX_DURATION_MS, (unsigned long long)P.duration_ms);
        }
        if (lm_quick() && P.duration_ms > QUICK_MAX_DURATION_MS) P.duration_ms = QUICK_MAX_DURATION_MS;
        P.warmup_ms = opt_param_u64("LM_PARAM_WARMUP_MS", DEFAULT_WARMUP_MS);
        if (P.warmup_ms > MAX_WARMUP_MS) {
            lm_usage("parameter warmup_ms must be between 0 and %llu, got %llu",
                     (unsigned long long)MAX_WARMUP_MS, (unsigned long long)P.warmup_ms);
        }
        if (lm_quick() && P.warmup_ms > QUICK_MAX_WARMUP_MS) P.warmup_ms = QUICK_MAX_WARMUP_MS;
        if (P.warmup_ms > P.duration_ms) P.warmup_ms = P.duration_ms;
        P.bytes_per_sample = 0;
    } else {
        P.warmup_ms = 0;
        P.bytes_per_sample = lm_param_u64("bytes_per_sample", "4194304");
        if (lm_quick() && P.bytes_per_sample > QUICK_MAX_BYTES_PER_SAMPLE) P.bytes_per_sample = QUICK_MAX_BYTES_PER_SAMPLE;
        if (P.bytes_per_sample < P.streams) lm_usage("parameter bytes_per_sample must be at least streams (%u)", P.streams);
        if (P.bytes_per_sample / P.streams + 1 > MAX_STREAM_BYTES) lm_usage("parameter bytes_per_sample gives a stream more than 2^40 bytes");
    }

    P.max_total = lm_param_u64("max_total_bytes", P.duration_ms > 0 ? "17179869184" : "268435456");
    if (P.max_total == 0) lm_usage("parameter max_total_bytes must be at least 1");

    uint64_t chunk = lm_param_u64("chunk_bytes", "131072");
    if (chunk < MIN_CHUNK_BYTES || chunk > MAX_CHUNK_BYTES) {
        lm_usage("parameter chunk_bytes must be between %u and %u, got %llu", MIN_CHUNK_BYTES, MAX_CHUNK_BYTES, (unsigned long long)chunk);
    }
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
    if (!lm_net_parse_port(port_text, false, &port)) {
        lm_usage("LM_SERVICE_PEER_PORT must be a port from 1 to 65535, got \"%s\"", port_text);
    }
    lm_net_peer(host, port, P.timeout_ms, &g_peer);
}

static bool verify_peer_cert(stream *s) {
    if (SSL_version(s->ssl) != TLS1_3_VERSION) {
        snprintf(s->tls_detail, sizeof(s->tls_detail), "negotiated %s instead of TLSv1.3", SSL_get_version(s->ssl));
        return false;
    }
    X509 *cert = SSL_get_peer_certificate(s->ssl);
    if (cert == NULL) {
        snprintf(s->tls_detail, sizeof(s->tls_detail), "peer presented no certificate");
        return false;
    }
    char cn[64] = "";
    X509_NAME *subj = X509_get_subject_name(cert);
    if (subj != NULL) X509_NAME_get_text_by_NID(subj, NID_commonName, cn, (int)sizeof(cn));
    unsigned char md[SHA256_DIGEST_LENGTH];
    unsigned int md_len = 0;
    bool digest_ok = X509_digest(cert, EVP_sha256(), md, &md_len) == 1 && md_len == SHA256_DIGEST_LENGTH;
    X509_free(cert);
    if (strcmp(cn, PEER_CERT_CN) != 0) {
        snprintf(s->tls_detail, sizeof(s->tls_detail), "peer cert CN is \"%s\", expected \"%s\"", cn, PEER_CERT_CN);
        return false;
    }
    if (!digest_ok) {
        snprintf(s->tls_detail, sizeof(s->tls_detail), "X509_digest failed");
        return false;
    }
    hex_encode(md, SHA256_DIGEST_LENGTH, s->peer_cert_sha256);
    snprintf(s->tls_version, sizeof(s->tls_version), "%s", SSL_get_version(s->ssl));
    const SSL_CIPHER *cipher = SSL_get_current_cipher(s->ssl);
    snprintf(s->tls_cipher, sizeof(s->tls_cipher), "%s", cipher != NULL ? SSL_CIPHER_standard_name(cipher) : "");
    return true;
}

static void connect_stream(stream *s, unsigned sample) {
    int fd = socket(g_peer.ss.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    lm_net_timeouts(fd, P.timeout_ms);
    if (connect(fd, (struct sockaddr *)&g_peer.ss, g_peer.len) != 0) {
        lm_die("sample %u, stream %u: connect: %s", sample, s->index,
               errno == EINPROGRESS ? "not established within timeout_ms" : strerror(errno));
    }
    s->fd = fd;
    s->ssl = NULL;
    if (P.tls) {
        SSL *ssl = SSL_new(g_client_ctx);
        if (ssl == NULL) lm_die("SSL_new failed");
        if (SSL_set_fd(ssl, fd) != 1) lm_die("SSL_set_fd failed");
        ERR_clear_error();
        errno = 0;
        int r = SSL_connect(ssl);
        if (r != 1) {
            char detail[160];
            uint32_t err = ERR_peek_last_error();
            if (err != 0) ERR_error_string_n(err, detail, sizeof(detail));
            else snprintf(detail, sizeof(detail), "%s", errno == EAGAIN ? "timeout during TLS handshake" : strerror(errno));
            SSL_free(ssl);
            close(fd);
            lm_die("sample %u, stream %u: tls handshake: %s", sample, s->index, detail);
        }
        s->ssl = ssl;
        if (!verify_peer_cert(s)) {
            lm_die("sample %u, stream %u: tls verify: %s", sample, s->index, s->tls_detail);
        }
    }
}

static void close_stream(stream *s) {
    if (s->ssl != NULL) {
        ssl_close_clean(s->ssl, s->fd);
        s->ssl = NULL;
    }
    if (s->fd >= 0) {
        close(s->fd);
        s->fd = -1;
    }
}

/* One stream's part of a legacy fixed-byte sample (send or bidi). */
static void transfer_fixed(stream *s) {
    s->ok = false;
    s->error = 0;
    s->tx_total_bytes = 0;
    s->rx_total_bytes = 0;
    net_io io = { .fd = s->fd, .ssl = s->ssl };

    if (!P.bidi) {
        unsigned char header[16];
        put_u64(header, MAGIC_V1);
        put_u64(header + 8, s->bytes);
        s->phase = "send";
        if (!io_send_all(&io, header, sizeof(header))) {
            s->error = errno;
            return;
        }
        uint64_t left = s->bytes;
        while (left > 0) {
            size_t n = left < P.chunk ? (size_t)left : P.chunk;
            if (!io_send_all(&io, s->chunk, n)) {
                s->error = errno;
                return;
            }
            left -= n;
            lm_progress_note(&s->progress, s->bytes - left);
        }
        s->tx_total_bytes = s->bytes;
        s->tx_expected_hash = s->expected;
        s->phase = "reply";
        unsigned char reply[16];
        if (!io_recv_exact(&io, reply, sizeof(reply))) {
            s->error = errno;
            return;
        }
        s->got_peer_rx_bytes = get_u64(reply);
        s->got_peer_rx_hash = get_u64(reply + 8);
        s->got_peer_tx_bytes = 0;
        s->got_peer_tx_hash = 0;
        s->ok = true;
        return;
    }

    /* Fixed-byte bidi over v2. */
    unsigned char header[24];
    put_u64(header, MAGIC_V2);
    header[8] = FLAG_BIDI;
    header[9] = 0;
    header[10] = 0;
    header[11] = 0;
    put_u32(header + 12, s->index);
    put_u64(header + 16, s->bytes);
    s->phase = "header";
    if (!io_send_all(&io, header, sizeof(header))) {
        s->error = errno;
        return;
    }
    s->phase = "bidi";
    uint64_t rx_hash = 0;
    if (!run_bidi_fixed(&io, s->chunk, P.chunk, s->bytes, P.timeout_ms, s->rx_buf, SINK_BUFFER, &rx_hash)) {
        s->error = errno;
        return;
    }
    s->tx_total_bytes = s->bytes;
    s->rx_total_bytes = s->bytes;
    s->tx_expected_hash = s->expected;
    s->rx_actual_hash = rx_hash;

    s->phase = "reply";
    unsigned char reply[32];
    if (!io_recv_exact(&io, reply, sizeof(reply))) {
        s->error = errno;
        return;
    }
    s->got_peer_rx_bytes = get_u64(reply);
    s->got_peer_rx_hash = get_u64(reply + 8);
    s->got_peer_tx_bytes = get_u64(reply + 16);
    s->got_peer_tx_hash = get_u64(reply + 24);
    s->ok = true;
}

/* One stream's part of a sustained timed sample (send or bidi). */
static void transfer_timed(stream *s) {
    s->ok = false;
    s->error = 0;
    s->tx_total_bytes = 0;
    s->rx_total_bytes = 0;
    atomic_store_explicit(&s->live_tx_bytes, 0, memory_order_relaxed);
    atomic_store_explicit(&s->live_rx_bytes, 0, memory_order_relaxed);
    net_io io = { .fd = s->fd, .ssl = s->ssl };

    unsigned char header[32];
    put_u64(header, MAGIC_V2);
    header[8] = (uint8_t)(FLAG_TIMED | (P.bidi ? FLAG_BIDI : 0));
    header[9] = 0;
    header[10] = 0;
    header[11] = 0;
    put_u32(header + 12, s->index);
    put_u64(header + 16, (uint64_t)P.chunk);
    size_t hdr_len = 24;
    if (P.bidi) {
        put_u64(header + 24, s->peer_tx_cap);
        hdr_len = 32;
    }
    s->phase = "header";
    if (!io_send_all(&io, header, hdr_len)) {
        s->error = errno;
        atomic_store_explicit(&g_abort, true, memory_order_release);
        return;
    }

    if (!P.bidi) {
        s->phase = "send";
        uint64_t tx_bytes = 0;
        while (!atomic_load_explicit(&g_stop_streaming, memory_order_acquire)) {
            size_t take = budget_take_up_to((uint64_t)P.chunk);
            if (take == 0) break;
            put_u32(s->tx_frame, (uint32_t)take);
            if (!io_send_all(&io, s->tx_frame, 4 + take)) {
                s->error = errno;
                atomic_store_explicit(&g_abort, true, memory_order_release);
                return;
            }
            tx_bytes += (uint64_t)take;
            atomic_store_explicit(&s->live_tx_bytes, tx_bytes, memory_order_relaxed);
        }
        unsigned char eof[4] = { 0, 0, 0, 0 };
        if (!io_send_all(&io, eof, sizeof(eof))) {
            s->error = errno;
            atomic_store_explicit(&g_abort, true, memory_order_release);
            return;
        }
        s->tx_total_bytes = tx_bytes;
        note_stream_finished();
        s->phase = "reply";
        unsigned char reply[32];
        if (!io_recv_exact(&io, reply, sizeof(reply))) {
            s->error = errno;
            atomic_store_explicit(&g_abort, true, memory_order_release);
            return;
        }
        s->got_peer_rx_bytes = get_u64(reply);
        s->got_peer_rx_hash = get_u64(reply + 8);
        s->got_peer_tx_bytes = get_u64(reply + 16);
        s->got_peer_tx_hash = get_u64(reply + 24);
        /* Compute expected hash in parallel across workers after [t0, t1]. */
        s->tx_expected_hash = expected_hash(s->chunk, P.chunk, s->tx_total_bytes);
        s->ok = true;
        return;
    }

    /* Full-duplex timed bidi. */
    s->phase = "bidi";
    rx_buffer rb = { .buf = s->rx_buf, .cap = SINK_BUFFER, .head = 0, .tail = 0 };
    bidi_timed_ctx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.is_client = true;
    ctx.timeout_ms = P.timeout_ms;
    ctx.chunk_bytes = P.chunk;
    ctx.tx_frame = s->tx_frame;
    ctx.stop_flag = &g_stop_streaming;
    ctx.try_budget = budget_take_up_to;
    ctx.tx_counter = &s->live_tx_bytes;
    ctx.rx_counter = &s->live_rx_bytes;

    if (!run_bidi_timed(&io, &rb, &ctx)) {
        s->error = errno;
        atomic_store_explicit(&g_abort, true, memory_order_release);
        return;
    }
    s->tx_total_bytes = ctx.tx_bytes;
    s->rx_total_bytes = ctx.rx_bytes;
    s->rx_actual_hash = ctx.rx_hash;
    atomic_store_explicit(&s->live_tx_bytes, ctx.tx_bytes, memory_order_release);
    atomic_store_explicit(&s->live_rx_bytes, ctx.rx_bytes, memory_order_release);
    note_stream_finished();

    s->phase = "reply";
    unsigned char reply[32];
    if (!rx_read_exact_blocking(&io, &rb, reply, sizeof(reply))) {
        s->error = errno;
        atomic_store_explicit(&g_abort, true, memory_order_release);
        return;
    }
    s->got_peer_rx_bytes = get_u64(reply);
    s->got_peer_rx_hash = get_u64(reply + 8);
    s->got_peer_tx_bytes = get_u64(reply + 16);
    s->got_peer_tx_hash = get_u64(reply + 24);
    s->tx_expected_hash = expected_hash(s->chunk, P.chunk, s->tx_total_bytes);
    s->ok = true;
}

static void *worker(void *arg) {
    stream *s = (stream *)arg;
    for (;;) {
        pthread_barrier_wait(&g_start);
        if (g_quit) break;
        if (P.duration_ms > 0) transfer_timed(s);
        else transfer_fixed(s);
        pthread_barrier_wait(&g_end);
    }
    return NULL;
}

static void snapshot_live_bytes(uint64_t *tx_out, uint64_t *rx_out) {
    uint64_t tx = 0, rx = 0;
    for (unsigned i = 0; i < P.streams; i++) {
        tx += atomic_load_explicit(&g_stream[i].live_tx_bytes, memory_order_relaxed);
        rx += atomic_load_explicit(&g_stream[i].live_rx_bytes, memory_order_relaxed);
    }
    *tx_out = tx;
    *rx_out = rx;
}

/* Sleeps until `target_ns` (lm_now_ns() scale), or until g_abort / all streams
 * finish (or warmup crosses `stop_at_total_bytes`). */
static void sleep_until_ns(uint64_t target_ns, uint64_t stop_at_total_bytes) {
    uint64_t max_step = stop_at_total_bytes > 0 ? 1000000ULL : 10000000ULL;
    for (;;) {
        if (atomic_load_explicit(&g_abort, memory_order_acquire) ||
            atomic_load_explicit(&g_streams_finished, memory_order_acquire) >= P.streams) {
            return;
        }
        if (stop_at_total_bytes > 0) {
            uint64_t tx = 0, rx = 0;
            snapshot_live_bytes(&tx, &rx);
            uint64_t reserved = atomic_load_explicit(&g_sample_tx_used, memory_order_relaxed);
            uint64_t tx_hi = reserved > tx ? reserved : tx;
            if (tx_hi + rx >= stop_at_total_bytes ||
                atomic_load_explicit(&g_streams_finished, memory_order_acquire) > 0) {
                return;
            }
        }
        uint64_t now = lm_now_ns();
        if (now >= target_ns) return;
        uint64_t rem = target_ns - now;
        if (rem > max_step) rem = max_step;
        struct timespec ts = { (time_t)(rem / 1000000000ULL), (long)(rem % 1000000000ULL) };
        nanosleep(&ts, NULL);
    }
}

static uint64_t rate_bps(uint64_t bytes, uint64_t duration_ns) {
    if (duration_ns == 0) duration_ns = 1;
    return (uint64_t)(((__uint128_t)bytes * 1000000000ULL) / duration_ns);
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    int served = lm_net_serve_main(argc, argv, "net_throughput", sink_connection);
    if (served >= 0) return served;

    lm_start(argc, argv);
    read_params();
    unsigned counted = lm_net_counted_samples();
    unsigned warmup_samples = P.duration_ms > 0 ? 0U : LEGACY_WARMUP_SAMPLES;
    unsigned total = warmup_samples + counted;

    uint64_t planned = 0;
    if (P.duration_ms == 0) {
        /* Legacy fixed-byte cost cap: checked before anything touches the network. */
        uint64_t per_sample_total = P.bytes_per_sample;
        if (P.bidi && __builtin_mul_overflow(per_sample_total, 2ULL, &per_sample_total)) {
            lm_usage("bytes_per_sample overflows in bidi mode");
        }
        if (__builtin_mul_overflow((uint64_t)total, per_sample_total, &planned) || planned > P.max_total) {
            lm_usage("the Run would send %u samples x %llu bytes, over max_total_bytes %llu; nothing was sent", total,
                     (unsigned long long)per_sample_total, (unsigned long long)P.max_total);
        }
    } else {
        uint64_t min_per_sample = (uint64_t)P.chunk * (P.bidi ? 2ULL : 1ULL);
        uint64_t min_total = 0;
        if (__builtin_mul_overflow((uint64_t)total, min_per_sample, &min_total) || P.max_total < min_total) {
            lm_usage("max_total_bytes %llu is below the minimum %llu for %u samples; nothing was sent",
                     (unsigned long long)P.max_total, (unsigned long long)min_total, total);
        }
    }

    if (P.tls) g_client_ctx = make_client_tls_ctx();
    read_peer();

    uint64_t share = P.duration_ms == 0 ? (P.bytes_per_sample / P.streams) : 0;
    uint64_t extra = P.duration_ms == 0 ? (P.bytes_per_sample % P.streams) : 0;
    for (unsigned i = 0; i < P.streams; i++) {
        stream *s = &g_stream[i];
        memset(s, 0, sizeof(*s));
        s->index = i;
        s->bytes = share + (i < extra ? 1 : 0);
        s->chunk = lm_alloc(64, P.chunk);
        uint64_t base = (uint64_t)(i + 1) << 40;
        fill_fixture_chunk(s->chunk, P.chunk, base);
        if (P.duration_ms > 0) {
            s->tx_frame = lm_alloc(64, 4 + P.chunk);
            put_u32(s->tx_frame, (uint32_t)P.chunk);
            memcpy(s->tx_frame + 4, s->chunk, P.chunk);
        } else {
            s->expected = expected_hash(s->chunk, P.chunk, s->bytes);
        }
        if (P.bidi) s->rx_buf = lm_alloc(64, SINK_BUFFER);
        s->fd = -1;
        s->ssl = NULL;
    }

    if (pthread_barrier_init(&g_start, NULL, P.streams + 1) != 0 ||
        pthread_barrier_init(&g_end, NULL, P.streams + 1) != 0) {
        lm_die("pthread_barrier_init failed");
    }
    for (unsigned i = 0; i < P.streams; i++) {
        if (pthread_create(&g_stream[i].thread, NULL, worker, &g_stream[i]) != 0) lm_die("pthread_create failed");
    }

    char peer_text[64];
    lm_net_addr_text((struct sockaddr *)&g_peer.ss, peer_text, sizeof(peer_text));
    uint64_t bytes_per_rep = P.duration_ms > 0 ? 1ULL : (P.bidi ? P.bytes_per_sample * 2ULL : P.bytes_per_sample);

    lm_event e;
    lm_observed_begin(&e, lm_now_ns());
    lm_event_u64(&e, "bytes_per_repetition", bytes_per_rep);
    lm_event_u64(&e, "streams", P.streams);
    lm_event_str(&e, "direction", P.bidi ? "bidi" : "send");
    lm_event_bool(&e, "tls", P.tls);
    lm_event_u64(&e, "duration_ms", P.duration_ms);
    lm_event_u64(&e, "warmup_ms", P.warmup_ms);
    lm_event_u64(&e, "max_total_bytes", P.max_total);
    if (P.duration_ms == 0) lm_event_u64(&e, "planned_total_bytes", planned);
    lm_event_u64(&e, "chunk_bytes", P.chunk);
    lm_event_u64(&e, "warmup_samples", warmup_samples);
    lm_event_str(&e, "peer_address", peer_text);
    lm_event_u64(&e, "peer_port", lm_net_addr_port((struct sockaddr *)&g_peer.ss));
    if (P.tls) {
        lm_event_str(&e, "tls_library", "AWS-LC " AWSLC_VERSION_NUMBER_STRING);
        lm_event_str(&e, "tls_library_source_sha256", LM_AWS_LC_SHA256);
    }
    lm_event_emit(&e);

    uint64_t sent_total = 0;
    uint64_t recv_total = 0;
    uint64_t completed = 0;
    uint64_t checksum = LM_FNV64_OFFSET;
    char local_text[64] = "";
    char tls_version[32] = "";
    char tls_cipher[64] = "";
    char peer_cert_sha256[65] = "";
    uint64_t per_sec_bps[MAX_BUCKETS];

    for (unsigned sample = 0; sample < total; sample++) {
        bool is_warmup = sample < warmup_samples;
        if (P.duration_ms == 0) {
            uint64_t sample_plan = P.bidi ? P.bytes_per_sample * 2ULL : P.bytes_per_sample;
            if (sent_total + recv_total + sample_plan > P.max_total) {
                lm_die("sample %u would pass max_total_bytes; stopping", sample);
            }
        }

        for (unsigned i = 0; i < P.streams; i++) connect_stream(&g_stream[i], sample);
        if (local_text[0] == '\0') lm_net_local_text(g_stream[0].fd, local_text, sizeof(local_text));
        if (P.tls) {
            if (peer_cert_sha256[0] == '\0') {
                snprintf(tls_version, sizeof(tls_version), "%s", g_stream[0].tls_version);
                snprintf(tls_cipher, sizeof(tls_cipher), "%s", g_stream[0].tls_cipher);
                snprintf(peer_cert_sha256, sizeof(peer_cert_sha256), "%s", g_stream[0].peer_cert_sha256);
            }
            for (unsigned i = 0; i < P.streams; i++) {
                if (strcmp(g_stream[i].peer_cert_sha256, peer_cert_sha256) != 0) {
                    lm_die("sample %u, stream %u: peer certificate fingerprint changed mid-Run", sample, i);
                }
            }
        }

        uint64_t t0 = 0, t1 = 0;
        uint64_t sample_send_bytes = 0, sample_recv_bytes = 0, sample_bytes = 0;
        unsigned bucket_count = 0;
        struct rusage ru0, ru1;

        if (P.duration_ms == 0) {
            if (!P.bidi) {
                for (unsigned i = 0; i < P.streams; i++) lm_progress_init(&g_stream[i].progress, g_stream[i].bytes);
            }
            getrusage(RUSAGE_SELF, &ru0);
            t0 = lm_now_ns();
            pthread_barrier_wait(&g_start);
            pthread_barrier_wait(&g_end);
            t1 = lm_now_ns();
            getrusage(RUSAGE_SELF, &ru1);
            sample_send_bytes = P.bytes_per_sample;
            sample_recv_bytes = P.bidi ? P.bytes_per_sample : 0;
            sample_bytes = sample_send_bytes + sample_recv_bytes;
        } else {
            uint64_t used_before = sent_total + recv_total;
            uint64_t rem_budget = P.max_total > used_before ? P.max_total - used_before : 0;
            uint64_t sample_cap = rem_budget / (uint64_t)(total - sample);
            if (sample_cap == 0) lm_die("sample %u: max_total_bytes (%llu) exhausted before sample started", sample, (unsigned long long)P.max_total);
            uint64_t client_tx_cap = P.bidi ? (sample_cap / 2ULL) : sample_cap;
            uint64_t peer_tx_cap = P.bidi ? (sample_cap - client_tx_cap) : 0;
            if (P.bidi) {
                uint64_t p_share = peer_tx_cap / P.streams;
                uint64_t p_extra = peer_tx_cap % P.streams;
                for (unsigned i = 0; i < P.streams; i++) {
                    uint64_t cap = p_share + (i < p_extra ? 1ULL : 0ULL);
                    g_stream[i].peer_tx_cap = cap > MAX_STREAM_BYTES ? MAX_STREAM_BYTES : cap;
                }
            }
            atomic_store_explicit(&g_sample_tx_used, 0, memory_order_relaxed);
            atomic_store_explicit(&g_sample_tx_limit, client_tx_cap, memory_order_release);
            atomic_store_explicit(&g_streams_finished, 0, memory_order_relaxed);
            atomic_store_explicit(&g_all_done_ns, 0, memory_order_relaxed);
            atomic_store_explicit(&g_stop_streaming, false, memory_order_release);
            atomic_store_explicit(&g_abort, false, memory_order_release);
            for (unsigned i = 0; i < P.streams; i++) {
                atomic_store_explicit(&g_stream[i].live_tx_bytes, 0, memory_order_relaxed);
                atomic_store_explicit(&g_stream[i].live_rx_bytes, 0, memory_order_relaxed);
            }

            struct rusage ru_start;
            getrusage(RUSAGE_SELF, &ru_start);
            uint64_t t_start = lm_now_ns();
            pthread_barrier_wait(&g_start);

            /* Brief warmup on the already-open connections to clear TCP slow-start,
             * skipped when the sample cap is too small to spare a warmup phase. */
            uint64_t base_tx = 0, base_rx = 0;
            uint64_t warmup_min_cap = (uint64_t)P.streams * (uint64_t)P.chunk * (P.bidi ? 8ULL : 4ULL);
            if (P.warmup_ms > 0 && sample_cap >= warmup_min_cap) {
                uint64_t warm_end = lm_now_ns() + P.warmup_ms * 1000000ULL;
                uint64_t warm_budget = sample_cap / 4ULL;
                sleep_until_ns(warm_end, warm_budget > 0 ? warm_budget : 1ULL);
                getrusage(RUSAGE_SELF, &ru0);
                t0 = lm_now_ns();
                snapshot_live_bytes(&base_tx, &base_rx);
                if (atomic_load_explicit(&g_streams_finished, memory_order_acquire) > 0 ||
                    base_tx >= client_tx_cap || (P.bidi && base_rx >= peer_tx_cap)) {
                    ru0 = ru_start;
                    t0 = t_start;
                    base_tx = 0;
                    base_rx = 0;
                }
            } else {
                ru0 = ru_start;
                t0 = t_start;
            }

            uint64_t target_end = t0 + P.duration_ms * 1000000ULL;
            uint64_t prev_t = t0;
            uint64_t prev_total = base_tx + base_rx;
            uint64_t end_tx = base_tx, end_rx = base_rx;

            for (unsigned k = 0; k < MAX_BUCKETS; k++) {
                uint64_t next_tick = t0 + (uint64_t)(k + 1) * 1000000000ULL;
                bool is_last = next_tick >= target_end;
                if (is_last) next_tick = target_end;
                sleep_until_ns(next_tick, 0);

                bool all_done = atomic_load_explicit(&g_streams_finished, memory_order_acquire) >= P.streams;
                uint64_t now = lm_now_ns();
                if (all_done) {
                    uint64_t done_ns = atomic_load_explicit(&g_all_done_ns, memory_order_acquire);
                    if (done_ns > prev_t && done_ns < now) now = done_ns;
                }
                uint64_t cur_tx = 0, cur_rx = 0;
                snapshot_live_bytes(&cur_tx, &cur_rx);
                uint64_t cur_total = cur_tx + cur_rx;
                uint64_t delta_bytes = cur_total >= prev_total ? cur_total - prev_total : 0;
                uint64_t dt_ns = now > prev_t ? now - prev_t : 1;
                per_sec_bps[bucket_count++] = rate_bps(delta_bytes, dt_ns);
                prev_t = now;
                prev_total = cur_total;
                end_tx = cur_tx;
                end_rx = cur_rx;
                t1 = now;

                if (is_last || all_done || atomic_load_explicit(&g_abort, memory_order_acquire)) {
                    break;
                }
            }
            getrusage(RUSAGE_SELF, &ru1);
            atomic_store_explicit(&g_stop_streaming, true, memory_order_release);
            pthread_barrier_wait(&g_end);

            sample_send_bytes = end_tx >= base_tx ? end_tx - base_tx : 0;
            sample_recv_bytes = end_rx >= base_rx ? end_rx - base_rx : 0;
            sample_bytes = sample_send_bytes + sample_recv_bytes;
        }

        for (unsigned i = 0; i < P.streams; i++) {
            stream *s = &g_stream[i];
            if (!s->ok) {
                lm_die("sample %u, stream %u: %s: %s", sample, i, s->phase,
                       s->error == 0 ? "the peer closed the connection" : s->error == EAGAIN ? "nothing within timeout_ms" : strerror(s->error));
            }
            if (s->got_peer_rx_bytes != s->tx_total_bytes || s->got_peer_rx_hash != s->tx_expected_hash) {
                lm_die("sample %u, stream %u: the peer received %llu bytes hashing to %016llx, not the %llu bytes hashing to %016llx sent",
                       sample, i, (unsigned long long)s->got_peer_rx_bytes, (unsigned long long)s->got_peer_rx_hash,
                       (unsigned long long)s->tx_total_bytes, (unsigned long long)s->tx_expected_hash);
            }
            if (P.bidi && (s->got_peer_tx_bytes != s->rx_total_bytes || s->got_peer_tx_hash != s->rx_actual_hash)) {
                lm_die("sample %u, stream %u: received %llu bytes hashing to %016llx, not the %llu bytes hashing to %016llx the peer sent",
                       sample, i, (unsigned long long)s->rx_total_bytes, (unsigned long long)s->rx_actual_hash,
                       (unsigned long long)s->got_peer_tx_bytes, (unsigned long long)s->got_peer_tx_hash);
            }
            sent_total += s->tx_total_bytes;
            recv_total += s->rx_total_bytes;
            checksum = lm_fnv1a64_u64(checksum, s->got_peer_rx_hash);
            checksum = lm_fnv1a64_u64(checksum, s->got_peer_rx_bytes);
            if (P.bidi) {
                checksum = lm_fnv1a64_u64(checksum, s->got_peer_tx_hash);
                checksum = lm_fnv1a64_u64(checksum, s->got_peer_tx_bytes);
            }
            completed++;
        }

        if (sent_total + recv_total > P.max_total) {
            lm_die("sample %u: transferred %llu bytes, over max_total_bytes %llu", sample,
                   (unsigned long long)(sent_total + recv_total), (unsigned long long)P.max_total);
        }

        if (P.duration_ms > 0) {
            if (sample_bytes == 0) lm_die("sample %u: zero bytes transferred during the timed window", sample);
            if (P.bidi && (sample_send_bytes == 0 || sample_recv_bytes == 0)) {
                lm_die("sample %u: bidi window stalled (send=%llu, recv=%llu)", sample,
                       (unsigned long long)sample_send_bytes, (unsigned long long)sample_recv_bytes);
            }
        }

        uint64_t duration_ns = t1 > t0 ? t1 - t0 : 1;
        uint64_t reps = P.duration_ms > 0 ? sample_bytes : 1ULL;
        lm_net_sample(sample, is_warmup, reps, t0, t1);

        uint64_t u0 = tv_to_ns(ru0.ru_utime), u1 = tv_to_ns(ru1.ru_utime);
        uint64_t s0 = tv_to_ns(ru0.ru_stime), s1 = tv_to_ns(ru1.ru_stime);
        uint64_t cpu_user_ns = u1 > u0 ? u1 - u0 : 0;
        uint64_t cpu_sys_ns = s1 > s0 ? s1 - s0 : 0;

        lm_event_begin(&e, "throughput_sample", lm_now_ns());
        lm_event_u64(&e, "sample", sample);
        lm_event_bool(&e, "warmup", is_warmup);
        lm_event_str(&e, "direction", P.bidi ? "bidi" : "send");
        lm_event_bool(&e, "tls", P.tls);
        lm_event_u64(&e, "duration_ns", duration_ns);
        lm_event_u64(&e, "bytes", sample_bytes);
        lm_event_u64(&e, "send_bytes", sample_send_bytes);
        lm_event_u64(&e, "recv_bytes", sample_recv_bytes);
        lm_event_u64(&e, "throughput_bps", rate_bps(sample_bytes, duration_ns));
        lm_event_u64(&e, "send_bps", rate_bps(sample_send_bytes, duration_ns));
        lm_event_u64(&e, "recv_bps", rate_bps(sample_recv_bytes, duration_ns));
        lm_event_u64(&e, "cpu_user_ns", cpu_user_ns);
        lm_event_u64(&e, "cpu_sys_ns", cpu_sys_ns);
        if (P.duration_ms > 0) {
            lm_event_array(&e, "per_second_bps");
            for (unsigned k = 0; k < bucket_count; k++) lm_event_u64(&e, NULL, per_sec_bps[k]);
            lm_event_close(&e);
        }
        lm_event_emit(&e);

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
        for (unsigned i = 0; i < P.streams; i++) close_stream(&g_stream[i]);
    }

    g_quit = true;
    pthread_barrier_wait(&g_start);
    for (unsigned i = 0; i < P.streams; i++) pthread_join(g_stream[i].thread, NULL);

    lm_observed_begin(&e, lm_now_ns());
    lm_event_str(&e, "local_address", local_text);
    if (P.tls) {
        lm_event_str(&e, "tls_version", tls_version);
        lm_event_str(&e, "tls_cipher", tls_cipher);
        lm_event_str(&e, "peer_cert_sha256", peer_cert_sha256);
    }
    lm_event_emit(&e);

    lm_event_begin(&e, "work", lm_now_ns());
    lm_event_u64(&e, "total_bytes_sent", sent_total);
    lm_event_u64(&e, "total_bytes_received", recv_total);
    lm_event_u64(&e, "streams_completed", completed);
    lm_event_emit(&e);

    if (g_client_ctx != NULL) SSL_CTX_free(g_client_ctx);
    lm_net_verified(checksum);
    lm_finish();
    return 0;
}
