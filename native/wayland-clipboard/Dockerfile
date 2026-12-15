FROM ubuntu:20.04
ARG TARGETARCH
# Why no single mirror: the fork's host scripts fail over between Ubuntu mirrors, but this image pinned
# every apt source to mirrors.mit.edu, so one mirror outage stopped the whole Linux build (2026-12-15:
# connections refused, exit 100). The base image's own sources are the mirrors Ubuntu publishes, and
# Acquire::Retries is what makes a flaky one tolerable.
RUN printf 'Acquire::Retries "3";\nAcquire::http::Timeout "30";\n' > /etc/apt/apt.conf.d/99-orca-retries \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential libwayland-dev python3 libgtk-3-0 xvfb xclip \
    $(if [ "$TARGETARCH" = arm64 ]; then echo gcc-x86-64-linux-gnu libc6-dev-amd64-cross; else echo gcc-aarch64-linux-gnu libc6-dev-arm64-cross; fi) \
    && rm -rf /var/lib/apt/lists/*
