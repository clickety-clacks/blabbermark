// Document model for blabbermark.
//
// The document has an accepted text ("base") and a list of pending edits. Each
// edit replaces base[s, e) with `text`. Edits are kept in document order and
// never overlap (prev.e <= next.s). The "proposed text" is the base with every
// pending edit applied; it is what the agent reads and edits, and every line
// number and offset in the API refers to it. Accepting an edit folds it into the
// base and leaves the proposed text unchanged.

import { diffTexts, commonTokenAffixes } from './diff.mjs';

// Letters chosen to be easy to say and hear apart ("accept A J").
export const CODE_ALPHABET = 'AFHJKLMNQRSUWXY';

function buildCodeSpace() {
  const L = CODE_ALPHABET;
  const codes = [];
  // Interleave so consecutive edits get visibly different codes.
  for (let step = 0; step < L.length; step++) {
    for (let i = 0; i < L.length; i++) {
      const j = (i + step * 7 + 3) % L.length;
      codes.push(L[i] + L[j]);
    }
  }
  return [...new Set(codes)];
}
const CODE_SPACE = buildCodeSpace();

export function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z]/g, '');
}

export class DocError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

export class Doc {
  constructor(state) {
    this.base = state?.base ?? '';
    this.edits = (state?.edits ?? []).map((e) => ({ ...e }));
    this.highlights = (state?.highlights ?? []).map((h) => ({ ...h }));
    this.version = state?.version ?? 1;
    this.nextId = state?.nextId ?? 1;
    this.nextHighlight = state?.nextHighlight ?? 1;
    this.codeCursor = state?.codeCursor ?? 0;
    this.name = state?.name ?? 'untitled';
    this.source = state?.source ?? null;
    this.loadedAt = state?.loadedAt ?? Date.now();
    this.loadedVersion = state?.loadedVersion ?? this.version;
    this.history = []; // [{version, steps}] steps: arrays of [a, b, newLen] in prior coords
    this._cache = null;
  }

  toJSON() {
    return {
      base: this.base,
      edits: this.edits,
      highlights: this.highlights,
      version: this.version,
      nextId: this.nextId,
      nextHighlight: this.nextHighlight,
      codeCursor: this.codeCursor,
      name: this.name,
      source: this.source,
      loadedAt: this.loadedAt,
      loadedVersion: this.loadedVersion,
    };
  }

  // ---- derived views -------------------------------------------------------

  _derive() {
    if (this._cache) return this._cache;
    const parts = [];
    const spans = [];
    let pos = 0; // base cursor
    let p = 0; // proposed cursor
    for (const edit of this.edits) {
      const eq = this.base.slice(pos, edit.s);
      parts.push(eq);
      p += eq.length;
      spans.push({ edit, ps: p, pe: p + edit.text.length, eqStartP: p - eq.length, eqStartB: pos });
      parts.push(edit.text);
      p += edit.text.length;
      pos = edit.e;
    }
    parts.push(this.base.slice(pos));
    const proposed = parts.join('');
    const lineStarts = [0];
    for (let i = 0; i < proposed.length; i++) if (proposed.charCodeAt(i) === 10) lineStarts.push(i + 1);
    this._cache = { proposed, spans, lineStarts, tailStartP: p, tailStartB: pos };
    return this._cache;
  }

  get proposed() { return this._derive().proposed; }
  get spans() { return this._derive().spans; }
  get lineStarts() { return this._derive().lineStarts; }
  get lineCount() { return this.lineStarts.length; }

  _invalidate() { this._cache = null; }

  // 1-based line number of a proposed offset.
  lineOf(offset) {
    const ls = this.lineStarts;
    let lo = 0, hi = ls.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }

  lineStart(n) {
    const ls = this.lineStarts;
    if (n < 1 || n > ls.length) throw new DocError(`line ${n} is out of range (the document has ${ls.length} lines)`);
    return ls[n - 1];
  }

  // Offset just before the newline that ends line n (or end of text).
  lineEnd(n) {
    const ls = this.lineStarts;
    if (n < 1 || n > ls.length) throw new DocError(`line ${n} is out of range (the document has ${ls.length} lines)`);
    return n < ls.length ? ls[n] - 1 : this.proposed.length;
  }

  lineText(n) { return this.proposed.slice(this.lineStart(n), this.lineEnd(n)); }

  lines(from = 1, to = this.lineCount) {
    const a = Math.max(1, from);
    const b = Math.min(this.lineCount, to);
    const out = [];
    for (let n = a; n <= b; n++) out.push({ n, text: this.lineText(n) });
    return out;
  }

