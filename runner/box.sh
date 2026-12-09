#!/usr/bin/env bash
# The box's user-data, on the pinned Amazon Linux 2023 image, run once as root
# on an instance launched with shutdown behaviour "terminate": set a 65-minute
# shutdown timer; install the tools; fetch and check the source archive (a
# `git archive` of one commit); prepare the disks (runner/provision.py, whose
# record every dump holds and whose failure never stops the boot); let
# runner/run.py build, run and record until 55 minutes after the start; upload
# blobs/, runs/, boots/ and this log; shut down. At 55 minutes run.py is sent
# TERM (it records the execution in flight and the boot summary), and KILL 3
# minutes later; the 65-minute timer is the backstop. A failure anywhere still
# uploads what it can, and the log, and shuts down.
#
# A peer (LEDGERMATH_BOX_ROLE=peer) fetches and checks the source the same way,
# then serves its type's peer benchmarks (run.py --serve-peers) and records
# nothing; it uploads its log.
#
# The launch (infra/runs/launch-box.ts) puts above this script, then the
# marker, then this file without its first line (the box checks that it is
# runner/box.sh from that commit): LEDGERMATH_BUCKET, _STAGE, _SOURCE_KEY,
# _SOURCE_COMMIT, AWS_DEFAULT_REGION, and the Services' and peers' values
# (infra/runs/user-data.ts), which run.py reads. LEDGERMATH_RUN_SECONDS is 3300
# and LEDGERMATH_SHUTDOWN_MINUTES is 65 unless set.
set -euo pipefail

# First, before anything can fail: end the box after its shutdown limit (65m default).
BOX_STARTED="$(date +%s)"
SHUTDOWN_MINUTES="${LEDGERMATH_SHUTDOWN_MINUTES:-65}"
SHUTDOWN_SECONDS=$((SHUTDOWN_MINUTES * 60))
if shutdown -h "+$SHUTDOWN_MINUTES" "ledgermath: the box's ${SHUTDOWN_MINUTES}-minute limit" 2>/dev/null; then
  TIMER="shutdown -h +$SHUTDOWN_MINUTES"
else
  nohup sh -c "sleep $SHUTDOWN_SECONDS; poweroff -f" >/dev/null 2>&1 &
  TIMER="sleep $SHUTDOWN_SECONDS; poweroff -f (shutdown -h +$SHUTDOWN_MINUTES failed)"
fi

LOG=/var/log/ledgermath-box.log
# tee ignores the TERM a shutdown sends, so the log goes on while the EXIT trap uploads.
exec > >(trap '' TERM INT; exec tee -a "$LOG") 2>&1

MARKER="# ---- runner/box.sh follows ----"
WORK=/var/tmp/ledgermath
ARCHIVE="$WORK/source.tar.gz"
SRC="$WORK/src"
OUT="$WORK/out"
BOOT="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown)"
DAY="$(date -u +%Y/%m/%d)"

say() { echo "ledgermath-box: $*"; }

UPLOAD_FAILED=""

# Three tries, 10 and 20 seconds apart; the aws CLI retries each request itself.
retry() {
  local attempt
  for attempt in 1 2 3; do
    "$@" && return 0
    say "attempt $attempt of 3 failed: $*"
    if [ "$attempt" -lt 3 ]; then sleep $((attempt * 10)); fi
  done
  return 1
}

put_part() {
  if [ "$1" = blobs ]; then
    # A blob's key is its hash: one the bucket holds at that key and size is
    # this blob, so --size-only skips it. sync exits 0 only when every blob
    # was uploaded or found there.
    aws s3 sync --size-only --only-show-errors --exclude '*.tmp' "$OUT/blobs/" "s3://$LEDGERMATH_BUCKET/blobs/"
  else
    aws s3 cp --recursive --only-show-errors --exclude '*.tmp' "$OUT/$1/" "s3://$LEDGERMATH_BUCKET/$1/"
  fi
}

