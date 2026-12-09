#!/usr/bin/env python3
"""Local HTTPS + DNS stand-in for S3 benchmarks (http_get key pools & s3express,
http_head, http_put plain/conditional CAS, and s3_throughput concurrent GETs).

    python3 -I tests/s3-benchmarks/standin.py DIR [--bind ADDRESS]

Listens on localhost UDP (DNS) and TCP (TLS 1.2/1.3 HTTPS), prints one JSON
line with {address, dns_port, https_port, ca_file, requests, domain}, and
serves until stdin closes or killed.
"""

import base64
import datetime
import hashlib
import json
import os
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time

MASK = (1 << 64) - 1
SEED = 0x8D6D2F9D5F9D1B37
DOMAIN = "s3.lm.test"
CANONICAL = "s3-r-w.lm.test"


def mix64(x):
    x ^= x >> 30
    x = (x * 0xBF58476D1CE4E5B9) & MASK
    x ^= x >> 27
    x = (x * 0x94D049BB133111EB) & MASK
    x ^= x >> 31
    return x


_fixtures = {}
_fixtures_lock = threading.Lock()


MAX_CACHED_FIXTURE_BYTES = 64 * 1024 * 1024


def fixture_range(offset, size):
    """Generates deterministic mix64 Fixture bytes for [offset, offset + size) on the fly."""
    if size <= 0:
        return b""
    first_word = offset & ~7
    lead = offset - first_word
    total = lead + size
    words = (total + 7) // 8
    data = bytearray(words * 8)
    for i in range(words):
        struct.pack_into("<Q", data, i * 8, mix64((first_word + i * 8) ^ SEED))
    return bytes(data[lead:lead + size])


def fixture(size):
    with _fixtures_lock:
        if size not in _fixtures:
            body = fixture_range(0, size)
            digest = hashlib.sha256(body).digest()
            _fixtures[size] = (body, base64.b64encode(digest))
        return _fixtures[size]


