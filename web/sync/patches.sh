#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# MCView's optional changes to MitCad's own files (web/patches/*.patch), put on a checkout only for a build.
#   patches.sh apply DIR    applies each patch that fits; prints the names of those that do not
#   patches.sh remove DIR   takes them off again
set -euo pipefail
cd "$2"
for p in web/patches/*.patch; do
  [ -e "$p" ] || continue
  case "$1" in
    apply)
      if git apply --reverse --check "$p" 2>/dev/null; then continue; fi   # already on
      if git apply --check "$p" 2>/dev/null; then git apply "$p"; else basename "$p" .patch; fi ;;
    remove)
      if git apply --reverse --check "$p" 2>/dev/null; then git apply --reverse "$p"; fi ;;
    *) echo "Usage: $0 apply|remove DIR" >&2; exit 2 ;;
  esac
done
