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

import importlib.util
import json
import os
import subprocess
import sys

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


def shell_quote(text):
    return "'" + text.replace("'", "'\"'\"'") + "'"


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
    # Every scheduled benchmark that links AWS-LC talks to a stand-in in the check, and has sets of its own there.
    tls = []
    for entry in schedule["benchmarks"]:
        with open(os.path.join(ROOT, "benchmarks", entry["name"], "Makefile"), encoding="utf-8") as handle:
            links = "AWS_LC_LIBS" in handle.read()
        for params in entry["params"]:
            if links and check.standin_of(entry["name"], params) is None:
                tls.append(entry["name"])
            if links and entry["name"] not in check.SERVICE_SETS:
                tls.append(entry["name"] + " (no SERVICE_SETS)")
    results["tls without a stand-in"] = sorted(set(tls))
    print(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
