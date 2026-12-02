#!/usr/bin/env python3
"""What box.sh does once provisioning has returned, however it ended.

    python3 provision-leftovers.py RECORD SESSION_FILE INSTANCE_STORE_MOUNT ROOT_VOLUME_DIR STATUS [VOLUME_ROOT]

runner/box.sh runs it right after `provision.py --supervise-seconds`, which
writes its worker's session id to SESSION_FILE. Normally the supervisor has
already ended everything and this finds nothing to do, and writes nothing. If
the supervisor was itself stuck and box.sh's own limit ended it, this:

  - kills every process left in provisioning's session;
  - unmounts the instance store, and each of the target's EBS volumes the
    record lists, if the record does not say it was readied and does say
    provisioning mounted it itself (mount_is_ours: `mounted_by_us`, or
    `mount_started` with that very device mounted there; for a record from
    before those, `made_mount_point`). A refused disk's mount point, a mount
    whose owner the record does not establish, and every mount when the record
    cannot be read, are left mounted, and said so. Then it removes each mount
    point (every directory under VOLUME_ROOT, when the record cannot be read)
    if nothing is mounted there and it is empty;
  - removes a Fixture the record does not say was made whole, but only from a
    directory provisioning owns: the root volume's directory, or a mount point
    whose entry says provisioning mounted or readied it. When the record cannot
    be read, only a Fixture in the root volume's directory is removed; one in a
    mount of unknown making is left, as is the mount. Then the root volume's
    directory if it is then empty;
  - writes what it did into the record's file under `box_sh`, marking a step
    or a record still `running` as not having recorded its end.

STATUS is provisioning's exit status as box.sh saw it. Independent of
provision.py on purpose: it must work when provisioning is what went wrong.
Runs on the box's own Python (3.9) with no packages.
"""
import json, os, signal, subprocess, sys, time
record_path, session_path, mount_point, root_dir, status = sys.argv[1:6]
volume_root = sys.argv[6] if len(sys.argv) > 6 else None
done = []
try:
    sid = int(open(session_path).read().strip())
except (OSError, ValueError):
    sid = None
def session_members():
    found = []
    for name in os.listdir("/proc"):
        try:
            text = open("/proc/%s/stat" % name).read() if name.isdigit() else ""
        except OSError:
            continue
        fields = text[text.rindex(")") + 2:].split() if ")" in text else []
        if len(fields) > 3 and int(fields[3]) == sid and fields[0] != "Z":
            found.append(int(name))
    return found
for attempt in range(100 if sid is not None else 0):
    left = session_members()
    if not left:
        break
    for pid in left:
        try:
            os.kill(pid, signal.SIGKILL)
            done.append("killed pid %d, left in provisioning's session %d" % (pid, sid))
        except ProcessLookupError:
            pass
    time.sleep(0.1)
try:
    record = json.load(open(record_path))
except (OSError, ValueError):
    record = None
known = record or {}


def mount_is_ours(entry, point):
    """runner/provision.py's rule, kept here on purpose: whether what is
    mounted at `point` is provisioning's own mount, by the record's entry."""
    if not isinstance(entry, dict) or entry.get("state") == "refused":
        return False
    if "mounted_by_us" not in entry:  # a record from before it (ledgermath.provision/1, /2)
        return entry.get("made_mount_point") is True
    if entry.get("mounted_by_us") is True:
        return True
    if entry.get("mount_started") is True and isinstance(entry.get("device"), str):
        try:
            found = os.stat(point).st_dev
        except OSError:
            return False
        return "%d:%d" % (os.major(found), os.minor(found)) == entry["device"]
    return False


# Each mount point provisioning may have made, and the record's entry for it.
mounts = [(mount_point, known.get("instance_store") or {})]
if record is not None:
    mounts += [(v["mount_point"], v) for v in known.get("ebs_volumes") or [] if isinstance(v, dict) and isinstance(v.get("mount_point"), str)]
elif volume_root and os.path.isdir(volume_root):
    # Without a readable record, every directory there is of unknown making.
    mounts += [(os.path.join(volume_root, n), {}) for n in sorted(os.listdir(volume_root))
               if os.path.join(volume_root, n) != mount_point and ".found-at-boot-" not in n and os.path.isdir(os.path.join(volume_root, n))]
# A Fixture is removed only from a directory provisioning owns: the root
# volume's directory, or a mount point whose entry says provisioning mounted it
# (mount_is_ours) or readied it. Judged before anything is unmounted. A mount
# whose owner is unknown, and every mount when the record cannot be read, may
# hold someone else's file of that name: it is left.
owned = {root_dir} | {point for point, entry in mounts if entry.get("state") == "ready" or mount_is_ours(entry, point)}
# Without a readable record, only the root volume's directory is known to be
# provisioning's, so only a Fixture there is removed.
fixtures = known.get("fixtures", []) if record is not None else [{"path": os.path.join(root_dir, "ledgermath-fixture-v1"), "made": False}]
for point, entry in mounts:
    if not os.path.ismount(point) or entry.get("state") == "ready":
        continue
    if mount_is_ours(entry, point):
        done.append("unmounted %s lazily, exit %d: the record says provisioning mounted it, not that it was readied" % (point, subprocess.call(["umount", "-l", point])))
    else:
        done.append("left %s mounted: the record (%s) does not say provisioning mounted it" % (point, entry.get("state") or "no entry"))
for fixture in fixtures:
    path = fixture.get("path")
    if not isinstance(path, str) or fixture.get("made") or fixture.get("existed_before") or not os.path.lexists(path):
        continue
    if os.path.dirname(path) not in owned:
        done.append("left %s: the record does not say provisioning owns %s" % (path, os.path.dirname(path)))
        continue
    os.unlink(path)
    done.append("removed %s, which the record does not say was made whole" % path)
for directory, why in [(m, "nothing is mounted there") for m, _ in mounts] + [(root_dir, "it holds no Fixture")]:
    if os.path.isdir(directory) and not os.path.ismount(directory) and not os.listdir(directory) and \
            (directory != root_dir or (known.get("root_volume") or {}).get("state") != "ready"):
        os.rmdir(directory)
        done.append("removed %s: %s" % (directory, why))
if done:
    if record is None:
        record = {"schema": "ledgermath.provision/3", "state": "no readable record", "steps": [], "decisions": [], "fixtures": [], "ebs_volumes": []}
    for step in record.get("steps", []):
        if step.get("state") == "running":
            step["state"] = "unfinished"
            for key in ("stdout", "stderr"):
                try:
                    step[key] = open(step.get(key + "_file") or "", errors="replace").read()
                except OSError:
                    pass
    if record.get("state") == "running":
        record["state"] = "ended without recording its end"
    record["box_sh"] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "provisioning_exit": int(status), "done": done}
    with open(record_path + ".tmp", "w") as handle:
        json.dump(record, handle, indent=1, sort_keys=True)
    os.replace(record_path + ".tmp", record_path)
for line in done:
    print("ledgermath-box: after provisioning: " + line)
