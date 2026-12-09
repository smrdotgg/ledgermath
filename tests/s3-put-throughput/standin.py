#!/usr/bin/env python3
"""Local HTTPS + HTTP + multi-IP DNS stand-in for s3_put_throughput tests.

    python3 -I tests/s3-put-throughput/standin.py DIR

Supports:
  - DNS UDP returning two A records (127.0.0.1 and 127.0.0.2) for VIP spread
  - HTTPS (TLS 1.2/1.3) and plaintext HTTP bound on 0.0.0.0
  - PUT /<key>, DELETE /<key>
  - CreateMultipartUpload (POST /<key>?uploads) with special chars in UploadId
  - UploadPart (PUT /<key>?partNumber=N&uploadId=ID)
  - CompleteMultipartUpload (POST /<key>?uploadId=ID) with XML validation
  - AbortMultipartUpload (DELETE /<key>?uploadId=ID)
  - UNSIGNED-PAYLOAD, SHA-256, and Castagnoli CRC32C checksum verification
  - Scenarios: ok, echo, close, partfail, complete200error, chunkedcomplete, slowpart
"""

import base64
import datetime
import hashlib
import json
import os
import re
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

DOMAIN = "s3.lm.test"
CANONICAL = "s3-put-r-w.lm.test"
MIN_MPU_PART_BYTES = 5 * 1024 * 1024

# ---- Castagnoli CRC32C (polynomial 0x82F63B78 reflected) ----

_CRC32C_TAB = []
for _i in range(256):
    _c = _i
    for _ in range(8):
        _c = (0x82F63B78 ^ (_c >> 1)) if (_c & 1) else (_c >> 1)
    _CRC32C_TAB.append(_c)


def crc32c_b64(data):
    crc = 0xFFFFFFFF
    tab = _CRC32C_TAB
    for b in data:
        crc = tab[(crc ^ b) & 0xFF] ^ (crc >> 8)
    crc ^= 0xFFFFFFFF
    return base64.b64encode(struct.pack("!I", crc)).decode("ascii")


def openssl(*arguments):
    subprocess.run(["openssl"] + list(arguments), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def make_certs(directory):
    ca_key = os.path.join(directory, "ca.key")
    ca_cert = os.path.join(directory, "ca.pem")
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", ca_key, "-out", ca_cert, "-days", "2", "-subj", "/CN=LedgerMath S3 Put Standin CA",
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


# ---- DNS (returns two reachable loopback VIPs: 127.0.0.1 and 127.0.0.2) ----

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


def dns_reply(query):
    ident, flags = struct.unpack("!HH", query[:4])
    _, after = read_name(query, 12)
    question = query[12:after + 4]
    rd = flags & 0x0100
    target = encode_name(CANONICAL)
    answers = b"\xc0\x0c" + struct.pack("!HHIH", 5, 1, 300, len(target)) + target
    target_offset = 12 + len(question) + 12
    for address in ("127.0.0.1", "127.0.0.2"):
        answers += struct.pack("!HHHIH", 0xC000 | target_offset, 1, 1, 5, 4) + socket.inet_aton(address)
    hdr = struct.pack("!HHHHHH", ident, 0x8080 | rd, 1, 3, 0, 0)
    return hdr + question + answers


def serve_dns(sock):
    while True:
        try:
            query, peer = sock.recvfrom(512)
            sock.sendto(dns_reply(query), peer)
        except Exception as err:
            print("standin dns: %r" % err, file=sys.stderr, flush=True)


# ---- HTTP / HTTPS S3 write + MPU state ----

_log_lock = threading.Lock()
_state_lock = threading.Lock()
_req_seq = 0
_mpu_seq = 0
_objects = {}  # key -> {"etag": str, "size": int}
_uploads = {}  # upload_id -> {"key": str, "algo": str|None, "parts": {part_num: {"etag": str, "size": int, "crc32c": str, "sha256": str}}}


def next_req_id():
    global _req_seq
    with _state_lock:
        _req_seq += 1
        return _req_seq


def next_upload_id():
    global _mpu_seq
    with _state_lock:
        _mpu_seq += 1
        # Deliberately includes +, /, = to verify SigV4 query encoding!
        return "LM+Upload/%06d=test~id.1" % _mpu_seq


def log_request(path, record):
    with _log_lock, open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record) + "\n")


def header(request, name):
    for key, value in request["headers"]:
        if key.lower() == name:
            return value
    return None


def scenario_of(host):
    return host.split(":")[0].rstrip(".").split(".")[0].lower()