def openssl(*arguments):
    subprocess.run(["openssl"] + list(arguments), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def make_certs(directory):
    ca_key = os.path.join(directory, "ca.key")
    ca_cert = os.path.join(directory, "ca.pem")
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", ca_key, "-out", ca_cert, "-days", "2", "-subj", "/CN=LedgerMath S3 stand-in CA",
            "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    srv_key = os.path.join(directory, "srv.key")
    srv_csr = os.path.join(directory, "srv.csr")
    srv_cert = os.path.join(directory, "srv.pem")
    ext = os.path.join(directory, "srv.ext")
    with open(ext, "w", encoding="ascii") as f:
        f.write("subjectAltName=DNS:*.%s\nbasicConstraints=critical,CA:FALSE\n"
                "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n" % DOMAIN)
    openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", srv_key, "-out", srv_csr, "-subj", "/CN=*." + DOMAIN)
    openssl("x509", "-req", "-in", srv_csr, "-CA", ca_cert, "-CAkey", ca_key,
            "-CAcreateserial", "-out", srv_cert, "-days", "2", "-extfile", ext)
    with open(srv_cert, "a", encoding="ascii") as out, open(ca_cert, encoding="ascii") as inp:
        out.write(inp.read())
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(srv_cert, srv_key)
    ctx.set_alpn_protocols(["http/1.1"])
    return ctx, ca_cert


# ---- DNS ----

def read_name(message, at):
    labels = []
    while True:
        length = message[at]
        if length == 0:
            return ".".join(labels), at + 1
        labels.append(message[at + 1:at + 1 + length].decode("ascii", "replace"))
        at += 1 + length


def encode_name(name):
    out = b""
    for label in name.rstrip(".").split("."):
        out += bytes([len(label)]) + label.encode("ascii")
    return out + b"\x00"


def scenario_of(name):
    return name.rstrip(".").split(".")[0].lower()


def dns_reply(query, own_address):
    ident, flags = struct.unpack("!HH", query[:4])
    qname, after = read_name(query, 12)
    question = query[12:after + 4]
    rd = flags & 0x0100
    target = encode_name(CANONICAL)
    answers = b"\xc0\x0c" + struct.pack("!HHIH", 5, 1, 300, len(target)) + target
    target_offset = 12 + len(question) + 12
    second = "127.0.0.2" if scenario_of(qname) == "multivip" else "127.0.0.3"
    for address in (own_address, second):
        answers += struct.pack("!HHHIH", 0xC000 | target_offset, 1, 1, 5, 4) + socket.inet_aton(address)
    hdr = struct.pack("!HHHHHH", ident, 0x8080 | rd, 1, 3, 0, 0)
    return hdr + question + answers


# "slowreconnect": the first SLOW_AFTER DNS queries and TLS handshakes of the
# scenario (each s3_throughput worker's connection before sample 0) are
# answered at once, every later one after SLOW_SECONDS; its first GET trickles
# (as "trickle"), every later one is answered at once with Connection: close.
SLOW_AFTER = 2
SLOW_SECONDS = 0.9
_slow_counts = {"dns": 0, "handshake": 0, "get": 0}

# "busy503": the first BUSY_FIRST GETs of the scenario are answered 503 with
# Content-Length: 0 (a response that ends at its headers), every later one as "ok".
BUSY_FIRST = 20
_busy_count = [0]

SLOWREAD_BYTES = 16384
SLOWREAD_SECONDS = 0.05


def slow_turn(what):
    """The number of this DNS query, handshake or GET of "slowreconnect", from 1."""
    with _state_lock:
        _slow_counts[what] += 1
        return _slow_counts[what]


def serve_dns(sock, own_address):
    while True:
        try:
            query, peer = sock.recvfrom(512)
            reply = dns_reply(query, own_address)
            if scenario_of(read_name(query, 12)[0]) == "slowreconnect" and slow_turn("dns") > SLOW_AFTER:
                threading.Timer(SLOW_SECONDS, sock.sendto, args=(reply, peer)).start()
                continue
            sock.sendto(reply, peer)
        except Exception as err:
            print("s3 standin dns: %r" % err, file=sys.stderr, flush=True)


# ---- HTTPS ----

_log_lock = threading.Lock()
_state_lock = threading.Lock()
_req_seq = 0
_objects = {}  # target -> {"etag": str, "version": int, "size": int}


def next_req_id():
    global _req_seq
    with _state_lock:
        _req_seq += 1
        return _req_seq


def log_request(path, record):
    with _log_lock, open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record) + "\n")


def header(request, name):
    for key, value in request["headers"]:
        if key.lower() == name:
            return value
    return None


def http_date():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")


def chunked(body, piece_bytes=16384):
    parts = []
    for start in range(0, len(body), piece_bytes):
        piece = body[start:start + piece_bytes]
        parts.append(b"%x\r\n" % len(piece) + piece + b"\r\n")
    parts.append(b"0\r\n\r\n")
    return b"".join(parts)


def read_request(conn, buffered):
    while b"\r\n\r\n" not in buffered:
        data = conn.recv(65536)
        if not data:
            return None, b""
        buffered += data
    head, rest = buffered.split(b"\r\n\r\n", 1)
    lines = head.decode("latin-1").split("\r\n")
    method, target, version = lines[0].split(" ", 2)
    headers = []
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers.append([k, v.strip()])
    req = {"method": method, "target": target, "version": version, "headers": headers}
    cl_str = header(req, "content-length")
    body = b""
    # "slowread": a receiver that takes the body SLOWREAD_BYTES every
    # SLOWREAD_SECONDS, so a large PUT's every write makes a little progress
    # and no socket timeout of the sender's ever ends it.
    slow = scenario_of((header(req, "host") or "").split(":")[0]) == "slowread"
    if cl_str is not None:
        cl = int(cl_str)
        chunks = []
        have = 0
        if rest:
            take = min(len(rest), cl)
            chunks.append(rest[:take])
            rest = rest[take:]
            have = take
        while have < cl:
            if slow:
                time.sleep(SLOWREAD_SECONDS)
            more = conn.recv(min(SLOWREAD_BYTES if slow else 65536, cl - have))
            if not more:
                return None, b""
            chunks.append(more)
            have += len(more)
        body = b"".join(chunks)
    req["body"] = body
    return req, rest


