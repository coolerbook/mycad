#!/bin/bash
# X server with a VNC face (loopback only), a window manager, the web bridge, and MitCad kept running.
export HOME="${MYCAD_HOME:-/data}" DISPLAY=:1 LANG=C.UTF-8
mkdir -p "$HOME"
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
Xtigervnc :1 -geometry 1600x900 -depth 24 -SecurityTypes None -localhost yes -AlwaysShared \
  -AcceptSetDesktopSize -rfbport 5901 -FrameRate 30 >/tmp/xvnc.log 2>&1 &
for i in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.2; done
xsetroot -solid '#1e1f22'
openbox --config-file /etc/mycad/rc.xml >/tmp/openbox.log 2>&1 &
websockify --web /opt/web 6080 localhost:5901 >/tmp/websockify.log 2>&1 &
cd "${MYCAD_START_DIR:-$HOME}" 2>/dev/null || cd "$HOME"
while true; do
  /opt/mitcad/AppRun >>/tmp/mitcad.log 2>&1
  sleep 1
done
