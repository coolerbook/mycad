#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Continuous upstream sync helper: merges mitcad/Mitcad (upstream/main) into this fork,
# rebuilds headless mitcad-webd + web client, runs smoke check, and restarts launchd service on success.
# Safe for unattended launchd runs: skips dirty trees, prevents overlapping runs, and rolls back on failure.
set -euo pipefail

REPO_DIR="${MYCAD_REPO:-$HOME/src/mycad}"
BUILD_DIR="${MYCAD_BUILD:-$HOME/Builds/mycad/build}"
VCPKG_ROOT="${VCPKG_ROOT:-$HOME/Builds/vcpkg}"
CARGO_CACHE="${MYCAD_CARGO_CACHE:-$HOME/Builds/mycad/cargo}"
LOCK_DIR="${TMPDIR:-/tmp}/mycad-sync.lock"
DRY_RUN=0
RESTART=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --restart) RESTART=1 ;;
    *) echo "Usage: $0 [--dry-run] [--restart]" >&2; exit 2 ;;
  esac
done

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') Another sync is already running ($LOCK_DIR); exiting."
  exit 0
fi

PREV_HEAD=""
MERGED=0
cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$MERGED" -eq 1 ] && [ -n "$PREV_HEAD" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') Sync failed (rc=$rc); rolling back repo to $PREV_HEAD..." >&2
    git -C "$REPO_DIR" merge --abort 2>/dev/null || true
    git -C "$REPO_DIR" reset --hard "$PREV_HEAD" 2>/dev/null || true
  fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

echo "=== $(date '+%Y-%m-%d %H:%M:%S') MyCAD upstream sync ==="
cd "$REPO_DIR"

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree has uncommitted changes; skipping automatic sync."
  exit 0
fi

git fetch upstream main --tags
BEHIND=$(git rev-list --count HEAD..upstream/main)
echo "Upstream mitcad/Mitcad commits ahead of HEAD: $BEHIND"
if [ "$BEHIND" -eq 0 ]; then
  echo "Already up to date with upstream/main."
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  git log --oneline HEAD..upstream/main | head -n 30
  echo "[dry-run] Exiting before merge."
  exit 0
fi

PREV_HEAD=$(git rev-parse HEAD)
OLD_BASE=$(grep -o '"builtin-baseline": *"[^"]*"' vcpkg.json | head -n 1 || true)

MERGED=1
git merge --no-edit upstream/main

NEW_BASE=$(grep -o '"builtin-baseline": *"[^"]*"' vcpkg.json | head -n 1 || true)
if [ "$OLD_BASE" != "$NEW_BASE" ] && [ -n "$NEW_BASE" ]; then
  COMMIT=$(echo "$NEW_BASE" | sed -E 's/.*"([a-f0-9]+)".*/\1/')
  echo "Upstream updated vcpkg baseline to $COMMIT — updating web/vcpkg.json and vcpkg checkout..."
  python3 -c '
import json, sys
p = "web/vcpkg.json"
d = json.load(open(p))
d["builtin-baseline"] = sys.argv[1]
json.dump(d, open(p, "w"), indent=2)
open(p, "a").write("\n")
' "$COMMIT"
  git -C "$VCPKG_ROOT" fetch origin
  git -C "$VCPKG_ROOT" checkout "$COMMIT"
  if [ -n "$(git status --porcelain web/vcpkg.json)" ]; then
    git add web/vcpkg.json
    git commit -m "Sync web/vcpkg.json baseline to $COMMIT"
  fi
fi

echo "== Rebuilding mitcad-webd..."
MACOSX_DEPLOYMENT_TARGET=14.4 cmake -G Ninja \
  -S "$REPO_DIR/web" -B "$BUILD_DIR" \
  -DCMAKE_TOOLCHAIN_FILE="$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake" \
  -DVCPKG_TARGET_TRIPLET=arm64-osx-dynamic \
  -DVCPKG_OVERLAY_TRIPLETS="$REPO_DIR/triplets" \
  -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4 \
  -DMITCAD_CARGO_TARGET_DIR="$CARGO_CACHE"

cmake --build "$BUILD_DIR" --target mitcad-webd

echo "== Rebuilding the web client..."
(cd "$REPO_DIR/web/client" && pnpm install --frozen-lockfile && pnpm build)

echo "== Running headless smoke test..."
"$BUILD_DIR/server/mitcad-webd" --smoke

# Merge + build + smoke succeeded — keep the merge commit.
MERGED=0

if [ "$RESTART" -eq 1 ]; then
  echo "== Restarting launchd com.mycad.server..."
  launchctl kickstart -k "gui/$(id -u)/com.mycad.server" || true
fi
echo "=== $(date '+%Y-%m-%d %H:%M:%S') Sync & rebuild complete ($(git describe --tags --abbrev=7 --always)) ==="
