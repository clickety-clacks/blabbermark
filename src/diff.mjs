// Granular text diff for blabbermark.
//
// diffTexts(a, b) returns the changed regions between two strings as character
// ranges, at word/phrase granularity. It never collapses a large document into
// one change: it diffs lines first (Myers, linear space), then diffs the tokens
// inside each changed run of lines, then joins hunks that are separated only by
// spaces (or a single short word) on the same line so edits read as phrases.
//
// Cost is O((N + D) * D) per changed block, where D is the number of differing
// tokens; there is no budget that degrades the result to one big change.

const TOKEN_RE = /&#?\w+;|\\[\s\S]|[\p{L}\p{N}_]+(?:['\u2019][\p{L}\p{N}_]+)*|\n|[^\S\n]+|[\s\S]/gu;

export function tokenize(text) {
  const tokens = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(text)) !== null) tokens.push(m[0]);
  return tokens;
}

// Myers O(ND) diff with the linear-space middle-snake refinement.
// a and b are arrays of integers. Returns hunks [a0, a1, b0, b1] (index ranges)
// in ascending order; everything outside the hunks is equal.
export function diffSeq(a, b) {
  const n = a.length;
  const m = b.length;
  const hunks = [];
  const size = 2 * (n + m) + 4;
  const vf = new Int32Array(size);
  const vb = new Int32Array(size);
  const off = n + m + 1;

  function middleSnake(a0, a1, b0, b1) {
    const N = a1 - a0;
    const M = b1 - b0;
    const delta = N - M;
    const odd = (delta & 1) !== 0;
    const dmax = Math.ceil((N + M) / 2);
    vf[off + 1] = 0;
    vb[off + 1] = 0;
    for (let d = 0; d <= dmax; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && vf[off + k - 1] < vf[off + k + 1]))
          ? vf[off + k + 1]
          : vf[off + k - 1] + 1;
        let y = x - k;
        const xs = x, ys = y;
        while (x < N && y < M && a[a0 + x] === b[b0 + y]) { x++; y++; }
        vf[off + k] = x;
        if (odd && k >= delta - (d - 1) && k <= delta + (d - 1)) {
          if (vf[off + k] + vb[off + (delta - k)] >= N) {
            return [a0 + xs, b0 + ys, a0 + x, b0 + y];
          }
        }
      }
      for (let c = -d; c <= d; c += 2) {
        let x = (c === -d || (c !== d && vb[off + c - 1] < vb[off + c + 1]))
          ? vb[off + c + 1]
          : vb[off + c - 1] + 1;
        let y = x - c;
        const xs = x, ys = y;
        while (x < N && y < M && a[a1 - 1 - x] === b[b1 - 1 - y]) { x++; y++; }
        vb[off + c] = x;
        if (!odd && c >= delta - d && c <= delta + d) {
          if (vb[off + c] + vf[off + (delta - c)] >= N) {
            return [a0 + N - x, b0 + M - y, a0 + N - xs, b0 + M - ys];
          }
        }
      }
    }
    return null;
  }

  // Explicit stack instead of recursion so deep splits cannot overflow.
  const stack = [[0, n, 0, m]];
  const out = [];
  while (stack.length) {
    let [a0, a1, b0, b1] = stack.pop();
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) { a0++; b0++; }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) { a1--; b1--; }
    if (a0 === a1 || b0 === b1) {
      if (a0 < a1 || b0 < b1) out.push([a0, a1, b0, b1]);
      continue;
    }
    const snake = middleSnake(a0, a1, b0, b1);
    if (!snake) { out.push([a0, a1, b0, b1]); continue; }
    const [x, y, u, v] = snake;
    if (x === a0 && y === b0 && u === a1 && v === b1) { out.push([a0, a1, b0, b1]); continue; }
    stack.push([u, a1, v, b1]);
    stack.push([a0, x, b0, y]);
  }
  out.sort((p, q) => p[0] - q[0] || p[2] - q[2]);
  // Coalesce touching hunks.
  for (const h of out) {
    const last = hunks[hunks.length - 1];
    if (last && last[1] === h[0] && last[3] === h[2]) { last[1] = h[1]; last[3] = h[3]; }
    else hunks.push(h.slice());
  }
  return hunks;
}

