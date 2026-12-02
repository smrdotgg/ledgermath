#!/usr/bin/env python3
"""Drives runner/run.py's serve_peers(), a peer box's work, with a stand-in
benchmark whose binary serves `--serve <port>` as net_rtt's does. Used by
tests/service.test.ts.

    python3 tests/peer-serve.py DIR

Under DIR (which must not exist) it makes a source tree with two benchmarks,
`echoer` and `silent`, and a schedule naming both for a peer Service on
m5.large, then:

  served      serves both, connects to each port, holds a connection open past
              one poll, closes it, and waits for serve_peers to end once idle
  none        a schedule with no peer entry for the type: nothing to serve
  unbuilt     a peer benchmark that does not build: the other is served, status 1

Writes DIR/result.json: for each case, the status, the seconds it took, what
each port answered, whether every server was gone afterwards, and the log.
"""

import importlib.util
import io
import json
import os
import socket
import sys
import threading
import time
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))

SERVER = r'''#!/usr/bin/env python3
import socket, sys
assert sys.argv[1] == "--serve"
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[2])))
s.listen(8)
print("listening 127.0.0.1 %s" % sys.argv[2], flush=True)
while True:
    conn, _ = s.accept()
    while conn.recv(4096):
        pass
    conn.close()
'''

MAKEFILE = "build:\n\tmkdir -p build/$(BUILD)\n\tcp server.py build/$(BUILD)/{name}\n\tchmod +x build/$(BUILD)/{name}\n"


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as handle:
        handle.write(text)
    os.chmod(path, mode)


def free_ports(count):
    """A run of `count` consecutive ports nothing listens on."""
    for _ in range(100):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        first = probe.getsockname()[1]
        probe.close()
        if first + count > 65535:
            continue
        try:
            held = []
            for port in range(first, first + count):
                one = socket.socket()
                one.bind(("127.0.0.1", port))
                held.append(one)
            for one in held:
                one.close()
            return first
        except OSError:
            for one in held:
                one.close()
    raise SystemExit("no free ports")


def answers(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def run_case(run, directory, name):
    root = os.path.join(directory, name)
    write(os.path.join(root, "benchmarks", "echoer", "server.py"), SERVER, 0o755)
    write(os.path.join(root, "benchmarks", "echoer", "Makefile"), MAKEFILE.format(name="echoer"))
    write(os.path.join(root, "benchmarks", "silent", "server.py"), SERVER, 0o755)
    write(os.path.join(root, "benchmarks", "silent", "Makefile"), MAKEFILE.format(name="silent") if name != "unbuilt" else "build:\n\texit 3\n")
    entry = {"builds": ["static"], "samples": 1, "timeout_seconds": 60, "params": [{"scope": "same_az"}]}
    benchmarks = [dict(entry, name="silent", service="net_peer_cross_az"), dict(entry, name="echoer", service="net_peer_same_az"),
                  dict(entry, name="echoer", service="s3_fixtures")]
    if name == "none":
        benchmarks = [dict(entry, name="echoer", service="net_peer_same_az", instance_types=["c8g.2xlarge"])]
    schedule = {"benchmarks": benchmarks}
    first = free_ports(2)
    seen = {}
    result = {}

    def client():
        # Once the servers answer, one connection to each, held past a poll, then closed.
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not answers(first):
            time.sleep(0.05)
        seen["echoer"] = answers(first)
        seen["silent"] = answers(first + 1)
        held = socket.create_connection(("127.0.0.1", first), timeout=1) if seen["echoer"] else None
        time.sleep(0.6)
        if held:
            held.close()

    output = io.StringIO()
    thread = threading.Thread(target=client, daemon=True)
    started = time.monotonic()
    if name != "none":
        thread.start()
    with redirect_stdout(output):
        status = run.serve_peers(root, schedule, "m5.large", idle_seconds=1, port_first=first, poll_seconds=0.1)
    result["seconds"] = round(time.monotonic() - started, 1)
    if thread.is_alive():
        thread.join(timeout=5)
    result.update(status=status, answered=seen, gone=not answers(first) and not answers(first + 1), log=output.getvalue().splitlines())
    return result


def main():
    directory = os.path.abspath(sys.argv[1])
    os.makedirs(directory)
    spec = importlib.util.spec_from_file_location("ledgermath_run", os.path.join(HERE, "..", "runner", "run.py"))
    run = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(run)
    # The servers print to the stdout they inherit, as on a box into its log: the result goes to a file.
    results = {name: run_case(run, directory, name) for name in ("served", "none", "unbuilt")}
    with open(os.path.join(directory, "result.json"), "w") as handle:
        json.dump(results, handle, indent=1)


if __name__ == "__main__":
    main()
