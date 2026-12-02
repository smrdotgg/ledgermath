/* ec2_launch_probe: the EC2 control plane, timed from this box: what a Spot
 * price and an offering look like right now (mode spot_price, read-only), or
 * how long an instance takes from RunInstances to `running` (mode
 * launch_ready, which launches one instance per sample and always terminates
 * it).
 *
 * The binary speaks EC2's Query API itself (ADR-0026: nothing between the
 * clock and the wire): it resolves the endpoint's name (one UDP query to the
 * box's resolver), opens TCP, does TLS with AWS-LC (linked statically), signs
 * each POST by hand with SigV4 (service "ec2"), and frames the response with
 * lm_http. One connection per API call (Connection: close).
 *
 * Parameters:
 *   LM_PARAM_MODE                  spot_price (default) or launch_ready
 *   LM_PARAM_TARGET_INSTANCE_TYPE  c8g.2xlarge, i4i.2xlarge, ...
 *   LM_PARAM_TARGET_ZONE           an Availability Zone, us-east-2c
 *   LM_PARAM_IMAGE_ID              launch_ready only: the AMI launched
 *   LM_PARAM_SUBNET_ID             launch_ready, optional: the subnet
 *   LM_PARAM_INTERVAL_MS           the pause between spot_price samples, and
 *                                  between DescribeInstances polls (2000)
 *   LM_PARAM_LAUNCH_TIMEOUT_SECONDS launch_ready: how long to wait for
 *                                  `running` before giving up (300)
 *   LM_PARAM_TIMEOUT_MS            each read, write, connect and DNS reply (5000)
 *   LM_PARAM_BUDGET_SECONDS        no sample starts after this (300)
 *   LM_PARAM_CA_FILE, LM_PARAM_RESOLV_CONF, LM_PARAM_AUTH (sigv4 or none)
 *
 * Service inputs: LM_SERVICE_ENDPOINT (https://ec2.us-east-2.amazonaws.com),
 * LM_SERVICE_REGION, LM_SERVICE_AWS_ACCESS_KEY_ID,
 * LM_SERVICE_AWS_SECRET_ACCESS_KEY, LM_SERVICE_AWS_SESSION_TOKEN, read only
 * after core files are turned off and the process made non-dumpable. Every
 * credential and every signature is registered with lm_lines' guard, and every
 * event goes through it. Of an error response only its <Code>, request ID and
 * element names are printed, each whole or withheld whole; never <Message>,
 * which may echo a credential.
 *
 * launch_ready launches each instance with InstanceInitiatedShutdownBehavior
 * terminate and user-data that shuts it down ten minutes after boot, so an
 * instance ends even if this process is killed outright. A RunInstances whose
 * outcome is unknown (a lost response, a server error, a 2xx without an
 * instance ID) is followed by DescribeInstances by its client token, retried
 * while EC2's reads lag, and whatever it finds is terminated.
 *
 * Exit: 0 when every call succeeded; 4 when the stream is complete but a call
 * failed (InsufficientInstanceCapacity included: ADR-0028, an error response
 * is evidence) or the budget ended the Run early; 1 on a fatal setup error, or
 * when an instance this Run launched, or may have launched, could not be
 * confirmed terminating (no other is launched after it); 2 on a bad
 * parameter; 3 when stdout cannot be written.
 */

#if !defined(__linux__) || (!defined(__x86_64__) && !defined(__aarch64__))
#error "ec2_launch_probe requires Linux on x86_64 or aarch64"
#endif

#include "lm.h"
#include "lm_hist.h"
#include "lm_http.h"
#include "lm_lines.h"
#include "lm_net.h"
#include "lm_sigv4.h"
#include "lm_tls.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/sha.h>

#if !defined(LM_AWS_LC_SHA256)
#error "LM_AWS_LC_SHA256 must be defined from benchmarks/harness/c/vendor/aws-lc.lock"
#endif

#define USER_AGENT "ledgermath-ec2_launch_probe/1"
#define API_VERSION "2016-11-15"
#define CONTENT_TYPE "application/x-www-form-urlencoded; charset=utf-8"
#define MAX_HEAD (64 * 1024)
#define BODY_CAP (1024 * 1024)
#define TERMINATE_TRIES 3
/* After a RunInstances whose outcome is unknown: DescribeInstances by its
 * client token this many times, interval_ms apart and doubling, each pause at
 * most RECONCILE_MAX_PAUSE_MS (EC2's reads lag its writes by seconds). */
#define RECONCILE_TRIES 5
#define RECONCILE_MAX_PAUSE_MS 8000
#define RECONCILE_MAX_INSTANCES 8
/* Of an error response, the element names kept (each up to 63 bytes). */
#define MAX_ERROR_ELEMENTS 16
#define ELEMENT_NAME_CAP 64
/* What each probe instance runs at boot: its own end, ten minutes on, so an
 * instance outlives a runner killed outright (SIGKILL) by ten minutes at most;
 * InstanceInitiatedShutdownBehavior=terminate makes the shutdown a termination. */
#define PROBE_USER_DATA "#!/bin/sh\nshutdown -h +10 || poweroff -f\n"

enum { SECRET_KEY_ID = 0, SECRET_KEY = 1, SECRET_TOKEN = 2, SECRET_SIGNATURES = 3 };
typedef enum { MODE_SPOT, MODE_LAUNCH } probe_mode;

static struct {
    probe_mode mode;
    const char *mode_name;
    const char *instance_type;
    const char *zone;
    const char *image_id;
    const char *subnet_id;
    uint64_t interval_ms;
    uint64_t launch_timeout_s;
    uint64_t timeout_ms;
    uint64_t budget_seconds;
    const char *ca_file;
    const char *resolv_conf;
    bool sign;
} P;

static struct {
    char host[256];
    char host_header[300];
    uint16_t port;
    const char *region;
    const char *key_id, *secret, *token;
} S;

static struct sockaddr_in g_resolver;
static char g_resolver_text[160];
static lm_lines g_out;
static volatile sig_atomic_t g_stop;
static unsigned g_calls, g_calls_failed;

/* ---- inputs ---- */

static const char *env_required(const char *name) {
    const char *v = getenv(name);
    if (v == NULL || v[0] == '\0') lm_usage("%s is not set", name);
    return v;
}

static bool is_token(const char *s, size_t max, const char *extra) {
    size_t n = strlen(s);
    if (n == 0 || n > max) return false;
    for (const char *p = s; *p; p++) {
        if (!(isalnum((unsigned char)*p) || strchr(extra, *p) != NULL)) return false;
    }
    return true;
}

