// blabbermark server: serves the document page (/), live updates over
// Server-Sent Events, and the agent JSON API (/api/*).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Doc, DocError, mapOffset } from './doc.mjs';
import { renderDocument } from './render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, '..', 'public');

const LINE_NUMBERING = 'Line numbers and offsets count the PROPOSED text: the accepted text with every pending edit applied. ' +
  'It is exactly what `blabbermark text` prints. Lines are 1-based; offsets are 0-based character positions.';
const FRESH_MS = 20000;

function parseArgs(argv) {
  const out = {
    port: Number(process.env.BLABBERMARK_PORT || 4395),
    host: process.env.BLABBERMARK_HOST || '127.0.0.1',
    dataDir: process.env.BLABBERMARK_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'blabbermark'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('usage: blabbermark-server [--port 4395] [--host 127.0.0.1] [--data-dir ~/.local/share/blabbermark]');
      process.exit(0);
    }
  }
  return out;
}

export function startServer(opts) {
  const dataDir = path.resolve(opts.dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dataDir, 0o700); } catch {}
  const statePath = path.join(dataDir, 'state.json');

  let doc;
  if (fs.existsSync(statePath)) {
    doc = new Doc(JSON.parse(fs.readFileSync(statePath, 'utf8')));
  } else {
    doc = new Doc();
    doc.load('', { name: 'empty' });
  }

  const save = () => {
    const tmp = statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(doc.toJSON()), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  };
  save();

  // ---- rendering cache ---------------------------------------------------
  let rendered = null;
  const current = () => {
    if (!rendered || rendered.version !== doc.version) {
      rendered = { version: doc.version, html: renderDocument(doc) };
    }
    return rendered;
  };

  // ---- connected views ---------------------------------------------------
  const clients = new Map(); // cid -> client
  let lastView = null; // most recent page report, kept after disconnect

  const send = (c, type, data) => {
    try {
      c.res.write(`event: ${type}\n${type === 'doc' ? `id: ${data.version}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  const docPayload = (fromVersion) => {
    const r = current();
    const steps = fromVersion == null ? null : doc.stepsSince(fromVersion);
    return {
      version: doc.version,
      html: r.html,
      steps,
      fromVersion: fromVersion ?? null,
      loadedVersion: doc.loadedVersion,
      name: doc.name,
      pending: doc.edits.length,
      highlights: doc.highlights.length,
      empty: doc.proposed.length === 0,
    };
  };

  const broadcastDoc = (acceptance = null) => {
    for (const c of clients.values()) {
      send(c, 'doc', { ...docPayload(c.version),
        ...(acceptance?.cid === c.cid ? { acceptance: { requestId: acceptance.requestId, editId: acceptance.editId } } : {}),
      });
      c.version = doc.version;
    }
  };

  const changed = (acceptance = null) => { save(); broadcastDoc(acceptance); };

  const activeView = () => {
    const list = [...clients.values()].filter((c) => c.report);
    list.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0) || (b.report.at - a.report.at));
    return list[0] || null;
  };

  setInterval(() => {
    for (const c of clients.values()) { try { c.res.write(`event: ping\ndata: ${Date.now()}\n\n`); } catch {} }
  }, 15000).unref();

  // ---- "this" --------------------------------------------------------------
  const mapFromVersion = (version, x, isEnd) => {
    if (version === doc.version) return x;
    const steps = doc.stepsSince(version);
    if (!steps) return null;
    return Math.min(doc.proposed.length, mapOffset(x, steps, isEnd));
  };

  const thisContext = () => {
    const now = Date.now();
    const live = activeView();
    const source = live ? { report: live.report, connected: true, client: live } : lastView ? { report: lastView.report, connected: false, client: lastView } : null;
    const out = {
      ok: true,
      lineNumbering: LINE_NUMBERING,
      version: doc.version,
      document: { name: doc.name, totalLines: doc.lineCount, pendingEdits: doc.edits.length, highlights: doc.highlights.length },
    };
    const connectedViews = clients.size;
    if (!source) {
      out.view = { connected: false, fresh: false, note: 'No page has reported since the server started. Nobody has the page open (or it has not loaded yet). There is no viewport or selection to report.' };
      out.viewport = null;
      out.selection = null;
      out.editsInView = [];
      out.summary = 'No page is open, so there is no "this" to report. Ask the person to open the page.';
      return out;
    }
    const r = source.report;
    const age = now - r.at;
    const fresh = source.connected && r.visible !== false && age < FRESH_MS;
    let note;
    if (!source.connected) note = `The page is disconnected (last report ${Math.round(age / 1000)}s ago). The viewport and selection below are the last known values, NOT current.`;
    else if (r.visible === false) note = `The page is open but hidden (tab in background or screen off) since ${Math.round(age / 1000)}s ago. Values below are as of then.`;
    else if (!fresh) note = `The page has not reported for ${Math.round(age / 1000)}s; values below may be old.`;
    else note = 'Live: the page is open and reporting.';
    out.view = {
      connected: source.connected,
      visible: r.visible !== false,
      fresh,
      reportAgeSec: Math.round(age / 100) / 10,
      lastUserActivityAgoSec: source.client.lastActivity ? Math.round((now - source.client.lastActivity) / 1000) : null,
      device: source.client.device,
      connectedViews,
      note,
    };
    let topP = mapFromVersion(r.version, r.topP, false);
    let bottomP = mapFromVersion(r.version, r.bottomP, true);
    if (topP === null || bottomP === null) {
      out.viewport = null;
      out.selection = null;
      out.editsInView = [];
      out.view.fresh = false;
      out.view.note += ' The document was reloaded since that report, so its positions no longer apply.';
      out.summary = 'The last viewport report is from before the document was reloaded; nothing current to report.';
      return out;
    }
    bottomP = Math.max(topP, bottomP);
    const firstLine = doc.lineOf(topP);
    const lastLine = doc.lineOf(Math.max(topP, bottomP - 1));
    const heading = doc.headingAt(firstLine);
    out.viewport = {
      firstLine,
      lastLine,
      start: topP,
      end: bottomP,
      section: heading ? `${'#'.repeat(heading.level)} ${heading.text} (line ${heading.line})` : null,
      lines: doc.lines(firstLine, lastLine),
    };
    const inRange = (s, e) => e >= topP && s <= bottomP;
    out.editsInView = doc.listEdits().filter((e) => inRange(e.start, e.end)).map(compactEdit);
    out.highlightsInView = doc.listHighlights().filter((h) => inRange(h.start, h.end)).map((h) => ({ id: h.id, line: h.line, endLine: h.endLine, text: clip(h.text, 300), ...(h.note ? { note: h.note } : {}) }));

    const sel = r.selection;
    if (sel && sel.text) {
      const s = mapFromVersion(r.version, sel.start, false);
      const e = Math.max(s, mapFromVersion(r.version, sel.end, true));
      const editCodes = new Set();
      for (const ed of doc.listEdits()) {
        const overlaps = ed.start === ed.end ? (ed.start >= s && ed.start <= e) : (ed.start < e && ed.end > s);
        if (overlaps) editCodes.add(ed.code);
      }
      for (const id of sel.editIds || []) { const ed = doc.edits.find((x) => x.id === id); if (ed) editCodes.add(ed.code); }
      out.selection = {
        text: sel.text,
        start: s,
        end: e,
        startLine: doc.lineOf(s),
        endLine: doc.lineOf(Math.max(s, e - 1)),
        markdown: doc.proposed.slice(s, e),
        includesDeletedText: !!sel.includesDeleted,
        editCodes: [...editCodes],
        selectedAgoSec: sel.at ? Math.round((now - sel.at) / 1000) : null,
      };
    } else {
      out.selection = null;
      const prev = source.client.previousSelection;
      if (prev && prev.text) {
        out.previousSelection = { text: clip(prev.text, 500), clearedAgoSec: Math.round((now - prev.clearedAt) / 1000), note: 'The person had this selected but has since cleared the selection.' };
      }
    }
    const parts = [];
    parts.push(`${fresh ? 'The person is looking at' : 'Last known view:'} lines ${firstLine}-${lastLine}${heading ? ` (section "${heading.text}")` : ''}.`);
    if (out.selection) parts.push(`They have selected ${JSON.stringify(clip(out.selection.text, 80))} on line${out.selection.startLine === out.selection.endLine ? ` ${out.selection.startLine}` : `s ${out.selection.startLine}-${out.selection.endLine}`}.`);
    else parts.push('Nothing is selected.');
    parts.push(out.editsInView.length ? `Edits in view: ${out.editsInView.map((e) => e.code).join(', ')}.` : 'No pending edits in view.');
    if (out.highlightsInView.length) parts.push(`Highlights in view: ${out.highlightsInView.map((h) => h.id).join(', ')}.`);
    if (!fresh) parts.push(note);
    out.summary = parts.join(' ');
    return out;
  };

  // ---- HTTP ----------------------------------------------------------------
  const json = (res, status, body) => {
    const data = JSON.stringify(body, null, 1);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(data);
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new DocError('request body is not valid JSON')); }
    });
    req.on('error', reject);
  });

  const STATIC = {
    'index.html': 'text/html; charset=utf-8',
    'app.js': 'text/javascript; charset=utf-8',
    'app.css': 'text/css; charset=utf-8',
  };

  const serveStatic = (res, name) => {
    const file = path.join(PUBLIC, name);
    res.writeHead(200, { 'content-type': STATIC[name], 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  };

  const resolveScrollTarget = (body) => {
    if (body.code) {
      const e = doc.findEdit(body.code);
      if (!e) throw new DocError(`no pending edit with code ${body.code}`, { pendingCodes: doc.edits.map((x) => x.code) });
      const info = doc.editInfo(e);
      return { p: info.start, editId: e.id, line: info.line, what: `edit ${e.code}` };
    }
    if (body.line !== undefined) {
      const n = Number(body.line);
      return { p: doc.lineStart(n), line: n, what: `line ${n}` };
    }
    if (body.find !== undefined || body.text !== undefined) {
      const [s] = doc.find(body.find ?? body.text, { occurrence: body.occurrence, nearLine: body.nearLine });
      return { p: s, line: doc.lineOf(s), what: `text on line ${doc.lineOf(s)}` };
    }
    if (body.highlight) {
      const h = doc.highlights.find((x) => x.id.toUpperCase() === String(body.highlight).toUpperCase());
      if (!h) throw new DocError(`no highlight ${body.highlight}`);
      return { p: h.start, line: doc.lineOf(h.start), what: `highlight ${h.id}` };
    }
    throw new DocError('scroll needs one of: code, line, find (text), highlight');
  };

  const handleApi = async (req, res, url) => {
    const route = url.pathname.replace(/^\/api\/?/, '');
    const method = req.method;
    if (method === 'GET' && route === 'this') return json(res, 200, thisContext());
    if (method === 'GET' && (route === 'status' || route === '')) {
      return json(res, 200, {
        ok: true, version: doc.version, name: doc.name, source: doc.source, loadedAt: new Date(doc.loadedAt).toISOString(),
        totalLines: doc.lineCount, characters: doc.proposed.length, pendingEdits: doc.edits.length, highlights: doc.highlights.length,
        views: clients.size,
      });
    }
    if (method === 'GET' && route === 'text') {
      const which = url.searchParams.get('which') || 'proposed';
      if (which === 'accepted') {
        return json(res, 200, { ok: true, version: doc.version, note: 'Accepted text only (pending edits NOT applied). Its line numbers do NOT match the rest of the API; use the proposed text for line numbers.', text: doc.base });
      }
      let from = 1, to = doc.lineCount;
      if (url.searchParams.get('lines')) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(url.searchParams.get('lines'));
        if (!m) throw new DocError('lines must look like 10 or 10-40');
        from = Number(m[1]); to = Number(m[2] || m[1]);
      }
      const body = { ok: true, version: doc.version, lineNumbering: LINE_NUMBERING, name: doc.name, totalLines: doc.lineCount, pendingEdits: doc.edits.length, lines: doc.lines(from, to) };
      if (url.searchParams.get('format') === 'raw') { body.text = body.lines.map((l) => l.text).join('\n'); delete body.lines; }
      return json(res, 200, body);
    }
    if (method === 'GET' && route === 'edits') {
      return json(res, 200, { ok: true, version: doc.version, lineNumbering: LINE_NUMBERING, edits: doc.listEdits() });
    }
    if (method === 'POST' && route === 'load') {
      const body = await readBody(req);
      if (typeof body.markdown !== 'string') throw new DocError('load needs `markdown` (the file text)');
      doc.load(body.markdown, { name: body.name, source: body.source });
      changed();
      return json(res, 200, { ok: true, version: doc.version, name: doc.name, totalLines: doc.lineCount, characters: doc.proposed.length, note: 'Loaded a copy. The source file is never written to.' });
    }
    if (method === 'POST' && route === 'edits') {
      const body = await readBody(req);
      const ops = Array.isArray(body.ops) ? body.ops : [body];
      const results = doc.applyOps(ops, { version: body.version });
      changed();
      return json(res, 200, { ok: true, version: doc.version, results, pendingEdits: doc.edits.length });
    }
    if (method === 'POST' && route === 'accept') {
      const body = await readBody(req);
      const codes = Array.isArray(body.codes) ? body.codes : String(body.codes || body.code || '').split(/[\s,]+/);
      const r = doc.accept(codes.filter(Boolean));
      if (r.accepted.length) changed();
      return json(res, r.notFound.length && !r.accepted.length ? 404 : 200, {
        ok: r.notFound.length === 0, accepted: r.accepted, notFound: r.notFound, version: doc.version,
        pendingCodes: doc.edits.map((e) => e.code),
        ...(r.notFound.length ? { error: `no pending edit with code ${r.notFound.join(', ')}` } : {}),
      });
    }
    if (method === 'POST' && route === 'scroll') {
      const body = await readBody(req);
      const target = resolveScrollTarget(body);
      const views = [...clients.values()];
      for (const c of views) send(c, 'scroll', { version: doc.version, p: target.p, editId: target.editId || null });
      return json(res, 200, {
        ok: views.length > 0, version: doc.version, target: target.what, line: target.line, deliveredTo: views.length,
        ...(views.length ? {} : { error: 'no page is open; nothing was scrolled' }),
      });
    }
    if (route === 'highlights' || route.startsWith('highlights/')) {
      const id = route.split('/')[1];
      if (method === 'GET' && !id) return json(res, 200, { ok: true, version: doc.version, lineNumbering: LINE_NUMBERING, highlights: doc.listHighlights() });
      if (method === 'POST' && !id) {
        const body = await readBody(req);
        const list = Array.isArray(body.highlights) ? body.highlights : [body];
        const added = list.map((h) => doc.addHighlight(h));
        changed();
        return json(res, 200, { ok: true, version: doc.version, added });
      }
      if (method === 'DELETE' && id) {
        const ok = doc.removeHighlight(id);
        if (ok) changed();
        return json(res, ok ? 200 : 404, { ok, version: doc.version, ...(ok ? { removed: id } : { error: `no highlight ${id}`, highlights: doc.highlights.map((h) => h.id) }) });
      }
      if (method === 'DELETE' && !id) {
        const n = doc.clearHighlights();
        if (n) changed();
        return json(res, 200, { ok: true, version: doc.version, cleared: n });
      }
    }
    return json(res, 404, { ok: false, error: `unknown API route ${method} /api/${route}` });
  };

  const handleClient = async (req, res, url) => {
    const route = url.pathname;
    if (route === '/client/report' && req.method === 'POST') {
      const body = await readBody(req);
      const c = clients.get(body.cid);
      if (!c) return json(res, 200, { ok: false, ignored: true });
      const now = Date.now();
      const prevSel = c.report?.selection;
      const sel = body.selection && body.selection.text ? { ...body.selection, at: prevSel && prevSel.text === body.selection.text ? prevSel.at : now } : null;
      if (!sel && prevSel && prevSel.text) c.previousSelection = { text: prevSel.text, clearedAt: now };
      c.report = {
        at: now,
        version: Number(body.version),
        topP: Number(body.topP) || 0,
        bottomP: Number(body.bottomP) || 0,
        anchor: body.anchor || null,
        visible: body.visible !== false,
        selection: sel,
      };
      if (body.active) c.lastActivity = now;
      lastView = { report: c.report, device: c.device, lastActivity: c.lastActivity, previousSelection: c.previousSelection };
      return json(res, 200, { ok: true });
    }
    if (route === '/client/accept' && req.method === 'POST') {
      const body = await readBody(req);
      // Old open pages send only an ID and must never silently accept after rollout.
      if (body.acceptProtocol !== 2) {
        return json(res, 426, { ok: false, error: 'Reload this page before accepting edits.' });
      }
      // Capture at the tap, before the confirmation dialog. Never accept a newer
      // revision of the edit (or a reused ID after loading another document).
      if (body.expectedVersion !== doc.version) {
        return json(res, 409, { ok: false, error: 'The document changed. Review the edit and tap it again.' });
      }
      const c = clients.get(body.cid);
      const code = doc.acceptById(String(body.editId));
      if (code) { if (c) c.lastActivity = Date.now(); changed({ cid: body.cid, requestId: body.requestId, editId: String(body.editId) }); }
      return json(res, 200, { ok: !!code, accepted: code, ...(!code ? { error: 'The edit is no longer pending.' } : {}) });
    }
    return json(res, 404, { ok: false });
  };

  const handleEvents = (req, res, url) => {
    const cid = crypto.randomBytes(8).toString('hex');
    const lastId = req.headers['last-event-id'] ?? url.searchParams.get('v');
    const fromVersion = lastId != null && lastId !== '' && Number.isFinite(Number(lastId)) ? Number(lastId) : null;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 2000\n\n`);
    const c = { cid, res, version: null, device: deviceOf(req.headers['user-agent'] || ''), connectedAt: Date.now(), lastActivity: 0, report: null };
    clients.set(cid, c);
    send(c, 'hello', { cid });
    send(c, 'doc', docPayload(fromVersion));
    c.version = doc.version;
    req.on('close', () => {
      clients.delete(cid);
      if (c.report) {
        lastView = { report: c.report, device: c.device, lastActivity: c.lastActivity, previousSelection: c.previousSelection };
      }
    });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      let p = url.pathname;
      if (p.startsWith('/api/') || p === '/api') return await handleApi(req, res, url);
      if (p.startsWith('/client/')) return await handleClient(req, res, url);
      if (p === '/events') return handleEvents(req, res, url);
      if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
      const name = p.slice(1);
      if (STATIC[name]) return serveStatic(res, name);
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    } catch (err) {
      const status = err instanceof DocError ? 400 : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) json(res, status, { ok: false, error: err.message, ...(err.details || {}) });
      else res.end();
    }
  });
  server.listen(opts.port, opts.host, () => {
    console.log(`blabbermark listening on http://${opts.host}:${opts.port} (data: ${dataDir})`);
  });
  return server;
}

function compactEdit(e) {
  return { code: e.code, kind: e.kind, line: e.line, ...(e.endLine !== e.line ? { endLine: e.endLine } : {}), oldText: clip(e.oldText, 300), newText: clip(e.newText, 300) };
}

function clip(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }

function deviceOf(ua) {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac/Vision Pro' : /Linux/.test(ua) ? 'Linux' : /Windows/.test(ua) ? 'Windows' : 'unknown';
  const br = /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${br} on ${os}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer(parseArgs(process.argv.slice(2)));
}
