#!/bin/bash
# Build and (re)start the streamed MitCad desktop container on the Mac.
#   build.sh            latest upstream release
#   build.sh v0.82.0    a given release
set -euo pipefail
cd "$(dirname "$0")"
TAG="${1:-$(gh release view -R mitcad/Mitcad --json tagName -q .tagName)}"
VER="${TAG#v}"
WORK="$HOME/Builds/mycad/desktop"; CTX="$WORK/ctx"
mkdir -p "$WORK/dl"
APP="$WORK/dl/Mitcad-$VER-x86_64.AppImage"
[ -s "$APP" ] || gh release download "$TAG" -R mitcad/Mitcad -p "Mitcad-$VER-x86_64.AppImage" -D "$WORK/dl"
rm -rf "$CTX"; mkdir -p "$CTX"
cp Dockerfile start.sh rc.xml index.html "$CTX/"; ln "$APP" "$CTX/mitcad.AppImage"
docker build --platform linux/amd64 -t "mycad-desktop:$VER" "$CTX"
docker rm -f mycad-desktop >/dev/null 2>&1 || true
docker volume create mycad-desktop-home >/dev/null
# Loopback only; the edge Worker reaches it through the private tunnel. The app sees ~/Working_Directory at its real path.
docker run -d --name mycad-desktop --platform linux/amd64 --restart unless-stopped -p 127.0.0.1:8796:6080 --shm-size 1g \
  -v mycad-desktop-home:/data -v "$HOME/Working_Directory:$HOME/Working_Directory" \
  -e MYCAD_START_DIR="$HOME/Working_Directory" "mycad-desktop:$VER"
echo "MitCad $VER streaming on http://127.0.0.1:8796/"
