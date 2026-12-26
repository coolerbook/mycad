#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Nightly: keep MCView on the latest MitCad release (mitcad/Mitcad, main).
#   sync-upstream.sh [--restart] [--dry-run] [--test-alert]
# Merges, builds and tests in its OWN clone ($ROOT/src) and build folder ($ROOT/next), so unfinished work in
# the everyday checkout never holds an update back. Only committed work of the checkout's main branch goes in.
# When all tests pass: the new build goes live (install-live.sh) and the checkout is fast-forwarded, which
# leaves uncommitted files alone. MCView's changes to MitCad's own files are patches (web/patches), put on
# before the build; one that does not fit or build is left out, with an alert. Every run that ends without being on the latest release sends an alert
# (ntfy, private topic file) and leaves the reason in $ROOT/sync-status.txt.
# --restart = put the build live; without it, only merge, build and test.
set -euo pipefail

REPO="${MYCAD_REPO:-$HOME/src/mycad}"
ROOT="${MYCAD_BUILDS:-$HOME/Builds/mycad}"
SRC="$ROOT/src"; BUILD="$ROOT/next/build"; CARGO="$ROOT/cargo-next"
VCPKG_ROOT="${VCPKG_ROOT:-$HOME/Builds/vcpkg}"; export VCPKG_ROOT
UPSTREAM=https://github.com/mitcad/Mitcad.git
TOPIC_FILE="${MYCAD_NTFY_TOPIC_FILE:-$HOME/.config/uptime-kuma/ntfy-topic}"
JOBS="${MYCAD_JOBS:-4}"; MIN_FREE_GB=35; PORT=8796
LOCK="$ROOT/sync.lock"; STATUS="$ROOT/sync-status.txt"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CARGO_BUILD_JOBS="$JOBS" VCPKG_MAX_CONCURRENCY="$JOBS" CMAKE_BUILD_PARALLEL_LEVEL="$JOBS"

say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }
alert() {
  say "ALERT: $1"
  if [ -s "$TOPIC_FILE" ]; then
    curl -fsS -m 15 -H "Title: MCView update" -d "$1" "https://ntfy.sh/$(tr -d '[:space:]' < "$TOPIC_FILE")" >/dev/null || say "the alert could not be sent"
  else
    say "no alert topic file; nothing sent"
  fi
}

DRY=0; RESTART=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --restart) RESTART=1 ;;
    --test-alert) alert "Test: MCView update alerts work."; exit 0 ;;
    *) echo "Usage: $0 [--restart] [--dry-run] [--test-alert]" >&2; exit 2 ;;
  esac
done

STEP="starting"; WANT="the latest MitCad"; TEST_PID=""; HAVE_LOCK=0
finish() {
  local rc=$?
  trap - EXIT
  if [ -n "$TEST_PID" ]; then kill "$TEST_PID" 2>/dev/null || true; fi
  if [ "$HAVE_LOCK" -eq 1 ]; then rm -rf "$LOCK"; fi
  if [ "$rc" -ne 0 ]; then
    echo "$(date '+%F %T') FAILED at: $STEP" > "$STATUS"
    alert "MCView was not updated to $WANT. It stopped at: $STEP. The viewer keeps running on its current version. Log: mycad-sync.log"
  fi
  exit "$rc"
}
trap finish EXIT

mkdir -p "$ROOT/next"
STEP="another update is still running"
if ! mkdir "$LOCK" 2>/dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2>/dev/null || echo 0)" 2>/dev/null && [ -s "$LOCK/pid" ]; then exit 1; fi
  say "clearing a lock left by a run that died"
  rm -rf "$LOCK"; mkdir "$LOCK"
fi
echo $$ > "$LOCK/pid"; HAVE_LOCK=1

say "=== MCView update check"
STEP="fetching the sources"
[ -d "$SRC/.git" ] || git clone -q --no-hardlinks "$REPO" "$SRC"
cd "$SRC"
git remote get-url shared >/dev/null 2>&1 || git remote add shared "$REPO"
git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM"
for k in user.name user.email; do v=$(git -C "$REPO" config "$k" || true); [ -z "$v" ] || git config "$k" "$v"; done
fetch_all() { git fetch -q shared main && git fetch -q upstream main --tags; }
fetch_all || { sleep 60; fetch_all; } || { sleep 300; fetch_all; }

