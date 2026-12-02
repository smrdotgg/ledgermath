#!/usr/bin/env python3
"""A local stand-in for an AWS endpoint and the VPC resolver, so
net_region_mesh and ec2_launch_probe run end to end with no network and no
credentials (tests/net-and-ec2-benchmarks.test.ts).

    python3 -I tests/net-and-ec2/standin.py DIR

At start it makes a throwaway certificate authority with the openssl command
(DIR/ca.pem, the CA bundle the binaries are given) and a server certificate
for *.lm.test signed by it. It then listens on 127.0.0.1, on a UDP port for
DNS and a TCP port for HTTPS (TLS 1.2 and 1.3), both chosen by the kernel,
prints one JSON line naming them, and serves until it is killed or its stdin
closes.

DNS: every name under lm.test is 127.0.0.1 (TTL 5), except nxdomain.lm.test
(rcode 3).

HTTPS: a connection that sends nothing after the handshake (net_region_mesh)
is closed when the client closes. A request is read whole (Content-Length),
appended to DIR/requests.ndjson (request line, headers verbatim, body), and
answered as EC2's Query API answers the action in its form body. The first
label of the Host chooses a behaviour:

  ec2       DescribeSpotPriceHistory (an item for another zone first, then the
            one asked for at 0.131500), DescribeInstanceTypeOfferings (the type
            offered in the zone), RunInstances (a new i-... in `pending`),
            DescribeInstances (`pending` for the first two polls of an
            instance, then `running`; by client-token filter, the instances
            launched with that token), TerminateInstances (`shutting-down`)
  capacity  RunInstances answers 500 InsufficientInstanceCapacity
  cdata     RunInstances answers 500 InsufficientInstanceCapacity, its <Code>
            after a <Message> that holds a fake <Code> and <RequestID>, in a
            CDATA section and out of one
  droprun   RunInstances launches the instance, then closes the connection
            without a response (the binary must find it by its client token
            and terminate it)
  droplag   as droprun, but the first DescribeInstances by its client token
            does not list it yet (EC2's reads lag its writes); the second does
  ghost     RunInstances closes the connection without a response and
            launches nothing: no lookup ever finds an instance
  noid      RunInstances launches the instance and answers 200 with no
            instanceId in the body
  internal  RunInstances launches the instance and answers 500 InternalError
  leak      every action answers 403 AuthFailure whose message echoes the
            access key ID, the signature and an account ID
  longleak  every action answers 403 AuthFailure whose <Message> echoes the
            request's whole X-Amz-Security-Token
  longcode  every action answers 403 whose <Code> is the request's whole
            X-Amz-Security-Token
"""

import json
import os
import socket
import ssl
import struct
import subprocess
import sys
import threading
import urllib.parse

DOMAIN = "lm.test"
SPOT_PRICE = "0.131500"
ACCOUNT = "123456789012"

state_lock = threading.Lock()
instances = {}      # id -> {"polls": n, "state": name, "token": client token, "hidden": lookups by token that miss it}
next_instance = [0x0abc0000]