# Runs and boot summaries name blobs, which run.py writes first: neither is
# published until every blob is in the bucket.
upload_results() {
  if [ -z "${LEDGERMATH_BUCKET:-}" ] || ! command -v aws >/dev/null 2>&1; then
    UPLOAD_FAILED="everything (no bucket or no aws CLI)"
    return
  fi
  if [ -d "$OUT/blobs" ]; then
    say "uploading blobs/"
    if ! retry put_part blobs; then
      UPLOAD_FAILED="blobs/"
      say "UPLOAD FAILED: blobs/. No Run and no boot summary is published: they would name blobs the bucket may not hold."
      return
    fi
  fi
  local part
  for part in runs boots; do
    if [ -d "$OUT/$part" ]; then
      say "uploading $part/"
      if ! retry put_part "$part"; then
        UPLOAD_FAILED="$part/"
        say "UPLOAD FAILED: $part/"
        return
      fi
    fi
  done
}

upload_log() {
  if [ -z "${LEDGERMATH_BUCKET:-}" ] || ! command -v aws >/dev/null 2>&1; then
    return 1
  fi
  say "uploading this log to s3://$LEDGERMATH_BUCKET/logs/$DAY/$BOOT.log"
  sleep 1 # let tee write what came before
  retry aws s3 cp --only-show-errors --content-type text/plain "$LOG" "s3://$LEDGERMATH_BUCKET/logs/$DAY/$BOOT.log"
}

on_exit() {
  local code=$?
  trap - EXIT
  trap '' TERM INT # nothing cuts the upload short
  set +e
  say "the boot's work ended with status $code"
  upload_results
  if [ -n "$UPLOAD_FAILED" ]; then
    say "BOOT FAILED: the upload of $UPLOAD_FAILED failed"
    [ "$code" -ne 0 ] || code=1
  fi
  say "exiting with status $code"
  if ! upload_log; then
    say "UPLOAD FAILED: the log"
    [ "$code" -ne 0 ] || code=1
  fi
  say "shutting down"
  sync
  shutdown -h now || poweroff || true
  exit "$code"
}
trap on_exit EXIT
# A shutdown, the 65-minute one included, still uploads what exists.
trap 'say "terminated by a signal"; exit 143' TERM INT

say "start boot=$BOOT stage=${LEDGERMATH_STAGE:-?} role=${LEDGERMATH_BOX_ROLE:-box} timer: $TIMER"
: "${LEDGERMATH_BUCKET:?is not set}"
: "${LEDGERMATH_SOURCE_KEY:?is not set}"
: "${LEDGERMATH_SOURCE_COMMIT:?is not set}"

# For this log only; run.py records the provider's words in every Run.
imds() {
  local token
  token="$(curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')" || return 0
  curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1" || true
}
say "instance=$(imds instance-id) type=$(imds instance-type) image=$(imds ami-id) zone=$(imds placement/availability-zone)"

# Compilers and the static C library; tar and gzip; util-linux (lscpu, lsblk,
# findmnt), nvme-cli, xfsprogs and ethtool for the disks and the dump, which
# lists every package.
dnf install -y gcc make glibc-static python3 tar gzip util-linux nvme-cli xfsprogs ethtool
say "$(rpm -q system-release gcc glibc-static python3 nvme-cli xfsprogs ethtool | tr '\n' ' ')"

rm -rf "$SRC" "$OUT"
mkdir -p "$SRC"
say "fetching s3://$LEDGERMATH_BUCKET/$LEDGERMATH_SOURCE_KEY"
aws s3 cp --only-show-errors "s3://$LEDGERMATH_BUCKET/$LEDGERMATH_SOURCE_KEY" "$ARCHIVE"

# git archive writes the commit into the archive's pax header. That, not the
# variable, is what the Runs record, and the two must agree.
COMMIT="$(python3 -I -c 'import sys, tarfile; print(tarfile.open(sys.argv[1]).pax_headers.get("comment", ""))' "$ARCHIVE")"
if [ "$COMMIT" != "$LEDGERMATH_SOURCE_COMMIT" ]; then
  say "the archive says commit '$COMMIT'; the launch said '$LEDGERMATH_SOURCE_COMMIT'"
  exit 1
fi
tar -xzf "$ARCHIVE" -C "$SRC"

RUNNING="$(sed "1,\%^$MARKER\$%d" "$0" | sha256sum)"
COMMITTED="$(tail -n +2 "$SRC/runner/box.sh" | sha256sum)"
if [ "$RUNNING" != "$COMMITTED" ]; then
  say "this user-data is not runner/box.sh at $COMMIT"
  exit 1
fi