static void read_params(void) {
    P.mode_name = getenv("LM_PARAM_MODE");
    if (P.mode_name == NULL || P.mode_name[0] == '\0') P.mode_name = "spot_price";
    if (strcmp(P.mode_name, "spot_price") == 0) P.mode = MODE_SPOT;
    else if (strcmp(P.mode_name, "launch_ready") == 0) P.mode = MODE_LAUNCH;
    else lm_usage("parameter mode must be spot_price or launch_ready, got \"%s\"", P.mode_name);
    P.instance_type = lm_param("target_instance_type", "m7g.medium");
    if (!is_token(P.instance_type, 64, ".-")) lm_usage("parameter target_instance_type must be an instance type such as c8g.2xlarge");
    P.zone = lm_param("target_zone", "us-east-2a");
    if (!is_token(P.zone, 64, "-")) lm_usage("parameter target_zone must be an Availability Zone such as us-east-2c");
    P.image_id = getenv("LM_PARAM_IMAGE_ID");
    P.subnet_id = getenv("LM_PARAM_SUBNET_ID");
    if (P.mode == MODE_LAUNCH) {
        if (P.image_id == NULL || strncmp(P.image_id, "ami-", 4) != 0 || !is_token(P.image_id, 64, "-")) lm_usage("mode launch_ready needs LM_PARAM_IMAGE_ID, an AMI ID such as ami-0123456789abcdef0");
        if (P.subnet_id != NULL && (strncmp(P.subnet_id, "subnet-", 7) != 0 || !is_token(P.subnet_id, 64, "-"))) lm_usage("parameter subnet_id must be a subnet ID such as subnet-0123456789abcdef0");
    }
    P.interval_ms = lm_param_u64("interval_ms", "2000");
    if (P.interval_ms > 600000) lm_usage("parameter interval_ms must be at most 600000");
    P.launch_timeout_s = lm_param_u64("launch_timeout_seconds", "300");
    if (P.launch_timeout_s < 1 || P.launch_timeout_s > 3600) lm_usage("parameter launch_timeout_seconds must be between 1 and 3600");
    P.timeout_ms = lm_param_u64("timeout_ms", "5000");
    if (P.timeout_ms < 1 || P.timeout_ms > 600000) lm_usage("parameter timeout_ms must be between 1 and 600000");
    P.budget_seconds = lm_param_u64("budget_seconds", "300");
    if (P.budget_seconds < 1 || P.budget_seconds > 86400) lm_usage("parameter budget_seconds must be between 1 and 86400");
    P.ca_file = lm_param("ca_file", "/etc/pki/tls/certs/ca-bundle.crt");
    P.resolv_conf = lm_param("resolv_conf", "/etc/resolv.conf");
    const char *auth = lm_param("auth", "sigv4");
    if (strcmp(auth, "sigv4") == 0) P.sign = true;
    else if (strcmp(auth, "none") == 0) P.sign = false;
    else lm_usage("parameter auth must be sigv4 or none, got \"%s\"", auth);
}

static void read_service(void) {
    const char *endpoint = env_required("LM_SERVICE_ENDPOINT");
    if (strncmp(endpoint, "https://", 8) != 0) lm_usage("LM_SERVICE_ENDPOINT must start with https://");
    const char *h = endpoint + 8;
    const char *end = h;
    while (*end && *end != ':' && *end != '/') end++;
    size_t n = (size_t)(end - h);
    if (n == 0 || n > 253) lm_usage("LM_SERVICE_ENDPOINT has no host, or one longer than 253 bytes");
    for (const char *p = h; p < end; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '.')) lm_usage("LM_SERVICE_ENDPOINT's host must be a DNS name");
    }
    memcpy(S.host, h, n);
    S.host[n] = '\0';
    S.port = 443;
    if (*end == ':') {
        char port_text[8] = "";
        size_t k = 0;
        end++;
        while (end[k] && end[k] != '/' && k < sizeof(port_text) - 1) {
            port_text[k] = end[k];
            k++;
        }
        port_text[k] = '\0';
        if (!lm_net_parse_port(port_text, false, &S.port)) lm_usage("LM_SERVICE_ENDPOINT has a bad port");
        end += k;
    }
    if (*end == '/' && end[1] == '\0') end++;
    if (*end != '\0') lm_usage("LM_SERVICE_ENDPOINT must be https://<host>[:<port>], with no path");
    if (S.port == 443) snprintf(S.host_header, sizeof(S.host_header), "%s", S.host);
    else snprintf(S.host_header, sizeof(S.host_header), "%s:%u", S.host, S.port);

    S.region = env_required("LM_SERVICE_REGION");
    if (!is_token(S.region, 32, "-")) lm_usage("LM_SERVICE_REGION must be a Region code such as us-east-2");
    if (!P.sign) return;
    S.key_id = env_required("LM_SERVICE_AWS_ACCESS_KEY_ID");
    S.secret = env_required("LM_SERVICE_AWS_SECRET_ACCESS_KEY");
    S.token = getenv("LM_SERVICE_AWS_SESSION_TOKEN");
    if (S.token != NULL && S.token[0] == '\0') S.token = NULL;
    size_t id_len = strlen(S.key_id);
    bool id_ok = id_len >= 16 && id_len <= 128;
    for (const char *p = S.key_id; *p && id_ok; p++) id_ok = isupper((unsigned char)*p) || isdigit((unsigned char)*p);
    if (!id_ok) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID is not an access key ID (16 to 128 capital letters and digits)");
    if (strlen(S.secret) < 16) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY is shorter than any secret key (16 characters)");
    if (S.token != NULL && strlen(S.token) < 16) lm_usage("LM_SERVICE_AWS_SESSION_TOKEN is shorter than any session token (16 characters)");
    for (const char *p = S.secret; *p; p++) {
        if (*p <= ' ' || *p > '~') lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY holds a character no secret key holds");
    }
    if (!lm_secret_add(SECRET_KEY_ID, S.key_id, id_len)) lm_usage("LM_SERVICE_AWS_ACCESS_KEY_ID could be mistaken for the stream's own text");
    if (!lm_secret_add(SECRET_KEY, S.secret, strlen(S.secret))) lm_usage("LM_SERVICE_AWS_SECRET_ACCESS_KEY could be mistaken for the stream's own text");
    if (S.token != NULL && !lm_secret_add(SECRET_TOKEN, S.token, strlen(S.token))) lm_usage("LM_SERVICE_AWS_SESSION_TOKEN could be mistaken for the stream's own text");
}

/* ---- what may be printed of what was received ---- */

static bool has_key_id_pattern(const unsigned char *p, size_t len) {
    for (size_t i = 0; i + 20 <= len; i++) {
        if (p[i] != 'A' || p[i + 2] != 'I' || p[i + 3] != 'A' || (p[i + 1] != 'K' && p[i + 1] != 'S')) continue;
        size_t k = 4;
        while (k < 20 && (isupper(p[i + k]) || isdigit(p[i + k]))) k++;
        if (k == 20) return true;
    }
    return false;
}

