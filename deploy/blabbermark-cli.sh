#!/bin/sh
# Template CLI wrapper. Install as ~/.local/bin/blabbermark (chmod +x).
# Set NODE to an absolute node path so it also works from non-interactive shells
# (e.g. over SSH) where node is not on PATH, and BLABBERMARK_HOME if the repo is
# not checked out at ~/src/blabbermark.
NODE="${NODE:-node}"
exec "$NODE" "${BLABBERMARK_HOME:-$HOME/src/blabbermark}/bin/blabbermark" "$@"