def http_date():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")


def xml_error(status, reason, code, message, request_id, extra=""):
    body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Error><Code>%s</Code><Message>%s</Message>%s<RequestId>%s</RequestId>'
            '<HostId>c3RhbmQtaW4=</HostId></Error>' % (code, message, extra, request_id)).encode("utf-8")
    head = ("HTTP/1.1 %d %s\r\nx-amz-request-id: %s\r\n"
            "Content-Type: application/xml\r\nContent-Length: %d\r\nDate: %s\r\n"
            "Server: ledgermath-s3-put-standin\r\n\r\n" % (status, reason, request_id, len(body), http_date())).encode("ascii")
    return head + body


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
            more = conn.recv(min(65536, cl - have))
            if not more:
                return None, b""
            chunks.append(more)
            have += len(more)
        body = b"".join(chunks)
    req["body"] = body
    return req, rest


def verify_payload_headers(req, body):
    hdr_sha = header(req, "x-amz-content-sha256")
    actual_sha = hashlib.sha256(body).digest()
    actual_hex = actual_sha.hex()
    actual_sha_b64 = base64.b64encode(actual_sha).decode("ascii")
    if hdr_sha and hdr_sha != "UNSIGNED-PAYLOAD" and hdr_sha != actual_hex:
        return "BadDigest", "x-amz-content-sha256 mismatch"
    hdr_sha_b64 = header(req, "x-amz-checksum-sha256")
    if hdr_sha_b64 and hdr_sha_b64 != actual_sha_b64:
        return "BadDigest", "x-amz-checksum-sha256 mismatch"
    hdr_crc32c = header(req, "x-amz-checksum-crc32c")
    actual_crc32c = crc32c_b64(body) if hdr_crc32c else None
    if hdr_crc32c and hdr_crc32c != actual_crc32c:
        return "BadDigest", "x-amz-checksum-crc32c mismatch: got %s expected %s" % (hdr_crc32c, actual_crc32c)
    return None, None