/* Twelve digits standing alone: how an account ID appears. */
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

static bool may_print(const void *data, size_t len) { return !has_key_id_pattern(data, len) && !has_account_id(data, len); }

/* ---- the form body ---- */

typedef struct {
    char text[4096];
    size_t len;
} form;

static void form_add(form *f, const char *key, const char *value) {
    static const char digits[] = "0123456789ABCDEF";
    char buf[1024];
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)value; *p && o + 4 < sizeof(buf); p++) {
        unsigned char c = *p;
        if (isalnum(c) || c == '-' || c == '.' || c == '_' || c == '~') {
            buf[o++] = (char)c;
        } else {
            buf[o++] = '%';
            buf[o++] = digits[c >> 4];
            buf[o++] = digits[c & 15];
        }
    }
    buf[o] = '\0';
    int n = snprintf(f->text + f->len, sizeof(f->text) - f->len, "%s%s=%s", f->len ? "&" : "", key, buf);
    if (n < 0 || (size_t)n >= sizeof(f->text) - f->len) lm_die("the request body is too long");
    f->len += (size_t)n;
}

static void form_start(form *f, const char *action) {
    f->len = 0;
    f->text[0] = '\0';
    form_add(f, "Action", action);
    form_add(f, "Version", API_VERSION);
}

/* ---- one API call ---- */

typedef struct {
    const char *action;
    uint64_t t_start, t_end;
    bool responded;              /* an HTTP response was read whole */
    unsigned status;
    const char *phase, *failure; /* when not responded */
    char detail[256];
    unsigned char *body;
    size_t body_len;
    /* Copied out of the body, which the next call overwrites. Each *_len is
     * the whole length in the response: when it does not fit, the field is
     * withheld whole, never cut (a cut secret is no longer the secret
     * lm_lines' guard looks for). EC2's <Message> is never kept: it may echo
     * what was sent, a session token included. */
    char request_id[128];
    size_t request_id_len;
    char error_code[128];
    size_t error_code_len;
    char error_elements[MAX_ERROR_ELEMENTS][ELEMENT_NAME_CAP];
    size_t error_element_len[MAX_ERROR_ELEMENTS];
    unsigned error_element_count;  /* all of them, past MAX_ERROR_ELEMENTS too */
    char credential_scope[128];
    char signed_headers[1024];
} api_result;

static unsigned char g_body[BODY_CAP];
static unsigned char g_body2[BODY_CAP]; /* a second response kept while another call is made */
static unsigned char g_scratch[16384];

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

static bool starts(const unsigned char *b, size_t n, size_t i, const char *text) {
    size_t len = strlen(text);
    return n - i >= len && memcmp(b + i, text, len) == 0;
}

/* Where a scan of b resumes when b + i opens a CDATA section or a comment
 * (and, with skip_message, a <Message> element, whatever it holds): just past
 * its end, or n when it has none. Otherwise i. What is in a <Message> may echo
 * what was sent, and what is in a CDATA section or a comment is not markup:
 * neither may pass for an element. */
static size_t xml_skip(const unsigned char *b, size_t n, size_t i, bool skip_message) {
    const char *end = starts(b, n, i, "<![CDATA[") ? "]]>" : starts(b, n, i, "<!--") ? "-->" : NULL;
    if (end != NULL) {
        size_t el = strlen(end);
        for (size_t j = i + 4; j + el <= n; j++) {
            if (memcmp(b + j, end, el) == 0) return j + el;
        }
        return n;
    }
    if (skip_message && starts(b, n, i, "<Message") && n - i > 8) {
        unsigned char c = b[i + 8];
        if (c == '/' && n - i > 9 && b[i + 9] == '>') return i + 10;
        if (c != '>' && c != ' ' && c != '\t' && c != '\r' && c != '\n') return i;
        for (size_t j = i + 8; j < n;) {
            size_t k = xml_skip(b, n, j, false);
            if (k != j) {
                j = k;
            } else if (starts(b, n, j, "</Message>")) {
                return j + 10;
            } else {
                j++;
            }
        }
        return n;
    }
    return i;
}

/* The text of the first <tag>...</tag> at or after `from`, raw, into `out`
 * (cut to cap - 1 bytes); *len_out is its whole length, cut or not. False when
 * absent. A caller that prints it checks the whole length first. Nothing in a
 * CDATA section, a comment or (for any tag but Message) a <Message> element
 * is taken for the tag. */
static bool xml_text(const unsigned char *b, size_t n, const char *tag, size_t from, char *out, size_t cap, size_t *len_out, size_t *at) {
    char open[80], close_[80];
    snprintf(open, sizeof(open), "<%s>", tag);
    snprintf(close_, sizeof(close_), "</%s>", tag);
    size_t ol = strlen(open), cl = strlen(close_);
    bool skip_message = strcmp(tag, "Message") != 0;
    for (size_t i = from; i + ol <= n; i++) {
        size_t past = xml_skip(b, n, i, skip_message);
        if (past != i) {
            i = past - 1;
            continue;
        }
        if (memcmp(b + i, open, ol) != 0) continue;
        size_t s = i + ol;
        for (size_t j = s; j + cl <= n; j++) {
            size_t over = xml_skip(b, n, j, false);
            if (over != j) {
                j = over - 1;
                continue;
            }
            if (memcmp(b + j, close_, cl) != 0) continue;
            size_t len = j - s;
            if (len_out) *len_out = len;
            if (len >= cap) len = cap - 1;
            memcpy(out, b + s, len);
            out[len] = '\0';
            if (at) *at = j + cl;
            return true;
        }
        return false;
    }
    return false;
}

/* The name of every element of an error body, in order, without its value:
 * the body's shape, which a reader may know (http_get's error_elements). Of a
 * <Message>, its name alone: nothing in it, nor in a CDATA section or a
 * comment, is taken for an element. */
static void error_element_names(api_result *r) {
    const unsigned char *b = r->body;
    size_t n = r->body_len;
    for (size_t i = 0; i + 1 < n; i++) {
        size_t past = xml_skip(b, n, i, false);
        if (past != i) {
            i = past - 1;
            continue;
        }
        if (b[i] != '<' || b[i + 1] == '/' || b[i + 1] == '?' || b[i + 1] == '!') continue;
        size_t start = i + 1, end = start;
        while (end < n && b[end] != '>' && b[end] != '/' && b[end] != ' ' && b[end] != '\t' && b[end] != '\r' && b[end] != '\n' && b[end] != '<') end++;
        if (end == start || end == n || b[end] == '<') continue;
        if (r->error_element_count < MAX_ERROR_ELEMENTS) {
            unsigned k = r->error_element_count;
            size_t len = end - start;
            r->error_element_len[k] = len;
            if (len >= ELEMENT_NAME_CAP) len = ELEMENT_NAME_CAP - 1;
            memcpy(r->error_elements[k], b + start, len);
            r->error_elements[k][len] = '\0';
        }
        r->error_element_count++;
        /* A <Message>'s content is skipped whole, its name kept. */
        size_t over = xml_skip(b, n, i, true);
        i = (over != i ? over : end) - 1;
    }
}

