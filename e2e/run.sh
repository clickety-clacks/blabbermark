#!/usr/bin/env bash
# One-command runner for the blabbermark E2E journeys.
#   e2e/run.sh            synthetic journey on a private instance (random port, temp data dir)
#   BLABBERMARK_E2E_REAL_DOC=/path/to/doc.md e2e/run.sh   also run the real-document parts (counts only)
#   e2e/run.sh --live-smoke URL   read-only smoke of a deployed page (and that /watch/ is gone)
set -euo pipefail
cd "$(dirname "$0")"
NODE="${NODE:-$(command -v node)}"   # set NODE to an absolute node path if node is not on PATH
if [ "${1:-}" = "--source-check" ]; then exec "$NODE" source-check.mjs; fi
[ -d node_modules/playwright-core ] || "$(dirname "$NODE")/npm" install --no-audit --no-fund >&2
# On Debian/Ubuntu hosts without WebKit's system libraries, unpack them (no root); elsewhere use the system's.
if [ -z "${BLABBERMARK_E2E_LIBROOT:-}" ]; then
  if command -v apt-get >/dev/null && command -v dpkg-deb >/dev/null; then BLABBERMARK_E2E_LIBROOT="$(./setup-webkit-libs.sh)"; else BLABBERMARK_E2E_LIBROOT=none; fi
fi
export BLABBERMARK_E2E_LIBROOT
if [ "${1:-}" = "--live-smoke" ]; then exec "$NODE" live-smoke.mjs "${2:?URL}"; fi
exec "$NODE" journey.mjs