def openssl(*arguments):
    subprocess.run(["openssl"] + list(arguments), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def make_certificates(directory):
    ca_key, ca = os.path.join(directory, "ca.key"), os.path.join(directory, "ca.pem")
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", ca_key, "-out", ca,
            "-days", "2", "-subj", "/CN=LedgerMath net stand-in CA", "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    key, csr, cert = (os.path.join(directory, "leaf" + s) for s in (".key", ".csr", ".pem"))
    ext = os.path.join(directory, "leaf.ext")
    with open(ext, "w", encoding="ascii") as handle:
        handle.write("subjectAltName=DNS:*.%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                     "extendedKeyUsage=serverAuth\n" % DOMAIN)
    openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", csr, "-subj", "/CN=stand-in")
    openssl("x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key, "-CAcreateserial", "-out", cert, "-days", "2", "-extfile", ext)
    chain = os.path.join(directory, "chain.pem")
    with open(chain, "w", encoding="ascii") as out, open(cert, encoding="ascii") as a, open(ca, encoding="ascii") as b:
        out.write(a.read() + b.read())
    return ca, chain, key


# ---- DNS ----

def dns_reply(query):
    if len(query) < 12:
        return None
    qid, flags, qdcount = struct.unpack(">HHH", query[:6])
    i = 12
    labels = []
    while i < len(query) and query[i] != 0:
        n = query[i]
        labels.append(query[i + 1:i + 1 + n].decode("ascii", "replace"))
        i += 1 + n
    question_end = i + 5
    question = query[12:question_end]
    name = ".".join(labels).lower()
    rd = flags & 0x0100
    if name == "nxdomain." + DOMAIN or not name.endswith(DOMAIN):
        header = struct.pack(">HHHHHH", qid, 0x8000 | rd | 0x0080 | 3, 1, 0, 0, 0)
        return header + question
    header = struct.pack(">HHHHHH", qid, 0x8000 | rd | 0x0080, 1, 1, 0, 0)
    answer = struct.pack(">HHHIH", 0xC00C, 1, 1, 5, 4) + socket.inet_aton("127.0.0.1")
    return header + question + answer


def serve_dns(sock):
    while True:
        data, peer = sock.recvfrom(4096)
        reply = dns_reply(data)
        if reply is not None:
            sock.sendto(reply, peer)


# ---- EC2 ----

def xml(action, inner):
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<%sResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">\n'
            "    <requestId>11111111-2222-3333-4444-555555555555</requestId>\n%s</%sResponse>\n" % (action, inner, action))


def error_xml(code, message):
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>%s</Code><Message>%s</Message></Error></Errors>'
            "<RequestID>99999999-8888-7777-6666-555555555555</RequestID></Response>" % (code, message))


def instance_item(iid, name, code):
    return ("            <item><instanceId>%s</instanceId><imageId>ami-0123456789abcdef0</imageId><instanceState><code>%d</code>"
            "<name>%s</name></instanceState><ownerId>%s</ownerId></item>\n" % (iid, code, name, ACCOUNT))


CODES = {"pending": 0, "running": 16, "shutting-down": 32, "terminated": 48}


def answer(scenario, form, headers):
    """Returns (status, body) or None to drop the connection."""
    action = form.get("Action", [""])[0]
    if scenario == "leak":
        auth = headers.get("authorization", "")
        key = auth.split("Credential=")[1].split("/")[0] if "Credential=" in auth else ""
        sig = auth.split("Signature=")[1] if "Signature=" in auth else ""
        return 403, error_xml("AuthFailure", "Key %s with signature %s is not valid for account %s" % (key, sig, ACCOUNT))
    if scenario == "longleak":
        token = headers.get("x-amz-security-token", "")
        return 403, error_xml("AuthFailure", "The security token included in the request is invalid: %s" % token)
    if scenario == "longcode":
        return 403, error_xml(headers.get("x-amz-security-token", ""), "Request refused.")
    if action == "DescribeSpotPriceHistory":
        itype = form.get("InstanceType.1", [""])[0]
        zone = form.get("AvailabilityZone", [""])[0]
        items = ""
        for z, price in (("us-east-2z", "0.999999"), (zone, SPOT_PRICE)):
            items += ("        <item><instanceType>%s</instanceType><productDescription>Linux/UNIX</productDescription>"
                      "<spotPrice>%s</spotPrice><timestamp>2026-12-01T21:00:00.000Z</timestamp><availabilityZone>%s</availabilityZone>"
                      "</item>\n" % (itype, price, z))
        return 200, xml(action, "    <spotPriceHistorySet>\n%s    </spotPriceHistorySet>\n    <nextToken/>\n" % items)
    if action == "DescribeInstanceTypeOfferings":
        itype = form.get("Filter.1.Value.1", [""])[0]
        zone = form.get("Filter.2.Value.1", [""])[0]
        return 200, xml(action, "    <instanceTypeOfferingSet><item><instanceType>%s</instanceType><location>%s</location>"
                                "<locationType>availability-zone</locationType></item></instanceTypeOfferingSet>\n" % (itype, zone))
    if action == "RunInstances":
        if scenario == "capacity":
            return 500, error_xml("InsufficientInstanceCapacity",
                                  "We currently do not have sufficient capacity in the Availability Zone you requested.")
        if scenario == "cdata":
            return 500, ('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error>'
                         "<Message><![CDATA[<Code>FakeCode</Code><RequestID>FAKE-REQUEST-ID</RequestID>]]>"
                         " and <Code>FakeCodeTwo</Code><RequestID>FAKE-REQUEST-ID-TWO</RequestID></Message>"
                         "<Code>InsufficientInstanceCapacity</Code></Error></Errors>"
                         "<RequestID>99999999-8888-7777-6666-5555aaaabbbb</RequestID></Response>")
        if scenario == "ghost":
            return None
        with state_lock:
            next_instance[0] += 1
            iid = "i-%017x" % next_instance[0]
            instances[iid] = {"polls": 0, "state": "pending", "token": form.get("ClientToken", [""])[0],
                              "hidden": 1 if scenario == "droplag" else 0}
        if scenario in ("droprun", "droplag"):
            return None
        if scenario == "noid":
            return 200, xml(action, "    <reservationId>r-0123</reservationId><ownerId>%s</ownerId>\n    <instancesSet/>\n" % ACCOUNT)
        if scenario == "internal":
            return 500, error_xml("InternalError", "An internal error has occurred.")
        return 200, xml(action, "    <reservationId>r-0123</reservationId><ownerId>%s</ownerId>\n    <instancesSet>\n%s    </instancesSet>\n"
                        % (ACCOUNT, instance_item(iid, "pending", 0)))
    if action == "DescribeInstances":
        items = ""
        with state_lock:
            if form.get("Filter.1.Name", [""])[0] == "client-token":
                token = form.get("Filter.1.Value.1", [""])[0]
                ids = []
                for i, v in instances.items():
                    if v["token"] != token:
                        continue
                    if v["hidden"] > 0:
                        v["hidden"] -= 1  # not listed yet: EC2's reads lag its writes
                        continue
                    ids.append(i)
            else:
                ids = [form.get("InstanceId.1", [""])[0]]
                if ids[0] not in instances:
                    return 400, error_xml("InvalidInstanceID.NotFound", "The instance ID '%s' does not exist" % ids[0])
            for iid in ids:
                v = instances[iid]
                if v["state"] == "pending":
                    v["polls"] += 1
                    if v["polls"] > 2:
                        v["state"] = "running"
                items += instance_item(iid, v["state"], CODES[v["state"]])
        return 200, xml(action, "    <reservationSet><item><instancesSet>\n%s</instancesSet></item></reservationSet>\n" % items)
    if action == "TerminateInstances":
        iid = form.get("InstanceId.1", [""])[0]
        with state_lock:
            if iid not in instances:
                return 400, error_xml("InvalidInstanceID.NotFound", "The instance ID '%s' does not exist" % iid)
            previous = instances[iid]["state"]
            instances[iid]["state"] = "shutting-down"
        return 200, xml(action, "    <instancesSet><item><instanceId>%s</instanceId><currentState><code>32</code><name>shutting-down</name>"
                                "</currentState><previousState><code>%d</code><name>%s</name></previousState></item></instancesSet>\n"
                        % (iid, CODES[previous], previous))
    return 400, error_xml("InvalidAction", "The action %s is not valid for this web service." % action)


def read_request(conn):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(65536)
        if not chunk:
            return None
        data += chunk
    head, rest = data.split(b"\r\n\r\n", 1)
    lines = head.decode("latin-1").split("\r\n")
    headers = []
    length = 0
    for line in lines[1:]:
        name, value = line.split(":", 1)
        headers.append([name, value.strip()])
        if name.lower() == "content-length":
            length = int(value)
    while len(rest) < length:
        chunk = conn.recv(65536)
        if not chunk:
            return None
        rest += chunk
    return lines[0], headers, rest[:length]


def handle(raw, context, log_path):
    try:
        conn = context.wrap_socket(raw, server_side=True)
    except (ssl.SSLError, OSError):
        raw.close()
        return
    try:
        request = read_request(conn)
        if request is None:
            return
        line, headers, body = request
        host = next((v for n, v in headers if n.lower() == "host"), "")
        scenario = host.split(".")[0]
        with state_lock, open(log_path, "a", encoding="utf-8") as log:
            log.write(json.dumps({"request_line": line, "headers": headers, "body": body.decode("utf-8")}) + "\n")
        form = urllib.parse.parse_qs(body.decode("utf-8"), keep_blank_values=True)
        result = answer(scenario, form, {n.lower(): v for n, v in headers})
        if result is None:
            return
        status, text = result
        payload = text.encode("utf-8")
        reason = {200: "OK", 400: "Bad Request", 403: "Forbidden", 500: "Internal Server Error"}[status]
        conn.sendall(("HTTP/1.1 %d %s\r\nContent-Type: text/xml;charset=UTF-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n"
                      % (status, reason, len(payload))).encode("ascii") + payload)
        try:
            conn.unwrap()
        except (ssl.SSLError, OSError):
            pass
    except (ssl.SSLError, OSError, ValueError):
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def serve_https(sock, context, log_path):
    while True:
        raw, _ = sock.accept()
        threading.Thread(target=handle, args=(raw, context, log_path), daemon=True).start()


def main():
    directory = sys.argv[1]
    os.makedirs(directory, exist_ok=True)
    ca, chain, key = make_certificates(directory)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(chain, key)
    log_path = os.path.join(directory, "requests.ndjson")
    open(log_path, "w", encoding="utf-8").close()

    dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    dns.bind(("127.0.0.1", 0))
    https = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    https.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    https.bind(("127.0.0.1", 0))
    https.listen(64)
    threading.Thread(target=serve_dns, args=(dns,), daemon=True).start()
    threading.Thread(target=serve_https, args=(https, context, log_path), daemon=True).start()
    print(json.dumps({"dns_port": dns.getsockname()[1], "https_port": https.getsockname()[1], "ca_file": ca, "requests": log_path}), flush=True)
    sys.stdin.read()


if __name__ == "__main__":
    main()