static bool api_ok(const api_result *r) { return r->responded && r->status >= 200 && r->status < 300; }

static unsigned g_signature_number;

static void api_call_into(const form *f, const char *action, api_result *r, unsigned char *body, size_t body_cap) {
    memset(r, 0, sizeof(*r));
    r->action = action;
    g_calls++;

    /* The request, signed, before the clock. */
    static char request[16384];
    int n;
    char amz_date[17] = "";
    if (P.sign) {
        struct timespec wall;
        clock_gettime(CLOCK_REALTIME, &wall);
        struct tm utc;
        gmtime_r(&wall.tv_sec, &utc);
        strftime(amz_date, sizeof(amz_date), "%Y%m%dT%H%M%SZ", &utc);
        char payload_sha[65];
        lm_sha256_hex(f->text, f->len, payload_sha);
        lm_sigv4_header headers[4] = {
            { "content-type", CONTENT_TYPE },
            { "host", S.host_header },
            { "x-amz-date", amz_date },
            { "x-amz-security-token", S.token },
        };
        lm_sigv4_request sr = {
            .method = "POST", .canonical_uri = "/", .canonical_query = "", .headers = headers,
            .header_count = S.token != NULL ? 4 : 3, .payload_sha256 = payload_sha, .amz_date = amz_date,
            .region = S.region, .service = "ec2", .access_key_id = S.key_id, .secret_access_key = S.secret,
        };
        static lm_sigv4_result signed_;
        const char *why = lm_sigv4_sign(&sr, &signed_);
        if (why != NULL) lm_die("cannot sign the request: %s", why);
        if (!lm_secret_add(SECRET_SIGNATURES + (int)(g_signature_number++ % (LM_SECRET_SLOTS - SECRET_SIGNATURES)), signed_.signature, strlen(signed_.signature))) {
            lm_die("a signature could be mistaken for the stream's own text");
        }
        snprintf(r->credential_scope, sizeof(r->credential_scope), "%s", signed_.credential_scope);
        snprintf(r->signed_headers, sizeof(r->signed_headers), "%s", signed_.signed_headers);
        n = snprintf(request, sizeof(request),
                     "POST / HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nContent-Type: " CONTENT_TYPE "\r\n"
                     "Content-Length: %zu\r\nX-Amz-Date: %s\r\n%s%s%sAuthorization: %s\r\nConnection: close\r\n\r\n%s",
                     S.host_header, f->len, amz_date, S.token ? "X-Amz-Security-Token: " : "", S.token ? S.token : "", S.token ? "\r\n" : "",
                     signed_.authorization, f->text);
        OPENSSL_cleanse(&signed_, sizeof(signed_));
    } else {
        n = snprintf(request, sizeof(request),
                     "POST / HTTP/1.1\r\nHost: %s\r\nUser-Agent: " USER_AGENT "\r\nContent-Type: " CONTENT_TYPE "\r\n"
                     "Content-Length: %zu\r\nConnection: close\r\n\r\n%s",
                     S.host_header, f->len, f->text);
    }
    if (n < 0 || (size_t)n >= sizeof(request)) lm_die("the request is too long");

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) lm_die("socket: %s", strerror(errno));
    lm_net_timeouts(fd, P.timeout_ms);
    lm_net_nodelay(fd);
    lm_tls_conn *tls = lm_tls_new(S.host);
    if (tls == NULL) lm_die("cannot make a TLS connection object");
    lm_http_response resp;
    lm_http_init(&resp, body, body_cap, MAX_HEAD);

    r->t_start = lm_now_ns();
    uint32_t address = 0;
    const char *why = lm_net_resolve_a(&g_resolver, S.host, P.timeout_ms, &address);
    if (why != NULL) {
        r->phase = "dns";
        r->failure = "dns";
        snprintf(r->detail, sizeof(r->detail), "%s", why);
        goto done;
    }
    struct sockaddr_in peer = { .sin_family = AF_INET, .sin_port = htons(S.port) };
    peer.sin_addr.s_addr = address;
    if (connect(fd, (struct sockaddr *)&peer, sizeof(peer)) != 0) {
        int saved = errno;
        r->phase = "connect";
        r->failure = errno_failure_name(saved);
        snprintf(r->detail, sizeof(r->detail), "%s", saved == EINPROGRESS ? "not established within timeout_ms" : strerror(saved));
        goto done;
    }
    int e = lm_tls_handshake(tls, fd);
    if (e != LM_TLS_OK) {
        r->phase = "tls";
        r->failure = tls_failure_name(lm_tls_failure(tls));
        snprintf(r->detail, sizeof(r->detail), "%s", lm_tls_error_detail(tls));
        goto done;
    }
    e = lm_tls_write(tls, request, (size_t)n);
    if (e != LM_TLS_OK) {
        r->phase = "send";
        r->failure = tls_failure_name(lm_tls_failure(tls));
        snprintf(r->detail, sizeof(r->detail), "%s", lm_tls_error_detail(tls));
        goto done;
    }
    for (;;) {
        long got = lm_tls_read(tls, g_scratch, sizeof(g_scratch));
        if (got > 0) {
            size_t used = 0;
            if (resp.state == LM_HTTP_HEAD) used = lm_http_feed(&resp, g_scratch, (size_t)got);
            if (resp.state == LM_HTTP_BODY && used < (size_t)got) used += lm_http_feed(&resp, g_scratch + used, (size_t)got - used);
            if (resp.state == LM_HTTP_DONE) break;
            if (resp.state == LM_HTTP_ERROR) {
                r->phase = "response";
                r->failure = "protocol";
                snprintf(r->detail, sizeof(r->detail), "%s", resp.error);
                goto done;
            }
            continue;
        }
        if (got == 0) {
            lm_http_eof(&resp);
            if (resp.state == LM_HTTP_DONE) break;
            r->phase = "response";
            r->failure = "eof";
            snprintf(r->detail, sizeof(r->detail), "%s", resp.error ? resp.error : "the response ended early");
            goto done;
        }
        r->phase = "response";
        r->failure = tls_failure_name(lm_tls_failure(tls));
        if (r->failure != NULL && strcmp(r->failure, "eof") == 0) {
            /* A server that closes TCP without close_notify after a whole
             * response framed by length: the response stands. */
            lm_http_eof(&resp);
            if (resp.state == LM_HTTP_DONE) {
                r->failure = NULL;
                break;
            }
        }
        snprintf(r->detail, sizeof(r->detail), "%s", lm_tls_error_detail(tls));
        goto done;
    }
    r->responded = true;
    r->status = resp.status;
    r->body = resp.body;
    r->body_len = resp.body_len;