def infer_object_size(target):
    parts = [p for p in target.split("/") if p]
    if not parts:
        return 4096
    # Aged key: <prefix>/<size>/<YYYY-MM-DD>/<slot>/<index>
    # (e.g. http_get/v1/aged/4096/2026-11-30/reused-r3/0000)
    if len(parts) >= 4 and parts[-1].isdigit() and len(parts[-1]) == 4 and parts[-4].isdigit():
        return int(parts[-4])
    # Pooled key: <prefix>/<size>/<index> (e.g. http_get/v1/4096/0003 or s3_throughput/v1/pool/single/65536/003)
    if len(parts) >= 2 and parts[-1].isdigit() and len(parts[-1]) in (3, 4) and parts[-2].isdigit():
        return int(parts[-2])
    if parts[-1].isdigit():
        return int(parts[-1])
    return 4096


def xml_error(status, reason, code, message, request_id, extra="", head_only=False):
    body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Error><Code>%s</Code><Message>%s</Message>%s<RequestId>%s</RequestId>'
            '<HostId>c3RhbmQtaW4=</HostId></Error>' % (code, message, extra, request_id)).encode("utf-8")
    head = ("HTTP/1.1 %d %s\r\nx-amz-request-id: %s\r\nx-amz-id-2: c3RhbmQtaW4=\r\n"
            "Content-Type: application/xml\r\nContent-Length: %d\r\nDate: %s\r\n"
            "Server: ledgermath-s3-standin\r\n\r\n" % (status, reason, request_id, len(body), http_date())).encode("ascii")
    return head if head_only else head + body


