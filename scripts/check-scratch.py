#!/usr/bin/env python3
"""Shows that every static build in schedule.json runs alone.

    python3 scripts/check-scratch.py              every benchmark with a static build
    python3 scripts/check-scratch.py syscall hash only these

For each benchmark whose builds in schedule.json include "static", it builds
benchmarks/<name>/build/static/<name> once, however many entries name it, makes
an image FROM scratch holding that file and nothing else, and runs it there once
for every parameter set the schedule gives it in any entry, with --quick and the
set's LM_PARAM_* variables, as runner/run.py would pass them. Each stream must
pass scripts/check-events.py. An entry's instance_types are not consulted: this
machine is not any of them.

Some parameter sets ask for CPUs this machine may not have: `mutex`'s
`distinct_cores` needs as many cores as threads, and `smt_siblings` a core with
that many hardware threads. Whether this machine can provide them is decided
here, from the topology in /sys of the CPUs this process may run on, and the
container is given exactly those CPUs. A set this machine cannot provide is
still run once, and is reported as skipped only when the binary agrees in its
own words: it exits 2, its stream is `started` and nothing after it, and its
stderr has the line that refuses exactly that set (`error: placement
<placement> is impossible here: ...`). Anything else, such as an exit 2 for
another reason, fails. Every other set must pass, and every benchmark must have
at least one set that runs (for `mutex`, the one-thread sets need one CPU, so
they always run).

The container's only addition is an empty tmpfs at /tmp, which `syscall`'s
`stat` set is given as its path; the box's /tmp is a tmpfs too. No measured Run
goes through Docker: this only shows that the binary needs no other file.

The disk benchmarks read a Fixture the box makes at boot, and write a scratch
file of their own, in the directory their `dir` names. Here runner/fixture.c
(built with this machine's compiler) makes a 64 MiB Fixture in a new directory
under /tmp (or $LM_SCRATCH_DISK_DIR), which must be on a file system that
does direct I/O, and that directory is mounted at each set's `dir`. Under
--quick the binaries read at most 64 MiB of a span and write at most 16 MiB,
so the schedule's sets run against it as they are. The directory is removed
at the end. disk_read_io_uring and disk_write_io_uring run without Docker's
seccomp filter, whose default refuses io_uring (the box has no such filter);
when this machine's kernel refuses io_uring itself (kernel.io_uring_disabled,
or io_uring_setup refused with no such setting to say so), their sets are
skipped, held to the same standard: the binary must exit 2 after `started`
alone, saying `error: io_uring is not available here: ...`. A benchmark every
one of whose sets is skipped so, or as another architecture's (below), is
reported as skipped: nothing on this machine could show it, and the binary
said why. Every other benchmark must have at least one set that runs.

A benchmark that reaches a service over TLS never reaches the real one here.
A local stand-in with a throwaway CA and a resolver runs on this machine's
loopback: tests/http-get/standin.py for http_get's sigv4 sets of one key,
tests/s3-benchmarks/standin.py for the rest of S3 (http_get's key pool and S3
Express sets, http_head, http_put, s3_throughput), tests/net-and-ec2/standin.py
for net_region_mesh and ec2_launch_probe (STANDIN_OF). The container shares
this machine's network (--network host) and is given only the stand-in's CA,
mounted at the set's `ca_file`, and a resolver file naming the stand-in,
mounted at its `resolv_conf`, with LM_SERVICE_* pointing at the stand-in and
test credentials. Each stream must also hold none of those credentials. Their
sets are the schedule's when the schedule has any, and otherwise
SERVICE_SETS below, so each is checked before it is scheduled. Building them
needs cmake, a C++ compiler and AWS-LC's source archive, whose path is
AWS_LC_ARCHIVE (benchmarks/harness/c/vendor/aws-lc.lock); AWS-LC is built
once, into AWS_LC_DIR (benchmarks/http_get/build/aws-lc unless set), for all
of them. net_rtt and net_throughput are given no peer: under --quick each
serves itself on the container's loopback.

A set whose entries run only on targets of another architecture than this
machine (schedule.json's `arch`) is run all the same: it passes as any other
set (net_rtt's, scheduled on arm64 alone, run anywhere), or it is reported as
skipped only when the binary refuses it in its own words: exit 2 after
`started` alone, with a `usage error: ` line (memory_read's neon sets on
x86_64, its avx2 sets on aarch64). Any other failure fails.

Needs make, a C compiler with the static C library, Docker, and Python 3.
Exit status 0 when every execution ran and every stream is valid, 1 when not.
"""