done:
    r->t_end = lm_now_ns();
    if (r->responded) lm_tls_shutdown(tls);
    close(fd);
    lm_tls_free(tls);
    if (r->responded) {
        if (!xml_text(r->body, r->body_len, "requestId", 0, r->request_id, sizeof(r->request_id), &r->request_id_len, NULL)) {
            xml_text(r->body, r->body_len, "RequestID", 0, r->request_id, sizeof(r->request_id), &r->request_id_len, NULL);
        }
        if (r->status < 200 || r->status >= 300) {
            xml_text(r->body, r->body_len, "Code", 0, r->error_code, sizeof(r->error_code), &r->error_code_len, NULL);
            error_element_names(r);
        }
    }
    lm_http_free(&resp);
    if (!api_ok(r)) g_calls_failed++;
}


static void api_call(const form *f, const char *action, api_result *r) { api_call_into(f, action, r, g_body, sizeof(g_body)); }

/* A field copied out of a response: under lm_lines' guard and filter whole,
 * or, when its whole length did not fit the copy, {"withheld_bytes": n}. A
 * field is never cut to fit: the guard finds a secret, not a piece of one. */
static void received_field(const char *key, const char *copy, size_t whole_len, size_t cap) {
    if (whole_len >= cap) {
        lm_lines_object(&g_out, key);
        lm_lines_u64(&g_out, "withheld_bytes", whole_len);
        lm_lines_close(&g_out);
        return;
    }
    lm_lines_bytes(&g_out, key, copy, whole_len);
}

/* The error code, when it is one whole (for comparisons and the checksum). */
static const char *error_code_of(const api_result *r) {
    return r->error_code_len < sizeof(r->error_code) ? r->error_code : "";
}

/* `api_call` as an event, outside any sample: what was sent (no credential)
 * and what came back (fields picked out, each under the guard). Of an error
 * response, its <Code>, its request ID and the names of its elements; never
 * its <Message>, which may echo what was sent. */
static void api_call_line(const api_result *r, unsigned sample, const char *instance_id) {
    lm_lines_begin(&g_out, api_ok(r) ? "ec2_call" : "ec2_probe_failed", r->t_end);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_str(&g_out, "action", r->action);
    lm_lines_u64(&g_out, "api_latency_ns", r->t_end - r->t_start);
    if (instance_id != NULL) lm_lines_str(&g_out, "instance_id", instance_id);
    if (r->responded) lm_lines_u64(&g_out, "status", r->status);
    else lm_lines_null(&g_out, "status");
    if (!r->responded) {
        lm_lines_str(&g_out, "phase", r->phase);
        lm_lines_str(&g_out, "failure", r->failure);
        lm_lines_bytes(&g_out, "detail", r->detail, strlen(r->detail));
    }
    if (r->request_id_len > 0) received_field("request_id", r->request_id, r->request_id_len, sizeof(r->request_id));
    if (r->error_code_len > 0) received_field("error_code", r->error_code, r->error_code_len, sizeof(r->error_code));
    if (r->error_element_count > 0) {
        lm_lines_array(&g_out, "error_elements");
        unsigned kept = r->error_element_count < MAX_ERROR_ELEMENTS ? r->error_element_count : MAX_ERROR_ELEMENTS;
        for (unsigned k = 0; k < kept; k++) {
            if (r->error_element_len[k] >= ELEMENT_NAME_CAP) {
                lm_lines_object(&g_out, NULL);
                lm_lines_u64(&g_out, "withheld_bytes", r->error_element_len[k]);
                lm_lines_close(&g_out);
            } else {
                lm_lines_bytes(&g_out, NULL, r->error_elements[k], r->error_element_len[k]);
            }
        }
        lm_lines_close(&g_out);
        if (r->error_element_count > MAX_ERROR_ELEMENTS) lm_lines_u64(&g_out, "error_elements_total", r->error_element_count);
    }
    if (P.sign && r->credential_scope[0]) {
        lm_lines_object(&g_out, "signing");
        lm_lines_str(&g_out, "algorithm", "AWS4-HMAC-SHA256");
        lm_lines_str(&g_out, "credential_scope", r->credential_scope);
        lm_lines_str(&g_out, "signed_headers", r->signed_headers);
        lm_lines_close(&g_out);
    }
    lm_lines_end(&g_out);
}

/* ---- the clock between calls ---- */

