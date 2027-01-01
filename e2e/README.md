# blabbermark end-to-end journeys

Real browsers (Playwright Chromium and WebKit) on the page (two open copies of
it at the same address), with the `blabbermark` CLI and HTTP API acting as the
agent. Every run starts a private server instance on a random port with a
temporary data directory; it never touches the live service or its data.

```sh
e2e/run.sh                                        # synthetic 30 KB+ fixture journey
BLABBERMARK_E2E_REAL_DOC=/path/to/doc.md e2e/run.sh       # also run the rewrite, codes, accept and
                                                  # scroll-stability parts on that document
                                                  # (private 0400 copy, counts only, no screenshots,
                                                  # copy deleted afterwards)
e2e/run.sh --live-smoke https://host/blabbermark/  # read-only: page loads, renders, stream connects;
                                                  # /watch/ is gone
```

Exit status is 0 only when every check passes. Results are printed per check
and per requirement, and written to `e2e/out/results.json` with screenshots
of the synthetic document (`e2e/out/` is not committed).

`run.sh` installs `playwright-core` 1.66.1 into `e2e/node_modules/`. Install
its browsers once with `cd e2e && npx playwright-core install chromium webkit`.
On Debian/Ubuntu hosts it also unpacks, without root, the few shared libraries
WebKit may need into `~/.cache/blabbermark-e2e/` (see `setup-webkit-libs.sh`).
Set `BLABBERMARK_E2E_LIBROOT=none` to use the system's libraries instead (for
example after `npx playwright-core install-deps webkit`), or to a directory to
use one you prepared. `BLABBERMARK_E2E_PORT` pins
the instance port.

What the journey covers, in the order a reader would meet it: rendered markdown;
no sign-in; the old `/watch/` address being gone; no way to type; "this"
before any page, against the real screen, with a mouse selection, and after
the page closes; one kind of page: a second copy at the same address showing
the same document, edits, codes and highlights live, accepting by click,
receiving agent scrolls, and "this" reading whichever copy was used last
(copies do not follow each other's scrolling); replacement,
deletion and insertion marks with codes; accept from "this", by code, by click
and by tap with explicit native confirmation; on the synthetic phone fixture,
the open confirmation and cancel leave every edit pending, while confirm accepts
only the chosen edit and keeps its edited text at the same screen position;
legacy open-page and stale-version browser requests are refused without changing
pending edits, accepted text or version; codes staying with their edits; many highlights, list, remove,
clear; the text being read staying put under large insertions and deletions
far above, accepts above, a 40-edit burst, edits inside the view and a
whole-document rewrite; agent scroll to an edit, a line and text, and no
scrolling on its own; the rewrite of a 30 KB+ document splitting into one
small edit per change; and phone, Vision Pro-like and small-pane layouts.

The confirmation checks use only the private synthetic instance. All existing
browser acceptance steps (including the optional document journey) explicitly
answer the dialog. Agent letter-code acceptance stays in the same journey.
Release checks run the native suite in the isolated Linux runner; writing this
coverage does not imply that a browser run has passed.

The native operator journey `e2e/run.sh --source-check` needs only Node, Git
and tar and also runs from a source archive. It commits disposable synthetic
candidates, checks the actual Check A command, verifies exact commit/tree
receipts with a different HEAD and dirty checkout, and exercises a broken
reference. It demonstrates the documented manual rejection of stale or
mismatched receipts; there is no automatic release gate. Public URL examples
in these fixture candidates use loopback addresses to avoid network dependence.
The browser fixture journey above remains a separate release prerequisite.
The native journey removes its temporary repository even on failure. Run both
journeys on the isolated release runner; this coverage adds no release action.

The negative candidate also documents a valid flag on the wrong command,
synthetic private named/single-label hosts, a named private host with a path
placeholder, shared/link-local/ULA addresses, a bare private hostname and a
personal root path. A fetch trap in the disposable candidate makes any network
attempt distinguishable; URL assertions require pre-request refusal diagnostics.
