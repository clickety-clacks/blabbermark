// blabbermark browser client for the document page.
//
// Every text run in the rendered document is a <span data-p="N"> whose first
// character is at offset N of the proposed text (data-z marks deleted text,
// which has no width in the proposed text). Those offsets drive scroll
// anchoring and viewport/selection reports.

const ROOT = './';

const docEl = document.getElementById('doc');
const statusEl = document.getElementById('status');
const statusLabel = statusEl.querySelector('.label');

let version = null;
let loadedVersion = null;
let cid = null;
let pieces = []; // [{el, p, len, z, e}] in document order
let flat = []; // pieces with z = false (have width in the proposed text)
let es = null;
let lastMessageAt = 0;
let programmaticUntil = 0;
let pendingCount = 0;
let acceptSequence = 0;
const acceptRequests = new Map();

// ---------------------------------------------------------------- utilities

function mapOffset(x, steps, isEnd = false) {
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

function indexPieces() {
  pieces = [];
  flat = [];
  for (const el of docEl.querySelectorAll('span[data-p]')) {
    const piece = { el, p: Number(el.dataset.p), len: el.textContent.length, z: el.dataset.z === '1', e: el.dataset.e || null };
    pieces.push(piece);
    if (!piece.z) flat.push(piece);
  }
}

function charRect(piece, k) {
  const node = piece.el.firstChild;
  if (!node || node.nodeType !== 3) return piece.el.getBoundingClientRect();
  const n = node.length;
  if (n === 0) return piece.el.getBoundingClientRect();
  k = Math.max(0, Math.min(n - 1, k));
  const r = document.createRange();
  r.setStart(node, k);
  r.setEnd(node, k + 1);
  const rects = r.getClientRects();
  if (rects.length) return rects[rects.length > 1 ? 0 : 0];
  return r.getBoundingClientRect();
}

const viewTop = () => 0;
const viewBottom = () => window.innerHeight;

// First piece whose bottom edge is below y (pieces are in reading order).
function firstPieceBelow(y) {
  let lo = 0, hi = pieces.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = pieces[mid].el.getBoundingClientRect();
    if (r.bottom > y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

// Last piece whose top edge is above y.
function lastPieceAbove(y) {
  let lo = 0, hi = pieces.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = pieces[mid].el.getBoundingClientRect();
    if (r.top < y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

// First character in a piece whose line is at/below y.
function firstCharBelow(piece, y) {
  let lo = 0, hi = piece.len - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (charRect(piece, mid).bottom > y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

function lastCharAbove(piece, y) {
  let lo = 0, hi = piece.len - 1, ans = piece.len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (charRect(piece, mid).top < y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

// --------------------------------------------------------- scroll anchoring

// The anchor is the first character visible at the top of the viewport and
// its distance from the top edge. After any re-render we put that same
// character back at the same distance.
function captureAnchor() {
  if (!pieces.length) return null;
  const i = firstPieceBelow(viewTop() + 1);
  if (i < 0) return null;
  const piece = pieces[i];
  const k = firstCharBelow(piece, viewTop() + 1);
  const rect = charRect(piece, k);
  return {
    p: piece.z ? piece.p : piece.p + k,
    z: piece.z,
    e: piece.e,
    zk: piece.z ? k : 0,
    y: rect.top - viewTop(),
    frac: (rect.top - viewTop()) / window.innerHeight,
    ctx: piece.el.textContent.slice(k, k + 40),
  };
}

// Locate (piece, k) for a proposed offset in the current DOM.
function locate(p, opts = {}) {
  if (opts.z && opts.e) {
    const cands = pieces.filter((x) => x.z && x.e === opts.e);
    if (cands.length) {
      const best = cands.find((x) => x.p === p) || cands[0];
      return { piece: best, k: Math.min(opts.zk || 0, best.len - 1) };
    }
  }
  if (!flat.length) return pieces.length ? { piece: pieces[0], k: 0 } : null;
  let lo = 0, hi = flat.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (flat[mid].p <= p) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const f = flat[ans];
  if (p < f.p) return { piece: f, k: 0 };
  if (p < f.p + f.len) return { piece: f, k: p - f.p };
  // p falls in markup between runs (e.g. "**" or a newline): use the next run.
  const next = flat[ans + 1];
  return next ? { piece: next, k: 0 } : { piece: f, k: Math.max(0, f.len - 1) };
}

function scrollByExact(dy) {
  if (Math.abs(dy) < 0.5) return;
  programmaticUntil = performance.now() + 400;
  const se = document.scrollingElement || document.documentElement;
  se.scrollTop += dy;
}

function restoreAnchor(anchor, steps) {
  if (!anchor) return;
  let p = anchor.p;
  let loc;
  if (steps) {
    p = mapOffset(p, steps);
    loc = locate(p, anchor);
  } else {
    // No change history (e.g. server restarted): find the same words nearby.
    loc = null;
    if (anchor.ctx && anchor.ctx.length >= 8) {
      let best = null;
      for (const piece of flat) {
        const k = piece.el.textContent.indexOf(anchor.ctx);
        if (k >= 0) {
          const d = Math.abs(piece.p + k - p);
          if (!best || d < best.d) best = { piece, k, d };
        }
      }
      if (best) loc = best;
    }
    if (!loc) loc = locate(p, anchor);
  }
  if (!loc) return;
  const rect = charRect(loc.piece, loc.k);
  scrollByExact(rect.top - viewTop() - anchor.y);
}

// ------------------------------------------------------------- selection

function pointToOffset(node, offset, isEnd) {
  // Text node inside a run.
  let el = node.nodeType === 3 ? node.parentElement : node;
  const run = el && el.closest ? el.closest('span[data-p]') : null;
  if (run && docEl.contains(run)) {
    const p = Number(run.dataset.p);
    const len = run.textContent.length;
    const k = node.nodeType === 3 ? offset : (offset > 0 ? len : 0);
    if (run.dataset.z === '1') return { p, z: true, e: run.dataset.e, k };
    // At the very end of a run: the point is before whatever follows (it may be deleted text).
    return { p: p + k, z: false, afterRun: k === len && len > 0 };
  }
  // Element boundary: find the nearest run after (start) or before (end).
  const r = document.createRange();
  try { r.setStart(node, offset); } catch { return null; }
  r.collapse(true);
  const at = (x, k) => (x.z ? { p: x.p, z: true, e: x.e, k } : { p: x.p + k, z: false });
  const after = pieces.find((x) => r.comparePoint(x.el, 0) >= 0);
  if (!isEnd) return after ? at(after, 0) : null;
  let before = null;
  for (const x of pieces) { if (r.comparePoint(x.el, 0) < 0) before = x; else break; }
  return before ? at(before, before.len) : (after ? at(after, 0) : null);
}

function currentSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!docEl.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString();
  if (!text.trim()) return null;
  const a = pointToOffset(range.startContainer, range.startOffset, false);
  const b = pointToOffset(range.endContainer, range.endOffset, true);
  if (!a || !b) return null;
  const editIds = new Set();
  let includesDeleted = false;
  for (const piece of pieces) {
    if (!piece.e && !piece.z) continue;
    if (range.intersectsNode(piece.el)) {
      if (piece.e) editIds.add(piece.e);
      if (piece.z) includesDeleted = true;
    }
  }
  return { text, start: a.p, end: Math.max(a.p, b.p), editIds: [...editIds], includesDeleted, ends: [a, b] };
}

// DOM point for a saved selection endpoint.
function endpointToDom(pt, steps, isEnd) {
  const p = steps ? mapOffset(pt.p, steps, isEnd) : pt.p;
  if (pt.z) {
    const del = pieces.find((x) => x.z && x.e === pt.e && x.p === p) || pieces.find((x) => x.z && x.e === pt.e);
    if (del && del.el.firstChild) return [del.el.firstChild, Math.min(pt.k, del.len)];
  }
  if (!isEnd && pt.afterRun) {
    const del = pieces.find((x) => x.z && x.p === p);
    if (del && del.el.firstChild) return [del.el.firstChild, 0];
  }
  if (isEnd && p > 0) {
    const loc = locate(p - 1);
    if (loc && loc.piece.el.firstChild) return [loc.piece.el.firstChild, Math.min(loc.k + 1, loc.piece.len)];
  }
  const loc = locate(p);
  if (!loc || !loc.piece.el.firstChild) return null;
  return [loc.piece.el.firstChild, Math.min(loc.k, loc.piece.len)];
}

function restoreSelection(saved, steps) {
  if (!saved || !saved.ends) return;
  const a = endpointToDom(saved.ends[0], steps, false);
  const b = endpointToDom(saved.ends[1], steps, true);
  if (!a || !b) return;
  try { window.getSelection().setBaseAndExtent(a[0], a[1], b[0], b[1]); } catch {}
}

// ------------------------------------------------------------- rendering

// Use a surviving proposed-text character, never a deleted glyph or code badge.
// Deletions use the next character at their boundary (or the last preceding one).
function captureEditAnchor(id) {
  const badge = [...docEl.querySelectorAll('.code[data-start]')].find((el) => el.dataset.e === id);
  if (!badge || !flat.length) return null;
  const loc = locate(Number(badge.dataset.start));
  if (!loc || loc.piece.z || !loc.piece.len) return null;
  const rect = charRect(loc.piece, loc.k);
  if (rect.bottom <= viewTop() || rect.top >= viewBottom()) return null;
  return { p: loc.piece.p + loc.k, y: rect.top - viewTop() };
}

function render(msg) {
  const request = acceptRequests.get(msg.acceptance?.requestId);
  const ownAccept = request && request.editId === msg.acceptance.editId &&
    request.expectedVersion === version && msg.fromVersion === version && msg.version === version + 1;
  const anchor = (ownAccept && captureEditAnchor(request.editId)) || captureAnchor();
  // Consume once, including when another update wins the race. HTTP response
  // ordering does not matter: only the server's successful SSE carries this ID.
  for (const [id, req] of acceptRequests) {
    if (msg.version > req.expectedVersion) acceptRequests.delete(id);
  }
  const sel = currentSelection();
  const freshDoc = loadedVersion !== null && msg.loadedVersion !== loadedVersion;
  const steps = msg.fromVersion === version ? msg.steps : null;

  resizeAnchor = null;
  docEl.innerHTML = msg.empty ? '<p class="empty">No document loaded yet.</p>' : msg.html;
  indexPieces();
  version = msg.version;
  loadedVersion = msg.loadedVersion;
  pendingCount = msg.pending;
  document.title = msg.name ? `${msg.name} · blabbermark` : 'blabbermark';
  updateStatus();

  if (freshDoc) {
    programmaticUntil = performance.now() + 400;
    window.scrollTo(0, 0);
  } else if (anchor) {
    restoreAnchor(anchor, steps);
  }
  if (sel) restoreSelection(sel, steps);
  report(false);
}

// -------------------------------------------------------------- reporting

let reportTimer = null;
let reportActive = false;

function viewportReport() {
  if (!pieces.length) return { topP: 0, bottomP: 0, anchor: null };
  const anchor = captureAnchor();
  const j = lastPieceAbove(viewBottom() - 1);
  let bottomP = anchor ? anchor.p : 0;
  if (j >= 0) {
    const piece = pieces[j];
    bottomP = piece.z ? piece.p : piece.p + lastCharAbove(piece, viewBottom() - 1) + 1;
  }
  return { topP: anchor ? anchor.p : 0, bottomP: Math.max(bottomP, anchor ? anchor.p : 0), anchor };
}

function report(active) {
  if (!cid) return;
  reportActive = reportActive || active;
  if (reportTimer) return;
  reportTimer = setTimeout(sendReport, 120);
}

function sendReport() {
  reportTimer = null;
  if (!cid || version === null) return;
  const vp = viewportReport();
  const body = {
    cid,
    version,
    topP: vp.topP,
    bottomP: vp.bottomP,
    anchor: vp.anchor ? { p: vp.anchor.p, z: vp.anchor.z, e: vp.anchor.e, zk: vp.anchor.zk, frac: vp.anchor.frac } : null,
    visible: document.visibilityState === 'visible',
    selection: (() => { const x = currentSelection(); if (x) delete x.ends; return x; })(),
    active: reportActive,
  };
  reportActive = false;
  fetch(ROOT + 'client/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {});
}

window.addEventListener('scroll', () => {
  report(performance.now() > programmaticUntil);
}, { passive: true });

let resizeAnchor = null;
window.addEventListener('scroll', () => { resizeAnchor = null; }, { passive: true });
window.addEventListener('resize', () => {
  // Keep the same text at the top when the pane or orientation changes.
  if (resizeAnchor) restoreAnchor(resizeAnchor, []);
  report(false);
});
setInterval(() => { if (!resizeAnchor && pieces.length) resizeAnchor = captureAnchor(); }, 1000);

document.addEventListener('selectionchange', () => report(true));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (!es || es.readyState === 2 || Date.now() - lastMessageAt > 20000) connect();
  }
  report(document.visibilityState === 'visible');
});
setInterval(() => { if (document.visibilityState === 'visible') report(false); }, 5000);

// ------------------------------------------------------------ agent scroll

function scrollToTarget(msg) {
  let target = null;
  if (msg.editId) target = docEl.querySelector(`.code[data-e="${msg.editId}"]`);
  let rectTop;
  if (target) rectTop = target.getBoundingClientRect().top;
  else {
    const loc = locate(msg.p);
    if (!loc) return;
    rectTop = charRect(loc.piece, loc.k).top;
    target = loc.piece.el;
  }
  const se = document.scrollingElement || document.documentElement;
  const top = se.scrollTop + rectTop - window.innerHeight * 0.3;
  programmaticUntil = performance.now() + 1500;
  window.scrollTo({ top, behavior: 'smooth' });
  const flashEls = msg.editId ? docEl.querySelectorAll(`[data-e="${msg.editId}"]`) : [target];
  for (const el of flashEls) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  setTimeout(() => report(false), 900);
}

// ------------------------------------------------------- page confirmation

const acceptDialog = document.getElementById('accept-dialog');
const acceptButton = document.getElementById('accept-confirm');
const cancelButton = document.getElementById('accept-cancel');
const feedback = document.getElementById('feedback');
const feedbackMessage = document.getElementById('feedback-message');
document.getElementById('feedback-dismiss').addEventListener('click', () => { feedback.hidden = true; });

function showFeedback(message) {
  feedback.hidden = false;
  feedbackMessage.textContent = message;
}

function confirmEdit(id) {
  if (acceptDialog.open) return Promise.resolve(false);
  const previousFocus = document.activeElement;
  const badge = [...docEl.querySelectorAll('.code')].find((el) => el.dataset.e === id);
  document.getElementById('accept-description').textContent = badge ? `Accept edit ${badge.dataset.code}?` : 'Accept this edit?';
  feedback.hidden = true;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      acceptButton.removeEventListener('click', onAccept);
      cancelButton.removeEventListener('click', onCancel);
      acceptDialog.removeEventListener('cancel', onDismiss);
      acceptDialog.removeEventListener('close', onCancel);
      acceptDialog.removeEventListener('click', onBackdrop);
      const x = window.scrollX, y = window.scrollY;
      if (acceptDialog.open) acceptDialog.close();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      window.scrollTo(x, y);
      resolve(accepted);
    };
    const onAccept = () => finish(true);
    const onCancel = () => finish(false);
    const onDismiss = (ev) => { ev.preventDefault(); finish(false); };
    const onBackdrop = (ev) => {
      if (ev.target !== acceptDialog) return;
      const r = acceptDialog.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) finish(false);
    };
    acceptButton.addEventListener('click', onAccept);
    cancelButton.addEventListener('click', onCancel);
    acceptDialog.addEventListener('cancel', onDismiss);
    acceptDialog.addEventListener('close', onCancel);
    acceptDialog.addEventListener('click', onBackdrop);
    const x = window.scrollX, y = window.scrollY;
    acceptDialog.showModal();
    cancelButton.focus({ preventScroll: true });
    window.scrollTo(x, y);
  });
}

// ------------------------------------------------------- click to accept

let down = null;
let pending = null;
docEl.addEventListener('pointerdown', (ev) => { down = { x: ev.clientX, y: ev.clientY }; });
docEl.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-e]');
  if (!el) return;
  if (ev.target.closest('a')) ev.preventDefault();
  if (down && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 6) return; // a drag
  if (ev.detail > 1) { clearTimeout(pending); pending = null; return; } // double-click selects
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.toString().trim()) return;
  const id = el.dataset.e;
  const expectedVersion = version;
  clearTimeout(pending);
  pending = setTimeout(async () => {
    pending = null;
    const s = window.getSelection();
    if (s && !s.isCollapsed && s.toString().trim()) return;
    if (!await confirmEdit(id)) return;
    const requestId = String(++acceptSequence);
    acceptRequests.set(requestId, { editId: id, expectedVersion });
    try {
      const response = await fetch(ROOT + 'client/accept', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cid, editId: id, acceptProtocol: 2, expectedVersion, requestId }),
      });
      const result = await response.json();
      if (!result.ok) {
        acceptRequests.delete(requestId);
        showFeedback(result.error || 'The edit is no longer pending.');
      }
    } catch {
      acceptRequests.delete(requestId);
      showFeedback('Could not confirm acceptance. Check the document before trying again.');
    }
  }, 280);
});
docEl.addEventListener('dblclick', () => { clearTimeout(pending); pending = null; });