  // Nearest markdown heading at or above line n.
  headingAt(n) {
    for (let i = Math.min(n, this.lineCount); i >= 1; i--) {
      const t = this.lineText(i);
      const m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(t);
      if (m) return { line: i, level: m[1].length, text: m[2] };
    }
    return null;
  }

  // Map a proposed offset to a base offset. Where a pure deletion sits at the
  // point, preferAfter chooses the base position after the deleted text.
  _baseAt(p, preferAfter) {
    const { spans, tailStartP, tailStartB, proposed } = this._derive();
    let found = null;
    const visit = (a, b, bb) => {
      if (p < a || p > b) return false;
      found = bb + (p - a);
      return !preferAfter;
    };
    for (const sp of spans) {
      if (p < sp.eqStartP) break;
      if (visit(sp.eqStartP, sp.ps, sp.eqStartB)) return found;
    }
    visit(tailStartP, proposed.length, tailStartB);
    if (found === null) throw new DocError(`internal: offset ${p} is inside a pending edit`);
    return found;
  }

  // ---- edit codes -----------------------------------------------------------

  _allocCode() {
    const inUse = new Set(this.edits.map((e) => e.code));
    for (let i = 0; i < CODE_SPACE.length; i++) {
      const code = CODE_SPACE[(this.codeCursor + i) % CODE_SPACE.length];
      if (!inUse.has(code)) {
        this.codeCursor = (this.codeCursor + i + 1) % CODE_SPACE.length;
        return code;
      }
    }
    // More than 225 pending edits: use three letters, never prefixed by a pending code.
    const L = CODE_ALPHABET;
    for (const a of L) for (const b of L) for (const c of L) {
      const code = a + b + c;
      if (!inUse.has(code) && !inUse.has(a + b)) return code;
    }
    throw new DocError('too many pending edits');
  }

  // ---- changes --------------------------------------------------------------

  // Replace proposed[pStart, pEnd) with newText as ONE edit. Pending edits the
  // range overlaps are merged into it (keeping the first one's code). If the
  // result matches the accepted text, the edit disappears.
  _applyChange(pStart, pEnd, newText) {
    const proposed = this.proposed;
    if (pStart < 0 || pEnd > proposed.length || pStart > pEnd) throw new DocError(`bad range ${pStart}-${pEnd}`);
    const expected = proposed.slice(0, pStart) + newText + proposed.slice(pEnd);
    if (expected === proposed) return { action: 'unchanged', changed: false };
    const spans = this.spans;
    const touched = [];
    for (const sp of spans) {
      let hit;
      if (pStart < pEnd) {
        hit = sp.ps === sp.pe ? (sp.ps > pStart && sp.ps < pEnd) : (sp.ps < pEnd && sp.pe > pStart);
      } else {
        hit = sp.ps === sp.pe ? sp.ps === pStart : (sp.ps < pStart && pStart < sp.pe);
      }
      // An op that touches a pending pure insertion extends it (two insertions
      // at one point would be ambiguous).
      if (!hit && sp.edit.s === sp.edit.e && (sp.pe === pStart || sp.ps === pEnd)) hit = true;
      if (hit) touched.push(sp);
    }
    const u0 = touched.length ? Math.min(pStart, touched[0].ps) : pStart;
    const u1 = touched.length ? Math.max(pEnd, touched[touched.length - 1].pe) : pEnd;
    const bS = touched.length && touched[0].ps === u0 ? touched[0].edit.s : this._baseAt(u0, true);
    const lastT = touched[touched.length - 1];
    const bE = touched.length && lastT.pe === u1 ? lastT.edit.e : this._baseAt(u1, false);
    const editText = proposed.slice(u0, pStart) + newText + proposed.slice(pEnd, u1);
    const baseSlice = this.base.slice(bS, bE);
    const [pre, suf] = commonTokenAffixes(baseSlice, editText);
    const s = bS + pre;
    const e = bE - suf;
    const text = editText.slice(pre, editText.length - suf);

    const touchedSet = new Set(touched.map((t) => t.edit));
    const keep = this.edits.filter((ed) => !touchedSet.has(ed));
    const retired = touched.slice(1).map((t) => t.edit.code);
    const before = this.edits.slice();
    let result;
    if (s === e && text === '') {
      result = { action: touched.length ? 'reverted' : 'unchanged', removedCodes: touched.map((t) => t.edit.code) };
      this.edits = keep;
    } else {
      const now = Date.now();
      let edit;
      if (touched.length) {
        const first = touched[0].edit;
        edit = { ...first, s, e, text, updatedAt: now };
        result = { action: touched.length > 1 ? 'merged' : 'updated', code: edit.code, id: edit.id, retiredCodes: retired };
      } else {
        edit = { id: `e${this.nextId++}`, code: this._allocCode(), s, e, text, createdAt: now, updatedAt: now };
        result = { action: 'created', code: edit.code, id: edit.id };
      }
      // Insert in document order.
      const spanOf = new Map(spans.map((sp) => [sp.edit, sp]));
      let idx = 0;
      while (idx < keep.length && spanOf.get(keep[idx]).pe <= u0) idx++;
      keep.splice(idx, 0, edit);
      this.edits = keep;
    }
    this._invalidate();
    // Safety net: the model must reproduce exactly the requested text.
    if (this.proposed !== expected || !this._ordered()) {
      this.edits = before;
      this._invalidate();
      throw new DocError('internal: edit bookkeeping mismatch; change not applied');
    }
    result.changed = true;
    this._transformHighlights([[pStart, pEnd, newText.length]]);
    return result;
  }

