// Shared helpers for the blabbermark E2E journeys: a private server instance,
// the real CLI acting as the agent, browsers, and on-screen measurements.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright-core';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'bin', 'blabbermark');
const LIVE_PORT = 4395;

// ------------------------------------------------------------------ results

export class Results {
  constructor(quiet = false) { this.rows = []; this.quiet = quiet; }
  check(req, name, ok, detail = '') {
    this.rows.push({ req, name, ok: !!ok, detail: String(detail) });
    if (!this.quiet || !ok) console.log(`${ok ? 'PASS' : 'FAIL'} [${req}] ${name}${detail ? ` — ${detail}` : ''}`);
    return !!ok;
  }
  byReq() {
    const m = new Map();
    for (const r of this.rows) {
      const x = m.get(r.req) || { pass: 0, fail: 0 };
      r.ok ? x.pass++ : x.fail++;
      m.set(r.req, x);
    }
    return m;
  }
  get failed() { return this.rows.filter((r) => !r.ok); }
}

// ------------------------------------------------------------------ server

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

export async function startInstance({ dataDir } = {}) {
  const port = Number(process.env.BLABBERMARK_E2E_PORT) || await freePort();
  if (port === LIVE_PORT) throw new Error('refusing to use the live port 4395');
  const temp = !dataDir;
  dataDir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'blabbermark-e2e-'));
  const live = path.join(os.homedir(), '.local/share/blabbermark');
  if (path.resolve(dataDir) === path.resolve(live)) throw new Error('refusing to use the live data dir');
  const proc = spawn(process.execPath, [path.join(REPO, 'src/server.mjs'), '--port', String(port), '--data-dir', dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(url + '/api/status'); if (r.ok) break; } catch {}
    await sleep(100);
  }
  return {
    port, url, dataDir, proc,
    get log() { return log; },
    async stop() { proc.kill(); await new Promise((r) => proc.once('exit', r)); if (temp) fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

// The agent: runs the real CLI against the instance and parses its JSON.
export function makeAgent(url) {
  const run = (args, input) => {
    let out;
    try {
      out = execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, BLABBERMARK_URL: url }, input, encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch (e) { out = e.stdout || ''; }
    try { return JSON.parse(out); } catch { return { ok: false, raw: out }; }
  };
  const api = async (method, p, body) => {
    const r = await fetch(url + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json()) };
  };
  return {
    run, api,
    status: () => run(['status']),
    this: () => run(['this']),
    edits: () => run(['edits']).edits || [],
    text: () => run(['text', '--raw']).text,
    version: () => run(['status']).version,
  };
}

// ------------------------------------------------------------------ browsers

function webkitEnv() {
  let root = process.env.BLABBERMARK_E2E_LIBROOT;
  if (root === 'none') return process.env; // WebKit's libraries come from the system
  if (!root) root = execFileSync(path.join(HERE, 'setup-webkit-libs.sh'), { encoding: 'utf8' }).trim();
  const lib = path.join(root, 'usr/lib/x86_64-linux-gnu');
  process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = '1'; // checked in this process
  return {
    ...process.env,
    LD_LIBRARY_PATH: [lib, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
    GIO_EXTRA_MODULES: path.join(lib, 'gio/modules'),
    PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: '1',
  };
}

const browsers = {};
export async function browser(engine) {
  if (!browsers[engine]) {
    browsers[engine] = engine === 'webkit'
      ? await webkit.launch({ env: webkitEnv() })
      : await chromium.launch();
  }
  return browsers[engine];
}
export async function closeBrowsers() { for (const b of Object.values(browsers)) await b.close(); }

// Test-only instrumentation: record the version of the last "doc" event and
// the connection id, so the journey can wait for a render instead of sleeping.
const INSTRUMENT = () => {
  window.__blabbermark = { version: null, cid: null, docEvents: 0 };
  const ES = window.EventSource;
  window.EventSource = function (...a) {
    const es = new ES(...a);
    es.addEventListener('hello', (ev) => { window.__blabbermark.cid = JSON.parse(ev.data).cid; });
    es.addEventListener('doc', (ev) => { window.__blabbermark.version = JSON.parse(ev.data).version; window.__blabbermark.docEvents++; });
    return es;
  };
  window.EventSource.prototype = ES.prototype;
  for (const k of ['CONNECTING', 'OPEN', 'CLOSED']) window.EventSource[k] = ES[k];
};

export async function openPage(engine, url, ctxOpts = {}, beforeGoto = null) {
  const b = await browser(engine);
  const ctx = await b.newContext(ctxOpts);
  if (beforeGoto) await beforeGoto(ctx);
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') page.__errors.push(m.text()); });
  await page.addInitScript(() => {
    window.confirm = () => { throw new Error('Unexpected native confirmation'); };
    window.alert = () => { throw new Error('Unexpected native alert'); };
  });
  await page.addInitScript(INSTRUMENT);
  await page.goto(url);
  await page.waitForFunction(() => window.__blabbermark && window.__blabbermark.version !== null && document.querySelector('#doc span[data-p]'), null, { timeout: 15000 });
  return page;
}

// Wait until the page has rendered version v (and let the scroll fix run).
export async function waitVersion(page, v, timeout = 10000) {
  await page.waitForFunction((v) => window.__blabbermark.version >= v, v, { timeout });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

// Wait until the server's "this" reflects the page's latest report.
export async function settleReport(page) {
  await sleep(450);
}

// ------------------------------------------------------- on-screen geometry

// In-page: find a unique snippet of visible text near a given fraction of the
// viewport height, and measure where text is on screen.
const GEOM = () => {
  if (window.__geom) return;
  const textNodes = () => {
    const out = [];
    const w = document.createTreeWalker(document.getElementById('doc'), NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) out.push(n);
    return out;
  };
  const whole = () => {
    const nodes = textNodes();
    let s = '';
    const starts = [];
    for (const n of nodes) { starts.push(s.length); s += n.data; }
    return { nodes, starts, s };
  };
  const rangeAt = (W, i, len) => {
    const find = (x) => { let lo = 0, hi = W.nodes.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (W.starts[m] <= x) lo = m; else hi = m - 1; } return lo; };
    const a = find(i), b = find(i + len - 1);
    const r = document.createRange();
    r.setStart(W.nodes[a], i - W.starts[a]);
    r.setEnd(W.nodes[b], i + len - W.starts[b]);
    return r;
  };
  window.__geom = {
    // Pick reading text: a snippet starting at the first character at or below
    // y = frac * innerHeight, extended until unique in the document.
    pick(frac) {
      const W = whole();
      const y = frac * innerHeight;
      // Binary search over characters is costly; scan nodes for the first rect below y.
      for (let k = 0; k < W.nodes.length; k++) {
        const n = W.nodes[k];
        if (!n.data.trim() || n.parentElement.closest('.del, .ins, .code')) continue;
        const r = document.createRange(); r.selectNodeContents(n);
        const b = r.getBoundingClientRect();
        if (b.bottom < y || b.height === 0) continue;
        // first char in this node whose top >= y - 2
        for (let c = 0; c < n.data.length; c++) {
          if (n.data[c] === ' ') continue;
          const cr = document.createRange(); cr.setStart(n, c); cr.setEnd(n, c + 1);
          const rr = cr.getClientRects()[0];
          if (!rr || rr.top < y - 2) continue;
          const i = W.starts[k] + c;
          for (let len = 16; len < 200; len += 8) {
            const snip = W.s.slice(i, i + len);
            if (W.s.indexOf(snip) === i && W.s.indexOf(snip, i + 1) < 0) return { snip, top: rr.top };
          }
          break;
        }
      }
      return null;
    },
    top(snip) {
      const W = whole();
      const i = W.s.indexOf(snip);
      if (i < 0) return { found: false };
      const dup = W.s.indexOf(snip, i + 1) >= 0;
      const r = rangeAt(W, i, snip.length).getClientRects()[0];
      return { found: true, dup, top: r ? r.top : null, inView: r ? r.top >= 0 && r.bottom <= innerHeight : false };
    },
    visibleOffsets() {
      // proposed-text offsets of non-deleted runs that are fully on screen
      const out = [];
      for (const el of document.querySelectorAll('#doc span[data-p]')) {
        if (el.dataset.z === '1' || !el.textContent.trim()) continue;
        const r = el.getBoundingClientRect();
        if (r.height && r.bottom > 0 && r.top < innerHeight) out.push({ p: Number(el.dataset.p), len: el.textContent.length, t: el.textContent, full: r.top >= 0 && r.bottom <= innerHeight });
      }
      return out;
    },
  };
};

export async function geom(page) { await page.evaluate(GEOM); }
export async function pickReading(page, frac = 0.5) { await geom(page); return page.evaluate((f) => window.__geom.pick(f), frac); }
export async function topOf(page, snip) { await geom(page); return page.evaluate((s) => window.__geom.top(s), snip); }

export async function scrollToFraction(page, frac) {
  await page.evaluate((f) => { const se = document.scrollingElement; se.scrollTop = (se.scrollHeight - innerHeight) * f; }, frac);
  await sleep(250);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mutate many scattered words of a markdown text deterministically (a
// "whole-document rewrite with many scattered changes"). Returns {text, changes}.
export function scatterRewrite(text, every = 37) {
  const lines = text.split('\n');
  let n = 0, changes = 0;
  const out = lines.map((line) => {
    if (/^\s*(\||#|```|---)/.test(line) && !/^#/.test(line)) return line; // keep table/code structure
    return line.replace(/\b([a-z]{5,})\b/g, (w) => {
      n++;
      if (n % every) return w;
      changes++;
      return w.toUpperCase() + 'X';
    });
  });
  return { text: out.join('\n'), changes };
}
