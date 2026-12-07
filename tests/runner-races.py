#!/usr/bin/env python3
"""Drives runner/run.py through races a real box can hit, and through a
schedule that names instance types. Used by tests/runner.test.ts.

    python3 tests/runner-races.py CASE OUT [RUN_PY]

It makes a fake benchmark (a shell script, so no compiler is needed), stubs
out run.py's environment dump and instance metadata, runs a schedule of two
executions through run.py's main(), and forces one case:

    timeout-kills       the binary sleeps; the runner's 1-second timeout kills it
    alarm-after-exit    the binary ends at once, and the timeout's alarm (5 seconds,
                        far longer than the binary needs to end) fires after it was
                        reaped, before the runner cancels it: the reap waits until
                        the alarm is certain to have fired
    stop-while-running  the runner is sent SIGTERM once it has launched the binary,
                        which sleeps
    stop-after-exit     the runner is sent SIGTERM just after it reaped the binary
    stop-in-after-dump  the runner is sent SIGTERM as the dump after the binary starts

or runs a schedule of four entries, two of them for other instance types, on
a box that says it is an m5.large, or on one whose instance metadata answers
nothing:

    instance-types      the box is an m5.large
    no-instance-type    the box's type is unknown

OUT gets runs/, blobs/ and boots/ as run.py writes them, status, run.py's exit
status, and builds.json, every `make -B` run.py ran as [directory, BUILD=...].
RUN_PY defaults to runner/run.py of this checkout.
"""

import importlib.util
import json
import os
import signal
import subprocess
import sys
import threading
import time

ALARM_SECONDS = 5   # alarm-after-exit's timeout: far longer than `sh -c "exit 0"` needs
WAIT_SECONDS = 120  # the most any condition is waited for

HERE = os.path.dirname(os.path.abspath(__file__))
CASES = ("timeout-kills", "alarm-after-exit", "stop-while-running", "stop-after-exit", "stop-in-after-dump",
         "instance-types", "no-instance-type", "az-probe", "az-probe-no-imds-zone")

# What IMDS answers in the instance-types case: the documentation's example ids.
M5_LARGE = {
    "meta-data/instance-id": "i-0123456789abcdef0",
    "meta-data/instance-type": "m5.large",
    "meta-data/ami-id": "ami-0123456789abcdef0",
    "meta-data/placement/region": "us-east-2",
    "meta-data/placement/availability-zone": "us-east-2c",
    "meta-data/placement/availability-zone-id": "use2-az3",
}

C8I_2XLARGE_AZ1 = {
    "meta-data/instance-id": "i-0123456789abcdef1",
    "meta-data/instance-type": "c8i.2xlarge",
    "meta-data/ami-id": "ami-0123456789abcdef0",
    "meta-data/placement/region": "us-east-2",
    "meta-data/placement/availability-zone": "us-east-2a",
    "meta-data/placement/availability-zone-id": "use2-az1",
}


