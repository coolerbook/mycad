#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Everyday server build from this checkout, with web/patches on MitCad's files only while it runs.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"; BUILD="${1:-${MYCAD_BUILDS:-$HOME/Builds/mycad}/build}"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
trap '"$SRC/web/sync/patches.sh" remove "$SRC"' EXIT
LEFT_OUT=$("$SRC/web/sync/patches.sh" apply "$SRC")
[ -z "$LEFT_OUT" ] || echo "patches that do not fit, left out: $LEFT_OUT"
cmake --build "$BUILD" --target mitcad-webd -j "${MYCAD_JOBS:-4}"
