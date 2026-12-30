// Read-only smoke of a deployed instance: the page loads, renders the document
// and connects the live update stream, and the old /watch/ address is gone. It
// never edits, accepts, highlights or scrolls, and it blocks the page's viewport
// reports and accepts so the agent's "this" is not affected. Prints counts only, never
// document text, and takes no screenshots.
//
//   node e2e/live-smoke.mjs https://host/blabbermark/

import { openPage, closeBrowsers, sleep } from './lib.mjs';

const base = (process.argv[2] || '').replace(/\/?$/, '/');
if (!/^https?:\/\//.test(base)) { console.error('usage: live-smoke.mjs URL'); process.exit(2); }
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} [live] ${name}${detail ? ` — ${detail}` : ''}`); };

const blockWrites = async (ctx) => {
  await ctx.route(/\/client\/(report|accept)$/, (r) => r.fulfill({ status: 204, body: '' }));
};

async function smoke(engine, url, label) {
  let page;
  try {
    page = await openPage(engine, url, { viewport: { width: 1000, height: 760 } }, blockWrites);
  } catch (e) { check(`${label} (${engine}) loads and renders`, false, e.message.split('\n')[0]); return; }
  await sleep(1500);
  // Size of whatever document is live right now (plain GET, counts only).
  const st = await fetch(base + 'api/status', { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({}));
  const s = await page.evaluate(() => ({
    chars: document.getElementById('doc').innerText.replace(/\s+/g, '').length,
    runs: document.querySelectorAll('#doc span[data-p]').length,
    blocks: document.querySelectorAll('#doc h1, #doc h2, #doc h3, #doc p, #doc li, #doc table').length,
    docEvents: window.__blabbermark.docEvents,
    live: document.getElementById('status').className,
  }));
  // Rendered (markup stripped, whitespace ignored) is most of the source size.
  const ok = st.characters > 0 && s.runs > 0 && s.blocks > 0 && s.chars >= st.characters * 0.6 && s.chars <= st.characters * 1.2;
  check(`${label} (${engine}) loads and renders the document`, ok, `${s.blocks} blocks, ${s.chars} rendered chars for a ${st.characters}-char, ${st.totalLines}-line document`);
  check(`${label} (${engine}) live update stream connected`, s.docEvents >= 1 && s.live === 'live', `status=${s.live}`);
  check(`${label} (${engine}) no page errors`, page.__errors.length === 0, page.__errors.length ? `${page.__errors.length} errors` : '');
  await page.context().close();
}

try {
  await smoke('chromium', base, 'page');
  await smoke('webkit', base, 'page');
  for (const p of ['watch/', 'watch', 'watch/events']) {
    // A plain GET only; nothing is posted.
    const r = await fetch(base + p, { redirect: 'manual', signal: AbortSignal.timeout(5000) }).catch(() => null);
    const body = r ? await r.text().catch(() => 'event: (stream open)') : '';
    check(`/${p} is gone`, r && r.status === 404 && !body.includes('id="doc"') && !/^event:/m.test(body), r ? `HTTP ${r.status}` : 'no answer');
  }
} finally { await closeBrowsers(); }
process.exit(failed ? 1 : 0);