def main():
    case, out = sys.argv[1], os.path.abspath(sys.argv[2])
    if case not in CASES:
        sys.exit("unknown case %s; one of %s" % (case, ", ".join(CASES)))
    run_py = sys.argv[3] if len(sys.argv) > 3 else os.path.join(HERE, "..", "runner", "run.py")
    spec = importlib.util.spec_from_file_location("ledgermath_run", run_py)
    run = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(run)

    root = os.path.join(out, "root")
    benchmark = os.path.join(root, "benchmarks", "fake")
    os.makedirs(benchmark)
    os.makedirs(os.path.join(root, "runner"))
    with open(os.path.join(root, "runner", "stand-in"), "w") as handle:
        handle.write("the runner's files, for the runner manifest\n")
    with open(os.path.join(benchmark, "fake.sh"), "w") as handle:
        handle.write('#!/bin/sh\nif [ "$LM_PARAM_MODE" = sleep ]; then exec /bin/sleep 30; fi\nexit 0\n')
    with open(os.path.join(benchmark, "Makefile"), "w") as handle:
        handle.write("build:\n\tmkdir -p build/$(BUILD)\n\tcp fake.sh build/$(BUILD)/fake\n\tchmod +x build/$(BUILD)/fake\n"
                     "compiler:\n\t@echo fake-cc 1.0\nresolved:\n\t@echo nothing to resolve\n")
    sleeping = case in ("timeout-kills", "stop-while-running")
    schedule = {"benchmarks": [{
        "name": "fake",
        "builds": ["static"],
        "samples": 1,
        "timeout_seconds": {"timeout-kills": 1, "alarm-after-exit": ALARM_SECONDS}.get(case, 60),
        "params": [{"mode": "sleep" if sleeping else "quick", "n": n} for n in (1, 2)],
    }]}
    if case in ("instance-types", "no-instance-type"):
        def entry(params, **more):
            return dict({"name": "fake", "builds": ["static"], "samples": 1, "timeout_seconds": 60, "params": params}, **more)
        # What schedule.json holds besides benchmarks, which run.py does not read.
        schedule["vcpu_quota"] = {"limit": 64, "reserved_outside_schedule": 4}
        schedule["targets"] = [{"instance_type": t, "vcpus": v, "zone": "us-east-2c", "boots_utc": [b]}
                               for t, v, b in (("m5.large", 2, "04:20"), ("c6i.8xlarge", 32, "04:10"))]
        schedule["benchmarks"] = [
            entry([{"mode": "quick", "n": 1}]),
            entry([{"mode": "quick", "n": 2}], instance_types=["m5.large", "c8i.2xlarge"]),
            entry([{"mode": "quick", "n": 3}], instance_types=["c6i.8xlarge"]),
            # No directory: building it would fail, so a left-out entry is never built.
            dict(entry([{"n": 4}, {"n": 5}], instance_types=["c8a.2xlarge"]), name="absent", builds=["static", "dynamic"]),
        ]
    elif case in ("az-probe", "az-probe-no-imds-zone"):
        def entry(params, **more):
            return dict({"name": "fake", "builds": ["static"], "samples": 1, "timeout_seconds": 60, "params": params}, **more)
        schedule["vcpu_quota"] = {"limit": 64, "reserved_outside_schedule": 4}
        schedule["targets"] = [{"instance_type": "c8i.2xlarge", "vcpus": 8, "zone": "us-east-2c", "boots_utc": ["00:40"]}]
        schedule["az_targets"] = [
            {"instance_type": "c8i.2xlarge", "vcpus": 8, "zone": "us-east-2a", "boots_utc": ["04:35"], "benchmarks": ["fake"]},
        ]
        schedule["benchmarks"] = [
            entry([{"mode": "quick", "n": 1}], az_probe=True),
            entry([{"mode": "quick", "n": 2}], az_probe=True, instance_types=["c8i.2xlarge"]),
            entry([{"mode": "quick", "n": 3}]),  # not marked az_probe -> skipped
            entry([{"mode": "quick", "n": 4}], scope="remote", az_probe=True),  # remote scope -> skipped
            dict(entry([{"n": 5}], az_probe=True), name="absent"),  # not in az_target.benchmarks -> skipped without build
        ]
    with open(os.path.join(out, "schedule.json"), "w") as handle:
        json.dump(schedule, handle)
    archive = os.path.join(out, "source.tar.gz")
    with open(archive, "wb") as handle:
        handle.write(b"a stand-in source archive\n")

    if case == "instance-types":
        metadata = M5_LARGE
    elif case == "az-probe":
        metadata = C8I_2XLARGE_AZ1
    elif case == "az-probe-no-imds-zone":
        metadata = {k: v for k, v in C8I_2XLARGE_AZ1.items() if k != "meta-data/placement/availability-zone"}
        os.environ["LEDGERMATH_AZ_ZONE"] = "us-east-2a"
    else:
        metadata = {}
    run.Imds.get = lambda self, path: metadata.get(path)
    run.dump_sections = lambda cpuid_tool, imds: {"kernel": {"stub": "the dump is stubbed in this test"}}
    # No EC2 API call from a test, whatever credentials this machine has.
    run.ec2_sections = lambda imds: {"ec2_instance": {"stub": "the EC2 API is stubbed in this test"}}

    real_init = subprocess.Popen.__init__
    real_wait = subprocess.Popen.wait
    reaped = []

    def init(self, *args, **kwargs):
        self.launched_at = time.monotonic()  # the runner arms its alarm just after this
        real_init(self, *args, **kwargs)

    def wait(self, timeout=None):
        status = real_wait(self, timeout)
        if str(self.args[0]).endswith("/fake") and not reaped:
            reaped.append(True)
            if case == "alarm-after-exit":
                # Reaped; now past the moment the alarm must fire, so it fires
                # after the reap and before the runner cancels it.
                time.sleep(max(0.0, self.launched_at + ALARM_SECONDS + 1.0 - time.monotonic()))
            if case == "stop-after-exit":
                os.kill(os.getpid(), signal.SIGTERM)
        return status

    subprocess.Popen.__init__ = init
    subprocess.Popen.wait = wait

    real_take_dump = run.take_dump
    dumps = []

    def take_dump(*args):
        dumps.append(True)
        if case == "stop-in-after-dump" and len(dumps) == 2:
            os.kill(os.getpid(), signal.SIGTERM)
        return real_take_dump(*args)

    run.take_dump = take_dump

    real_make = run.make
    builds = []

    def make(directory, *arguments):
        if "-B" in arguments:
            builds.append([os.path.relpath(directory, root)] + [a for a in arguments if a.startswith("BUILD=")])
        return real_make(directory, *arguments)

    run.make = make
    if case == "stop-while-running":
        def stop_once_running():
            # Once the runner has launched the binary, whatever the machine's speed.
            end = time.monotonic() + WAIT_SECONDS
            while time.monotonic() < end:
                child = run.Stop.child
                if child is not None and run.still_running(child):
                    os.kill(os.getpid(), signal.SIGTERM)
                    return
                time.sleep(0.01)
        threading.Thread(target=stop_once_running, daemon=True).start()

    sys.argv = ["run.py", "--root", root, "--out", out, "--schedule", os.path.join(out, "schedule.json"),
                "--source-commit", "0" * 40, "--source-archive", archive]
    status = run.main()
    with open(os.path.join(out, "status"), "w") as handle:
        handle.write("%d\n" % status)
    with open(os.path.join(out, "builds.json"), "w") as handle:
        json.dump(builds, handle)


if __name__ == "__main__":
    main()
