#ifndef LEDGERMATH_LM_NET_H
#define LEDGERMATH_LM_NET_H

/* Network helpers for the C harness: what net_rtt, net_throughput,
 * net_region_mesh and ec2_launch_probe share. lm.c is not changed, so every
 * binary already built on it keeps its bytes.
 *
 *   - Sample lines of one repetition each, written by the benchmark itself
 *     (lm_measure() calibrates, and a network sample cannot be repeated that
 *     way: each round trip, connection or launch is its own sample).
 *   - An `op_histogram` of durations, in the bins of methods/requests/v1
 *     (numbers.ts, binOf): every nanosecond its own bin below 128 ns, then 64
 *     bins per doubling, so a time read from a bin is within 1/128 of it.
 *   - FNV-1a, and a four-lane word hash fast enough to run on a stream at
 *     tens of gigabits a second.
 *   - Address parsing and text, the resolver file, one A query (lm_dns.h).
 *   - `--serve`: a TCP server loop, one thread per connection, that stops on
 *     SIGTERM or SIGINT.
 *
 * Event lines go to stdout with one write(2) per call, as lm.c writes its
 * own; call them from the thread that owns stdout, between samples. A
 * program that gathers lines in an lm_lines buffer flushes it first.
 */

#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/socket.h>
#include <netinet/in.h>

#include "lm_event.h"

/* ---- stdout ---- */

/* Writes all of `text` to stdout; exits 3 if it cannot, as lm.c does. */
void lm_net_write(const char *text, size_t len);

/* A sample's two universal lines, written together after the sample ends. */
void lm_net_sample(unsigned sample, bool warmup, uint64_t repetitions, uint64_t t0, uint64_t t1);

/* `verified`, with a checksum derived from the data the samples handled. */
void lm_net_verified(uint64_t checksum);

/* LM_SAMPLES, or 3 under --quick when it is unset (lm_start() has already
 * refused a malformed one). */
unsigned lm_net_counted_samples(void);

/* ---- the histogram ---- */

#define LM_NET_HIST_BINS 3776 /* bin 3775 is the last a 64-bit time can reach */

typedef struct {
    uint64_t count, min, max, sum;
    uint64_t bins[LM_NET_HIST_BINS];
} lm_net_hist;

void lm_net_hist_init(lm_net_hist *h);
void lm_net_hist_add(lm_net_hist *h, uint64_t ns);
unsigned lm_net_hist_bin(uint64_t ns);
uint64_t lm_net_hist_lower(unsigned bin);
uint64_t lm_net_hist_width(unsigned bin);

/* Emits {"event":"op_histogram","t":t,"metric":metric,"unit":"ns","count":n,
 * "min_ns":..,"max_ns":..,"sum_ns":..,"bins":[[lower_ns,upper_ns,count],...]},
 * each non-empty bin once, in order, upper exclusive. With no value, min_ns
 * and max_ns are 0 and bins is empty. */
void lm_net_hist_emit(const lm_net_hist *h, const char *metric, uint64_t t);

/* ---- hashes ---- */

#define LM_FNV64_OFFSET 0xcbf29ce484222325ULL
#define LM_FNV64_PRIME 0x100000001b3ULL

static inline uint64_t lm_fnv1a64(uint64_t h, const void *data, size_t len) {
    const unsigned char *p = (const unsigned char *)data;
    for (size_t i = 0; i < len; i++) {
        h ^= p[i];
        h *= LM_FNV64_PRIME;
    }
    return h;
}

static inline uint64_t lm_fnv1a64_u64(uint64_t h, uint64_t value) {
    unsigned char le[8];
    for (int i = 0; i < 8; i++) le[i] = (unsigned char)(value >> (8 * i));
    return lm_fnv1a64(h, le, 8);
}

/* The stream hash: the bytes as little-endian 64-bit words, word i folded
 * FNV-style (xor, then multiply by the FNV prime) into lane i mod 4; the
 * last 0 to 7 bytes FNV-1a into lane 0; then the four lanes and the length
 * FNV-1a'd together. Any split of the same bytes into updates gives the same
 * value. */
typedef struct {
    uint64_t lane[4];
    uint64_t total;
    unsigned char carry[32];
    size_t carry_len;
} lm_net_shash;

void lm_net_shash_init(lm_net_shash *s);
void lm_net_shash_update(lm_net_shash *s, const void *data, size_t len);
uint64_t lm_net_shash_final(const lm_net_shash *s);