  _ordered() {
    for (let i = 1; i < this.edits.length; i++) {
      const a = this.edits[i - 1], b = this.edits[i];
      if (a.e > b.s) return false;
      if (a.s === a.e && b.s === b.e && a.s === b.s) return false; // two pure insertions at one point
    }
    return true;
  }

  _transformHighlights(changes) {
    // changes: [[a, b, newLen]] in current (pre-change) coordinates, applied as one step.
    const map = (x, isEnd) => mapOffset(x, [changes], isEnd);
    for (const h of this.highlights) {
      h.start = map(h.start, false);
      h.end = Math.max(h.start, map(h.end, true));
    }
  }

  _bump(steps) {
    this.version++;
    this.history.push({ version: this.version, steps });
    if (this.history.length > 500) this.history.splice(0, this.history.length - 500);
  }

  // Steps (lists of changes) that map offsets from version `from` to now, or null.
  stepsSince(from) {
    if (from === this.version) return [];
    const idx = this.history.findIndex((h) => h.version === from + 1);
    if (idx < 0) return null;
    const out = [];
    for (let i = idx; i < this.history.length; i++) {
      if (this.history[i].steps === null) return null;
      out.push(...this.history[i].steps);
    }
    return out;
  }

  // ---- public operations ----------------------------------------------------

  load(text, { name, source } = {}) {
    this.base = text.replace(/\r\n?/g, '\n');
    this.edits = [];
    this.highlights = [];
    this.name = name || 'untitled';
    this.source = source || null;
    this.loadedAt = Date.now();
    this._invalidate();
    this._bump(null);
    this.loadedVersion = this.version;
  }

