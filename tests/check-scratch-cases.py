#!/usr/bin/env python3
"""Runs stub binaries in place of a benchmark that this machine cannot run, and
asks scripts/check-scratch.py's skip_problem() whether each one's exit, stream
and stderr count as the binary refusing the set. Used by
tests/check-scratch.test.ts.

    python3 tests/check-scratch-cases.py OUT

Each stub is a shell script under OUT that prints what the case says to stdout
and stderr and exits with its code; it is run, and its output judged. Prints
one JSON object: each case's skip_problem(), null when the skip is accepted.
"""

import contextlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")

STARTED = ('{"event":"started","t":1,"schema":"ledgermath.events/1","wall_utc":"2026-11-11T00:00:00.000000000Z",'
           '"clock":"CLOCK_MONOTONIC_RAW","clock_read_ns":20.0,"quick":true}')
OBSERVED = '{"event":"observed","t":2,"values":{"threads_used":2}}'
DISTINCT = {"threads": 2, "placement": "distinct_cores", "critical_section_lines": 1, "lock": "pthread_mutex_default", "idle_threads": 0}
SIBLINGS = {"threads": 2, "placement": "smt_siblings", "critical_section_lines": 1, "lock": "pthread_mutex_default", "idle_threads": 0}
IO_URING = {"disk": "root_volume", "dir": "/var/tmp/ledgermath/disk", "access": "random", "request_bytes": 4096, "queue_depth": 64, "span_bytes": 1073741824}
REFUSE_DISTINCT = ("error: placement distinct_cores is impossible here: 2 threads need CPUs on 2 different cores, "
                   "and the CPUs this process may run on (1,3) are on 1 core")
REFUSE_IO_URING = ("error: io_uring is not available here: io_uring_setup: Operation not permitted (a kernel without it, "
                   "kernel.io_uring_disabled, or a seccomp filter such as Docker's default)")

# name: (benchmark, params, stdout lines, stderr lines, exit code)
CASES = {
    "mutex refuses its placement": ("mutex", DISTINCT, [STARTED], [REFUSE_DISTINCT], 2),
    "context_switch refuses its placement": ("context_switch", {"mechanism": "futex", "placement": "distinct_cores"}, [STARTED], [REFUSE_DISTINCT], 2),
    "mutex exits 2 for another reason": ("mutex", DISTINCT, [STARTED], ["usage error: LM_PARAM_LOCK is not set"], 2),
    "a stub that says nothing and exits 2": ("mutex", DISTINCT, [], [], 2),
    "the refusal, but after more events": ("mutex", DISTINCT, [STARTED, OBSERVED], [REFUSE_DISTINCT], 2),
    "the refusal of another placement": ("mutex", SIBLINGS, [STARTED], [REFUSE_DISTINCT], 2),
    "the refusal, with no stream": ("mutex", DISTINCT, [], [REFUSE_DISTINCT], 2),
    "the refusal, with exit 1": ("mutex", DISTINCT, [STARTED], [REFUSE_DISTINCT], 1),
    "a stream that is not JSON": ("mutex", DISTINCT, ["started"], [REFUSE_DISTINCT], 2),
    "io_uring refused": ("disk_read_io_uring", IO_URING, [STARTED], [REFUSE_IO_URING], 2),
    "io_uring exits 2 for another reason": ("disk_read_io_uring", IO_URING, [STARTED],
                                            ['usage error: parameter access must be "sequential" or "random", got "x"'], 2),
    "a benchmark that never refuses": ("syscall", {"call": "getpid"}, [STARTED], [REFUSE_DISTINCT], 2),
}


REFUSE_NEON = 'usage error: parameter path must be "scalar" or "avx2", got "neon"'
# name: (stdout lines, stderr lines, exit code), for arch_refusal_problem().
ARCH_CASES = {
    "memory_read refuses neon on x86_64": ([STARTED], [REFUSE_NEON], 2),
    "a crash, not a refusal": ([STARTED], ["Illegal instruction"], 132),
    "a usage error after more events": ([STARTED, OBSERVED], [REFUSE_NEON], 2),
    "exit 2 with nothing said": ([STARTED], [], 2),
}