def handle_request(conn, req, log_path, conn_reqs=1):
    host = header(req, "host") or ""
    what = scenario_of(host.split(":")[0])
    num = next_req_id()
    request_id = "S3STANDIN%09d" % num
    method = req["method"]
    target = req["target"]
    req_body = req.pop("body")

    log_entry = {
        "method": method,
        "target": target,
        "headers": req["headers"],
        "scenario": what,
        "number": num,
        "body_len": len(req_body),
        "server_ip": conn.getsockname()[0],
    }
    if req_body:
        log_entry["body_sha256"] = hashlib.sha256(req_body).hexdigest()
        log_entry["body_md5"] = hashlib.md5(req_body).hexdigest()
    log_request(log_path, log_entry)

    # Echo credentials back in an error body (tests secret-guard for sigv4 + s3express).
    if what == "echo":
        auth = header(req, "authorization") or ""
        key_id = auth.split("Credential=", 1)[-1].split("/", 1)[0]
        sig = auth.rsplit("Signature=", 1)[-1]
        tok = header(req, "x-amz-s3session-token") or header(req, "x-amz-security-token") or ""
        extra = "<AWSAccessKeyId>%s</AWSAccessKeyId><Token>%s</Token><SignatureProvided>%s</SignatureProvided>" % (key_id, tok, sig)
        conn.sendall(xml_error(403, "Forbidden", "SignatureDoesNotMatch", "Signature mismatch",
                               request_id, extra=extra, head_only=(method == "HEAD")))
        return True

    if what == "forbidden":
        conn.sendall(xml_error(403, "Forbidden", "AccessDenied", "Access Denied",
                               request_id, head_only=(method == "HEAD")))
        return True

    if method == "PUT":
        # Verify payload SHA-256 headers if provided.
        actual_sha = hashlib.sha256(req_body).digest()
        actual_hex = actual_sha.hex()
        actual_b64 = base64.b64encode(actual_sha).decode("ascii")
        hdr_hex = header(req, "x-amz-content-sha256")
        hdr_b64 = header(req, "x-amz-checksum-sha256")
        if (hdr_hex and hdr_hex != actual_hex) or (hdr_b64 and hdr_b64 != actual_b64):
            conn.sendall(xml_error(400, "Bad Request", "BadDigest", "Content-SHA256 mismatch", request_id))
            return True

        if_none_match = header(req, "if-none-match")
        if_match = header(req, "if-match")

        with _state_lock:
            existing = _objects.get(target)
            if if_none_match == "*":
                if what == "precondfail" or existing is not None:
                    conn.sendall(xml_error(412, "Precondition Failed", "PreconditionFailed",
                                           "At least one of the pre-conditions you specified did not hold", request_id))
                    return True
            if if_match is not None:
                if what == "casconflict" and existing is not None and existing["version"] >= 2:
                    conn.sendall(xml_error(412, "Precondition Failed", "PreconditionFailed",
                                           "At least one of the pre-conditions you specified did not hold", request_id))
                    return True
                if existing is None or existing["etag"] != if_match:
                    conn.sendall(xml_error(412, "Precondition Failed", "PreconditionFailed",
                                           "At least one of the pre-conditions you specified did not hold", request_id))
                    return True
            ver = (existing["version"] + 1) if existing is not None else 1
            # As S3 makes the ETag of a single-part PUT under SSE-S3: the MD5 of
            # the bytes, nothing else. The same bytes again keep the same ETag.
            etag = '"%s"' % hashlib.md5(req_body).hexdigest()
            _objects[target] = {"etag": etag, "version": ver, "size": len(req_body)}

        conn_hdr = "Connection: close\r\n" if what == "close" else ""
        head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nx-amz-id-2: c3RhbmQtaW4=\r\n"
                "Date: %s\r\nETag: %s\r\nx-amz-checksum-sha256: %s\r\n"
                "%sContent-Length: 0\r\nServer: ledgermath-s3-standin\r\n\r\n"
                % (request_id, http_date(), etag, actual_b64, conn_hdr)).encode("ascii")
        conn.sendall(head)
        return what != "close"

    # GET or HEAD
    size = infer_object_size(target)
    etag = '"%s"' % hashlib.md5(target.encode("utf-8")).hexdigest()
    conn_hdr = b"Connection: close\r\n" if what == "close" else b""

    if method == "GET":
        range_hdr = header(req, "range")
        if range_hdr and what not in ("ignorerange", "busy503", "always503", "slowreconnect", "trickle", "chunked"):
            if not range_hdr.startswith("bytes=") or "-" not in range_hdr:
                conn.sendall(xml_error(416, "Range Not Satisfiable", "InvalidRange", "Invalid Range", request_id))
                return True
            rs_str, re_str = range_hdr[6:].split("-", 1)
            rs = int(rs_str)
            re_end = int(re_str) if re_str else size - 1
            if rs < 0 or re_end >= size or rs > re_end:
                conn.sendall(xml_error(416, "Range Not Satisfiable", "InvalidRange", "Invalid Range", request_id))
                return True
            if what == "failsecond" and rs > 0:
                conn.sendall(("HTTP/1.1 503 Slow Down\r\nx-amz-request-id: %s\r\nx-amz-id-2: c3RhbmQtaW4=\r\n"
                              "Date: %s\r\nContent-Length: 0\r\nServer: ledgermath-s3-standin\r\n\r\n"
                              % (request_id, http_date())).encode("ascii"))
                return True
            if what == "slowslice" and rs == 0:
                time.sleep(0.06)
            piece_len = re_end - rs + 1
            cr = ("bytes 0-10/%d" % size) if what == "badcrange" else ("bytes %d-%d/%d" % (rs, re_end, size))
            head = (b"HTTP/1.1 206 Partial Content\r\nx-amz-request-id: " + request_id.encode() +
                    b"\r\nx-amz-id-2: c3RhbmQtaW4=\r\nDate: " + http_date().encode() +
                    b"\r\nETag: " + etag.encode() +
                    b"\r\nContent-Range: " + cr.encode() +
                    b"\r\nContent-Type: application/octet-stream\r\n" +
                    conn_hdr + b"Content-Length: %d\r\nServer: ledgermath-s3-standin\r\n\r\n" % piece_len)
            conn.sendall(head)
            if what == "stalltail" and piece_len > 1024:
                # Send all but the final 1 KiB immediately, then stall 80 ms before the last KiB.
                conn.sendall(fixture_range(rs, piece_len - 1024))
                time.sleep(0.08)
                conn.sendall(fixture_range(rs + piece_len - 1024, 1024))
                return what != "close"
            # Stream only the requested byte slice in bounded chunks (never materializes multi-GiB in RAM).
            chunk_sz = 262144
            off = rs
            rem = piece_len
            first = True
            while rem > 0:
                take = min(rem, chunk_sz)
                chunk = fixture_range(off, take)
                if first and what == "wrongbody" and chunk:
                    chunk = bytes([chunk[0] ^ 0xFF]) + chunk[1:]
                first = False
                conn.sendall(chunk)
                off += take
                rem -= take
            return what != "close"

    if size <= MAX_CACHED_FIXTURE_BYTES:
        body, checksum = fixture(size)
        if what == "wrongbody":
            body = bytes(reversed(body))
            checksum = base64.b64encode(hashlib.sha256(body).digest())
    else:
        body = None
        checksum = None

    if method == "HEAD":
        cl_line = b"" if what == "headnocl" else (b"Content-Length: %d\r\n" % size)
        csum_line = (b"\r\nx-amz-checksum-sha256: " + checksum) if checksum is not None else b""
        head = (b"HTTP/1.1 200 OK\r\nx-amz-request-id: " + request_id.encode() +
                b"\r\nx-amz-id-2: c3RhbmQtaW4=\r\nDate: " + http_date().encode() +
                b"\r\nETag: " + etag.encode() + csum_line +
                b"\r\nContent-Type: application/octet-stream\r\n" +
                conn_hdr + cl_line + b"Server: ledgermath-s3-standin\r\n\r\n")
        if what == "headsurplus":
            conn.sendall(head + b"SURPLUS")
            return False
        conn.sendall(head)
        return what != "close"

    # GET (whole-object)
    if what == "fresheof":
        # Close immediately after reading headers without sending any bytes (0-byte EOF on fresh conn).
        return False
    if what == "stalekeepalive" and conn_reqs == 2:
        # Served request #1 with 200 OK on keep-alive; drop socket with 0-byte EOF on request #2.
        return False
    if what == "midbodyeof":
        head = (b"HTTP/1.1 200 OK\r\nx-amz-request-id: " + request_id.encode() +
                b"\r\nx-amz-id-2: c3RhbmQtaW4=\r\nDate: " + http_date().encode() +
                b"\r\nETag: " + etag.encode() +
                b"\r\nContent-Type: application/octet-stream\r\n" +
                b"Content-Length: %d\r\nServer: ledgermath-s3-standin\r\n\r\n" % size)
        conn.sendall(head + body[:max(1, size // 2)])
        return False
    if what == "cutafterok" and conn_reqs >= 2:
        what = "trickle"
    if what == "always503":
        conn.sendall(("HTTP/1.1 503 Slow Down\r\nx-amz-request-id: %s\r\nx-amz-id-2: c3RhbmQtaW4=\r\n"
                      "Date: %s\r\nContent-Length: 0\r\nServer: ledgermath-s3-standin\r\n\r\n"
                      % (request_id, http_date())).encode("ascii"))
        return True
    if what == "busy503":
        with _state_lock:
            _busy_count[0] += 1
            busy = _busy_count[0] <= BUSY_FIRST
        if busy:
            conn.sendall(("HTTP/1.1 503 Slow Down\r\nx-amz-request-id: %s\r\nx-amz-id-2: c3RhbmQtaW4=\r\n"
                          "Date: %s\r\nContent-Length: 0\r\nServer: ledgermath-s3-standin\r\n\r\n"
                          % (request_id, http_date())).encode("ascii"))
            return True
    if what == "slowreconnect":
        if slow_turn("get") > 1:
            what = "close"
            conn_hdr = b"Connection: close\r\n"
        else:
            what = "trickle"
    if what == "trickle":
        # A whole response, framed by its length, sent 1024 bytes every 200 ms:
        # no read waits long enough to time out, so only a deadline ends it.
        head = (b"HTTP/1.1 200 OK\r\nx-amz-request-id: " + request_id.encode() +
                b"\r\nETag: " + etag.encode() + b"\r\nx-amz-checksum-sha256: " + checksum +
                b"\r\nContent-Type: application/octet-stream\r\n" +
                b"Content-Length: %d\r\nServer: ledgermath-s3-standin\r\n\r\n" % len(body))
        conn.sendall(head)
        for start in range(0, len(body), 1024):
            time.sleep(0.2)
            conn.sendall(body[start:start + 1024])
        return True

    if what == "chunked":
        head = (b"HTTP/1.1 200 OK\r\nx-amz-request-id: " + request_id.encode() +
                b"\r\nx-amz-id-2: c3RhbmQtaW4=\r\nDate: " + http_date().encode() +
                b"\r\nETag: " + etag.encode() +
                b"\r\nx-amz-checksum-sha256: " + checksum +
                b"\r\nTransfer-Encoding: chunked\r\n" +
                conn_hdr + b"Server: ledgermath-s3-standin\r\n\r\n")
        conn.sendall(head + chunked(body))
        return what != "close"

    csum_line = (b"\r\nx-amz-checksum-sha256: " + checksum) if checksum is not None else b""
    head = (b"HTTP/1.1 200 OK\r\nx-amz-request-id: " + request_id.encode() +
            b"\r\nx-amz-id-2: c3RhbmQtaW4=\r\nDate: " + http_date().encode() +
            b"\r\nETag: " + etag.encode() + csum_line +
            b"\r\nContent-Type: application/octet-stream\r\n" +
            conn_hdr + b"Content-Length: %d\r\nServer: ledgermath-s3-standin\r\n\r\n" % size)
    if body is not None:
        conn.sendall(head + body)
    else:
        conn.sendall(head)
        off = 0
        while off < size:
            take = min(size - off, 1048576)
            conn.sendall(fixture_range(off, take))
            off += take
    return what != "close"


def serve_connection(raw, context, log_path):
    if context is not None:
        try:
            conn = context.wrap_socket(raw, server_side=True)
        except (ssl.SSLError, OSError):
            raw.close()
            return
    else:
        conn = raw
    buffered = b""
    conn_reqs = 0
    try:
        while True:
            req, buffered = read_request(conn, buffered)
            if req is None:
                break
            conn_reqs += 1
            if not handle_request(conn, req, log_path, conn_reqs):
                break
    except (ssl.SSLError, OSError, ValueError):
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def serve_https(listener, context, log_path):
    while True:
        raw, _ = listener.accept()
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        threading.Thread(target=serve_connection, args=(raw, context, log_path), daemon=True).start()


def main():
    if len(sys.argv) < 2:
        sys.exit("usage: standin.py DIR [--bind ADDRESS]")
    directory = sys.argv[1]
    address = sys.argv[sys.argv.index("--bind") + 1] if "--bind" in sys.argv else "127.0.0.1"
    os.makedirs(directory, exist_ok=True)
    context, ca_file = make_certs(directory)

    def slow_handshake(_sslobj, server_name, _context):
        if server_name and scenario_of(server_name) == "slowreconnect" and slow_turn("handshake") > SLOW_AFTER:
            time.sleep(SLOW_SECONDS)
        return None

    context.sni_callback = slow_handshake
    log_path = os.path.join(directory, "requests.ndjson")
    open(log_path, "w").close()

    dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    dns.bind((address, 0))
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind((address, 0))
    listener.listen(256)
    https_port = listener.getsockname()[1]

    # Second loopback VIP on the same port for multi-VIP DNS spread tests.
    listener2 = None
    if address == "127.0.0.1":
        try:
            listener2 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener2.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener2.bind(("127.0.0.2", https_port))
            listener2.listen(256)
        except OSError:
            if listener2 is not None:
                listener2.close()
            listener2 = None

    # Plaintext HTTP listener for scheme=http tests.
    http_listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    http_listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    http_listener.bind((address, 0))
    http_listener.listen(256)

    threading.Thread(target=serve_dns, args=(dns, address), daemon=True).start()
    threading.Thread(target=serve_https, args=(listener, context, log_path), daemon=True).start()
    if listener2 is not None:
        threading.Thread(target=serve_https, args=(listener2, context, log_path), daemon=True).start()
    threading.Thread(target=serve_https, args=(http_listener, None, log_path), daemon=True).start()
    print(json.dumps({
        "address": address,
        "dns_port": dns.getsockname()[1],
        "https_port": https_port,
        "http_port": http_listener.getsockname()[1],
        "ca_file": ca_file,
        "requests": log_path,
        "domain": DOMAIN,
    }), flush=True)
    while sys.stdin.buffer.read(4096):
        pass


if __name__ == "__main__":
    main()