WANT="MitCad $(git show upstream/main:vcpkg.json | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1)"
BEHIND=$(git rev-list --count shared/main..upstream/main)
LIVE_COMMIT=$(cat "$ROOT/live/COMMIT" 2>/dev/null || true)
LIVE_OK=0
if [ -n "$LIVE_COMMIT" ] && git merge-base --is-ancestor upstream/main "$LIVE_COMMIT" 2>/dev/null; then LIVE_OK=1; fi
say "latest is $WANT; releases not merged yet: $BEHIND; live build has it: $LIVE_OK"
if [ "$BEHIND" -eq 0 ] && { [ "$LIVE_OK" -eq 1 ] || [ "$RESTART" -eq 0 ]; }; then
  echo "$(date '+%F %T') up to date: $WANT" > "$STATUS"
  exit 0
fi
if [ "$DRY" -eq 1 ]; then git log --oneline shared/main..upstream/main | cut -c1-150; exit 0; fi

STEP="free disk space under $MIN_FREE_GB GB"
[ "$(df -g "$ROOT" | awk 'NR==2{print $4}')" -ge "$MIN_FREE_GB" ]

STEP="merging $WANT with our changes (conflict)"
STRAY=$(git diff --name-only "$(git merge-base shared/main upstream/main)" shared/main -- . ':!web' ':!.github/workflows/upstream-sync.yml')
if [ -n "$STRAY" ]; then
  say "changed outside web/, move to web/patches:" $STRAY
  STEP="$STEP; the fork changes MitCad's own files, see web/patches/README.md"
fi
git merge --abort 2>/dev/null || true
git checkout -q -f -B main shared/main   # this clone belongs to the script; nobody works in it
git merge --no-edit upstream/main

STEP="setting the library versions"
base() { sed -n 's/.*"builtin-baseline": *"\([a-f0-9]*\)".*/\1/p' "$1" | head -1; }
if [ "$(base vcpkg.json)" != "$(base web/vcpkg.json)" ]; then
  sed -i '' "s/$(base web/vcpkg.json)/$(base vcpkg.json)/" web/vcpkg.json
  git commit -qm "Sync web/vcpkg.json baseline with upstream" web/vcpkg.json
fi
if [ "$(git -C "$VCPKG_ROOT" rev-parse HEAD)" != "$(base vcpkg.json)" ]; then
  git -C "$VCPKG_ROOT" fetch -q origin
  git -C "$VCPKG_ROOT" checkout -q "$(base vcpkg.json)"
fi
NEW=$(git rev-parse HEAD)

# the web page and its tests do not depend on the server build: side by side
CLIENT_LOG="$ROOT/next/client.log"
(cd web/client && pnpm install --frozen-lockfile && pnpm build && pnpm test) > "$CLIENT_LOG" 2>&1 &
CLIENT_PID=$!

STEP="building the server"
LEFT_OUT=$("$SRC/web/sync/patches.sh" apply "$SRC")
MACOSX_DEPLOYMENT_TARGET=14.4 cmake -G Ninja -S "$SRC/web" -B "$BUILD" \
  -DCMAKE_TOOLCHAIN_FILE="$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake" \
  -DVCPKG_TARGET_TRIPLET=arm64-osx-dynamic \
  -DVCPKG_OVERLAY_TRIPLETS="$SRC/triplets" \
  -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4 \
  -DMITCAD_CARGO_TARGET_DIR="$CARGO"
if ! cmake --build "$BUILD" --target mitcad-webd -j "$JOBS"; then
  [ -n "$(git status --porcelain --untracked-files=no)" ]   # no patch was on: the build itself is broken
  say "the build failed; trying again without web/patches"
  "$SRC/web/sync/patches.sh" remove "$SRC"
  LEFT_OUT="all of them"
  cmake --build "$BUILD" --target mitcad-webd -j "$JOBS"
