// Render the document as HTML with edits shown as markup.
//
// We build a "display source": the proposed markdown with each edit's deleted
// text placed before its inserted text. Every point where the markup state
// changes (eq / ins / del, which edit, which highlights) gets one private-use
// sentinel character. markdown-it renders the display source; our text rules
// split text at sentinels and wrap each run in a span that records its offset in
// the proposed text (data-p), so the browser can report exact positions for
// "this", selection and scroll anchoring.
//
// Sentinels are nudged off places where they would change markdown structure
// (line-start block markers, blank lines, table delimiter rows, fences, `_`
// emphasis runs, the `](` of links).

import MarkdownIt from 'markdown-it';
import { diffInline } from './diff.mjs';

const SENTINEL_BASE = 0xF0000;
const isSentinelHigh = (c) => c >= 0xDB80 && c <= 0xDBFF; // plane 15/16 high surrogates
const LINK_MARK = '#\u0001tte';

const PREFIX_RE = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:#{1,6}(?=[ \t]|$)[ \t]*|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)[ \t]*(?:\[[ xX]\][ \t]+)?|\|[ \t]*)?/;
const WHOLE_LINE_SYNTAX_RE = /^\s*(?:(?:`{3,}|~{3,}).*|(?:[-*_][ \t]*){3,}|=+|\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?)\s*$/;
const PREFIX_ONLY_DEL_RE = /^(?:[ \t]*>[ \t]?|#{1,6}[ \t]+|[-*+][ \t]+|\d{1,9}[.)][ \t]+|[ \t]+)+$/;

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

function lineStartsOf(text) {
  const ls = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) ls.push(i + 1);
  return ls;
}

function lineIndex(ls, off) {
  let lo = 0, hi = ls.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ls[mid] <= off) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---------------------------------------------------------------------------
// 1. Display plain text with per-character origin.

const K_EQ = 0, K_INS = 1, K_DEL = 2;

function buildDisplay(doc) {
  const proposed = doc.proposed;
  const pls = lineStartsOf(proposed);
  const prefixLen = (p) => {
    const li = lineIndex(pls, p);
    const start = pls[li];
    const end = li + 1 < pls.length ? pls[li + 1] - 1 : proposed.length;
    const m = PREFIX_RE.exec(proposed.slice(start, end));
    return { start, len: m ? m[0].length : 0 };
  };
  const chunks = []; // {text, kind, editId, p}
  let pos = 0;
  let p = 0;
  const editStart = new Map();
  for (const edit of doc.edits) {
    if (edit.s > pos) { chunks.push({ text: doc.base.slice(pos, edit.s), kind: K_EQ, editId: null, p }); p += edit.s - pos; }
    const old = doc.base.slice(edit.s, edit.e);
    const hunks = diffInline(old, edit.text);
    let ai = 0, bi = 0;
    const local = [];
    for (const h of hunks) {
      if (h.a0 > ai) { local.push({ text: old.slice(ai, h.a0), kind: K_EQ, editId: null }); }
      if (h.a1 > h.a0) local.push({ text: old.slice(h.a0, h.a1), kind: K_DEL, editId: edit.id });
      if (h.b1 > h.b0) local.push({ text: edit.text.slice(h.b0, h.b1), kind: K_INS, editId: edit.id });
      ai = h.a1; bi = h.b1;
    }
    if (ai < old.length) local.push({ text: old.slice(ai), kind: K_EQ, editId: null });
    void bi;
    let first = true;
    for (const c of local) {
      c.p = p;
      if (c.kind === K_DEL) {
        if (!c.text.includes('\n')) {
          const pl = prefixLen(p);
          if (p - pl.start < pl.len || (p === pl.start && PREFIX_ONLY_DEL_RE.test(c.text))) continue; // structural only
        } else if (/^\s+$/.test(c.text)) {
          c.text = '\u00B6'; // a removed line break, shown as a struck pilcrow
        }
      } else {
        p += c.text.length;
      }
      if (first) { c.badge = edit.id; first = false; }
      chunks.push(c);
    }
    if (first) chunks.push({ text: '', kind: K_EQ, editId: null, p, badge: edit.id });
    editStart.set(edit.id, true);
    pos = edit.e;
  }
  if (pos < doc.base.length) chunks.push({ text: doc.base.slice(pos), kind: K_EQ, editId: null, p });

  let total = 0;
  for (const c of chunks) total += c.text.length;
  const text = new Array(chunks.length);
  const prop = new Int32Array(total + 1);
  const kind = new Uint8Array(total);
  const editOf = new Array(total);
  const badgesAt = new Map(); // plain index -> [editId]
  let i = 0;
  chunks.forEach((c, ci) => {
    text[ci] = c.text;
    if (c.badge) { const list = badgesAt.get(i) || []; list.push(c.badge); badgesAt.set(i, list); }
    for (let k = 0; k < c.text.length; k++) {
      prop[i] = c.kind === K_DEL ? c.p : c.p + k;
      kind[i] = c.kind;
      editOf[i] = c.editId;
      i++;
    }
  });
  prop[total] = proposed.length;
  return { plain: text.join(''), prop, kind, editOf, badgesAt };
}

// ---------------------------------------------------------------------------
// 2. State-change events, nudged to markdown-safe positions.

function stateKey(kind, editId, hl) { return `${kind}|${editId || ''}|${hl}`; }

function computeEvents(disp, highlights) {
  const { plain, prop, kind, editOf, badgesAt } = disp;
  const n = plain.length;
  const hlAt = (i) => {
    if (!highlights.length) return '';
    const q = prop[i];
    const ids = [];
    for (const h of highlights) {
      if (kind[i] === K_DEL ? (q > h.start && q < h.end) : (q >= h.start && q < h.end)) ids.push(h.id);
    }
    return ids.join(' ');
  };
  const events = [];
  let prev = stateKey(K_EQ, null, '');
  for (let i = 0; i < n; i++) {
    const k = kind[i] === K_EQ ? K_EQ : kind[i];
    const e = kind[i] === K_EQ ? null : editOf[i];
    const hl = hlAt(i);
    const key = stateKey(k, e, hl);
    const badges = badgesAt.get(i);
    if (key !== prev || badges) {
      events.push({ pos: i, state: { kind: k, editId: e, hl }, badges: badges || [] });
      prev = key;
    }
  }
  const tail = badgesAt.get(n);
  if (tail || prev !== stateKey(K_EQ, null, '')) events.push({ pos: n, state: { kind: K_EQ, editId: null, hl: '' }, badges: tail || [] });
  // Nudge positions; keep order monotonic so states never cross.
  let last = 0;
  for (const ev of events) {
    ev.pos = Math.max(last, safePos(plain, ev.pos));
    last = ev.pos;
  }
  // Merge events that landed on the same position.
  const groups = [];
  for (const ev of events) {
    const g = groups[groups.length - 1];
    if (g && g.pos === ev.pos) { g.badges.push(...ev.badges); g.state = ev.state; }
    else groups.push({ pos: ev.pos, state: ev.state, badges: ev.badges.slice() });
  }
  return groups;
}

function lineBounds(text, pos) {
  const s = text.lastIndexOf('\n', pos - 1) + 1;
  let e = text.indexOf('\n', pos);
  if (e < 0) e = text.length;
  return [s, e];
}

function backToPrevLineEnd(text, pos) {
  // pos is at a line start (or inside a line): move to just before the newline
  // ending the previous non-blank line.
  let [s] = lineBounds(text, pos);
  let r = s - 1; // the '\n' before this line
  while (r > 0 && text[r - 1] === '\n') r--;
  return Math.max(0, r);
}

function safePos(text, pos) {
  for (let guard = 0; guard < 6; guard++) {
    const start = pos;
    const [ls, le] = lineBounds(text, pos);
    const line = text.slice(ls, le);
    if (WHOLE_LINE_SYNTAX_RE.test(line) && line.trim() !== '') {
      pos = backToPrevLineEnd(text, pos);
      if (pos === start) break;
      continue;
    }
    if (pos > ls) {
      const pm = PREFIX_RE.exec(line);
      if (pm && pos < ls + pm[0].length) pos = ls + pm[0].length;
    } else {
      // At a line start: skip blank lines, then the block prefix.
      let q = pos;
      while (q < text.length) {
        const [a, b] = lineBounds(text, q);
        if (text.slice(a, b).trim() === '' && b < text.length) q = b + 1; else break;
      }
      const [a, b] = lineBounds(text, q);
      const l = text.slice(a, b);
      if (l.trim() === '') { pos = backToPrevLineEnd(text, q); if (pos === start) break; continue; }
      if (WHOLE_LINE_SYNTAX_RE.test(l)) { pos = backToPrevLineEnd(text, a); if (pos === start) break; continue; }
      const m = PREFIX_RE.exec(l);
      pos = a + (m ? m[0].length : 0);
    }
    // Underscore emphasis runs must not touch a sentinel on their outer side.
    if (text[pos] === '_' && (pos === 0 || /[\s\p{P}]/u.test(text[pos - 1]))) {
      while (text[pos] === '_') pos++;
    } else if (pos > 0 && text[pos - 1] === '_' && (pos >= text.length || /[\s\p{P}]/u.test(text[pos]))) {
      while (pos > 0 && text[pos - 1] === '_') pos--;
    }
    // After the closing pipe of a table row, content is dropped: move into the last cell.
    if (/^\s*\|/.test(line) || line.includes(' | ')) {
      const [, le2] = lineBounds(text, pos);
      if (text.slice(pos, le2).trim() === '') {
        let q = pos;
        while (q > ls && /[ \t]/.test(text[q - 1])) q--;
        if (q > ls && text[q - 1] === '|' && text[q - 2] !== '\\') {
          q--;
          while (q > ls && /[ \t]/.test(text[q - 1])) q--;
          pos = q;
        }
      }
    }
    if (pos > 0 && text[pos] === '(' && text[pos - 1] === ']') pos--;
    if (pos > 0 && text[pos] === '[' && text[pos - 1] === '!') pos--;
    if (pos === start) break;
  }
  return pos;
}

// ---------------------------------------------------------------------------
// 3. Markdown rendering with sentinel-aware text rules.

const md0 = new MarkdownIt();
const MD_OPTIONS = { html: false, linkify: false, typographer: false, breaks: false };

export function renderDocument(doc) {
  const disp = buildDisplay(doc);
  const groups = computeEvents(disp, doc.highlights);
  const plain = disp.plain;

  // Splice sentinels in; srcToPlain maps display-source index -> plain index.
  const parts = [];
  const srcToPlainChunks = [];
  let cur = 0;
  let srcLen = 0;
  groups.forEach((g, gi) => {
    if (g.pos > cur) { parts.push(plain.slice(cur, g.pos)); srcToPlainChunks.push([srcLen, cur, g.pos - cur]); srcLen += g.pos - cur; cur = g.pos; }
    const ch = String.fromCodePoint(SENTINEL_BASE + gi);
    parts.push(ch);
    srcLen += ch.length;
  });
  if (cur < plain.length) { parts.push(plain.slice(cur)); srcToPlainChunks.push([srcLen, cur, plain.length - cur]); srcLen += plain.length - cur; }
  const src = parts.join('');
  const srcToPlain = new Int32Array(src.length).fill(-1);
  for (const [s, p0, len] of srcToPlainChunks) for (let k = 0; k < len; k++) srcToPlain[s + k] = p0 + k;
  const srcLineStarts = lineStartsOf(src);

  const editById = new Map(doc.edits.map((e) => [e.id, e]));
  const editStartById = new Map(doc.spans.map((s) => [s.edit.id, s.ps]));
  const linkSentinels = [];
  const st = {
    cursor: 0,
    state: { kind: K_EQ, editId: null, hl: '' },
    pendingBadges: [],
  };

  // Groups appear in source order. Any group skipped over was swallowed by
  // markdown (e.g. content it drops); still show its edit codes.
  let lastApplied = -1;
  const applyGroup = (gi, out) => {
    for (let lost = lastApplied + 1; lost < gi; lost++) emitBadges(groups[lost].badges, out);
    if (gi > lastApplied) lastApplied = gi;
    const g = groups[gi];
    if (!g) return;
    emitBadges(g.badges, out);
    st.state = g.state;
  };
  const emitBadges = (ids, out) => {
    for (const id of ids) {
      if (out) out.push(badgeHtml(id));
      else st.pendingBadges.push(id);
    }
  };
  const badgeHtml = (id) => {
    const e = editById.get(id);
    return e ? `<span class="code" data-e="${e.id}" data-code="${e.code}" data-start="${editStartById.get(e.id)}"></span>` : '';
  };
  const flushBadges = (out) => {
    for (const id of st.pendingBadges) out.push(badgeHtml(id));
    st.pendingBadges = [];
  };

  // Strip sentinels from attribute-like strings, applying their state changes.
  const absorb = (s) => {
    if (!s) return s;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (isSentinelHigh(c) && i + 1 < s.length) {
        const cp = s.codePointAt(i);
        if (cp >= SENTINEL_BASE) { applyGroup(cp - SENTINEL_BASE, null); i++; continue; }
      }
      out += s[i];
    }
    const mi = out.indexOf(LINK_MARK);
    if (mi >= 0) {
      const id = Number(out.slice(mi + LINK_MARK.length));
      for (const gi of linkSentinels[id] || []) applyGroup(gi, null);
      out = out.slice(0, mi);
    }
    return out;
  };

  const align = (content, lo, hi) => {
    // Find content in src at/after cursor within [lo, hi); returns src index per char.
    const from = Math.max(st.cursor, lo);
    const idx = src.indexOf(content, from);
    if (idx >= 0 && idx + content.length <= hi) {
      const map = new Int32Array(content.length);
      for (let i = 0; i < content.length; i++) map[i] = idx + i;
      st.cursor = idx + content.length;
      return map;
    }
    for (let j0 = from; j0 < hi; j0++) {
      const c0 = src[j0];
      if (c0 !== content[0] && c0 !== '\\' && c0 !== '&' && c0 !== ' ' && c0 !== '\t') continue;
      const map = tryAlign(content, j0, hi);
      if (map) { st.cursor = map.end; return map.map; }
    }
    return null;
  };

  const tryAlign = (content, j, hi) => {
    const map = new Int32Array(content.length);
    let i = 0;
    while (i < content.length) {
      if (j >= hi) return null;
      const c = content[i], s = src[j];
      if (s === c) { map[i++] = j++; continue; }
      if (s === '\\' && src[j + 1] === c) { map[i++] = j + 1; j += 2; continue; }
      if (s === '&') {
        const m = /^&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/.exec(src.slice(j, j + 40));
        if (m) {
          const dec = md0.utils.unescapeAll(m[0]);
          if (dec && content.startsWith(dec, i)) {
            for (let k = 0; k < dec.length; k++) map[i++] = j;
            j += m[0].length;
            continue;
          }
        }
      }
      if ((i === 0 || content[i - 1] === '\n') && (s === ' ' || s === '\t' || s === '>')) { j++; continue; }
      return null;
    }
    return { map, end: j };
  };

  const renderText = (content, lo, hi) => {
    const out = [];
    flushBadges(out);
    if (!content) return out.join('');
    const map = align(content, lo, hi);
    let buf = '';
    let bufP = -1;
    let bufZ = false;
    let lastPlain = -2;
    const flush = () => {
      if (!buf) return;
      const s = st.state;
      const cls = [];
      if (s.kind === K_INS) cls.push('ins');
      else if (s.kind === K_DEL) cls.push('del');
      if (s.hl) cls.push('hl');
      let attrs = '';
      if (cls.length) attrs += ` class="${cls.join(' ')}"`;
      if (bufP >= 0) attrs += ` data-p="${bufP}"`;
      if (bufZ) attrs += ' data-z="1"';
      if (s.editId && s.kind !== K_EQ) attrs += ` data-e="${s.editId}"`;
      if (s.hl) attrs += ` data-h="${s.hl}"`;
      out.push(`<span${attrs}>${escapeHtml(buf)}</span>`);
      buf = '';
      bufP = -1;
      bufZ = false;
    };
    for (let i = 0; i < content.length; i++) {
      const c = content.charCodeAt(i);
      if (isSentinelHigh(c) && i + 1 < content.length) {
        const cp = content.codePointAt(i);
        if (cp >= SENTINEL_BASE) {
          flush();
          applyGroup(cp - SENTINEL_BASE, out);
          i++;
          lastPlain = -2;
          continue;
        }
      }
      const srcIdx = map ? map[i] : -1;
      const pi = srcIdx >= 0 ? srcToPlain[srcIdx] : -1;
      const z = pi >= 0 && disp.kind[pi] === K_DEL;
      const contiguous = pi >= 0 && lastPlain >= 0 && pi === lastPlain + 1 && z === bufZ &&
        (z ? disp.prop[pi] === bufP : disp.prop[pi] === disp.prop[lastPlain] + 1);
      if (buf && !contiguous) flush();
      if (!buf) { bufP = pi >= 0 ? disp.prop[pi] : -1; bufZ = z; }
      buf += content[i];
      lastPlain = pi;
    }
    flush();
    return out.join('');
  };

  // Line range of each block, for bounding text alignment.
  const blockRange = (map) => {
    if (!map) return [0, src.length];
    const lo = srcLineStarts[map[0]] ?? 0;
    const hi = map[1] < srcLineStarts.length ? srcLineStarts[map[1]] : src.length;
    return [lo, hi];
  };

  const env = {};
  const local = new MarkdownIt(MD_OPTIONS);
  const md = new MarkdownIt(MD_OPTIONS);
  const baseNormalizeLink = md.normalizeLink.bind(md);
  local.normalizeLink = (url) => {
    const found = [];
    let clean = '';
    for (let i = 0; i < url.length; i++) {
      const cp = url.codePointAt(i);
      if (cp >= SENTINEL_BASE) { found.push(cp - SENTINEL_BASE); i++; continue; }
      clean += url[i];
    }
    const out = baseNormalizeLink(clean);
    if (!found.length) return out;
    linkSentinels.push(found);
    return out + LINK_MARK + (linkSentinels.length - 1);
  };
  local.validateLink = (url) => md.validateLink(url.split(LINK_MARK)[0]);
  const tokens = local.parse(src, env);

  // Give inline children the source range of their block.
  for (const t of tokens) {
    if (t.type === 'inline' && t.children) {
      const r = blockRange(t.map);
      for (const c of t.children) c.meta = { ...(c.meta || {}), range: r };
    }
  }

  const renderer = local.renderer;
  const rules = renderer.rules;
  const rangeOf = (tok) => tok.meta?.range || blockRange(tok.map);
  rules.text = (toks, idx) => renderText(toks[idx].content, ...rangeOf(toks[idx]));
  rules.code_inline = (toks, idx) => `<code>${renderText(toks[idx].content, ...rangeOf(toks[idx]))}</code>`;
  rules.code_block = (toks, idx) => `<pre><code>${renderText(toks[idx].content, ...rangeOf(toks[idx]))}</code></pre>\n`;
  rules.fence = (toks, idx) => {
    const t = toks[idx];
    absorb(t.info);
    return `<pre><code>${renderText(t.content, ...rangeOf(t))}</code></pre>\n`;
  };
  rules.image = (toks, idx) => {
    const t = toks[idx];
    const alt = absorb(local.renderer.renderInlineAsText(t.children || [], local.options, env));
    const srcAttr = absorb(t.attrGet('src') || '');
    return `<span class="img">[image: ${escapeHtml(alt || srcAttr)}]</span>`;
  };
  const baseRenderAttrs = renderer.renderAttrs.bind(renderer);
  renderer.renderAttrs = (token) => {
    if (token.attrs) for (const a of token.attrs) a[1] = absorb(a[1]);
    return baseRenderAttrs(token);
  };
  // Links open in a new tab and never navigate the page away.
  rules.link_open = (toks, idx, options, e, self) => {
    toks[idx].attrSet('target', '_blank');
    toks[idx].attrSet('rel', 'noopener');
    return self.renderToken(toks, idx, options);
  };

  let html = renderer.render(tokens, local.options, env);
  const tail = [];
  flushBadges(tail);
  for (let lost = lastApplied + 1; lost < groups.length; lost++) emitBadges(groups[lost].badges, tail);
  if (tail.length) html += `<p>${tail.join('')}</p>`;
  return html;
}