/* ---- addresses ---- */

typedef struct {
    struct sockaddr_storage ss;
    socklen_t len;
} lm_net_addr;

/* An IPv4 or IPv6 literal (optionally in brackets), with `port`. */
bool lm_net_parse_ip(const char *text, uint16_t port, lm_net_addr *out);

/* The address alone, without the port: "10.0.0.1" or "fd00::1". */
void lm_net_addr_text(const struct sockaddr *sa, char *out, size_t cap);
uint16_t lm_net_addr_port(const struct sockaddr *sa);

/* The local address of a connected socket, as text, "" when unknown. */
void lm_net_local_text(int fd, char *out, size_t cap);

/* A port number from text, 1 to 65535 (0 too when allow_zero). */
bool lm_net_parse_port(const char *text, bool allow_zero, uint16_t *out);

/* The first IPv4 nameserver line of a resolver file; an address may carry a
 * port as <address>:<port>, which no system resolver reads (the tests' stand-in
 * listens on one). `text` gets "<address>:<port>". */
bool lm_net_read_resolver(const char *path, struct sockaddr_in *out, char *text, size_t cap);

/* One A query for `host` to `resolver`, waiting at most timeout_ms. Returns
 * NULL with the first A record's address (network order) in *addr, or why
 * there is none. */
const char *lm_net_resolve_a(const struct sockaddr_in *resolver, const char *host, uint64_t timeout_ms, uint32_t *addr);

/* A peer: an IP literal, or else a host name resolved with lm_net_resolve_a()
 * through the resolver file (LM_PARAM_RESOLV_CONF, or /etc/resolv.conf). Exits
 * 1 when the name does not resolve. */
void lm_net_peer(const char *host, uint16_t port, uint64_t timeout_ms, lm_net_addr *out);

/* ---- sockets ---- */

/* SO_RCVTIMEO and SO_SNDTIMEO (the latter also bounds a blocking connect). */
void lm_net_timeouts(int fd, uint64_t timeout_ms);
void lm_net_nodelay(int fd);
bool lm_net_nodelay_set(int fd);

/* Whole sends and reads. Return false with errno set (0 for the peer's close). */
bool lm_net_send_all(int fd, const void *buf, size_t len);
bool lm_net_recv_exact(int fd, void *buf, size_t len);

/* Writes, as an object member `key` of `e`, what TCP_INFO says of fd:
 * rtt_us, rttvar_us, min_rtt_us, pmtu, snd_cwnd, snd_mss, rcv_mss,
 * retransmits, total_retrans, lost, bytes_acked, bytes_received, segs_out,
 * segs_in, delivery_rate (as the kernel gives each; a field an older kernel
 * does not fill is left out). Nothing when TCP_INFO fails. */
void lm_net_tcp_info(lm_event *e, const char *key, int fd);

/* ---- serving ---- */

/* Handles one accepted connection, on a thread of its own; closes nothing
 * (the caller closes fd when the handler returns). */
typedef void (*lm_net_conn_fn)(int fd);

/* A listening TCP socket on `bind_text` (an IP literal; NULL for every
 * address, IPv6 and IPv4 together where the box has IPv6) and `port` (0: the
 * kernel picks); the port bound goes in *bound. Exits 1 on failure. */
int lm_net_listen(const char *bind_text, uint16_t port, uint16_t *bound);

/* Accepts until *stop is set, each connection on a detached thread of its
 * own running fn. */
void lm_net_serve_loop(int listen_fd, lm_net_conn_fn fn, const volatile sig_atomic_t *stop);

/* Starts lm_net_serve_loop() on a thread of its own, on 127.0.0.1 and a port
 * the kernel picks, for --quick without a peer; returns the port. It runs
 * until the process exits. */
uint16_t lm_net_loopback_server(lm_net_conn_fn fn);

/* `<name> --serve <port> [<bind address>]`: when argv asks for it, serves until
 * SIGTERM or SIGINT and returns the exit code (0 when stopped by a signal);
 * otherwise returns -1 and the program goes on as a benchmark. Prints one line,
 * "listening <address> <port>", to stdout once it accepts. */
int lm_net_serve_main(int argc, char **argv, const char *name, lm_net_conn_fn fn);

#endif /* LEDGERMATH_LM_NET_H */