fi
[ -z "$LEFT_OUT" ] || say "patches left out:" $LEFT_OUT

STEP="building the web page and its tests"
wait "$CLIENT_PID" || { tail -40 "$CLIENT_LOG"; exit 1; }
tail -9 "$CLIENT_LOG"

STEP="testing the new build"
"$BUILD/server/mitcad-webd" --smoke
SCRATCH=$(mktemp -d)
MYCAD_RESULT_STORE="$SCRATCH/store" "$BUILD/server/mitcad-webd" --host 127.0.0.1 --port "$PORT" --workspace "$HOME/Working_Directory" \
  --static-dir "$SRC/web/client/dist" --markup-dir "$SCRATCH/markups" --read-only --idle-exit 20 > "$SCRATCH/log" 2>&1 &
TEST_PID=$!
python3 - "$PORT" "$(git rev-parse --short=9 HEAD)" "${MYCAD_TEST_DESIGN:-}" <<'PY'
import json, sys, time, urllib.request, urllib.error
base = "http://127.0.0.1:%s" % sys.argv[1]
def call(path, body=None, method=None):
    r = urllib.request.Request(base + path, json.dumps(body).encode() if body is not None else None, {"Content-Type": "application/json"}, method=method)
    return urllib.request.urlopen(r, timeout=300).read()
for _ in range(60):
    try: h = json.loads(call("/api/v1/health")); break
    except OSError: time.sleep(1)
else: sys.exit("the test server did not start")
assert h["readOnly"], "not view only"
assert h["gitCommit"][:7] == sys.argv[2][:7], "wrong build answers: %s" % h["gitCommit"]
assert b"<html" in call("/").lower(), "no web page"
if sys.argv[3]:
    s = json.loads(call("/api/v1/sessions", {"path": sys.argv[3]}))
    mesh = call("/api/v1/sessions/%s/mesh" % s["sessionId"])
    assert len(mesh) > 1000, "the test design came out empty"
    try: call("/api/v1/sessions/%s/command" % s["sessionId"], {"cmd": "undo"}); sys.exit("an edit was not refused")
    except urllib.error.HTTPError as e: assert e.code == 403, e.code
    call("/api/v1/sessions/%s" % s["sessionId"], method="DELETE")
print("test server OK: MitCad", h["mitcadVersion"])
PY
kill "$TEST_PID"; wait "$TEST_PID" 2>/dev/null || true; TEST_PID=""; rm -rf "$SCRATCH"

if [ "$RESTART" -eq 0 ]; then
  echo "$(date '+%F %T') built and tested $WANT, not put live" > "$STATUS"
  say "built and tested, not put live (no --restart)"; exit 0
fi

STEP="putting the new build live"
"$SRC/web/sync/install-live.sh" --build "$BUILD" --source "$SRC"

STEP="updating the source folder (the viewer itself IS on $WANT)"
[ "$(git -C "$REPO" branch --show-current)" = main ]
PUSHED=$(git -C "$REPO" rev-parse -q --verify origin/main || true)
WAS=$(git -C "$REPO" rev-parse main)
git -C "$REPO" fetch -q "$SRC" main
git -C "$REPO" merge --ff-only "$NEW"   # refuses, changing nothing, if a file being worked on is in the way

STEP="pushing to the fork (the viewer itself IS on $WANT)"
if [ "$PUSHED" = "$WAS" ]; then
  git -C "$REPO" push -q origin main
else
  say "the checkout has commits nobody pushed yet; leaving the push to whoever made them"
fi
echo "$(date '+%F %T') updated to $WANT ($(git describe --tags --abbrev=7))${LEFT_OUT:+, patches left out: $LEFT_OUT}" > "$STATUS"
if [ -n "$LEFT_OUT" ]; then
  alert "MCView is now on $WANT, but without its own speed-up (it no longer fits MitCad's code). Large designs may open slower. Left out: $LEFT_OUT"
fi
say "=== done: $WANT"