def handle_request(conn, req, log_path, scheme, conn_reqs=1):
    host = header(req, "host") or ""
    what = scenario_of(host)
    num = next_req_id()
    request_id = "PUTSTANDIN%09d" % num
    method = req["method"]
    target = req["target"]
    req_body = req.pop("body")

    parsed = urllib.parse.urlsplit(target)
    path = parsed.path
    query_str = parsed.query
    qs = urllib.parse.parse_qs(query_str, keep_blank_values=True)

    log_entry = {
        "scheme": scheme,
        "local_ip": conn.getsockname()[0],
        "method": method,
        "target": target,
        "path": path,
        "query": query_str,
        "headers": req["headers"],
        "scenario": what,
        "number": num,
        "body_len": len(req_body),
    }
    if method == "POST" and "uploadId" in qs and req_body:
        log_entry["body_text"] = req_body.decode("utf-8", "replace")
    if req_body and len(req_body) <= 1048576:
        log_entry["body_sha256"] = hashlib.sha256(req_body).hexdigest()
        log_entry["body_crc32c"] = crc32c_b64(req_body)
    elif req_body:
        log_entry["body_sha256"] = hashlib.sha256(req_body).hexdigest()
    log_request(log_path, log_entry)

    if what == "echo":
        auth = header(req, "authorization") or ""
        key_id = auth.split("Credential=", 1)[-1].split("/", 1)[0]
        sig = auth.rsplit("Signature=", 1)[-1]
        tok = header(req, "x-amz-s3session-token") or header(req, "x-amz-security-token") or ""
        extra = "<AWSAccessKeyId>%s</AWSAccessKeyId><Token>%s</Token><SignatureProvided>%s</SignatureProvided>" % (key_id, tok, sig)
        conn.sendall(xml_error(403, "Forbidden", "SignatureDoesNotMatch", "Signature mismatch", request_id, extra=extra))
        return True

    conn_hdr = "Connection: close\r\n" if what == "close" else ""

    # 1. CreateMultipartUpload: POST /<key>?uploads
    if method == "POST" and "uploads" in qs:
        if what == "create200error":
            body = (b'<?xml version="1.0" encoding="UTF-8"?>\n'
                    b'<Error><Code>InternalError</Code><Message>Simulated create 200 error</Message>'
                    b'<RequestId>' + request_id.encode("ascii") + b'</RequestId></Error>')
            head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                    "Content-Type: application/xml\r\nContent-Length: %d\r\n\r\n"
                    % (request_id, http_date(), len(body))).encode("ascii")
            conn.sendall(head + body)
            return True
        if what == "xmlentities":
            global _mpu_seq
            with _state_lock:
                _mpu_seq += 1
                seq = _mpu_seq
            uid = 'LM+Upload/%06d&a<b>"\'' % seq
            uid_xml = "LM&#43;Upload&#x2F;%06d&amp;a&lt;b&gt;&quot;&apos;" % seq
        else:
            uid = next_upload_id()
            uid_xml = xml_escape(uid)
        algo = header(req, "x-amz-checksum-algorithm")
        with _state_lock:
            _uploads[uid] = {"key": path, "algo": algo, "parts": {}}
        body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                '<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                '<Bucket>standin</Bucket><Key>%s</Key><UploadId>%s</UploadId>'
                '</InitiateMultipartUploadResult>' % (xml_escape(path.lstrip("/")), uid_xml)).encode("utf-8")
        head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                "Content-Type: application/xml\r\n%sContent-Length: %d\r\n\r\n"
                % (request_id, http_date(), conn_hdr, len(body))).encode("ascii")
        conn.sendall(head + body)
        return what != "close"

    # 2. CompleteMultipartUpload: POST /<key>?uploadId=ID
    if method == "POST" and "uploadId" in qs:
        uid = qs["uploadId"][0]
        err_code, err_msg = verify_payload_headers(req, req_body)
        if err_code:
            conn.sendall(xml_error(400, "Bad Request", err_code, err_msg, request_id))
            return True
        if what == "complete200error":
            # S3's famous quirk: HTTP 200 OK with leading whitespace + XML <Error>!
            body = (b"     \n" +
                    b'<?xml version="1.0" encoding="UTF-8"?>\n'
                    b'<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message>'
                    b'<RequestId>' + request_id.encode("ascii") + b'</RequestId></Error>')
            head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                    "Content-Type: application/xml\r\nContent-Length: %d\r\n\r\n"
                    % (request_id, http_date(), len(body))).encode("ascii")
            conn.sendall(head + body)
            return True

        if what == "completeabortreset":
            # Drops connection WITHOUT committing the upload -> AbortMultipartUpload must clean it up.
            return False

        if what == "completecommentclose":
            # Malformed HTTP 200: unclosed result root with closing tag hidden inside an XML comment!
            body = (b'<?xml version="1.0" encoding="UTF-8"?>\n'
                    b'<CompleteMultipartUploadResult><Key>k</Key>'
                    b'<!-- </CompleteMultipartUploadResult> -->')
            head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                    "Content-Type: application/xml\r\nContent-Length: %d\r\n\r\n"
                    % (request_id, http_date(), len(body))).encode("ascii")
            conn.sendall(head + body)
            return True

        try:
            root = ET.fromstring(req_body)
        except ET.ParseError as err:
            conn.sendall(xml_error(400, "Bad Request", "MalformedXML", str(err), request_id))
            return True
        if root.tag != "CompleteMultipartUpload":
            conn.sendall(xml_error(400, "Bad Request", "MalformedXML", "Unexpected root element", request_id))
            return True
        part_elems = root.findall("Part")

        with _state_lock:
            up = _uploads.get(uid)
            if up is None or up["key"] != path:
                conn.sendall(xml_error(404, "Not Found", "NoSuchUpload", "The specified upload does not exist", request_id))
                return True
            if len(part_elems) != len(up["parts"]):
                conn.sendall(xml_error(400, "Bad Request", "InvalidPart", "Part count mismatch", request_id))
                return True
            total_size = 0
            for idx, pelem in enumerate(part_elems, start=1):
                el_num = pelem.find("PartNumber")
                el_etag = pelem.find("ETag")
                if el_num is None or el_etag is None or (el_num.text or "").strip() != str(idx):
                    conn.sendall(xml_error(400, "Bad Request", "InvalidPartOrder", "Invalid part order", request_id))
                    return True
                stored = up["parts"].get(idx)
                if not stored or stored["etag"] != (el_etag.text or ""):
                    conn.sendall(xml_error(400, "Bad Request", "InvalidPart", "ETag mismatch for part %d" % idx, request_id))
                    return True
                if len(part_elems) > 1 and idx < len(part_elems) and stored["size"] < MIN_MPU_PART_BYTES:
                    conn.sendall(xml_error(400, "Bad Request", "EntityTooSmall", "Non-final part %d smaller than 5 MiB" % idx, request_id))
                    return True
                if up["algo"] == "CRC32C":
                    el_crc = pelem.find("ChecksumCRC32C")
                    if el_crc is None or (el_crc.text or "") != stored["crc32c"]:
                        conn.sendall(xml_error(400, "Bad Request", "InvalidPart", "CRC32C mismatch for part %d" % idx, request_id))
                        return True
                total_size += stored["size"]
            final_etag = '"%s-%d"' % (hashlib.md5(uid.encode("utf-8")).hexdigest(), len(part_elems))
            del _uploads[uid]
            _objects[path] = {"etag": final_etag, "size": total_size}

        if what == "completecommitreset" or what == "stalleddelete":
            # Committed the object in S3, then dropped the socket before replying!
            return False

        body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                '<Location>https://standin%s</Location><Bucket>standin</Bucket><Key>%s</Key>'
                '<ETag>%s</ETag></CompleteMultipartUploadResult>'
                % (xml_escape(path), xml_escape(path.lstrip("/")), xml_escape(final_etag))).encode("utf-8")
        if what == "slowcomplete":
            # Streams periodic whitespace keepalives over 600 ms before final XML.
            head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                    "Content-Type: application/xml\r\nTransfer-Encoding: chunked\r\n%s\r\n"
                    % (request_id, http_date(), conn_hdr)).encode("ascii")
            conn.sendall(head)
            for _ in range(4):
                time.sleep(0.15)
                conn.sendall(b"4\r\n    \r\n")
            conn.sendall((b"%x\r\n" % len(body)) + body + b"\r\n0\r\n\r\n")
            return what != "close"
        if what == "chunkedcomplete":
            # Simulates S3 whitespace keep-alives streamed over Transfer-Encoding: chunked.
            head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                    "Content-Type: application/xml\r\nTransfer-Encoding: chunked\r\n%s\r\n"
                    % (request_id, http_date(), conn_hdr)).encode("ascii")
            chunks = b"4\r\n    \r\n" + (b"%x\r\n" % len(body)) + body + b"\r\n0\r\n\r\n"
            conn.sendall(head + chunks)
            return what != "close"
        head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\n"
                "Content-Type: application/xml\r\n%sContent-Length: %d\r\n\r\n"
                % (request_id, http_date(), conn_hdr, len(body))).encode("ascii")
        conn.sendall(head + body)
        return what != "close"

    # 3. UploadPart: PUT /<key>?partNumber=N&uploadId=ID
    if method == "PUT" and "uploadId" in qs and "partNumber" in qs:
        uid = qs["uploadId"][0]
        part_num = int(qs["partNumber"][0])
        if what == "always503":
            conn.sendall(xml_error(503, "Slow Down", "SlowDown", "Please reduce your request rate.", request_id))
            return True
        if what == "partfail" and part_num == 2:
            conn.sendall(xml_error(500, "Internal Server Error", "InternalError", "Simulated part failure", request_id))
            return True
        if what == "partfailall":
            conn.sendall(xml_error(500, "Internal Server Error", "InternalError", "Simulated part failure", request_id))
            return True
        if what == "slowpart" and part_num == 2:
            time.sleep(0.25)
        if what == "slowpartsdeadline":
            time.sleep(0.45)
        err_code, err_msg = verify_payload_headers(req, req_body)
        if err_code:
            conn.sendall(xml_error(400, "Bad Request", err_code, err_msg, request_id))
            return True
        if what == "xmlentities":
            etag = '"etag&<part%d>\'"' % part_num
        else:
            etag = '"%s"' % hashlib.md5(req_body).hexdigest()
        c32 = crc32c_b64(req_body) if header(req, "x-amz-checksum-crc32c") else ""
        s256 = base64.b64encode(hashlib.sha256(req_body).digest()).decode("ascii") if header(req, "x-amz-checksum-sha256") else ""
        with _state_lock:
            up = _uploads.get(uid)
            if up is None or up["key"] != path:
                conn.sendall(xml_error(404, "Not Found", "NoSuchUpload", "The specified upload does not exist", request_id))
                return True
            up["parts"][part_num] = {"etag": etag, "size": len(req_body), "crc32c": c32, "sha256": s256}
        head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\nETag: %s\r\n"
                "%sContent-Length: 0\r\n\r\n" % (request_id, http_date(), etag, conn_hdr)).encode("ascii")
        conn.sendall(head)
        return what != "close"

    # 4. Single-object PUT: PUT /<key>
    if method == "PUT":
        if what == "always503":
            conn.sendall(xml_error(503, "Slow Down", "SlowDown", "Please reduce your request rate.", request_id))
            return True
        if what == "alwaysstall" or (what == "cutafterok" and not path.endswith("/0")):
            time.sleep(2.0)
            return False
        if what == "putfail":
            conn.sendall(xml_error(500, "Internal Server Error", "InternalError", "Simulated PUT failure", request_id))
            return True
        err_code, err_msg = verify_payload_headers(req, req_body)
        if err_code:
            conn.sendall(xml_error(400, "Bad Request", err_code, err_msg, request_id))
            return True
        etag = '"%s"' % hashlib.md5(req_body).hexdigest()
        with _state_lock:
            _objects[path] = {"etag": etag, "size": len(req_body)}
        head = ("HTTP/1.1 200 OK\r\nx-amz-request-id: %s\r\nDate: %s\r\nETag: %s\r\n"
                "%sContent-Length: 0\r\n\r\n" % (request_id, http_date(), etag, conn_hdr)).encode("ascii")
        conn.sendall(head)
        return what != "close"

    # 5. AbortMultipartUpload: DELETE /<key>?uploadId=ID
    if method == "DELETE" and "uploadId" in qs:
        uid = qs["uploadId"][0]
        with _state_lock:
            existed = _uploads.pop(uid, None) is not None
        if not existed:
            conn.sendall(xml_error(404, "Not Found", "NoSuchUpload", "The specified upload does not exist", request_id))
            return what != "close"
        head = ("HTTP/1.1 204 No Content\r\nx-amz-request-id: %s\r\nDate: %s\r\n%s\r\n"
                % (request_id, http_date(), conn_hdr)).encode("ascii")
        conn.sendall(head)
        return what != "close"

    # 6. DeleteObject: DELETE /<key>
    if method == "DELETE":
        with _state_lock:
            _objects.pop(path, None)
        if what == "stalleddelete":
            time.sleep(5.0)
        head = ("HTTP/1.1 204 No Content\r\nx-amz-request-id: %s\r\nDate: %s\r\n%s\r\n"
                % (request_id, http_date(), conn_hdr)).encode("ascii")
        conn.sendall(head)
        return what != "close"

    # 7. State inspection endpoint for tests: GET /__state__
    if method == "GET" and path == "/__state__":
        with _state_lock:
            snap = json.dumps({
                "objects": sorted(_objects.keys()),
                "uploads": sorted(_uploads.keys()),
            }).encode("utf-8")
        head = ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(snap)).encode("ascii")
        conn.sendall(head + snap)
        return True

    conn.sendall(xml_error(405, "Method Not Allowed", "MethodNotAllowed", "Unsupported method", request_id))
    return True


