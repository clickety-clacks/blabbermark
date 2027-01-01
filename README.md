# Blabbermark

A markdown document you edit by talking to an agent. The page is just the
rendered document. Every change the agent makes appears as a markup edit
(insertion, deletion or replacement) with a short letter code such as `AJ`.
You accept an edit by clicking or tapping it and confirming “Are you sure?”, or by saying "accept AJ" to the
agent, which runs `blabbermark accept AJ`. The page has nowhere to type.

- Page: `http://127.0.0.1:4395/` by default, or wherever you expose it on your
  private network (see [Install](#install)). It works the same wherever it is
  opened, and every open copy is equal: any of them can accept by click or
  tap, "this" reads from the most recently active one, and an agent scroll
  moves all of them.
- CLI: `blabbermark`. `blabbermark --help` is the full reference.
- HTTP API: JSON on the same port (see [HTTP API](#http-api-json-1270014395)).

**There is no sign-in and there are no tokens.** Anyone who can reach the port
can read the document and change it. Expose it only on a trusted private
network, such as a tailnet.

## Install

Requires Node.js (developed with Node 24) on Linux or macOS.

```sh
git clone <repository URL> ~/src/blabbermark
cd ~/src/blabbermark
npm ci                          # installs markdown-it from the tracked package-lock.json
node src/server.mjs             # listens on 127.0.0.1:4395, state in ~/.local/share/blabbermark
```

Options: `--host`, `--port` and `--data-dir` (or the environment variables
`BLABBERMARK_HOST`, `BLABBERMARK_PORT` and `BLABBERMARK_DATA_DIR`).

**CLI.** Copy `deploy/blabbermark-cli.sh` to `~/.local/bin/blabbermark` and
make it executable. Set `NODE` in it to an absolute node path if agents will
run it from non-interactive shells (for example over SSH) where node is not on
`PATH`. The CLI talks to `http://127.0.0.1:4395` unless `BLABBERMARK_URL` or
`--url` says otherwise.

**Run it as a service (Linux, systemd user unit).** `deploy/blabbermark.service`
is a template that uses `%h` for your home directory. Replace `/usr/bin/node`
with the output of `command -v node` (systemd needs an absolute path), then:

```sh
cp deploy/blabbermark.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now blabbermark
loginctl enable-linger "$USER"   # keep it running when you are logged out
```

**Put it on your private network.** The server listens on 127.0.0.1 only. To
reach it from your other devices, put it behind something that only your own
devices can reach, for example Tailscale:

```sh
tailscale serve --bg --https=443 --set-path /blabbermark http://127.0.0.1:4395
# the page is then https://<your-machine>.<your-tailnet>.ts.net/blabbermark/
```

Tailscale serve strips the `/blabbermark` prefix, and every URL the page uses
is relative, so it works under any path.

## Concepts

- **Accepted text**: the document as accepted so far.
- **Pending edit**: replaces one range of the accepted text with new text. It
  has a code (two letters from `AFHJKLMNQRSUWXY`, three letters once more than
  225 edits are pending). A code stays with its edit for the edit's whole life,
  and no two pending edits share a code.
- **Proposed text**: the accepted text with every pending edit applied. The
  agent reads and edits this text. **All line numbers and offsets in the API
  and CLI refer to the proposed text.** Accepting an edit does not change the
  proposed text, so numbers stay valid across accepts.
- One targeted change (`replace --find … --with …`) makes **one** edit, shown
  with word-level deletion and insertion marks inside it. A change that
  overlaps a pending edit is merged into it and keeps that edit's code.
- A whole-document rewrite (`blabbermark rewrite FILE`) is diffed against the
  proposed text into separate word- or phrase-level edits. The diff never
  collapses a large document into one change: it diffs lines first (Myers,
  linear space), then words inside the changed lines. A 30 KB rewrite with
  200 scattered changes takes about 50 ms.
- If the agent changes pending text back to the accepted wording, that edit
  disappears. There is no separate reject.
- **Highlights** are the agent's own marks on ranges of the proposed text. The
  agent can add as many as it likes. They move with edits.

## Where state lives

`~/.local/share/blabbermark/state.json`: the accepted text, pending edits and
highlights. The directory is mode 0700 and the file 0600, and the file is
rewritten atomically after every change. The data directory is outside the
repo. `blabbermark load FILE` copies the file's text into the state and never
writes back to `FILE`.

## Testing

Never experiment on the live instance. Start a separate one on another port
and data directory:

```sh
cd ~/src/blabbermark
mkdir -p /tmp/blabbermark-test
node test/fixture.mjs 3 > /tmp/blabbermark-test/fixture.md          # synthetic 32 KB markdown, no real content
node src/server.mjs --port 4495 --data-dir /tmp/blabbermark-test/data &
export BLABBERMARK_URL=http://127.0.0.1:4495               # the CLI talks to the test instance
bin/blabbermark load /tmp/blabbermark-test/fixture.md --name "Synthetic fixture"
# open http://127.0.0.1:4495/
```

Unit tests (only for the diff and edit-identity algorithm): `npm test`.

End-to-end journeys in real browsers, on a private instance of their own:
`e2e/run.sh` (see `e2e/README.md`).

### Browser automation notes (for E2E journeys)

- Every text run in `#doc` is `<span data-p="N">`, where N is the offset of
  its first character in the proposed text. Deleted text has `data-z="1"` and
  takes no space in the proposed text.
- Edit runs have class `ins` or `del` and `data-e="<edit id>"`. The code badge
  is `<span class="code" data-e="<edit id>" data-code="AJ">`. The letters are
  drawn by CSS `::before`, so they are not part of the selected text.
- Agent highlights have class `hl` and `data-h="H1 H2"`.
- The page gets updates from `GET events` (Server-Sent
  Events). Each `doc` event carries `version`.
- Playwright WebKit on Linux may need system libraries that are not
  installed; `e2e/setup-webkit-libs.sh` shows how to provide them without root
  on Debian/Ubuntu.

## Behaviour the page guarantees

- **Scroll stability.** Before any re-render (an edit applied, an edit accepted
  by click or by code, a highlight change, or a reconnect after the phone
  sleeps), the page records the character at the top of the viewport and its
  distance from the top. Afterwards it puts that same character back at the
  same distance. The server sends the offset changes with each update so the
  position maps exactly, and reconnects send the client's last version. The
  page does not rely on browser scroll anchoring (`overflow-anchor: none`).
  A successful explicit browser confirmation instead keeps that edit's first
  rendered proposed character at its current vertical position. For a deletion,
  it uses the surviving character at the deletion boundary, or the preceding
  character at the end of the document. If that character is offscreen or no
  text survives, normal viewport anchoring applies. Scroll limits still apply.
  This override is correlated to the confirming page's successful SSE update;
  other pages, agent acceptance by code, failures and unrelated updates use the
  normal viewport anchor.
- **Click vs. select.** A click or tap asks “Are you sure?” after a
  short delay, in an accessible dialog rendered by the page with Accept and
  Cancel buttons. Cancel, Escape or tapping outside the dialog leaves it pending.
  Focus starts on Cancel, stays in the modal, and returns without scrolling when
  it closes. This does not require the browser host to handle JavaScript native
  confirmation panels. Failures appear in a dismissible page status message.
  If any document change reaches the server between the tap and acceptance,
  acceptance is refused: review the current edit and tap again. Nothing is accepted if the pointer moved more than 6 px, a
  double-click follows, or text is selected. The reader's selection is restored after
  every re-render, and the server keeps the last selection, so the agent can
  still read it.
- **No automatic scrolling.** The page scrolls only on an explicit
  `blabbermark scroll` (it moves the target to about 30% from the top and
  flashes it).

## HTTP API (JSON, 127.0.0.1:4395)

All responses are JSON with `ok`. Errors return `{ok:false, error, …}` with
HTTP 400 or 404.

| Method & path | Body / query | What |
| --- | --- | --- |
| `GET /api/this` | | Everything the reader might mean by "this". `viewport` {firstLine, lastLine, start, end, section, lines[{n,text}]}, `selection` {text, start, end, startLine, endLine, markdown, editCodes, includesDeletedText} or null (plus `previousSelection` if they just cleared one), `editsInView` [{code, kind, line, oldText, newText}], `highlightsInView`, `view` {connected, visible, fresh, reportAgeSec, device, connectedViews, note}, `summary`, `version`, `lineNumbering`. Reports come from the most recently active page. If none is connected, or the reading is old, `fresh` is false and `note` says why. |
| `GET /api/text` | `?lines=10-40`, `?format=raw`, `?which=accepted` | Proposed text as numbered lines. `which=accepted` gives the accepted text, whose line numbers do not match the rest of the API. |
| `GET /api/edits` | | Pending edits: code, kind, line, endLine, start, end, oldText, newText. |
| `POST /api/edits` | `{ops:[…], version?}` or a single op | Op forms: `{find, replace, occurrence?, nearLine?, lines?}`, `{lines:"40-42", replace}`, `{start, end, replace}`, `{insertAfterLine:N, text}`, `{insertBeforeLine:N, text}`, `{document: fullText}` (whole rewrite). If `version` is given and the document has changed since, the request is refused. All ops apply, or none do. |
| `POST /api/accept` | `{codes:["AJ","KL"]}` | Accepts the given edits. Codes it can't find are listed in `notFound`; the rest are still accepted. |
| `POST /api/scroll` | `{code}` / `{line}` / `{find, occurrence?}` / `{highlight}` | Scrolls every open page. `deliveredTo` is how many pages got it. |
| `GET /api/highlights` | | Lists highlights. |
| `POST /api/highlights` | `{find…}` / `{lines}` / `{start,end}` with optional `note`, or `{highlights:[…]}` | Adds highlights; ids are `H1`, `H2`, … |
| `DELETE /api/highlights/H1` | | Removes one highlight. |
| `DELETE /api/highlights` | | Clears all highlights. |
| `POST /api/load` | `{markdown, name?, source?}` | Makes this text the document, replacing the current one and clearing its edits and highlights. |
| `GET /api/status` | | Name, size, version, counts, and `views` (how many pages are open). |

The page itself uses `GET /events`, `POST /client/report` (viewport and
selection) and `POST /client/accept`. Browser acceptance requires
`{cid, editId, acceptProtocol:2, expectedVersion, requestId}`; the version is captured at
the tap. The optional browser `requestId` is echoed only in the confirming
page’s successful SSE document event as `acceptance:{requestId,editId}` for
scroll correlation; it does not change persisted state. A stale version returns HTTP 409 without accepting anything. Older
open pages that send only an edit ID receive HTTP 426 without accepting
anything; they must be manually reloaded to get the confirmation prompt.
Those old pages do not display the refusal and may briefly style the edit as
accepting, but it remains pending. Agent acceptance through `/api/accept` and
letter codes is unchanged. No state migration is needed.

## CLI quick reference

```sh
blabbermark this
blabbermark text --lines 120-160
blabbermark edits
blabbermark load ~/notes/plan.md --name "Plan"
blabbermark replace --find "net 30" --with "net 45"
blabbermark replace --lines 40-42 --with "New wording for those lines"
blabbermark delete --find "a sentence to drop."
blabbermark insert --after-line 57 --text "- a new bullet"
blabbermark rewrite revised.md
blabbermark accept AJ KL
blabbermark scroll AJ          # or --line 120, --find "Payment terms", --highlight H2
blabbermark highlight add --find "exact words" --note "check this"
blabbermark highlight list
blabbermark highlight remove H1
blabbermark highlight clear
```

## Agent skill

`skills/blabbermark/SKILL.md` teaches an agent how to use blabbermark: the
one-call "this" read, the edit commands, accepting by code, scrolling only on
request, and highlights. Whoever installs blabbermark should install this
skill in every agent harness that will drive it, by copying the
`skills/blabbermark/` directory into each harness's skills directory, for
example:

- Claude Code: `~/.claude/skills/blabbermark/`
- Codex: `~/.codex/skills/blabbermark/`
- Antigravity: `~/.agents/skills/blabbermark/` and
  `~/.gemini/config/skills/blabbermark/` (it reads both; the second wins on a
  name collision)
- Tightbeam: add it to the served skill library with
  `tightbeam identity edit <archetype> --skill blabbermark --file skills/blabbermark/SKILL.md`
  and elect it in the archetypes whose agents should use it.

Install it on every machine where such an agent runs, not only the one hosting
the service. The skill names no machine or address: it tells the agent to find
where the service runs from its local environment guidance, so record the
host and page address there. Reinstall the skill after it changes.

## Pre-release source check

Releases use a selected Git commit checked out as source; there is no package
publication step. Before updating a service checkout, run Check A against the
exact selected commit from a checkout containing the checker:

```sh
node scripts/check-a.mjs --commit HEAD > check-a-receipt.json
```

Use a full commit ID instead of `HEAD` when selecting an earlier candidate.
The command exports that commit with `git archive` into a disposable blank
directory, gives it an empty home/config/data environment, and runs the
checker from those exported bytes. It prints JSON and exits nonzero on a
missing reference or failed check. It never starts the service, reads document
state, installs dependencies, restarts anything, or creates a release/tag.
Node, Git and tar must be available on the checking machine.

The receipt records the resolved `commit`, its Git `tree`, each classified
reference, diagnostics and `ok`. Before using it, require exit status 0 and
`ok:true`, and match both values to the exact candidate:

```sh
git rev-parse HEAD
git rev-parse 'HEAD^{tree}'
```

A receipt for a PR head does not cover a different merge commit. Rerun Check A
on the final selected commit. Uncommitted files are not part of the receipt;
keep the service checkout clean and match its commit/tree before proceeding.
The JSON receipt is evidence to retain outside the source tree, not permission
to deploy and not a cryptographic attestation from a separate service. The
exported candidate supplies its own checker, so review that checker alongside
the candidate; no separate signer is required. Git archive applies any committed
export attributes; the receipt tree identifies the source selection, while the
checks run on the resulting exported bytes.

Check A examines the shipped README, agent skill, CLI help, CLI wrapper and
service template. It checks repository paths and Markdown local links/heading
anchors, documented CLI commands and their command-specific flags against the implementation, server
flags used by the service template, and locked runtime dependencies. Real
public URLs must resolve successfully at check time. Loopback defaults and
example addresses are classified without contacting them; explicit angle
bracket host placeholders are supplied by the installer. A placeholder in a
path never exempts a named host from classification. Internal single-label
hosts, private/shared/link-local addresses, and private hostname suffixes are
rejected before a request; redirects are classified before following them.
Scheme-less private hostnames and personal absolute paths are rejected too.
Whole bare host tokens also match a maintained digest-only inventory, ignoring
case; ordinary substrings do not match. Inventory findings redact the token.
The existing release inventory remains manually maintained; changing it requires
updating the digest set in the checker and reviewing the selected candidate. Installation paths
under the user's home, system executable paths, document input files and
synthetic output paths are examples/templates, not required local files.
References containing private network topology, personal absolute paths or
internal record identifiers fail. This is a mechanical reference check, not
proof of command semantics, remote content correctness or deployment readiness.

Continue to run `npm ci`, `npm test`, and the isolated synthetic browser fixture
journeys in `e2e/run.sh` on the same candidate. Those checks remain separate
release prerequisites; Check A does not replace them or add a publication flow.
Use fixture data and a separate data directory, never production document state.

## Operating the service

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)   # needed from non-login shells
systemctl --user status blabbermark
systemctl --user restart blabbermark
journalctl --user -u blabbermark
```

The service runs straight from the working tree, so a code change goes live
on `systemctl --user restart blabbermark`.

## License

MIT. See [LICENSE](LICENSE).