def load():
    spec = importlib.util.spec_from_file_location("check_scratch", os.path.join(ROOT, "scripts", "check-scratch.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


IO_URING_SEQUENTIAL = dict(IO_URING, access="sequential")
STREAM = "\n".join([STARTED, OBSERVED, '{"event":"finished","t":3}']) + "\n"

# check_all() on whole benchmarks, with `docker run` played by a stand-in:
# name: (benchmarks, what kernel.io_uring_disabled says (None: nothing), docker run's (stdout lines, stderr lines, exit) per set).
CHECK_ALL_CASES = {
    "io_uring refused on every set, kernel.io_uring_disabled says so": (
        {"disk_read_io_uring": [IO_URING, IO_URING_SEQUENTIAL]}, "this machine's kernel.io_uring_disabled is 2",
        [([STARTED], [REFUSE_IO_URING], 2), ([STARTED], [REFUSE_IO_URING], 2)]),
    "io_uring refused on every set, kernel.io_uring_disabled silent": (
        {"disk_write_io_uring": [IO_URING]}, None, [([STARTED], [REFUSE_IO_URING], 2)]),
    "io_uring refused in other words": (
        {"disk_read_io_uring": [IO_URING]}, None, [([STARTED], ["usage error: parameter queue_depth must be 1 to 4096, got 0"], 2)]),
    "io_uring said refused, but the binary ran on and failed": (
        {"disk_read_io_uring": [IO_URING]}, "this machine's kernel.io_uring_disabled is 2", [([STARTED, OBSERVED], [], 1)]),
    "mutex with every set placed where it cannot be": (
        {"mutex": [DISTINCT, SIBLINGS]}, None, [([STARTED], [REFUSE_DISTINCT], 2), ([STARTED], ["error: placement smt_siblings is impossible here: no core has 2"], 2)]),
    "io_uring that runs": ({"disk_read_io_uring": [IO_URING]}, None, [(STREAM.splitlines(), [], 0)]),
}


def check_all_case(check, benchmarks, disabled, docker_runs):
    """check_all()'s exit status and what it said of each set and benchmark (skip/FAIL/ok lines)."""
    runs = list(docker_runs)

    def run(arguments, **_):
        if arguments[:2] == ["docker", "run"]:
            stdout, stderr, code = runs.pop(0)
            return subprocess.CompletedProcess(arguments, code, ("\n".join(stdout) + "\n" if stdout else "").encode(), ("\n".join(stderr) + "\n").encode())
        if arguments[0] == sys.executable:  # scripts/check-events.py
            return subprocess.CompletedProcess(arguments, 0, b"ok: 3 events", b"")
        return subprocess.CompletedProcess(arguments, 0, b"", b"")  # make, docker build, docker rmi

    check.io_uring_refused = lambda: disabled
    topology = types.SimpleNamespace(cpus=[0], per_core={0: 1})  # one CPU: no placement of two threads
    said = io.StringIO()
    with contextlib.redirect_stdout(said), contextlib.redirect_stderr(io.StringIO()):
        status = check.check_all(benchmarks, topology, [], None, run=run, arch="x86_64", arches={})
    # "skip <name> {set}" for what it said of a set, "skip <name>" of the whole benchmark.
    verdicts = []
    for line in said.getvalue().splitlines():
        found = re.match(r"^(skip|FAIL|ok) +([a-z0-9_]+)( \{|:)", line)
        if found:
            verdicts.append("%s %s%s" % (found.group(1), found.group(2), " {set}" if found.group(3) == " {" else ""))
    return {"status": status, "said": verdicts, "left": len(runs)}


def shell_quote(text):
    return "'" + text.replace("'", "'\"'\"'") + "'"


def check_all_memory_bounds(check):
    """Run check_all() with oversized scheduled memory/sort sets and capture the
    LM_PARAM_* variables passed to `docker run`."""
    benchmarks = {
        "memory_read": [{"size_bytes": 17179869184, "threads": "all", "path": "avx2"}],
        "memory_write": [{"size_bytes": 17179869184, "threads": "all", "order": "sequential"}],
        "memory_read_random": [{"size_bytes": 8589934592, "threads": 1}],
        "memory_latency": [{"size_bytes": 1073741824, "hugepage": "always"}],
        "memory_stream": [
            {"array_bytes": 4294967296, "kernel": "triad", "threads": "all", "numa": "local"},
            {"array_bytes": 4294967296, "kernel": "copy", "threads": 1, "numa": "remote"},
        ],
        "sort": [
            {"size_bytes": 536870912, "threads": "all"},
            {"size_bytes": 1048576},
        ],
    }
    captured = []

    def run(arguments, **_):
        if arguments[:2] == ["docker", "run"]:
            env = {}
            for i, token in enumerate(arguments):
                if token == "-e" and i + 1 < len(arguments):
                    k, _, v = arguments[i + 1].partition("=")
                    env[k] = v
            image = arguments[-2]
            captured.append({"image": image, "env": env})
            return subprocess.CompletedProcess(arguments, 0, STREAM.encode(), b"")
        if arguments[0] == sys.executable:
            return subprocess.CompletedProcess(arguments, 0, b"ok: 3 events", b"")
        return subprocess.CompletedProcess(arguments, 0, b"", b"")

    topology = types.SimpleNamespace(cpus=[0], per_core={0: 1})
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        status = check.check_all(benchmarks, topology, [], None, run=run, arch="x86_64", arches={})
    return {"status": status, "runs": captured}


def main():
    out = sys.argv[1]
    os.makedirs(out)
    check = load()
    results = {}
    for index, (case, (name, params, stdout, stderr, code)) in enumerate(CASES.items()):
        stub = os.path.join(out, "stub-%d" % index)
        with open(stub, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\n")
            for line in stdout:
                handle.write("printf '%%s\\n' %s\n" % shell_quote(line))
            for line in stderr:
                handle.write("printf '%%s\\n' %s >&2\n" % shell_quote(line))
            handle.write("exit %d\n" % code)
        os.chmod(stub, 0o755)
        done = subprocess.run([stub, "--quick"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        results[case] = check.skip_problem(name, params, done.returncode, done.stdout, done.stderr)
    # A set for another architecture: skipped only when the binary refuses it in its own words.
    for index, (case, (stdout, stderr, code)) in enumerate(ARCH_CASES.items()):
        stub = os.path.join(out, "arch-stub-%d" % index)
        with open(stub, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\n")
            for line in stdout:
                handle.write("printf '%%s\\n' %s\n" % shell_quote(line))
            for line in stderr:
                handle.write("printf '%%s\\n' %s >&2\n" % shell_quote(line))
            handle.write("exit %d\n" % code)
        os.chmod(stub, 0o755)
        done = subprocess.run([stub, "--quick"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        results["arch: " + case] = check.arch_refusal_problem(done.returncode, done.stdout, done.stderr)
    # Which sets the schedule runs only on another architecture than each machine's.
    with open(os.path.join(ROOT, "schedule.json"), encoding="utf-8") as handle:
        schedule = json.load(handle)
    # As main() gathers them: a set's architectures are those of every entry that holds it.
    arches = {}
    for entry in schedule["benchmarks"]:
        for params in entry["params"]:
            key = (entry["name"], json.dumps(params, sort_keys=True))
            arches[key] = arches.get(key, set()) | check.entry_arches(entry, schedule["targets"])
    other = {}
    for machine in ("x86_64", "arm64"):
        found = set()
        for entry in schedule["benchmarks"]:
            for params in entry["params"]:
                if check.arch_skip(entry["name"], params, machine, arches):
                    found.add("%s %s" % (entry["name"], params.get("path", "")))
        other[machine] = sorted(found)
    results["sets for another architecture"] = other
    # Every scheduled benchmark that links AWS-LC and reaches an external service talks to a stand-in
    # in the check, and has sets of its own there. net_throughput links AWS-LC for optional peer-to-peer
    # TLS 1.3 and serves itself on loopback under --quick, so it needs no external stand-in.
    tls = []
    for entry in schedule["benchmarks"]:
        if entry["name"] == "net_throughput":
            continue
        with open(os.path.join(ROOT, "benchmarks", entry["name"], "Makefile"), encoding="utf-8") as handle:
            links = "AWS_LC_LIBS" in handle.read()
        for params in entry["params"]:
            if links and check.standin_of(entry["name"], params) is None:
                tls.append(entry["name"])
            if links and entry["name"] not in check.SERVICE_SETS:
                tls.append(entry["name"] + " (no SERVICE_SETS)")
    results["tls without a stand-in"] = sorted(set(tls))
    # Every scheduled memory/sort set is bounded in scratch mode while preserving non-size parameters.
    max_effective = {}
    preserved_non_size = True
    for entry in schedule["benchmarks"]:
        name = entry["name"]
        if name not in check.SCRATCH_MEMORY_CAPS:
            continue
        key, _ = check.SCRATCH_MEMORY_CAPS[name]
        for params in entry["params"]:
            bounded = check.scratch_params(name, params)
            max_effective[name] = max(max_effective.get(name, 0), bounded[key])
            for k, v in params.items():
                if k != key and bounded.get(k) != v:
                    preserved_non_size = False
    results["memory_bounds"] = {
        "max_effective": max_effective,
        "preserved_non_size": preserved_non_size,
        "check_all": check_all_memory_bounds(load()),
    }
    # Whole benchmarks through check_all(), and benchmark_problem() itself.
    results["check_all"] = {case: check_all_case(load(), *spec) for case, spec in CHECK_ALL_CASES.items()}
    results["benchmark_problem"] = {
        "io_uring on every set": check.benchmark_problem("disk_read_io_uring", 0, ["io_uring", "io_uring"]),
        "io_uring and arch": check.benchmark_problem("disk_read_io_uring", 0, ["io_uring", "arch"]),
        "arch on every set": check.benchmark_problem("memory_read", 0, ["arch"]),
        "a placement among them": check.benchmark_problem("mutex", 0, ["io_uring", "placement"]),
        "no set at all": check.benchmark_problem("syscall", 0, []),
        "one ran": check.benchmark_problem("mutex", 1, ["placement"]),
    }
    print(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