def serve_conn(raw, context, log_path, scheme):
    conn = raw
    if context is not None:
        try:
            conn = context.wrap_socket(raw, server_side=True)
        except (ssl.SSLError, OSError):
            raw.close()
            return
    buffered = b""
    conn_reqs = 0
    try:
        while True:
            req, buffered = read_request(conn, buffered)
            if req is None:
                break
            conn_reqs += 1
            if not handle_request(conn, req, log_path, scheme, conn_reqs):
                break
    except (ssl.SSLError, OSError, ValueError):
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def serve_listener(listener, context, log_path, scheme):
    while True:
        raw, _ = listener.accept()
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        threading.Thread(target=serve_conn, args=(raw, context, log_path, scheme), daemon=True).start()


def main():
    if len(sys.argv) < 2:
        sys.exit("usage: standin.py DIR")
    directory = sys.argv[1]
    os.makedirs(directory, exist_ok=True)
    context, ca_file = make_certs(directory)
    log_path = os.path.join(directory, "requests.ndjson")
    open(log_path, "w").close()

    dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    dns.bind(("127.0.0.1", 0))

    https_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    https_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    https_sock.bind(("0.0.0.0", 0))
    https_sock.listen(512)

    http_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    http_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    http_sock.bind(("0.0.0.0", 0))
    http_sock.listen(512)

    threading.Thread(target=serve_dns, args=(dns,), daemon=True).start()
    threading.Thread(target=serve_listener, args=(https_sock, context, log_path, "https"), daemon=True).start()
    threading.Thread(target=serve_listener, args=(http_sock, None, log_path, "http"), daemon=True).start()

    print(json.dumps({
        "dns_port": dns.getsockname()[1],
        "https_port": https_sock.getsockname()[1],
        "http_port": http_sock.getsockname()[1],
        "ca_file": ca_file,
        "requests": log_path,
        "domain": DOMAIN,
    }), flush=True)
    while sys.stdin.buffer.read(4096):
        pass


if __name__ == "__main__":
    main()
