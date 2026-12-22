#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Puts a finished build in front of the user: copies the server, its libraries and the web page into the
# live folder that launchd runs, restarts, and goes back to the previous copy if the new one does not answer.
#   install-live.sh [--build DIR] [--source DIR]
# --build  = cmake build folder (default: the everyday one), --source = checkout whose web/client/dist is used.
# The live folder is a copy on purpose: a half-done or failed build can never reach the running viewer.
set -euo pipefail
ROOT="${MYCAD_BUILDS:-$HOME/Builds/mycad}"
BUILD="$ROOT/build"; SRC="${MYCAD_REPO:-$HOME/src/mycad}"; LIVE="$ROOT/live"
LABEL="${MYCAD_LABEL:-com.mycad.server}"; URL="${MYCAD_URL:-http://127.0.0.1:8795}"
while [ $# -gt 0 ]; do
  case "$1" in
    --build) BUILD="$2"; shift 2 ;;
    --source) SRC="$2"; shift 2 ;;
    *) echo "Usage: $0 [--build DIR] [--source DIR]" >&2; exit 2 ;;
  esac
done
LIBS="$BUILD/vcpkg_installed/arm64-osx-dynamic/lib"
for f in "$BUILD/server/mitcad-webd" "$LIBS" "$SRC/web/client/dist/index.html"; do
  [ -e "$f" ] || { echo "missing: $f" >&2; exit 1; }
done

rm -rf "$LIVE.new"; mkdir -p "$LIVE.new/lib"
cp -c "$BUILD/server/mitcad-webd" "$LIVE.new/"
find "$LIBS" -maxdepth 1 -name '*.dylib' -exec cp -cPR {} "$LIVE.new/lib/" \;
cp -cR "$SRC/web/client/dist" "$LIVE.new/client"
install_name_tool -delete_rpath "$LIBS" -add_rpath @loader_path/lib "$LIVE.new/mitcad-webd" 2>/dev/null
codesign --force --sign - "$LIVE.new/mitcad-webd" 2>/dev/null
"$LIVE.new/mitcad-webd" --smoke | tail -1   # the copy itself must run before it goes live

restart() { launchctl kickstart -k "gui/$(id -u)/$LABEL"; }
answers() {   # the restarted server must report the build we installed
  local want="$1" i
  for i in $(seq 1 40); do
    curl -fsS -m 5 "$URL/api/v1/health" 2>/dev/null | grep -q "\"gitCommit\":\"$want\"" && return 0
    sleep 1
  done
  return 1
}
WANT=$(sed -n 's/.*GIT_COMMIT[^"]*"\([^"]*\)".*/\1/p' "$BUILD/server/generated/mycad_build_info.hpp" | head -1)
[ -n "$WANT" ] || { echo "build has no commit stamp" >&2; exit 1; }
echo "$WANT" > "$LIVE.new/COMMIT"
rm -rf "$LIVE.prev"
if [ -d "$LIVE" ]; then mv "$LIVE" "$LIVE.prev"; fi
mv "$LIVE.new" "$LIVE"
if restart && answers "$WANT"; then
  echo "live: $WANT"
else
  echo "the new server did not answer; going back to the previous one" >&2
  if [ -d "$LIVE.prev" ]; then rm -rf "$LIVE.failed"; mv "$LIVE" "$LIVE.failed"; mv "$LIVE.prev" "$LIVE"; restart || true; fi
  exit 1
fi