let hovered = null;
docEl.addEventListener('mouseover', (ev) => {
  const el = ev.target.closest('[data-e]');
  const id = el ? el.dataset.e : null;
  if (id === hovered) return;
  if (hovered) for (const x of docEl.querySelectorAll(`[data-e="${hovered}"]`)) x.classList.remove('edit-hover');
  hovered = id;
  if (id) for (const x of docEl.querySelectorAll(`[data-e="${id}"]`)) x.classList.add('edit-hover');
});

// ------------------------------------------------------------ connection

function updateStatus() {
  const live = es && es.readyState === 1 && Date.now() - lastMessageAt < 40000;
  statusEl.className = live ? 'live' : 'down';
  const edits = pendingCount === 1 ? '1 edit' : `${pendingCount} edits`;
  statusLabel.textContent = live ? edits : 'reconnecting…';
}

function connect() {
  if (es) es.close();
  const q = new URLSearchParams();
  if (version !== null) q.set('v', String(version));
  es = new EventSource(ROOT + 'events?' + q);
  const seen = () => { lastMessageAt = Date.now(); updateStatus(); };
  es.addEventListener('hello', (ev) => { seen(); cid = JSON.parse(ev.data).cid; });
  es.addEventListener('doc', (ev) => { seen(); render(JSON.parse(ev.data)); });
  es.addEventListener('ping', seen);
  es.addEventListener('open', seen);
  es.addEventListener('scroll', (ev) => { seen(); scrollToTarget(JSON.parse(ev.data)); });
  es.onerror = () => updateStatus();
}

setInterval(() => {
  updateStatus();
  if (document.visibilityState === 'visible' && Date.now() - lastMessageAt > 40000) connect();
}, 5000);

connect();