static void pause_ms(uint64_t ms) {
    struct timespec ts = { (time_t)(ms / 1000), (long)((ms % 1000) * 1000000L) };
    while (!g_stop && nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

/* ---- the samples ---- */

typedef struct {
    const char *status;
    uint64_t t0, t1;
    uint64_t api_latency_ns;
    bool has_spot;
    char spot_price[32];
    int offering;                /* -1: unknown */
    bool has_running;
    uint64_t launch_to_running_ns;
    unsigned polls;
    bool capacity_error;
    char instance_id[32];
    char last_state[32];
} sample_result;

static uint64_t g_checksum = LM_FNV64_OFFSET;
static unsigned g_launched, g_terminated, g_capacity_errors;
static bool g_terminate_failed;

static void spot_sample(unsigned sample, sample_result *s) {
    form f;
    api_result price, offer;
    char start[32];
    time_t now = time(NULL);
    struct tm utc;
    gmtime_r(&now, &utc);
    strftime(start, sizeof(start), "%Y-%m-%dT%H:%M:%SZ", &utc);

    s->t0 = lm_now_ns();
    form_start(&f, "DescribeSpotPriceHistory");
    form_add(&f, "AvailabilityZone", P.zone);
    form_add(&f, "InstanceType.1", P.instance_type);
    form_add(&f, "ProductDescription.1", "Linux/UNIX");
    form_add(&f, "StartTime", start);
    api_call_into(&f, "DescribeSpotPriceHistory", &price, g_body2, sizeof(g_body2));
    form_start(&f, "DescribeInstanceTypeOfferings");
    form_add(&f, "LocationType", "availability-zone");
    form_add(&f, "Filter.1.Name", "instance-type");
    form_add(&f, "Filter.1.Value.1", P.instance_type);
    form_add(&f, "Filter.2.Name", "location");
    form_add(&f, "Filter.2.Value.1", P.zone);
    api_call(&f, "DescribeInstanceTypeOfferings", &offer);
    s->t1 = lm_now_ns();
    s->api_latency_ns = s->t1 - s->t0;

    s->offering = -1;
    if (api_ok(&price)) {
        /* The first item for this zone and type: EC2 lists the newest first. */
        size_t at = 0;
        char item_zone[64], item_type[64], price_text[32];
        while (xml_text(price.body, price.body_len, "instanceType", at, item_type, sizeof(item_type), NULL, &at)) {
            size_t z = at, p = at;
            if (!xml_text(price.body, price.body_len, "spotPrice", p, price_text, sizeof(price_text), NULL, NULL)) break;
            if (!xml_text(price.body, price.body_len, "availabilityZone", z, item_zone, sizeof(item_zone), NULL, NULL)) break;
            if (strcmp(item_type, P.instance_type) == 0 && strcmp(item_zone, P.zone) == 0) {
                bool numeric = price_text[0] != '\0';
                for (const char *c = price_text; *c; c++) numeric = numeric && (isdigit((unsigned char)*c) || *c == '.');
                if (numeric) {
                    snprintf(s->spot_price, sizeof(s->spot_price), "%s", price_text);
                    s->has_spot = true;
                }
                break;
            }
        }
    }
    if (api_ok(&offer)) {
        char want_type[96], want_zone[96];
        snprintf(want_type, sizeof(want_type), "<instanceType>%s</instanceType>", P.instance_type);
        snprintf(want_zone, sizeof(want_zone), "<location>%s</location>", P.zone);
        bool t = memmem(offer.body, offer.body_len, want_type, strlen(want_type)) != NULL;
        bool z = memmem(offer.body, offer.body_len, want_zone, strlen(want_zone)) != NULL;
        s->offering = t && z ? 1 : 0;
    }
    s->status = api_ok(&price) && api_ok(&offer) ? "ok" : "error";
    if (s->has_spot) g_checksum = lm_fnv1a64(g_checksum, s->spot_price, strlen(s->spot_price));
    g_checksum = lm_fnv1a64_u64(g_checksum, (uint64_t)(s->offering + 1));

    lm_lines_begin(&g_out, "sample_started", s->t0);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_bool(&g_out, "warmup", sample == 0);
    lm_lines_u64(&g_out, "repetitions", 1);
    lm_lines_end(&g_out);
    lm_lines_begin(&g_out, "sample_ended", s->t1);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_end(&g_out);
    api_call_line(&price, sample, NULL);
    api_call_line(&offer, sample, NULL);
}

static bool valid_instance_id(const char *id) {
    size_t n = strlen(id);
    if (n < 10 || n > 19 || strncmp(id, "i-", 2) != 0) return false;
    for (size_t i = 2; i < n; i++) {
        if (!isxdigit((unsigned char)id[i])) return false;
    }
    return true;
}

/* Terminates `id`, trying a few times; writes `ec2_terminate`. */
static void terminate(const char *id, unsigned sample) {
    form f;
    api_result r;
    bool done = false;
    char state[32] = "";
    for (int attempt = 0; attempt < TERMINATE_TRIES && !done; attempt++) {
        if (attempt > 0) {
            struct timespec ts = { 1, 0 };
            nanosleep(&ts, NULL);
        }
        form_start(&f, "TerminateInstances");
        form_add(&f, "InstanceId.1", id);
        api_call(&f, "TerminateInstances", &r);
        api_call_line(&r, sample, id);
        if (api_ok(&r)) {
            size_t at = 0;
            char cur[256] = "";
            /* <currentState><code>32</code><name>shutting-down</name></currentState> */
            if (xml_text(r.body, r.body_len, "currentState", 0, cur, sizeof(cur), NULL, &at)) {
                xml_text((const unsigned char *)cur, strlen(cur), "name", 0, state, sizeof(state), NULL, NULL);
            }
            done = strcmp(state, "shutting-down") == 0 || strcmp(state, "terminated") == 0;
        }
    }
    lm_lines_begin(&g_out, "ec2_terminate", lm_now_ns());
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_str(&g_out, "instance_id", id);
    lm_lines_bool(&g_out, "confirmed", done);
    lm_lines_str(&g_out, "state", state);
    lm_lines_end(&g_out);
    if (done) g_terminated++;
    else g_terminate_failed = true;
}

/* Whether a RunInstances that gave no instance ID may have launched one all
 * the same: a 2xx whose instance ID could not be read; a request sent whose
 * response was lost or unreadable; a server error other than a capacity
 * refusal. Not a request that never left (DNS, connect, TLS), nor one EC2
 * refused (4xx, InsufficientInstanceCapacity). */
static bool may_have_launched(const api_result *r) {
    if (api_ok(r)) return true;
    if (!r->responded) return r->phase != NULL && (strcmp(r->phase, "send") == 0 || strcmp(r->phase, "response") == 0);
    return r->status >= 500 && strcmp(error_code_of(r), "InsufficientInstanceCapacity") != 0;
}

/* Sleeps `ms`, signals or not: a reconciliation is finished even on SIGTERM. */
static void pause_always_ms(uint64_t ms) {
    struct timespec ts = { (time_t)(ms / 1000), (long)((ms % 1000) * 1000000L) };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

/* After a RunInstances whose outcome is unknown (may_have_launched): finds
 * every instance launched with its client token and terminates it. EC2's
 * reads lag its writes, so an empty answer is asked again, RECONCILE_TRIES
 * times in all, interval_ms apart and doubling (each pause at most
 * RECONCILE_MAX_PAUSE_MS). When no instance was found, or one found was not
 * confirmed terminating, the outcome stays unknown: g_terminate_failed, which
 * stops the Run before any other launch and makes it exit 1. Writes
 * `ec2_reconcile`. */
static void reconcile_client_token(const char *token, unsigned sample) {
    form f;
    api_result r;
    unsigned tries = 0, found = 0, confirmed_before = g_terminated;
    bool answered = false;
    uint64_t pause = P.interval_ms > 0 ? P.interval_ms : 1;
    if (pause > RECONCILE_MAX_PAUSE_MS) pause = RECONCILE_MAX_PAUSE_MS; /* the first pause too */
    for (; tries < RECONCILE_TRIES && found == 0; tries++) {
        if (tries > 0) {
            pause_always_ms(pause);
            pause = pause * 2 > RECONCILE_MAX_PAUSE_MS ? RECONCILE_MAX_PAUSE_MS : pause * 2;
        }
        form_start(&f, "DescribeInstances");
        form_add(&f, "Filter.1.Name", "client-token");
        form_add(&f, "Filter.1.Value.1", token);
        api_call(&f, "DescribeInstances", &r);
        api_call_line(&r, sample, NULL);
        if (!api_ok(&r)) continue;
        answered = true;
        /* The IDs first: terminate() makes calls of its own, which overwrite the body. */
        char ids[RECONCILE_MAX_INSTANCES][32];
        size_t at = 0;
        char id[64];
        while (found < RECONCILE_MAX_INSTANCES && xml_text(r.body, r.body_len, "instanceId", at, id, sizeof(id), NULL, &at)) {
            if (!valid_instance_id(id)) continue;
            bool seen = false;
            for (unsigned k = 0; k < found; k++) seen = seen || strcmp(ids[k], id) == 0;
            if (!seen) snprintf(ids[found++], sizeof(ids[0]), "%s", id);
        }
        for (unsigned k = 0; k < found; k++) {
            g_launched++;
            terminate(ids[k], sample);
        }
    }
    bool confirmed = found > 0 && g_terminated - confirmed_before == found;
    if (!confirmed) g_terminate_failed = true;
    lm_lines_begin(&g_out, "ec2_reconcile", lm_now_ns());
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_str(&g_out, "client_token", token);
    lm_lines_u64(&g_out, "lookups", tries);
    lm_lines_bool(&g_out, "answered", answered);
    lm_lines_u64(&g_out, "instances_found", found);
    lm_lines_bool(&g_out, "confirmed", confirmed);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
}

static void launch_sample(unsigned sample, sample_result *s) {
    form f;
    api_result run;
    unsigned char raw[16];
    char token[40];
    if (getrandom(raw, sizeof(raw), 0) != sizeof(raw)) lm_die("getrandom: %s", strerror(errno));
    snprintf(token, sizeof(token), "lm-");
    for (int i = 0; i < 16; i++) snprintf(token + 3 + 2 * i, 3, "%02x", raw[i]);

    form_start(&f, "RunInstances");
    form_add(&f, "ImageId", P.image_id);
    form_add(&f, "InstanceType", P.instance_type);
    form_add(&f, "MinCount", "1");
    form_add(&f, "MaxCount", "1");
    form_add(&f, "ClientToken", token);
    /* Its own end, if this process cannot end it: a shutdown at boot + 10
     * minutes, which this behaviour makes a termination. */
    form_add(&f, "InstanceInitiatedShutdownBehavior", "terminate");
    char user_data[4 * ((sizeof(PROBE_USER_DATA) - 1 + 2) / 3) + 1];
    lm_base64(PROBE_USER_DATA, sizeof(PROBE_USER_DATA) - 1, user_data);
    form_add(&f, "UserData", user_data);
    if (P.subnet_id != NULL) form_add(&f, "SubnetId", P.subnet_id);
    else form_add(&f, "Placement.AvailabilityZone", P.zone);
    form_add(&f, "TagSpecification.1.ResourceType", "instance");
    form_add(&f, "TagSpecification.1.Tag.1.Key", "ledgermath");
    form_add(&f, "TagSpecification.1.Tag.1.Value", "ec2_launch_probe");

    s->offering = -1;
    s->t0 = lm_now_ns();
    api_call(&f, "RunInstances", &run);
    s->api_latency_ns = run.t_end - run.t_start;
    s->t1 = run.t_end;
    bool have_id = false;
    if (api_ok(&run)) {
        have_id = xml_text(run.body, run.body_len, "instanceId", 0, s->instance_id, sizeof(s->instance_id), NULL, NULL) && valid_instance_id(s->instance_id);
        if (!have_id) s->instance_id[0] = '\0';
    }
    if (!api_ok(&run)) {
        s->capacity_error = run.responded && strcmp(error_code_of(&run), "InsufficientInstanceCapacity") == 0;
        s->status = s->capacity_error ? "capacity_error" : "error";
        if (s->capacity_error) g_capacity_errors++;
    } else if (!have_id) {
        s->status = "error";
    } else {
        g_launched++;
        s->status = "timeout";
        uint64_t deadline = s->t0 + P.launch_timeout_s * 1000000000ULL;
        static api_result poll[4096];
        unsigned polls = 0;
        while (!g_stop && lm_now_ns() < deadline && polls < sizeof(poll) / sizeof(poll[0])) {
            pause_ms(P.interval_ms);
            if (g_stop) break;
            api_result *r = &poll[polls++];
            form_start(&f, "DescribeInstances");
            form_add(&f, "InstanceId.1", s->instance_id);
            api_call(&f, "DescribeInstances", r);
            if (!api_ok(r)) continue; /* InvalidInstanceID.NotFound for a moment after launch is normal */
            char st[256] = "";
            if (xml_text(r->body, r->body_len, "instanceState", 0, st, sizeof(st), NULL, NULL)) {
                xml_text((const unsigned char *)st, strlen(st), "name", 0, s->last_state, sizeof(s->last_state), NULL, NULL);
            }
            if (strcmp(s->last_state, "running") == 0) {
                s->has_running = true;
                s->t1 = r->t_end;
                s->launch_to_running_ns = s->t1 - s->t0;
                s->status = "ok";
                break;
            }
            if (strcmp(s->last_state, "shutting-down") == 0 || strcmp(s->last_state, "terminated") == 0 || strcmp(s->last_state, "stopped") == 0) {
                s->status = "ended_before_running";
                s->t1 = r->t_end;
                break;
            }
        }
        if (g_stop && !s->has_running) s->status = "interrupted";
        if (!s->has_running && strcmp(s->status, "timeout") == 0) s->t1 = lm_now_ns();
        s->polls = polls;

        lm_lines_begin(&g_out, "sample_started", s->t0);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_bool(&g_out, "warmup", false);
        lm_lines_u64(&g_out, "repetitions", 1);
        lm_lines_end(&g_out);
        lm_lines_begin(&g_out, "sample_ended", s->t1);
        lm_lines_u64(&g_out, "sample", sample);
        lm_lines_end(&g_out);
        api_call_line(&run, sample, s->instance_id);
        for (unsigned i = 0; i < polls; i++) {
            /* The polls that failed, each; the ones that answered, as a count. */
            if (!api_ok(&poll[i])) api_call_line(&poll[i], sample, s->instance_id);
        }
        lm_lines_flush(&g_out);
        terminate(s->instance_id, sample);
        g_checksum = lm_fnv1a64(g_checksum, s->instance_id, strlen(s->instance_id));
        g_checksum = lm_fnv1a64(g_checksum, s->last_state, strlen(s->last_state));
        return;
    }

    lm_lines_begin(&g_out, "sample_started", s->t0);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_bool(&g_out, "warmup", false);
    lm_lines_u64(&g_out, "repetitions", 1);
    lm_lines_end(&g_out);
    lm_lines_begin(&g_out, "sample_ended", s->t1);
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_end(&g_out);
    api_call_line(&run, sample, NULL);
    lm_lines_flush(&g_out);
    g_checksum = lm_fnv1a64(g_checksum, error_code_of(&run), strlen(error_code_of(&run)));
    if (may_have_launched(&run)) reconcile_client_token(token, sample);
}

static void probe_line(const sample_result *s, unsigned sample) {
    lm_lines_begin(&g_out, "ec2_probe", lm_now_ns());
    lm_lines_u64(&g_out, "sample", sample);
    lm_lines_str(&g_out, "mode", P.mode_name);
    lm_lines_str(&g_out, "target_instance_type", P.instance_type);
    lm_lines_str(&g_out, "target_zone", P.zone);
    lm_lines_u64(&g_out, "api_latency_ns", s->api_latency_ns);
    if (s->has_spot) lm_lines_str(&g_out, "spot_price_usd", s->spot_price);
    else lm_lines_null(&g_out, "spot_price_usd");
    if (s->offering >= 0) lm_lines_bool(&g_out, "offering_available", s->offering == 1);
    else lm_lines_null(&g_out, "offering_available");
    if (s->has_running) lm_lines_u64(&g_out, "launch_to_running_ns", s->launch_to_running_ns);
    else lm_lines_null(&g_out, "launch_to_running_ns");
    lm_lines_bool(&g_out, "capacity_error", s->capacity_error);
    if (P.mode == MODE_LAUNCH) {
        if (s->instance_id[0]) lm_lines_str(&g_out, "instance_id", s->instance_id);
        else lm_lines_null(&g_out, "instance_id");
        lm_lines_u64(&g_out, "polls", s->polls);
        lm_lines_str(&g_out, "last_state", s->last_state);
    }
    lm_lines_str(&g_out, "status", s->status);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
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

/* Before anything reads the credentials: no core file, and no other process
 * of this user may read this one's memory (ptrace, /proc/<pid>/mem), as
 * http_get does. */
static void protect_memory(void) {
    struct rlimit none = { 0, 0 };
    if (setrlimit(RLIMIT_CORE, &none) != 0) lm_die("setrlimit(RLIMIT_CORE): %s", strerror(errno));
    if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) lm_die("prctl(PR_SET_DUMPABLE): %s", strerror(errno));
}

int main(int argc, char **argv) {
    protect_memory();
    signal(SIGPIPE, SIG_IGN);
    lm_start(argc, argv);
    read_params();
    read_service();
    unsigned counted = lm_net_counted_samples();
    unsigned warmup = P.mode == MODE_SPOT ? 1 : 0;
    unsigned total = warmup + counted;

    if (!lm_net_read_resolver(P.resolv_conf, &g_resolver, g_resolver_text, sizeof(g_resolver_text))) {
        lm_die("%s has no IPv4 nameserver line, or cannot be read", P.resolv_conf);
    }
    unsigned char ca_sha256[32];
    sha256_file(P.ca_file, ca_sha256);
    char err[512];
    if (!lm_tls_init(P.ca_file, err, sizeof(err))) lm_die("%s", err);
    lm_lines_init(&g_out);
    lm_lines_set_filter(may_print);

    /* From here a signal ends the Run in order: the instance in flight is
     * terminated and the stream is finished. */
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_str(&g_out, "mode", P.mode_name);
    lm_lines_str(&g_out, "target_instance_type", P.instance_type);
    lm_lines_str(&g_out, "target_zone", P.zone);
    lm_lines_str(&g_out, "region", S.region);
    lm_lines_str(&g_out, "host", S.host);
    lm_lines_u64(&g_out, "port", S.port);
    lm_lines_str(&g_out, "api_version", API_VERSION);
    lm_lines_str(&g_out, "auth", P.sign ? "sigv4" : "none");
    lm_lines_str(&g_out, "tls_library", lm_tls_library());
    lm_lines_str(&g_out, "tls_library_source_sha256", LM_AWS_LC_SHA256);
    lm_lines_hex(&g_out, "ca_file_sha256", ca_sha256, 32);
    lm_lines_u64(&g_out, "ca_certificates_loaded", lm_tls_ca_loaded());
    lm_lines_str(&g_out, "resolver", g_resolver_text);
    lm_lines_u64(&g_out, "warmup_samples", warmup);
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);

    static lm_hist hist;
    lm_hist_init(&hist);
    const char *ended_early = NULL;
    uint64_t start = lm_now_ns();
    uint64_t budget_ns = P.budget_seconds * 1000000000ULL;
    unsigned sample = 0;
    bool any_failed = false;
    for (; sample < total; sample++) {
        if (g_terminate_failed) {
            /* An instance this Run launched, or may have, is not confirmed
             * ending: no other is launched; the Run ends, and exits 1. */
            ended_early = "instance_not_confirmed_terminating";
            break;
        }
        if (g_stop) {
            ended_early = "signal";
            break;
        }
        if (sample > 0 && P.mode == MODE_SPOT) pause_ms(P.interval_ms);
        if (lm_now_ns() - start >= budget_ns) {
            ended_early = "budget";
            break;
        }
        sample_result s;
        memset(&s, 0, sizeof(s));
        if (P.mode == MODE_SPOT) spot_sample(sample, &s);
        else launch_sample(sample, &s);
        probe_line(&s, sample);
        bool ok = strcmp(s.status, "ok") == 0;
        if (!ok) any_failed = true;
        if (sample >= warmup && ok) lm_hist_add(&hist,P.mode == MODE_SPOT ? s.api_latency_ns : s.launch_to_running_ns);
    }

    lm_lines_flush(&g_out);
    lm_hist_emit_any("ec2_probe_latency", &hist);
    lm_lines_begin(&g_out, "observed", lm_now_ns());
    lm_lines_object(&g_out, "values");
    lm_lines_u64(&g_out, "calls_made", g_calls);
    lm_lines_u64(&g_out, "calls_failed", g_calls_failed);
    lm_lines_u64(&g_out, "instances_launched", g_launched);
    lm_lines_u64(&g_out, "instances_terminated", g_terminated);
    lm_lines_u64(&g_out, "capacity_errors", g_capacity_errors);
    lm_lines_u64(&g_out, "samples_not_made", total - sample);
    if (ended_early != NULL) lm_lines_str(&g_out, "ended_early", ended_early);
    else lm_lines_null(&g_out, "ended_early");
    lm_lines_u64(&g_out, "lines_withheld", lm_lines_withheld_lines());
    lm_lines_u64(&g_out, "fields_withheld", lm_lines_withheld_fields());
    lm_lines_end(&g_out);
    lm_lines_flush(&g_out);
    g_checksum = lm_fnv1a64_u64(g_checksum, ((uint64_t)g_launched << 32) | g_capacity_errors);
    lm_net_verified(g_checksum);
    lm_finish();
    if (g_terminate_failed) {
        fprintf(stderr, "error: an instance this Run launched, or may have launched, was not confirmed terminating; no other was launched; check the account\n");
        return 1;
    }
    if (sample == 0) return 4; /* no sample at all: nothing was measured */
    return (any_failed || ended_early != NULL) ? 4 : 0;
}
