---
name: blabbermark
description: Edit a markdown document with a person who is talking to you, using the blabbermark CLI or HTTP API. Your changes appear in their browser as markup edits with short letter codes that they accept by clicking and confirming or by telling you ("accept AJ"). Use when the person asks you to change, cut, add to or rewrite the blabbermark document, says "look at this" or "accept AJ" about it, wants to be taken to a place in it, wants text pointed out, or wants a markdown file opened in blabbermark.
---

# blabbermark

blabbermark shows one markdown document in a web page. The person reads it and
talks to you; they never type into it. You change the document through the
`blabbermark` CLI (or its HTTP API), and each change appears in their page as a
markup edit (insertion, deletion or replacement) with a letter code such as
`AJ`. They accept an edit by clicking it and confirming “Are you sure?”, or by telling you its code.

## Where it runs

The CLI talks to `http://127.0.0.1:4395` by default, so run it on the machine
that hosts the service, or point it elsewhere with `--url URL` or
`BLABBERMARK_URL`. This skill does not say which machine that is or what the
page's address is: look them up in your local environment guidance (an
environment or topology skill, or your environment documents). There is no
sign-in and no token; the service relies on the private network it sits on.

`blabbermark --help` is the full reference and is kept current with the
installed version. All output is JSON with an `ok` field; the exit status is 0
when `ok` is true.

## How the document works

- There is one page, and it shows one document at a time. `blabbermark load
  FILE.md --name "Title"` copies a file in and replaces the current document
  together with its pending edits and highlights. It never writes back to the
  file. Check `blabbermark status` before loading, so you do not discard
  pending edits the person still wants.
- The accepted text is the document as accepted so far. A pending edit replaces
  one range of it. The proposed text is the accepted text with every pending
  edit applied. You read and edit the proposed text.
- Every line number and offset, in every command and every response, refers to
  the proposed text, which is what `blabbermark text` prints. Lines start at 1;
  offsets (`start`, `end`) start at 0. Accepting an edit does not move them.
  Your own edits can shift later lines, so read again after editing.
- A code stays with its edit until the edit is accepted or disappears. Codes
  are not case-sensitive.
- There is no reject. To turn an edit down, put the accepted wording back and
  the edit disappears. The exact way: take that edit's `start`, `end` and
  `oldText` from `blabbermark edits` and run `blabbermark replace --range
  START-END --with -` with `oldText` on stdin. The response reports
  `"action": "reverted"` and the removed code.

## Reading what the person means

`blabbermark this` returns, in one call, everything they might mean by "this":

| Field | What it holds |
| --- | --- |
| `view` | Whether the reading is live: `connected`, `visible`, `fresh`, `reportAgeSec`, `device`, `connectedViews`, and a plain-language `note` |
| `viewport` | `firstLine`, `lastLine`, `start`, `end`, `section` (the heading they are under) and `lines` (`{n, text}` for each line on screen) |
| `selection` | The text they selected with the mouse, with `start`, `end`, `startLine`, `endLine`, `markdown` and the `editCodes` inside it; `null` when nothing is selected |
| `editsInView` | Pending edits on screen: `code`, `kind`, `line`, `oldText`, `newText` |
| `highlightsInView` | Your highlights on screen |
| `summary` | One sentence describing all of the above |
| `version` | The document version, for `--version` below |

When `view.fresh` is false the page is closed, hidden or silent, and
`viewport` and `selection` are null or old. Tell the person rather than guess.
If the page is open in several places, the reading comes from the one used most
recently.

Other reads: `blabbermark text [--lines 120-160] [--raw]` for the proposed
text, `blabbermark text --accepted` for the accepted text (its line numbers do
not match anything else), `blabbermark edits` for all pending edits, and
`blabbermark status` for the document's name, size, version, counts and
`views`, the number of open pages.

## Changing the document

Each targeted change becomes one edit with one code.

| To | Run |
| --- | --- |
| Replace wording | `blabbermark replace --find "old words" --with "new words"` |
| Replace what they selected | `blabbermark replace --range START-END --with "..." --version V`, with `selection.start`, `selection.end` and `version` from the same `this` output |
| Replace whole lines | `blabbermark replace --lines 40-42 --with "..."` |
| Delete | `blabbermark delete --find "words to remove"` (also `--lines`, `--range`) |
| Add lines | `blabbermark insert --after-line 57 --text "- a new bullet"` or `--before-line 12` |
| Revise broadly | `blabbermark rewrite revised.md` (or `-` for stdin): the whole document, diffed into separate small edits, each with its own code |
| Several changes at once | `blabbermark apply ops.json`, where the file is `{"ops":[{"find":"a","replace":"b"},{"lines":"10-11","replace":"..."},{"insertAfterLine":20,"text":"..."}]}`; all apply or none do |

- When `--find` text occurs more than once the command is refused and lists
  the matching lines. Add `--occurrence N`, `--near-line N` or `--lines A-B`.
- Markdown syntax (`**`, `#`, `|`, `-`) is part of the text you find and write.
- To add text at the very top of the document, use `blabbermark insert
  --before-line 1 --text "..."`, or replace the empty range at offset 0:
  `printf 'New first line\n\n' | blabbermark replace --range 0-0 --with -`.
  `insert --after-line 0` is refused, because line 0 does not exist.
- `--lines` acts on the text of those lines and keeps the last line's line
  break, so `delete --lines 12-12` leaves an empty line 12. To remove the line
  break as well, use `--range` with offsets.
- Any `--with` or `--text` value may be `-` to read it from stdin, or use
  `--with-file PATH` / `--text-file PATH`.
- A change that overlaps or touches a pending edit is merged into that edit
  and keeps its code.

## Accepting

`blabbermark accept AJ` (several: `accept AJ KL MN`). Codes it cannot find are
listed in `notFound`, with the current `pendingCodes`; the others are still
accepted. A code the person spoke may have been misheard, so when one is not
found, compare it with `pendingCodes` or `editsInView` and ask.

## Scrolling the person

`blabbermark scroll AJ`, `scroll --line 120`, `scroll --find "Payment terms"`
or `scroll --highlight H2`. Nothing in blabbermark scrolls the person on its
own, and that is deliberate: scroll them only when they ask or agree. The
response's `deliveredTo` is the number of open pages that moved; with no page
open the command fails and says so.

## Highlights

Highlights are your own marks, for pointing at text without changing it. Use as
many as you like.

```sh
blabbermark highlight add --find "exact words" --note "why"   # also --lines 30-34, --range 1200-1260
blabbermark highlight list
blabbermark highlight remove H3 H4
blabbermark highlight clear
```

## HTTP API

The CLI is a thin wrapper over a JSON API on the same address:
`GET /api/this`, `GET /api/text`, `GET /api/edits`, `GET /api/status`,
`POST /api/edits`, `POST /api/accept`, `POST /api/scroll`,
`GET|POST|DELETE /api/highlights`, `DELETE /api/highlights/H1` and
`POST /api/load`. Request bodies are in the README of the blabbermark
repository. Prefer the CLI unless you cannot run it.