import collections
import concurrent.futures
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DOCKERFILE = "FROM scratch\nCOPY {name} /bench\nENTRYPOINT [\"/bench\"]\n"
CPU = "/sys/devices/system/cpu"
IO_URING = ("disk_read_io_uring", "disk_write_io_uring")
# Cap memory and sort working sets in scratch mode so scheduled 16 GiB / 12 GiB /
# 8 GiB / 512 MiB sets do not OOM a 16 GB CI runner under --quick while still
# exercising every scheduled kernel, path, order, thread mode, and NUMA mode.
SCRATCH_MEMORY_CAPS = {
    "memory_read": ("size_bytes", 64 << 20),
    "memory_write": ("size_bytes", 64 << 20),
    "memory_read_random": ("size_bytes", 64 << 20),
    "memory_latency": ("size_bytes", 64 << 20),
    "memory_stream": ("array_bytes", 16 << 20),
    "sort": ("size_bytes", 16 << 20),
}
# schedule.json's arch, in the words platform.machine() uses.
ARCH_OF_MACHINE = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "arm64", "arm64": "arm64"}


def machine_arch():
    return ARCH_OF_MACHINE.get(platform.machine().lower(), platform.machine().lower())


def entry_arches(entry, targets):
    """The architectures of the targets a schedule entry runs on (every target's
    without instance_types); x86_64 for a target that names none."""
    types = entry.get("instance_types")
    return {target.get("arch", "x86_64") for target in targets if types is None or target.get("instance_type") in types}


def param_text(value):
    """A parameter as runner/run.py gives it to the binary."""
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def parse_cpulist(text):
    """The CPUs of a kernel CPU list such as "0-3,8"."""
    cpus = set()
    for part in text.strip().split(","):
        first, _, last = part.partition("-")
        cpus.update(range(int(first), int(last or first) + 1))
    return cpus


def cpu_list(cpus):
    return ",".join(str(cpu) for cpu in sorted(cpus))


class Topology:
    """The CPUs this process may run on, and the core each is on (named by the
    lowest CPU of its thread_siblings_list, as the mutex binary names it)."""

    def __init__(self):
        self.cpus = sorted(os.sched_getaffinity(0))
        self.core_of = {}
        for cpu in self.cpus:
            with open("%s/cpu%d/topology/thread_siblings_list" % (CPU, cpu), encoding="ascii") as handle:
                self.core_of[cpu] = min(parse_cpulist(handle.read()))
        self.per_core = collections.Counter(self.core_of.values())

    def describe(self):
        cores = len(self.per_core)
        return "CPUs %s, on %d core%s, at most %d on one core" % (
            cpu_list(self.cpus), cores, "" if cores == 1 else "s", max(self.per_core.values()))


FIXTURE_BYTES = 64 << 20  # the most a --quick disk binary reads of a span

