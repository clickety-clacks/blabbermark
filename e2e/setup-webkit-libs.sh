#!/usr/bin/env bash
# Debian/Ubuntu x86_64 without root: fetch the few shared libraries Playwright
# WebKit needs that may not be installed system-wide, and unpack them into a
# cache directory. With root, `npx playwright-core install-deps webkit` does the
# same system-wide; then run with BLABBERMARK_E2E_LIBROOT=none.
# Prints the directory. Idempotent.
set -euo pipefail
ROOT="${BLABBERMARK_E2E_LIBROOT:-$HOME/.cache/blabbermark-e2e/libroot}"
if [ -f "$ROOT/.done" ]; then echo "$ROOT"; exit 0; fi
DEBS="$(dirname "$ROOT")/debs"
mkdir -p "$ROOT" "$DEBS"
cd "$DEBS"
apt-get download libva2 libva-drm2 libnice10 libx264-164 libgupnp-igd-1.6-0 \
  libgupnp-1.6-0 libgssdp-1.6-0 glib-networking glib-networking-services libproxy1v5 >&2
for d in *.deb; do dpkg-deb -x "$d" "$ROOT"; done
ln -sf libx264.so.164 "$ROOT/usr/lib/x86_64-linux-gnu/libx264.so"
touch "$ROOT/.done"
echo "$ROOT"
