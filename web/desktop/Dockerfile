# The real MitCad desktop app in a container, its window streamed to a browser tab (noVNC).
# Build context: a folder holding this directory's files and the official Linux AppImage as mitcad.AppImage.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    tigervnc-standalone-server tigervnc-tools novnc websockify openbox x11-utils x11-xserver-utils xdotool \
    mesa-utils libgl1 libegl1 libglx-mesa0 libgl1-mesa-dri libopengl0 libfontconfig1 libxkbcommon-x11-0 \
    libxcb-cursor0 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 libxcb-render-util0 libxcb-shape0 libxcb-xinerama0 \
    libxcb-xkb1 libxcb-randr0 libdbus-1-3 libnss3 libasound2t64 libxcomposite1 libxdamage1 libxrandr2 libxtst6 \
    libxi6 libsm6 libice6 fonts-dejavu-core fonts-liberation fonts-noto-core ca-certificates squashfs-tools python3 \
    && rm -rf /var/lib/apt/lists/*
COPY mitcad.AppImage /opt/mitcad.AppImage
RUN cd /opt && OFF=$(python3 -c "import struct;f=open('mitcad.AppImage','rb');h=f.read(64);print(struct.unpack_from('<Q',h,40)[0]+struct.unpack_from('<H',h,58)[0]*struct.unpack_from('<H',h,60)[0])") \
    && unsquashfs -q -o $OFF -d mitcad mitcad.AppImage >/dev/null && rm mitcad.AppImage
COPY rc.xml /etc/mycad/rc.xml
COPY start.sh /usr/local/bin/mycad-desktop
COPY index.html /opt/web-extra/index.html
RUN chmod +x /usr/local/bin/mycad-desktop && cp -r /usr/share/novnc /opt/web && cp /opt/web-extra/index.html /opt/web/index.html
EXPOSE 6080
CMD ["/usr/local/bin/mycad-desktop"]