# The sets of a stand-in benchmark that has no entry in the schedule: http_get's
# five of the step-5 study (#43), and one or two of each other, as the box would run them.
_TLS = {"timeout_ms": 10000, "ca_file": "/etc/pki/tls/certs/ca-bundle.crt", "resolv_conf": "/etc/resolv.conf"}
_HTTP_GET = dict(_TLS, gap_mean_ms=200, budget_seconds=240, auth="sigv4")
_S3 = dict(_TLS, gap_mean_ms=100, budget_seconds=120)
SERVICE_SETS = {
    "http_get": [dict(object_bytes=size, key="http_get/v1/%d" % size, connection=connection, **_HTTP_GET)
                 for size, connection in ((4096, "new"), (4096, "reused"), (131072, "new"), (131072, "reused"), (16777216, "new"))],
    "http_head": [dict(key="http_get/v1/4096", connection=connection, auth=auth, **_S3)
                  for connection, auth in (("new", "sigv4"), ("reused", "s3express"))],
    "http_put": [dict(object_bytes=4096, key_prefix="scratch/http_put/v1", condition=condition, connection="reused", auth=auth, **_S3)
                 for condition, auth in (("none", "sigv4"), ("if_none_match", "sigv4"), ("if_match", "sigv4"), ("none", "s3express"))],
    "s3_throughput": [dict(object_bytes=16777216, key="http_get/v1/16777216", concurrency=concurrency, duration_ms=3000, auth=auth, **_TLS)
                      for concurrency, auth in ((1, "sigv4"), (4, "s3express"))],
    "s3_put_throughput": [
        dict(mode="put", object_bytes=65536, key_prefix="scratch/s3_put_throughput/v1", key_mode="spread_prefix",
             concurrency=2, duration_ms=200, scheme="https", payload_hash="unsigned", auth="sigv4", **_TLS),
        dict(mode="mpu", object_bytes=262144, part_bytes=262144, key_prefix="scratch/s3_put_throughput/v1",
             key_mode="spread_prefix", concurrency=2, scheme="https", payload_hash="unsigned", auth="s3express", **_TLS),
    ],
    "net_region_mesh": [dict(target_region="eu-west-1", gap_mean_ms=50, budget_seconds=120, **_TLS)],
    "ec2_launch_probe": [dict(mode="spot_price", target_instance_type="c8g.2xlarge", target_zone="us-east-2c", interval_ms=2000,
                              launch_timeout_seconds=300, budget_seconds=120, auth="sigv4", **_TLS)],
}


def standin_of(name, params):
    """Which stand-in a set of a benchmark talks to: "http_get", "s3" or "aws", or None for none."""
    if name == "http_get":
        return "http_get" if params.get("auth") == "sigv4" and not params.get("key_pool_size") else "s3"
    if name in ("http_head", "http_put", "s3_throughput"):
        return "s3"
    if name == "s3_put_throughput":
        return "s3_put"
    if name in ("net_region_mesh", "ec2_launch_probe"):
        return "aws"
    return None


STANDIN_SCRIPTS = {"http_get": ("tests", "http-get", "standin.py"), "s3": ("tests", "s3-benchmarks", "standin.py"),
                   "s3_put": ("tests", "s3-put-throughput", "standin.py"),
                   "aws": ("tests", "net-and-ec2", "standin.py")}
# Test credentials for the stand-in. Not real; each must still never reach a stream or stderr.
TEST_KEY_ID = "ASIAQLEDGERMATHTEST1"
TEST_SECRET = "lmTestSecret/abcdefghijklmnopqrstuvwxyz+0123"
TEST_TOKEN = "IQoJb3JpZ2luX2VjEPT//////////wEaCXVzLWVhc3QtMiJHMEUCIQLEDGERMATHTESTTOKEN+abc/def=="