function symbolize(listA, listB) {
  const ids = new Map();
  const conv = (list) => {
    const out = new Int32Array(list.length);
    for (let i = 0; i < list.length; i++) {
      let id = ids.get(list[i]);
      if (id === undefined) { id = ids.size; ids.set(list[i], id); }
      out[i] = id;
    }
    return out;
  };
  return [conv(listA), conv(listB)];
}

function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) { lines.push(text.slice(start, i + 1)); start = i + 1; }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function offsets(parts) {
  const off = new Array(parts.length + 1);
  off[0] = 0;
  for (let i = 0; i < parts.length; i++) off[i + 1] = off[i] + parts[i].length;
  return off;
}

// Should two hunks separated by `gap` (equal text) be shown as one phrase edit?
function joinable(gap) {
  if (gap.length === 0) return true;
  if (gap.includes('\n')) return false;
  if (/^[^\S\n]+$/.test(gap)) return true;
  // A single short word between spaces, e.g. "the", "of", "a".
  return /^[^\S\n]+[\p{L}\p{N}]{1,3}[^\S\n]+$/u.test(gap);
}

// Token-level diff of a.slice(aStart, aEnd) against b.slice(bStart, bEnd).
// Returns character hunks in absolute coordinates.
function diffTokenRange(a, aStart, aEnd, b, bStart, bEnd, opts) {
  const ta = tokenize(a.slice(aStart, aEnd));
  const tb = tokenize(b.slice(bStart, bEnd));
  const [sa, sb] = symbolize(ta, tb);
  const oa = offsets(ta);
  const ob = offsets(tb);
  const raw = diffSeq(sa, sb);
  const hunks = raw.map(([i0, i1, j0, j1]) => [aStart + oa[i0], aStart + oa[i1], bStart + ob[j0], bStart + ob[j1]]);
  return opts.join === false ? hunks : joinHunks(hunks, a);
}

export function joinHunks(hunks, a) {
  const out = [];
  for (const h of hunks) {
    const last = out[out.length - 1];
    if (last && joinable(a.slice(last[1], h[0]))) {
      last[1] = h[1];
      last[3] = h[3];
    } else out.push(h.slice());
  }
  return out;
}

// Diff two texts. Returns [{a0, a1, b0, b1}] char ranges, ascending.
export function diffTexts(a, b, opts = {}) {
  if (a === b) return [];
  const la = splitLines(a);
  const lb = splitLines(b);
  const [sa, sb] = symbolize(la, lb);
  const oa = offsets(la);
  const ob = offsets(lb);
  const lineHunks = diffSeq(sa, sb);
  const result = [];
  for (const [i0, i1, j0, j1] of lineHunks) {
    const a0 = oa[i0], a1 = oa[i1], b0 = ob[j0], b1 = ob[j1];
    if (a0 === a1 || b0 === b1) {
      // Whole lines inserted or deleted.
      result.push([a0, a1, b0, b1]);
    } else {
      for (const h of diffTokenRange(a, a0, a1, b, b0, b1, opts)) result.push(h);
    }
  }
  return result.map(([a0, a1, b0, b1]) => ({ a0, a1, b0, b1 }));
}

// Diff two short strings at token level only (used inside one edit for display).
export function diffInline(a, b) {
  if (a === b) return [];
  return diffTokenRange(a, 0, a.length, b, 0, b.length, {}).map(([a0, a1, b0, b1]) => ({ a0, a1, b0, b1 }));
}

// Strip whole tokens common to the start and end of two strings.
// Returns [prefixLen, suffixLen] in characters, measured on token boundaries.
export function commonTokenAffixes(a, b) {
  if (a === b) return [a.length, 0];
  const ta = tokenize(a);
  const tb = tokenize(b);
  let i = 0;
  let pre = 0;
  while (i < ta.length && i < tb.length && ta[i] === tb[i]) { pre += ta[i].length; i++; }
  let j = 0;
  let suf = 0;
  while (j < ta.length - i && j < tb.length - i && ta[ta.length - 1 - j] === tb[tb.length - 1 - j]) {
    suf += ta[ta.length - 1 - j].length;
    j++;
  }
  return [pre, suf];
}