  // Resolve a target description to a proposed range [start, end).
  resolveRange(op) {
    if (op.find !== undefined) return this.find(op.find, op);
    if (op.start !== undefined || op.end !== undefined) {
      const start = Number(op.start), end = Number(op.end ?? op.start);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > this.proposed.length) {
        throw new DocError(`bad offsets start=${op.start} end=${op.end} (document length ${this.proposed.length})`);
      }
      return [start, end];
    }
    if (op.lines !== undefined || op.line !== undefined) {
      const [a, b] = parseLines(op.lines ?? op.line);
      return [this.lineStart(a), this.lineEnd(b)];
    }
    throw new DocError('no target: give find, lines, or start/end');
  }

  find(needle, opts = {}) {
    if (typeof needle !== 'string' || needle === '') throw new DocError('find text is empty');
    const text = this.proposed;
    let lo = 0, hi = text.length;
    if (opts.lines !== undefined && opts.find !== undefined) {
      const [a, b] = parseLines(opts.lines);
      lo = this.lineStart(a);
      hi = this.lineEnd(b);
    }
    const scope = text.slice(lo, hi);
    let matches = [];
    let i = scope.indexOf(needle);
    while (i >= 0) { matches.push([lo + i, lo + i + needle.length]); i = scope.indexOf(needle, i + 1); }
    let fuzzy = false;
    if (!matches.length) {
      // Retry ignoring differences in whitespace.
      const pattern = needle.trim().split(/\s+/).map(escapeRe).join('\\s+');
      if (pattern) {
        const re = new RegExp(pattern, 'g');
        let m;
        while ((m = re.exec(scope)) !== null) { matches.push([lo + m.index, lo + m.index + m[0].length]); if (m[0].length === 0) re.lastIndex++; }
        fuzzy = matches.length > 0;
      }
    }
    if (!matches.length) {
      throw new DocError(`text not found in the proposed document: ${JSON.stringify(needle.slice(0, 120))}`, {
        hint: 'Read the text with `blabbermark text` (markdown source, e.g. **bold** markers and table pipes are part of it), or target lines instead.',
      });
    }
    if (opts.occurrence !== undefined && opts.occurrence !== null) {
      const k = Number(opts.occurrence);
      if (!Number.isInteger(k) || k < 1 || k > matches.length) throw new DocError(`occurrence ${opts.occurrence} out of range; ${matches.length} matches`, { matchLines: matches.map((m) => this.lineOf(m[0])) });
      return matches[k - 1];
    }
    if (opts.nearLine !== undefined && opts.nearLine !== null) {
      const n = Number(opts.nearLine);
      matches.sort((x, y) => Math.abs(this.lineOf(x[0]) - n) - Math.abs(this.lineOf(y[0]) - n));
      return matches[0];
    }
    if (matches.length > 1) {
      throw new DocError(`text appears ${matches.length} times; say which with occurrence, nearLine or lines`, {
        matchLines: matches.map((m) => this.lineOf(m[0])),
      });
    }
    void fuzzy;
    return matches[0];
  }

  // Apply a list of operations. Each targeted op becomes one edit; a
  // `document` op (whole replacement) is diffed into granular edits.
  applyOps(ops, { version } = {}) {
    if (version !== undefined && version !== null && Number(version) !== this.version) {
      throw new DocError(`the document changed since version ${version} (now ${this.version}); read it again and retry`);
    }
    if (!Array.isArray(ops) || !ops.length) throw new DocError('no operations given');
    const results = [];
    const steps = [];
    const snapshot = { edits: this.edits.map((e) => ({ ...e })), highlights: this.highlights.map((h) => ({ ...h })), nextId: this.nextId, codeCursor: this.codeCursor };
    try {
      for (const op of ops) {
        if (op.document !== undefined) {
          const r = this._replaceDocument(String(op.document).replace(/\r\n?/g, '\n'));
          results.push(r.summary);
          if (r.changes.length) steps.push(r.changes);
          continue;
        }
        let start, end, text;
        if (op.insertAfterLine !== undefined) {
          const n = Number(op.insertAfterLine);
          start = end = this.lineEnd(n);
          text = '\n' + String(op.text ?? op.replace ?? '');
        } else if (op.insertBeforeLine !== undefined) {
          const n = Number(op.insertBeforeLine);
          start = end = this.lineStart(n);
          text = String(op.text ?? op.replace ?? '') + '\n';
        } else {
          if (op.replace === undefined && op.text === undefined) throw new DocError('operation needs `replace` (the new text; use "" to delete)');
          [start, end] = this.resolveRange(op);
          text = String(op.replace ?? op.text);
        }
        const line = this.lineOf(start);
        const r = this._applyChange(start, end, text);
        if (r.changed) steps.push([[start, end, text.length]]);
        delete r.changed;
        results.push({ ...r, line });
      }
    } catch (err) {
      Object.assign(this, snapshot);
      this._invalidate();
      throw err;
    }
    if (steps.length) this._bump(steps);
    return results;
  }

  _replaceDocument(newText) {
    const old = this.proposed;
    const hunks = diffTexts(old, newText);
    const touchedCodes = new Set();
    const created = [];
    let reverted = 0;
    // Apply from the end so earlier offsets stay valid.
    for (let i = hunks.length - 1; i >= 0; i--) {
      const h = hunks[i];
      const r = this._applyChange(h.a0, h.a1, newText.slice(h.b0, h.b1));
      if (r.action === 'created') created.push(r.code);
      else if (r.action === 'updated' || r.action === 'merged') touchedCodes.add(r.code);
      else if (r.action === 'reverted') reverted += r.removedCodes.length;
    }
    if (this.proposed !== newText) throw new DocError('internal: whole-document replacement did not reproduce the text');
    const changes = hunks.map((h) => [h.a0, h.a1, h.b1 - h.b0]);
    created.reverse();
    return {
      changes,
      summary: {
        action: 'document',
        changedRegions: hunks.length,
        createdCodes: created,
        updatedCodes: [...touchedCodes].filter((c) => this.edits.some((e) => e.code === c)),
        revertedEdits: reverted,
      },
    };
  }

  accept(codes) {
    const wanted = codes.map(normalizeCode).filter(Boolean);
    const accepted = [];
    const notFound = [];
    const byCode = new Map(this.edits.map((e) => [e.code, e]));
    const chosen = new Set();
    for (const c of wanted) {
      const e = byCode.get(c);
      if (e) chosen.add(e); else notFound.push(c);
    }
    if (chosen.size) this._acceptEdits([...chosen]);
    for (const e of chosen) accepted.push(e.code);
    return { accepted, notFound };
  }

  acceptById(id) {
    const e = this.edits.find((x) => x.id === id);
    if (!e) return null;
    this._acceptEdits([e]);
    return e.code;
  }

  _acceptEdits(list) {
    const set = new Set(list);
    const before = this.proposed;
    let base = '';
    let pos = 0;
    let shift = 0;
    const remaining = [];
    for (const e of this.edits) {
      if (set.has(e)) {
        base += this.base.slice(pos, e.s) + e.text;
        pos = e.e;
        shift += e.text.length - (e.e - e.s);
      } else {
        remaining.push({ ...e, s: e.s + shift, e: e.e + shift });
      }
    }
    base += this.base.slice(pos);
    const old = { base: this.base, edits: this.edits };
    this.base = base;
    this.edits = remaining;
    this._invalidate();
    if (this.proposed !== before) {
      Object.assign(this, old);
      this._invalidate();
      throw new DocError('internal: accept changed the proposed text');
    }
    this._bump([]);
  }

  editInfo(edit) {
    const sp = this.spans.find((s) => s.edit === edit);
    const old = this.base.slice(edit.s, edit.e);
    const kind = old === '' ? 'insertion' : edit.text === '' ? 'deletion' : 'replacement';
    return {
      code: edit.code,
      kind,
      line: this.lineOf(sp.ps),
      endLine: this.lineOf(Math.max(sp.ps, sp.pe - 1)),
      start: sp.ps,
      end: sp.pe,
      oldText: old,
      newText: edit.text,
    };
  }

  listEdits() { return this.edits.map((e) => this.editInfo(e)); }

  findEdit(code) {
    const c = normalizeCode(code);
    return this.edits.find((e) => e.code === c) || null;
  }

  // ---- highlights -----------------------------------------------------------

  addHighlight(op) {
    const [start, end] = this.resolveRange(op);
    if (end <= start) throw new DocError('highlight range is empty');
    const h = { id: `H${this.nextHighlight++}`, start, end, note: op.note ? String(op.note) : undefined, createdAt: Date.now() };
    this.highlights.push(h);
    this._bump([]);
    return this.highlightInfo(h);
  }

  removeHighlight(id) {
    const want = String(id).toUpperCase();
    const i = this.highlights.findIndex((h) => h.id.toUpperCase() === want);
    if (i < 0) return false;
    this.highlights.splice(i, 1);
    this._bump([]);
    return true;
  }

  clearHighlights() {
    const n = this.highlights.length;
    this.highlights = [];
    if (n) this._bump([]);
    return n;
  }

  highlightInfo(h) {
    return {
      id: h.id,
      line: this.lineOf(h.start),
      endLine: this.lineOf(Math.max(h.start, h.end - 1)),
      start: h.start,
      end: h.end,
      text: this.proposed.slice(h.start, h.end),
      ...(h.note ? { note: h.note } : {}),
    };
  }

  listHighlights() { return this.highlights.filter((h) => h.end > h.start).map((h) => this.highlightInfo(h)); }
}

export function parseLines(spec) {
  if (Array.isArray(spec)) return [Number(spec[0]), Number(spec[1] ?? spec[0])];
  if (typeof spec === 'number') return [spec, spec];
  const m = /^\s*(\d+)\s*(?:[-:,]|\.\.)?\s*(\d+)?\s*$/.exec(String(spec));
  if (!m) throw new DocError(`bad line range ${JSON.stringify(spec)}; use e.g. "12" or "12-15"`);
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  if (b < a) throw new DocError(`bad line range ${spec}`);
  return [a, b];
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Map an offset through steps; each step is a list of [a, b, newLen] changes in
// that step's pre-change coordinates (ascending, non-overlapping).
export function mapOffset(x, steps, isEnd = false) {
  for (const changes of steps) {
    let shift = 0;
    let out = null;
    for (const [a, b, len] of changes) {
      if (x < a) break;
      if (x === a) {
        if (a === b && !isEnd) { shift += len; continue; }
        break;
      }
      if (x >= b) { shift += len - (b - a); continue; }
      out = a + shift + (isEnd ? len : 0);
      break;
    }
    x = out ?? x + shift;
  }
  return x;
}