class Standin:
    """One stand-in (STANDIN_SCRIPTS) on this machine's loopback, until close()."""

    def __init__(self, kind="http_get"):
        self.kind = kind
        self.directory = tempfile.mkdtemp(prefix="lm-scratch-standin-")
        self.process = subprocess.Popen([sys.executable, "-I", os.path.join(ROOT, *STANDIN_SCRIPTS[kind]),
                                         os.path.join(self.directory, "standin")],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        line = self.process.stdout.readline()
        if not line:
            self.close()
            sys.exit("the %s stand-in did not start" % kind)
        self.ports = json.loads(line)
        self.resolv_conf = os.path.join(self.directory, "resolv.conf")
        with open(self.resolv_conf, "w", encoding="ascii") as handle:
            handle.write("nameserver 127.0.0.1:%d\n" % self.ports["dns_port"])
        extra_http = (", HTTP on port %d" % self.ports["http_port"]) if "http_port" in self.ports else ""
        print("the %s stand-in on 127.0.0.1: DNS on port %d, HTTPS on port %d%s" % (kind, self.ports["dns_port"], self.ports["https_port"], extra_http))

    def arguments(self, params, name="http_get"):
        """What `docker run` needs for a set: the network, the two files, the Service's variables."""
        host = {"http_get": "ok.s3.lm.test", "s3": "ok.s3.lm.test", "s3_put": "ok.s3.lm.test",
                "aws": "ec2.lm.test" if name == "ec2_launch_probe" else "region.lm.test"}[self.kind]
        scheme = params.get("scheme", "https") if self.kind in ("s3", "s3_put") else "https"
        if scheme == "http" and "http_port" in self.ports:
            endpoint = "http://%s:%d" % (host, self.ports["http_port"])
        else:
            endpoint = "https://%s:%d" % (host, self.ports["https_port"])
        service = {"LM_SERVICE_ENDPOINT": endpoint}
        if name != "net_region_mesh":
            service.update({
                "LM_SERVICE_REGION": "us-east-2",
                "LM_SERVICE_AWS_ACCESS_KEY_ID": TEST_KEY_ID,
                "LM_SERVICE_AWS_SECRET_ACCESS_KEY": TEST_SECRET,
                "LM_SERVICE_AWS_SESSION_TOKEN": TEST_TOKEN,
            })
        found = ["--network", "host", "-v", "%s:%s:ro" % (self.ports["ca_file"], params["ca_file"]),
                 "-v", "%s:%s:ro" % (self.resolv_conf, params["resolv_conf"])]
        for key, value in service.items():
            found += ["-e", "%s=%s" % (key, value)]
        return found

    def close(self):
        self.process.kill()
        self.process.wait()
        shutil.rmtree(self.directory, ignore_errors=True)


def secrets_in(text):
    """The test credentials found in `text`, ignoring case."""
    lower = text.lower()
    return [name for name, secret in (("the key ID", TEST_KEY_ID), ("the secret key", TEST_SECRET), ("the token", TEST_TOKEN))
            if secret.lower() in lower]


def io_uring_refused():
    """Why this machine's kernel refuses io_uring to a container's root, or None.
    kernel.io_uring_disabled (Linux 6.6 and later): 0 allows it, 1 allows it to
    CAP_SYS_ADMIN or io_uring_group only (a container has neither), 2 to no one."""
    try:
        with open("/proc/sys/kernel/io_uring_disabled", encoding="ascii") as handle:
            value = handle.read().strip()
    except OSError:
        return None
    if value in ("1", "2"):
        return "this machine's kernel.io_uring_disabled is %s" % value
    return None


def make_fixture_directory():
    """A new directory holding a --quick Fixture, made as the box makes one."""
    base = os.environ.get("LM_SCRATCH_DISK_DIR", "/tmp")
    directory = tempfile.mkdtemp(prefix="lm-scratch-disk-", dir=base)
    tool = os.path.join(directory, "fixture")
    harness = os.path.join(ROOT, "benchmarks", "harness", "c")
    built = subprocess.run(["cc", "-O2", "-I", harness, "-o", tool, os.path.join(ROOT, "runner", "fixture.c")])
    if built.returncode != 0:
        shutil.rmtree(directory, ignore_errors=True)
        sys.exit("runner/fixture.c did not build")
    done = subprocess.run([tool, os.path.join(directory, "ledgermath-fixture-v1"), str(FIXTURE_BYTES)],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    os.remove(tool)
    if done.returncode != 0:
        shutil.rmtree(directory, ignore_errors=True)
        sys.exit("cannot make a Fixture under %s, which must be on a file system that does direct I/O "
                 "(set LM_SCRATCH_DISK_DIR to one): %s" % (base, done.stderr.decode("utf-8", "replace")))
    print("a %d MiB Fixture in %s, mounted at each disk set's dir: %s" % (FIXTURE_BYTES >> 20, directory, done.stdout.decode().strip()))
    return directory


def unmet(name, params, topology):
    """Why this machine cannot provide what the parameter set asks for, or None."""
    if name in IO_URING:
        return io_uring_refused()
    if name not in ("mutex", "context_switch"):
        return None
    threads = 2 if name == "context_switch" else int(params.get("threads", 1))
    placement = params.get("placement")
    cores = len(topology.per_core)
    if placement == "distinct_cores" and cores < threads:
        return "distinct_cores with %d threads needs %d cores, and the CPUs this check may use (%s) are on %d" % (
            threads, threads, cpu_list(topology.cpus), cores)
    most = max(topology.per_core.values())
    if placement == "smt_siblings" and most < threads:
        return "smt_siblings with %d threads needs %d hardware threads of one core, and of the CPUs this check may use (%s) no core has more than %d" % (
            threads, threads, cpu_list(topology.cpus), most)
    return None


def refusal(name, params):
    """The start of the stderr line with which the binary refuses a parameter set
    this machine cannot provide, or None for a benchmark that never does."""
    if name in ("mutex", "context_switch"):
        return "error: placement %s is impossible here: " % params.get("placement")
    if name in IO_URING:
        return "error: io_uring is not available here: "
    return None


def skip_problem(name, params, returncode, stdout, stderr):
    """Why a run of a set this machine cannot provide is not the binary refusing
    it, or None when it is: exit 2, a stream of `started` and nothing after it,
    and the refusal line for this very set on stderr. stdout and stderr are bytes."""
    problems = []
    if returncode != 2:
        problems.append("it exited %d, not 2" % returncode)
    lines = stdout.decode("utf-8", "replace").splitlines()
    try:
        events = [json.loads(line) for line in lines]
    except ValueError:
        events = None
    alone = (events is not None and len(events) == 1 and isinstance(events[0], dict)
             and events[0].get("event") == "started" and events[0].get("schema") == "ledgermath.events/1")
    if not alone:
        problems.append("its stream is not `started` alone (%d line%s)" % (len(lines), "" if len(lines) == 1 else "s"))
    expected = refusal(name, params)
    if expected is None:
        problems.append("%s never refuses a parameter set" % name)
    elif not any(line.startswith(expected) for line in stderr.decode("utf-8", "replace").splitlines()):
        problems.append("its stderr has no line starting %r" % expected)
    return "; ".join(problems) or None


def parse_args(argv):
    """Parses optional `--shard K/N` and benchmark names from argv."""
    shard = None
    only = set()
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--shard":
            if i + 1 >= len(argv):
                sys.exit("usage: --shard K/N")
            shard = argv[i + 1]
            i += 2
        elif arg.startswith("--shard="):
            shard = arg.split("=", 1)[1]
            i += 1
        else:
            only.add(arg)
            i += 1
    if shard is not None:
        parts = shard.split("/")
        if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
            sys.exit("bad --shard %r: expected K/N (1-based)" % shard)
        index, total = int(parts[0]), int(parts[1])
        if total < 1 or index < 1 or index > total:
            sys.exit("bad --shard %r: expected 1 <= K <= N" % shard)
        shard = (index, total)
    return shard, only


def select_shard(benchmarks, shard_index, shard_total):
    """Deterministic greedy bin-pack of benchmarks across `shard_total` shards
    weighted by parameter-set count, returning shard `shard_index` (1-based)."""
    loads = [0] * shard_total
    buckets = [collections.OrderedDict() for _ in range(shard_total)]
    for name, sets in sorted(benchmarks.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        target = min(range(shard_total), key=lambda idx: (loads[idx], idx))
        buckets[target][name] = sets
        loads[target] += max(1, len(sets))
    return buckets[shard_index - 1]


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)
    with open(os.path.join(ROOT, "schedule.json"), encoding="utf-8") as handle:
        schedule = json.load(handle)
    shard, only = parse_args(sys.argv[1:])
    arch = machine_arch()
    targets = schedule.get("targets", [])
    # Each benchmark once, with the parameter sets of all its entries, in the schedule's order,
    # and for each set the architectures of the targets it runs on.
    benchmarks = collections.OrderedDict()
    arches = {}
    for entry in schedule["benchmarks"]:
        if "static" in entry["builds"] and (not only or entry["name"] in only):
            sets = benchmarks.setdefault(entry["name"], [])
            for params in entry["params"]:
                if params not in sets:
                    sets.append(params)
                key = (entry["name"], json.dumps(params, sort_keys=True))
                arches[key] = arches.get(key, set()) | entry_arches(entry, targets)
    for name, sets in SERVICE_SETS.items():
        if name not in benchmarks and (not only or name in only):
            benchmarks[name] = list(sets)
    unknown = only - set(benchmarks)
    if unknown:
        print("no static build of %s in schedule.json" % ", ".join(sorted(unknown)), file=sys.stderr)
        return 2
    if shard is not None:
        benchmarks = select_shard(benchmarks, shard[0], shard[1])
        print("shard %d/%d: %s" % (shard[0], shard[1], ", ".join(benchmarks.keys()) or "(none)"))

    # The TLS benchmarks link AWS-LC, built once for them all (build-aws-lc.sh
    # keeps a build of the same pinned archive, tools and flags).
    os.environ.setdefault("AWS_LC_DIR", os.path.join(ROOT, "benchmarks", "http_get", "build", "aws-lc"))
    topology = Topology()
    print("the CPUs this check may use, and gives the container: %s; this machine is %s" % (topology.describe(), arch))
    cpuset = ["--cpuset-cpus", cpu_list(topology.cpus)]
    disk = make_fixture_directory() if any(name.startswith("disk_read") for name in benchmarks) else None
    kinds = sorted({standin_of(name, params) for name, sets in benchmarks.items() for params in sets} - {None})
    standins = {}
    try:
        for kind in kinds:
            standins[kind] = Standin(kind)
        return check_all(benchmarks, topology, cpuset, disk, standins, arch, arches)
    finally:
        if disk is not None:
            shutil.rmtree(disk, ignore_errors=True)
        for standin in standins.values():
            standin.close()


def arch_skip(name, params, arch, arches):
    """Why a set may not be for this machine's architecture (it runs only on targets
    of another), or None. A set the schedule does not hold is for any. Such a set
    is still run: it passes as any other, or is skipped only when the binary
    refuses it (arch_refusal_problem)."""
    held = arches.get((name, json.dumps(params, sort_keys=True)))
    if not held or arch in held:
        return None
    return "it runs only on %s targets, and this machine is %s" % (", ".join(sorted(held)), arch)


ARCH_REFUSAL = "usage error: "


def arch_refusal_problem(returncode, stdout, stderr):
    """Why a run of a set for another architecture is not the binary refusing it
    here, or None when it is: exit 2, a stream of `started` and nothing after it,
    and a usage error on stderr (memory_read: `path must be "scalar" or "avx2",
    got "neon"`)."""
    problems = []
    if returncode != 2:
        problems.append("it exited %d, not 2" % returncode)
    lines = stdout.decode("utf-8", "replace").splitlines()
    try:
        events = [json.loads(line) for line in lines]
    except ValueError:
        events = None
    if not (events is not None and len(events) == 1 and isinstance(events[0], dict) and events[0].get("event") == "started"):
        problems.append("its stream is not `started` alone (%d line%s)" % (len(lines), "" if len(lines) == 1 else "s"))
    if not any(line.startswith(ARCH_REFUSAL) for line in stderr.decode("utf-8", "replace").splitlines()):
        problems.append("its stderr has no line starting %r" % ARCH_REFUSAL)
    return "; ".join(problems) or None


# Why a set was skipped, each validated by the binary's own refusal (see check_all):
# the kernel refused io_uring, the set is another architecture's, or this
# machine lacks the CPUs a placement asks for.
SKIP_IO_URING, SKIP_ARCH, SKIP_PLACEMENT = "io_uring", "arch", "placement"


def benchmark_problem(name, ran, skipped):
    """Why a benchmark's sets, all run or validly skipped, show nothing, or None.
    `skipped` is the kind of each set skipped. A benchmark with no set run
    passes only when every set was skipped because this machine's kernel
    refused io_uring or because it is another architecture's (each in the
    binary's own words): nothing here could show it, and the binary said so.
    A placement this machine lacks is no such reason (mutex's one-thread sets
    always run), and neither is having no set at all."""
    if ran > 0:
        return None
    if skipped and all(kind in (SKIP_IO_URING, SKIP_ARCH) for kind in skipped):
        return None
    return "this machine can run none of its parameter sets, so nothing was shown"


# Bounds for S3 throughput sets in scratch mode so multi-GiB / high-concurrency
# scheduled entries stay fast and bounded against the local Python stand-ins
# while still exercising every mode, auth, scheme, checksum/hash, Range GET, and key pool.
SCRATCH_S3T_MAX_BYTES = 1 << 20          # 1 MiB
SCRATCH_S3T_MAX_RANGE_BYTES = 256 << 10  # 256 KiB
SCRATCH_S3T_MAX_CONCURRENCY = 8


def scratch_params(name, params):
    """Returns a scratch-bounded copy of `params` for `name`: caps large
    memory/sort working sets so CI runners do not OOM, and caps S3 throughput
    sizes/concurrency against local Python stand-ins while preserving every
    kernel, path, order, thread mode, NUMA mode, auth, scheme, and Range GET."""
    spec = SCRATCH_MEMORY_CAPS.get(name)
    if spec is not None:
        key, limit = spec
        value = params.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value > limit:
            bounded = dict(params)
            bounded[key] = limit
            return bounded
        return params
    if name == "s3_put_throughput":
        out = dict(params)
        if "concurrency" in out:
            out["concurrency"] = min(int(out["concurrency"]), 4)
        if out.get("mode") == "mpu":
            size = min(int(out.get("object_bytes", 262144)), 262144)
            out["object_bytes"] = size
            out["part_bytes"] = size
        elif "object_bytes" in out:
            out["object_bytes"] = min(int(out["object_bytes"]), 262144)
        return out
    if name == "s3_throughput":
        out = dict(params)
        old_bytes = int(out.get("object_bytes", 65536))
        new_bytes = min(old_bytes, SCRATCH_S3T_MAX_BYTES)
        if new_bytes != old_bytes:
            out["object_bytes"] = new_bytes
            if "key" in out:
                parts = str(out["key"]).split("/")
                parts = [str(new_bytes) if part == str(old_bytes) else part for part in parts]
                out["key"] = "/".join(parts)
        if "range_bytes" in out and int(out["range_bytes"]) > 0:
            out["range_bytes"] = min(int(out["range_bytes"]), SCRATCH_S3T_MAX_RANGE_BYTES, new_bytes)
        if "concurrency" in out:
            out["concurrency"] = min(int(out["concurrency"]), SCRATCH_S3T_MAX_CONCURRENCY)
        return out
    if name == "ec2_launch_probe":
        if "interval_ms" in params and int(params["interval_ms"]) > 0:
            out = dict(params)
            out["interval_ms"] = 0
            return out
        return params
    return params


def check_all(benchmarks, topology, cpuset, disk, standins=None, arch=None, arches=None, run=None):
    """`run` stands in for subprocess.run, in tests/check-scratch-cases.py."""
    failures = []
    standins = standins or {}
    arch = arch or machine_arch()
    arches = arches or {}
    injected_run = run is not None
    run = run or subprocess.run
    jobs = 1 if injected_run else max(1, min(int(os.environ.get("LM_SCRATCH_JOBS", str(min(4, os.cpu_count() or 1)))), 8))
    disk_base = os.environ.get("LM_SCRATCH_DISK_DIR", "/tmp")
    for name, sets in benchmarks.items():
        directory = os.path.join(ROOT, "benchmarks", name)
        make_cmd = ["make", "--no-print-directory", "-C", directory, "-B", "BUILD=static"]
        if jobs > 1:
            make_cmd.insert(2, "-j%d" % jobs)
        built = run(make_cmd)
        if built.returncode != 0:
            # make has said why above (for http_get, often that AWS_LC_ARCHIVE is not set); the others still run.
            failures.append(name)
            print("FAIL %s: make BUILD=static exited %d" % (name, built.returncode))
            continue
        context = os.path.join(directory, "build", "static")
        image = "lm-scratch-" + name.replace("_", "-")
        run(["docker", "build", "-q", "-t", image, "-f", "-", context],
            input=DOCKERFILE.format(name=name).encode(), stdout=subprocess.DEVNULL, check=True)
        ran = 0
        skipped = []
        seen_bounded = set()
        work_items = []
        for params in sets:
            run_params = scratch_params(name, params)
            other_arch = arch_skip(name, params, arch, arches)
            if run_params is not params:
                dedup_key = (json.dumps(run_params, sort_keys=True), other_arch)
                if dedup_key in seen_bounded:
                    continue
                seen_bounded.add(dedup_key)
            work_items.append((run_params, other_arch))

        def run_one(item):
            run_params, other_arch = item
            environment = []
            for key, value in run_params.items():
                environment += ["-e", "LM_PARAM_%s=%s" % (key.upper(), param_text(value))]
            label = "%s %s" % (name, json.dumps(run_params))
            reason = unmet(name, run_params, topology)
            extra = []
            own_disk = None
            if "dir" in run_params:
                if name.startswith("disk_write") and not injected_run:
                    own_disk = tempfile.mkdtemp(prefix="lm-scratch-write-", dir=disk_base)
                    extra += ["-v", "%s:%s" % (own_disk, run_params["dir"])]
                elif disk is not None:
                    extra += ["-v", "%s:%s" % (disk, run_params["dir"])]
            if name in IO_URING:
                extra += ["--security-opt", "seccomp=unconfined"]
            kind = standin_of(name, run_params)
            if kind is not None:
                extra += standins[kind].arguments(run_params, name)
            try:
                done = run(["docker", "run", "--rm", "--tmpfs", "/tmp"] + cpuset + extra + environment + [image, "--quick"],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            finally:
                if own_disk is not None:
                    shutil.rmtree(own_disk, ignore_errors=True)
            stderr = done.stderr.decode("utf-8", "replace")
            if reason is None and name in IO_URING and done.returncode == 2 \
                    and skip_problem(name, run_params, done.returncode, done.stdout, done.stderr) is None:
                # kernel.io_uring_disabled said nothing (an older kernel, or the
                # refusal is a sandbox's around this check), but the kernel refused
                # io_uring_setup itself, and the binary says so in its own words.
                reason = "this machine's kernel or sandbox refuses io_uring_setup"
            if reason is not None:
                problem = skip_problem(name, run_params, done.returncode, done.stdout, done.stderr)
                if problem is not None:
                    return ("fail", label, "FAIL %s: this machine cannot provide it (%s), but the binary did not refuse it: %s\n%s"
                            % (label, reason, problem, stderr))
                said = next(line for line in stderr.splitlines() if line.startswith(refusal(name, run_params)))
                return ("skip", SKIP_IO_URING if name in IO_URING else SKIP_PLACEMENT,
                        "skip %s: %s; the binary agrees: exit 2 after `started` alone, %s" % (label, reason, said))
            if other_arch is not None and done.returncode != 0:
                problem = arch_refusal_problem(done.returncode, done.stdout, done.stderr)
                if problem is not None:
                    return ("fail", label, "FAIL %s: %s, and the binary did not refuse it in its own words: %s\n%s" % (label, other_arch, problem, stderr))
                said = next(line for line in stderr.splitlines() if line.startswith(ARCH_REFUSAL))
                return ("skip", SKIP_ARCH, "skip %s: %s; the binary refuses it here: exit 2 after `started` alone, %s" % (label, other_arch, said))
            if kind is not None:
                leaked = secrets_in(done.stdout.decode("utf-8", "replace") + stderr)
                if leaked:
                    return ("ran_fail", label, "FAIL %s: its output holds %s" % (label, ", ".join(leaked)))
            if done.returncode != 0:
                return ("ran_fail", label, "FAIL %s: exit %d\n%s" % (label, done.returncode, stderr))
            check = run([sys.executable, os.path.join(ROOT, "scripts", "check-events.py"), "--quick"],
                        input=done.stdout, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if check.returncode != 0:
                return ("ran_fail", label, "FAIL %s: the stream is not valid\n%s" % (label, check.stdout.decode("utf-8", "replace")))
            return ("ok", None, "ok   %s: %s" % (label, check.stdout.decode().strip()))

        uses_standin = any(standin_of(name, p) is not None for p, _ in work_items)
        can_parallel = jobs > 1 and len(work_items) > 1 and name not in ("mutex", "context_switch") and not uses_standin
        if can_parallel:
            with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
                outcomes = list(pool.map(run_one, work_items))
        else:
            outcomes = [run_one(item) for item in work_items]

        for status, payload, message in outcomes:
            print(message)
            if status == "fail":
                failures.append(payload)
            elif status == "skip":
                skipped.append(payload)
            elif status == "ran_fail":
                ran += 1
                failures.append(payload)
            else:
                ran += 1
        problem = benchmark_problem(name, ran, skipped)
        if problem is not None:
            failures.append(name)
            print("FAIL %s: %s" % (name, problem))
        elif ran == 0:
            print("skip %s: every parameter set was skipped (%s), each refused by the binary in its own words; nothing here could show it"
                  % (name, ", ".join(sorted(set(skipped)))))
        run(["docker", "rmi", "-f", image], stdout=subprocess.DEVNULL, check=False)

    if failures:
        print("%d of the executions failed" % len(failures), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