# cmake and g++ build AWS-LC, which the TLS benchmarks (including net_throughput
# on both client and peer boxes) link: without them only those fail to build.
# One build of it serves them all (build-aws-lc.sh keeps a build of the same
# pinned archive, tools and flags).
dnf install -y cmake gcc-c++ || say "cmake and gcc-c++ did not install; TLS benchmarks will not build"
if AWS_LC_ARCHIVE="$(sh "$SRC/runner/aws-lc-archive.sh" "$SRC" "$WORK")"; then export AWS_LC_ARCHIVE; fi
export AWS_LC_JOBS="$(nproc)"
export AWS_LC_DIR="$WORK/aws-lc"

if [ "${LEDGERMATH_BOX_ROLE:-box}" = peer ]; then
  # Idle 10m after serving, or 2m before the shutdown limit (63m default).
  say "serving as a peer at $COMMIT"
  PEER_SECONDS=$((SHUTDOWN_SECONDS - 120))
  STATUS=0
  timeout --signal=TERM --kill-after=30 $((BOX_STARTED + PEER_SECONDS - $(date +%s))) python3 -u "$SRC/runner/run.py" --serve-peers \
    --root "$SRC" --instance-type "$(imds instance-type)" --idle-seconds 600 || STATUS=$?
  exit "$STATUS"
fi

cc -O2 -o "$WORK/cpuid" "$SRC/runner/cpuid.c"

# The disks, before the schedule. provision.py stops itself at 300 seconds,
# its supervisor at 330 (writing the worker's session to $PROVISION_SESSION at
# once), timeout(1) at 360; then provision-leftovers.py ends whatever is left
# of that session and removes what a half-done preparation left where a
# benchmark could find it. A disk Run that finds no Fixture fails by itself.
PROVISION_RECORD="$WORK/provision.json"
PROVISION_SESSION="$WORK/provision.session"

if ! cc -O2 -I "$SRC/benchmarks/harness/c" -o "$WORK/fixture" "$SRC/runner/fixture.c"; then
  say "the fixture tool did not build; the disk Fixtures cannot be made"
fi
say "preparing the disks"
PROVISION_STATUS=0
timeout --kill-after=10 360 python3 "$SRC/runner/provision.py" --supervise-seconds 330 \
  --session-file "$PROVISION_SESSION" --record "$PROVISION_RECORD" --fixture-tool "$WORK/fixture" \
  --instance-type "$(imds instance-type)" --region "$(imds placement/region)" --instance-id "$(imds instance-id)" \
  --schedule "$SRC/schedule.json" || PROVISION_STATUS=$?
python3 "$SRC/runner/provision-leftovers.py" "$PROVISION_RECORD" "$PROVISION_SESSION" /mnt/lm/instance-store \
  "$WORK/disk" "$PROVISION_STATUS" /mnt/lm || say "provision-leftovers.py failed with status $?"
if [ "$PROVISION_STATUS" -eq 0 ]; then
  say "the disks are ready"
else
  say "preparing the disks failed, refused a disk, or was stopped, with status $PROVISION_STATUS; $PROVISION_RECORD says what happened. The schedule runs all the same."
fi

BUDGET=$((BOX_STARTED + ${LEDGERMATH_RUN_SECONDS:-3300} - $(date +%s)))
if [ "$BUDGET" -lt 10 ]; then
  say "only ${BUDGET}s of the time budget is left; not starting the schedule"
  exit 1
fi
say "running the schedule at $COMMIT, for at most ${BUDGET}s"
# --foreground: the TERM goes to run.py alone, which stops the binary and
# records it. 124 when the budget ran out; the boot summary says whether run.py
# then exited or was killed.
RUN_STATUS=0
timeout --foreground --signal=TERM --kill-after=180 "$BUDGET" \
  python3 "$SRC/runner/run.py" --root "$SRC" --out "$OUT" --source-commit "$COMMIT" \
  --source-archive "$ARCHIVE" --cpuid "$WORK/cpuid" --provision-record "$PROVISION_RECORD" || RUN_STATUS=$?
case "$RUN_STATUS" in
  0) say "done" ;;
  124)
    if compgen -G "$OUT/boots/*/*/*/*.json" >/dev/null; then
      say "the time budget ran out; run.py recorded the execution in flight and the boot summary"
    else
      say "the time budget ran out and run.py did not stop within 180s; it was killed, so the execution in flight has no Run"
    fi
    ;;
  *) say "run.py exited with status $RUN_STATUS" ;;
esac
exit "$RUN_STATUS"
# The EXIT trap uploads and shuts down.
