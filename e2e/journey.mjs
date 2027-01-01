// Journey: a reader reads a long markdown document on the page while their agent (the
// blabbermark CLI and HTTP API) proposes, scrolls, highlights and accepts
// edits. A second copy of the same page is open too: there is one page at one
// address, and every open copy is equal. Every check is something a reader would
// see or do. Runs against a private instance (own port, own data dir).
//
//   node e2e/journey.mjs                 synthetic 30 KB+ fixture (always)
//   BLABBERMARK_E2E_REAL_DOC=/path/doc.md ...    also run the rewrite / codes / accept /
//                                        scroll-stability parts on that document,
//                                        printing only counts (no document text)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeFixture } from '../test/fixture.mjs';
import {
  Results, startInstance, makeAgent, openPage, waitVersion, settleReport, pickReading, topOf,
  scrollToFraction, closeBrowsers, sleep, scatterRewrite, geom, browser, HERE,
} from './lib.mjs';

const OUT = path.join(HERE, 'out');
fs.mkdirSync(OUT, { recursive: true });
const R = new Results();

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' };
const VISION = { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' };
const DESKTOP = { viewport: { width: 1100, height: 800 } };
const SURF_PANE = { viewport: { width: 360, height: 420 } };
const SURF_NARROW = { viewport: { width: 300, height: 520 } };

// Exercise page controls, including in hosts with no native JS dialog handler.
async function confirmMarkup(page, gesture, { accept = true, dismiss = 'cancel', beforeAnswer = async () => {} } = {}) {
  await gesture();
  const dialog = page.getByRole('dialog', { name: 'Are you sure?', exact: true });
  await dialog.waitFor({ state: 'visible', timeout: 5000 });
  await beforeAnswer();
  if (accept) await dialog.getByRole('button', { name: 'Accept', exact: true }).click();
  else if (dismiss === 'escape') await page.keyboard.press('Escape');
  else if (dismiss === 'backdrop') await page.mouse.click(1, 1);
  else await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

// Locate the chosen proposed character by offset, never by a repeated snippet.
async function proposedPosition(page, offset) {
  return page.evaluate((offset) => {
    const el = [...document.querySelectorAll('#doc span[data-p]')]
      .filter((el) => el.dataset.z !== '1')
      .find((el) => Number(el.dataset.p) <= offset && Number(el.dataset.p) + el.textContent.length > offset);
    if (!el) return { found: false, offset };
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let index = offset - Number(el.dataset.p);
    for (let node; (node = walker.nextNode());) {
      if (index >= node.length) { index -= node.length; continue; }
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const rect = range.getBoundingClientRect();
      return { found: true, offset, char: node.data[index], top: rect.top,
        inView: rect.top >= 0 && rect.bottom <= innerHeight };
    }
    return { found: false, offset };
  }, offset);
}

// ---------------------------------------------------------- scroll stability

// Apply `act` while the reader reads text near the middle of their screen; the text
// must stay put (|dy| <= tol px) or, with mustStayInView, merely stay visible.
async function stable(req, page, agent, label, act, { tol = 2, frac = 0.5, inViewOnly = false, R: res = R } = {}) {
  // The text the reader is reading (at `frac` of the screen height) must stay put
  // within `tol` px, or with inViewOnly merely stay on screen. Text at the top,
  // middle and bottom of the screen must never leave the screen.
  const reading = await pickReading(page, frac);
  if (!reading) return res.check(req, `${label}: found reading text`, false);
  const others = [];
  // An insertion inside the screen must push something below it down; there we
  // only require the text above the change (and the reading text) to stay visible.
  for (const f of (inViewOnly ? [0.05] : [0.05, 0.5, 0.88])) { const o = await pickReading(page, f); if (o) others.push(o); }
  const before = await topOf(page, reading.snip);
  const y0 = await page.evaluate(() => scrollY);
  const vBefore = agent.version();
  const v = await act(reading);
  if (v) await waitVersion(page, v);
  if (agent.version() <= vBefore) return res.check(req, `${label}: the agent's change was applied`, false, 'version did not advance');
  await sleep(120);
  const after = await topOf(page, reading.snip);
  const dy = after.found ? after.top - before.top : NaN;
  const lost = [];
  for (const o of others) { const a = await topOf(page, o.snip); if (!a.found || !a.inView) lost.push(o.snip.slice(0, 12)); }
  const ok = after.found && (inViewOnly ? after.inView : Math.abs(dy) <= tol) && lost.length === 0;
  res.check(req, `${label}: reading text ${inViewOnly ? 'stays in view' : 'stays put'}${lost.length ? '' : '; nothing on screen leaves it'}`, ok,
    `dy=${Number.isFinite(dy) ? dy.toFixed(1) : 'lost'}px scrollY ${y0.toFixed(0)}→${(await page.evaluate(() => scrollY)).toFixed(0)}${lost.length ? ` left the screen: ${lost.length}` : ''}`);
  return dy;
}

let AGENT = null;
const lastVersion = (r) => (r && r.version) || (AGENT && AGENT.version());

// ---------------------------------------------------------- synthetic journey

async function synthetic() {
  const inst = await startInstance();
  const agent = makeAgent(inst.url);
  AGENT = agent;
  console.log(`# synthetic journey on ${inst.url} (data ${inst.dataDir})`);
  try {
    // A wide table so the phone/pane checks can see it scroll inside itself.
    const wide = ['', '### Wide rate card', '', '| Role | Region | Q1 rate | Q2 rate | Q3 rate | Q4 rate | Overtime | Weekend | Holiday | Notes on travel and expenses |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| Senior integration engineer | North America East | $185.00 | $190.00 | $195.00 | $200.00 | 1.5x | 2.0x | 2.5x | Travel billed at cost with prior written approval |',
      '| Delivery lead | Europe West | $170.00 | $172.00 | $176.00 | $180.00 | 1.5x | 2.0x | 2.5x | Expenses capped per the quarterly budget estimate |', ''].join('\n');
    const fixture = makeFixture(7, 32000) + wide;
    const fixturePath = path.join(inst.dataDir, 'fixture.md');
    fs.writeFileSync(fixturePath, fixture);
    R.check('setup', `fixture is 30 KB+ (${fixture.length} bytes)`, fixture.length >= 30000);

    // 9 (part): nobody connected yet → "this" says so plainly.
    let t = agent.this();
    R.check(9, 'before any page: this says plainly that no page is open', t.ok && t.view && t.view.connected === false && t.viewport === null && /no page is open/i.test(t.summary || ''), t.summary);

    let r = agent.run(['load', fixturePath, '--name', 'Synthetic Services Agreement']);
    R.check('setup', 'agent loads the document with the CLI', r.ok, `version ${r.version}`);
    const original = agent.text();
    R.check('setup', 'load does not modify the source file', fs.readFileSync(fixturePath, 'utf8') === fixture);

    // 8: no sign-in. The page loads straight away with no cookies, headers or tokens.
    const plain = await fetch(inst.url + '/');
    const html = await plain.text();
    R.check(8, 'the page loads with no credentials (HTTP 200, no login form)', plain.status === 200 && !/password|login|sign in/i.test(html));

    // watch: the separate watch address is gone; it does not serve the document.
    for (const p of ['/watch/', '/watch', '/watch/events', '/watch/index.html', '/watch/app.js']) {
      const w = await fetch(inst.url + p, { redirect: 'manual', signal: AbortSignal.timeout(3000) }).catch((e) => ({ status: 'no answer', text: async () => '' }));
      const body = await w.text().catch(() => 'event: (stream still open)');
      R.check('watch-gone', `${p} is gone (404, not the page or its stream)`, w.status === 404 && !body.includes('id="doc"') && !/^event:/m.test(body), `HTTP ${w.status}`);
    }
    {
      const ctx = await (await browser('chromium')).newContext();
      const wp = await ctx.newPage();
      const resp = await wp.goto(inst.url + '/watch/');
      await sleep(800);
      const shown = await wp.evaluate(() => ({ doc: !!document.getElementById('doc'), runs: document.querySelectorAll('span[data-p]').length }));
      R.check('watch-gone', 'opening /watch/ in a browser shows no document', resp.status() === 404 && !shown.doc && shown.runs === 0, `HTTP ${resp.status()}`);
      await ctx.close();
    }

    const reader = await openPage('chromium', inst.url + '/', DESKTOP);
    // A second copy of the same page (same address), e.g. another device or window.
    const other = await openPage('chromium', inst.url + '/', { viewport: { width: 1000, height: 760 } });
    R.check('one-page', 'status counts both open copies of the page as views', agent.status().views === 2, `views=${JSON.stringify(agent.status().views)}`);
    {
      const a = await reader.evaluate(() => document.getElementById('doc').innerText);
      const b = await other.evaluate(() => document.getElementById('doc').innerText);
      R.check('one-page', 'the second copy renders the same document', a === b && a.length > 20000, `${b.length} chars`);
      const st = await other.evaluate(() => document.getElementById('status').textContent);
      R.check('one-page', 'the second copy is not labelled as a watching or read-only view', !/watch|read-only|viewer/i.test(st), JSON.stringify(st));
    }

    // 1: rendered markdown.
    const shape = await reader.evaluate(() => ({
      h1: document.querySelectorAll('#doc h1').length, h2: document.querySelectorAll('#doc h2').length, h3: document.querySelectorAll('#doc h3').length,
      ul: document.querySelectorAll('#doc ul > li').length, ol: document.querySelectorAll('#doc ol > li').length,
      tables: document.querySelectorAll('#doc table').length, th: document.querySelectorAll('#doc table th').length, td: document.querySelectorAll('#doc table td').length,
      strong: document.querySelectorAll('#doc strong').length, literalHash: /(^|\n)#{1,3} /.test(document.getElementById('doc').innerText), literalPipe: /\| --- \|/.test(document.getElementById('doc').innerText),
    }));
    R.check(1, 'headings render as headings', shape.h1 === 1 && shape.h2 > 5 && shape.h3 > 1, JSON.stringify({ h1: shape.h1, h2: shape.h2, h3: shape.h3 }));
    R.check(1, 'lists render as lists', shape.ul > 5 && shape.ol > 5, `ul li ${shape.ul}, ol li ${shape.ol}`);
    R.check(1, 'tables render as tables (no literal pipes)', shape.tables > 3 && shape.td > 20 && !shape.literalPipe, `${shape.tables} tables`);
    R.check(1, 'inline formatting renders; no literal # markers', shape.strong > 3 && !shape.literalHash);
    await reader.screenshot({ path: path.join(OUT, 'desktop-rendered.png') });

    // 5: nowhere to type.
    const typing = await reader.evaluate(() => ({
      inputs: document.querySelectorAll('input, textarea, select, [contenteditable]:not([contenteditable="false"])').length,
      designMode: document.designMode,
      editable: [...document.querySelectorAll('*')].some((e) => e.isContentEditable),
    }));
    R.check(5, 'no inputs, textareas or contenteditable anywhere', typing.inputs === 0 && !typing.editable && typing.designMode === 'off', JSON.stringify(typing));
    const domBefore = await reader.evaluate(() => document.getElementById('doc').innerHTML);
    await reader.click('#doc p >> nth=2');
    await reader.keyboard.type('hello there');
    await reader.keyboard.press('Backspace');
    await reader.keyboard.press('Enter');
    await reader.keyboard.insertText('pasted words');
    await sleep(300);
    const domAfter = await reader.evaluate(() => document.getElementById('doc').innerHTML);
    R.check(5, 'keystrokes and text insertion change nothing (page or document)', domAfter === domBefore && agent.text() === original && agent.edits().length === 0);

    // 9: "this" now matches the screen.
    await scrollToFraction(reader, 0.35);
    await settleReport(reader);
    t = agent.this();
    await geom(reader);
    const onScreen = await reader.evaluate(() => window.__geom.visibleOffsets());
    const vp = t.viewport;
    // Every run that is (even partly) on screen overlaps the reported range, and
    // the reported start/end fall inside the first/last runs on screen.
    const allInside = onScreen.every((x) => x.p + x.len >= vp.start && x.p <= vp.end);
    const first = onScreen[0], last = onScreen[onScreen.length - 1];
    const startOk = vp.start >= first.p && vp.start <= first.p + first.len;
    const endOk = vp.end >= last.p && vp.end <= last.p + last.len + 1;
    const linesText = vp.lines.map((l) => l.text).join('\n');
    const full = onScreen.filter((x) => x.full);
    R.check(9, 'this.viewport covers exactly the text on screen', t.view.connected && t.view.fresh && allInside && startOk && endOk,
      `lines ${vp.firstLine}-${vp.lastLine}, offsets ${vp.start}-${vp.end}; on-screen runs ${first.p}+${first.len} … ${last.p}+${last.len}`);
    R.check(9, 'this.viewport.lines contain the top and bottom text on screen', linesText.includes(full[0].t.trim().slice(0, 20)) && linesText.includes(full[full.length - 1].t.trim().slice(-20)));
    R.check(9, 'this names the section heading in view', !!vp.section, vp.section);

    // Selection with the mouse: drag across words of a paragraph.
    await reader.evaluate(() => {
      const p = [...document.querySelectorAll('#doc p')].find((x) => x.getBoundingClientRect().top > 0 && x.textContent.length > 200);
      document.scrollingElement.scrollTop += p.getBoundingClientRect().top - 200;
    });
    await sleep(300);
    const selBox = await reader.evaluate(() => {
      for (const p of document.querySelectorAll('#doc p')) {
        const r = p.getClientRects()[0];
        if (r && r.top > 60 && r.top < 560 && r.width > 300 && p.textContent.length > 120) return { x: r.left, y: r.top, width: r.width };
      }
      return null;
    });
    await reader.mouse.move(selBox.x + 4, selBox.y + 12);
    await reader.mouse.down();
    await reader.mouse.move(selBox.x + 180, selBox.y + 12, { steps: 8 });
    await reader.mouse.move(selBox.x + 260, selBox.y + 12, { steps: 4 });
    await reader.mouse.up();
    await settleReport(reader);
    const browserSel = await reader.evaluate(() => getSelection().toString());
    t = agent.this();
    const md = t.selection && t.selection.markdown.replace(/[*`]/g, '');
    R.check(9, 'this.selection is the text the reader selected with the mouse', t.selection && t.selection.text === browserSel && browserSel.length > 10 && md.includes(browserSel.trim().slice(0, 12)),
      t.selection ? `"${t.selection.text.slice(0, 40)}…" lines ${t.selection.startLine}-${t.selection.endLine}` : 'null');
    R.check(9, 'drag-selecting did not accept or change anything', agent.edits().length === 0 && agent.text() === original);

    // one-page: "this" reads whichever copy the reader used most recently, either one.
    // (The reader's last action on the first copy settles first; the switch may take one report cycle.)
    await reader.evaluate(() => getSelection().removeAllRanges());
    await settleReport(reader);
    await sleep(600);
    await scrollToFraction(other, 0.8);
    await settleReport(other);
    await geom(other);
    const vis = await other.evaluate(() => window.__geom.visibleOffsets());
    const covers = (tt) => vis.length && tt.viewport && vis.every((x) => x.p + x.len >= tt.viewport.start && x.p <= tt.viewport.end);
    for (let i = 0; i < 12 && !covers(t = agent.this()); i++) await sleep(250);
    {
      const ok = covers(t);
      R.check('one-page', 'after the reader scrolls the second copy, this reads that copy', ok && t.view.connected && t.view.fresh && t.view.connectedViews === 2, `viewport ${t.viewport.firstLine}-${t.viewport.lastLine} (${t.viewport.start}-${t.viewport.end}); second copy shows ${vis.length ? `${vis[0].p}-${vis[vis.length - 1].p + vis[vis.length - 1].len}` : 'nothing'}; connectedViews ${t.view.connectedViews}`);
    }
    await scrollToFraction(reader, 0.36);
    await settleReport(reader);
    t = agent.this();
    {
      await geom(reader);
      const vis = await reader.evaluate(() => window.__geom.visibleOffsets());
      R.check('one-page', 'after the reader scrolls the first copy again, this reads the first copy', vis.length && vis.every((x) => x.p + x.len >= t.viewport.start && x.p <= t.viewport.end), `viewport ${t.viewport.firstLine}-${t.viewport.lastLine}`);
    }

    // 2 + 3: agent changes appear as markup with codes.
    await scrollToFraction(reader, 0.0);
    await settleReport(reader);
    const lines = original.split('\n');
    const pLine = lines.findIndex((l, i) => i > 3 && /^[A-Z][a-z]+ \w+ \w+ \w+ \w+/.test(l)) + 1;
    const words = lines[pLine - 1].split(' ');
    const findRep = words.slice(1, 4).join(' ');
    const findDel = words.slice(6, 9).join(' ');
    r = agent.run(['replace', '--find', findRep, '--with', 'REPLACED WORDING HERE', '--near-line', String(pLine)]);
    const repCode = r.results && r.results[0].code;
    await waitVersion(reader, r.version);
    r = agent.run(['delete', '--find', findDel, '--near-line', String(pLine)]);
    const delCode = r.results && r.results[0].code;
    await waitVersion(reader, r.version);
    r = agent.run(['insert', '--after-line', String(pLine), '--text', '\nAn inserted paragraph from the agent about the quarterly review.']);
    const insCode = r.results && r.results[0].code;
    await waitVersion(reader, r.version);
    await waitVersion(other, r.version);
    const marks = await reader.evaluate(() => [...document.querySelectorAll('#doc .code')].map((c) => {
      const id = c.dataset.e;
      return { code: c.dataset.code, ins: [...document.querySelectorAll(`#doc .ins[data-e="${id}"]`)].map((x) => x.textContent).join(''), del: [...document.querySelectorAll(`#doc .del[data-e="${id}"]`)].map((x) => x.textContent).join(''), badge: getComputedStyle(c, '::before').content };
    }));
    const mk = (c) => marks.find((m) => m.code === c) || {};
    R.check(2, 'replacement shows struck old words and underlined new words', mk(repCode).ins.includes('REPLACED') && mk(repCode).del.length > 0, `${repCode}`);
    R.check(2, 'deletion shows struck text, nothing inserted', mk(delCode).del.replace(/\s/g, '') === findDel.replace(/[*`\s]/g, '') && !mk(delCode).ins.trim(), `${delCode} del="${mk(delCode).del}"`);
    R.check(2, 'insertion shows underlined new text', mk(insCode).ins.includes('inserted paragraph') && !mk(insCode).del.trim(), insCode);
    R.check(2, 'accepted text is not silently overwritten (agent text still has old words until accept)', agent.run(['text', '--accepted', '--raw']).text === original);
    R.check(3, 'every pending edit shows a short letter code badge', marks.length === 3 && marks.every((m) => /^[A-Z]{2,3}$/.test(m.code) && m.badge.includes(m.code)), marks.map((m) => m.code).join(' '));
    const gMarks = await other.evaluate(() => [...document.querySelectorAll('#doc .code')].map((c) => ({ code: c.dataset.code, badge: getComputedStyle(c, '::before').content })).sort((x, y) => x.code.localeCompare(y.code)));
    R.check('one-page', 'the second copy shows the same edits and codes live', JSON.stringify(gMarks.map((m) => m.code)) === JSON.stringify(marks.map((m) => m.code).sort()) && gMarks.every((m) => m.badge.includes(m.code)), gMarks.map((m) => m.code).join(' '));
    await reader.screenshot({ path: path.join(OUT, 'desktop-edits.png') });

    // A legacy open page and a delayed browser request must leave this fixture untouched.
    {
      const editId = await reader.locator('#doc .code').first().getAttribute('data-e');
      const before = JSON.stringify({ edits: agent.edits(), text: agent.run(['text', '--accepted', '--raw']).text, version: agent.version() });
      for (const [body, expected] of [
        [{ editId }, 426],
        [{ editId, acceptProtocol: 2, expectedVersion: agent.version() - 1 }, 409],
      ]) {
        // Exercise expected HTTP failures outside the page so its console still
        // catches genuine resource errors during the reader's journey.
        const request = await reader.request.post(inst.url + '/client/accept', { data: body });
        const response = { status: request.status(), result: await request.json() };
        await request.dispose();
        R.check('confirm', `browser acceptance refusal HTTP ${expected} preserves all edits and text`,
          response.status === expected && response.result.ok === false &&
          JSON.stringify({ edits: agent.edits(), text: agent.run(['text', '--accepted', '--raw']).text, version: agent.version() }) === before);
      }
    }

    // 9: accept from "this" output alone.
    await settleReport(reader);
    t = agent.this();
    const codesInView = t.editsInView.map((e) => e.code);
    R.check(9, 'this.editsInView lists the edits on screen with codes', [repCode, delCode, insCode].every((c) => codesInView.includes(c)), codesInView.join(' '));
    const target = t.editsInView.find((e) => e.kind === 'deletion') || t.editsInView[0];
    r = agent.run(['accept', target.code]);
    await waitVersion(reader, r.version);
    R.check(9, `"accept this one" works from this output alone (${target.code})`, r.ok && !agent.edits().some((e) => e.code === target.code));

    // 3: codes stay with their edits while others are added and accepted around them.
    const snapshot = () => Object.fromEntries(agent.edits().map((e) => [e.code, `${e.oldText}→${e.newText}`]));
    const s0 = snapshot();
    const more = [];
    for (let i = 0; i < 40 && more.length < 6; i++) {
      const line = 40 + i * 7;
      const w = agent.run(['text', '--lines', `${line}-${line}`]).lines[0].text.match(/\b[a-z]{6,}\b/);
      if (!w) continue;
      r = agent.run(['replace', '--find', w[0], '--with', w[0].toUpperCase(), '--near-line', String(line)]);
      if (r.ok) more.push(r.results[0].code);
    }
    R.check(3, 'agent added six more edits around the existing ones', more.length === 6, more.join(' '));
    r = agent.run(['accept', more[1], more[3]]);
    await waitVersion(reader, r.version);
    const s1 = snapshot();
    const kept = Object.entries(s0).every(([c, v]) => s1[c] === v);
    const domCodes = await reader.evaluate(() => Object.fromEntries([...document.querySelectorAll('#doc .code')].map((c) => [c.dataset.code, c.dataset.e])));
    R.check(3, 'codes stay with their edit while others are added and accepted', kept && !s1[more[1]] && !s1[more[3]] && Object.keys(s1).every((c) => domCodes[c]), `kept ${Object.keys(s0).join(' ')}; added ${more.join(' ')}; accepted ${more[1]} ${more[3]}`);
    R.check(3, 'no two pending edits share a code', new Set(agent.edits().map((e) => e.code)).size === agent.edits().length);

    // An edit changing while its confirmation is open must not accept stale intent.
    {
      const target = reader.locator(`#doc .ins[data-e="${domCodes[repCode]}"]`);
      const before = JSON.stringify(agent.edits());
      const acceptedBefore = agent.run(['text', '--accepted', '--raw']).text;
      const acceptUrl = new URL('client/accept', inst.url + '/').href;
      const expectedConsole = (m) => m.type() === 'error' && m.location().url === acceptUrl &&
        /^Failed to load resource: the server responded with a status of 409(?: \(Conflict\))?$/.test(m.text());
      const expectedErrors = [];
      // openPage's collector runs first. Preserve the exact index so an identical
      // message from another resource or another phase cannot be removed.
      const collectExpected = (m) => {
        if (expectedConsole(m)) expectedErrors.push({ index: reader.__errors.length - 1, text: m.text() });
      };
      reader.on('console', collectExpected);
      try {
        const response = reader.waitForResponse((r) => r.url() === acceptUrl &&
          r.request().method() === 'POST' && r.status() === 409);
        const consoleError = reader.waitForEvent('console', { predicate: expectedConsole, timeout: 5000 });
        await Promise.all([response, consoleError, confirmMarkup(reader, () => target.click(), {
          beforeAnswer: async () => {
            const change = agent.run(['highlight', 'add', '--find', 'REPLACED WORDING HERE']);
            await waitVersion(reader, change.version);
          },
        })]);
        await reader.locator('#feedback:not([hidden])').waitFor({ state: 'visible' });
      } finally {
        reader.off('console', collectExpected);
      }
      const expected = expectedErrors[0];
      const oneExpectedError = expectedErrors.length === 1 && reader.__errors[expected.index] === expected.text;
      R.check('confirm', 'stale acceptance produces exactly one expected /client/accept 409 console error', oneExpectedError);
      if (oneExpectedError) reader.__errors.splice(expected.index, 1);
      const pending = JSON.stringify(agent.edits());
      const accepted = agent.run(['text', '--accepted', '--raw']).text;
      const v = agent.version();
      R.check('confirm', 'stale page confirmation shows feedback and keeps the chosen edit pending',
        agent.edits().some((x) => x.code === repCode) && pending === before && accepted === acceptedBefore &&
        (await reader.locator('#feedback-message').textContent()).trim().length > 0);
      await reader.getByRole('button', { name: 'Dismiss message' }).click();
      R.check('confirm', 'dismissing stale feedback changes no edits, text or version',
        !(await reader.locator('#feedback').isVisible()) && agent.version() === v &&
        JSON.stringify(agent.edits()) === pending && agent.run(['text', '--accepted', '--raw']).text === accepted);
      const cleared = agent.run(['highlight', 'clear']);
      await waitVersion(reader, cleared.version);
    }

    // 3: click accepts.
    await scrollToFraction(reader, 0.0);
    const clickCode = repCode;
    const ver0 = agent.version();
    await confirmMarkup(reader, () => reader.click(`#doc .ins[data-e="${domCodes[clickCode]}"]`));
    await waitVersion(reader, ver0 + 1);
    R.check(3, `clicking an edit accepts it (${clickCode})`, !agent.edits().some((e) => e.code === clickCode) && agent.run(['text', '--accepted', '--raw']).text.includes('REPLACED WORDING HERE'));

    // one-page: the second copy accepts by click too, and the first copy shows it.
    {
      const anyCode = agent.edits()[0].code;
      const anyId = await other.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).dataset.e, anyCode);
      await other.locator(`#doc [data-e="${anyId}"]`).first().scrollIntoViewIfNeeded();
      const v0 = agent.version();
      await confirmMarkup(other, () => other.click(`#doc .code[data-e="${anyId}"]`));
      await waitVersion(other, v0 + 1).catch(() => {});
      await waitVersion(reader, v0 + 1).catch(() => {});
      const goneInReader = await reader.evaluate((id) => !document.querySelector(`#doc [data-e="${id}"]`), anyId);
      R.check('one-page', `clicking an edit on the second copy accepts it (${anyCode}); the first copy updates`, !agent.edits().some((e) => e.code === anyCode) && goneInReader);
      // The reader goes back to the first copy.
      await scrollToFraction(reader, 0.0);
      await settleReport(reader);
    }

    // 11: many highlights, visible in both views; list, remove one, clear.
    const hlOps = [];
    for (let line = 6; line < original.split('\n').length; line += 9) {
      const tx = agent.run(['text', '--lines', `${line}-${line}`]).lines[0].text;
      const w = tx.match(/\b[a-z]{5,} [a-z]{5,}\b/);
      if (w) hlOps.push({ find: w[0], nearLine: line, note: `check line ${line}` });
    }
    r = agent.api ? await agent.api('POST', '/api/highlights', { highlights: hlOps }) : null;
    const nHl = (r.added || []).length;
    await waitVersion(reader, r.version); await waitVersion(other, r.version);
    const list = agent.run(['highlight', 'list']);
    const hlIds = async (p) => p.evaluate(() => [...new Set([...document.querySelectorAll('#doc .hl')].flatMap((e) => e.dataset.h.split(' ')))].sort());
    const ids = (list.highlights || []).map((h) => h.id).sort();
    R.check(11, `agent adds many highlights all over the document (${nHl})`, nHl >= 20 && nHl === hlOps.length, `${hlOps.length} requested`);
    R.check(11, 'highlight list returns them all', ids.length === nHl);
    R.check(11, 'every highlight is visible on both open copies', JSON.stringify(await hlIds(reader)) === JSON.stringify(ids) && JSON.stringify(await hlIds(other)) === JSON.stringify(ids));
    const rm = ids[3];
    r = agent.run(['highlight', 'remove', rm]);
    R.check(11, `highlight remove ${rm} reports success`, r.ok && (r.removed || []).length === 1);
    const vrm = agent.version();
    await waitVersion(reader, vrm); await waitVersion(other, vrm);
    R.check(11, `remove one highlight (${rm}); gone from both copies`, !(await hlIds(reader)).includes(rm) && !(await hlIds(other)).includes(rm) && (await hlIds(reader)).length === nHl - 1);
    await scrollToFraction(reader, 0.5);
    await stable(10, reader, agent, 'clearing highlights', async () => lastVersion(agent.run(['highlight', 'clear'])));
    await waitVersion(other, agent.version());
    R.check(11, 'clear removes every highlight from both copies', (await hlIds(reader)).length === 0 && (await hlIds(other)).length === 0 && agent.run(['highlight', 'list']).highlights.length === 0);
    await stable(10, reader, agent, 'adding a highlight in view', async () => {
      const tt = agent.this(); const w = tt.viewport.lines.map((l) => l.text).join(' ').match(/\b[a-z]{6,} [a-z]{6,}\b/);
      return lastVersion(agent.run(['highlight', 'add', '--find', w[0], '--near-line', String(tt.viewport.firstLine + 2)]));
    });

    // 4 + 10: scroll stability under the agent's edits.
    await scrollToFraction(reader, 0.55);
    await settleReport(reader);
    t = agent.this();
    const readLine = t.viewport.firstLine;
    const bigIns = Array.from({ length: 60 }, (_, i) => `- Inserted far-above bullet ${i + 1} about the delivery timeline and review.`).join('\n');
    await stable(4, reader, agent, 'large insertion far above (60 lines)', async () => lastVersion(agent.run(['insert', '--after-line', '4', '--text', bigIns])));
    await stable(4, reader, agent, 'large deletion far above (lines 8-70)', async () => lastVersion(agent.run(['delete', '--lines', '8-70'])));
    await stable(4, reader, agent, 'small edit far below', async () => {
      const tt = agent.this(); const L = tt.viewport.lastLine + 40;
      const w = agent.run(['text', '--lines', `${L}-${L + 3}`]).lines.map((l) => l.text).join(' ').match(/\b[a-z]{6,}\b/);
      return lastVersion(agent.run(['replace', '--find', w[0], '--with', 'BELOWCHANGE', '--near-line', String(L)]));
    });
    await stable(4, reader, agent, 'accept by code, edits far above', async () => {
      const tt = agent.this();
      const above = agent.edits().filter((e) => e.endLine < tt.viewport.firstLine - 5).map((e) => e.code);
      return lastVersion(agent.run(['accept', ...above]));
    });
    await stable(4, reader, agent, 'burst: 40 edits at once all over the document (one batch)', async () => {
      const txt = agent.text().split('\n');
      const ops = [];
      for (let i = 2; i < txt.length && ops.length < 40; i += 7) {
        const w = txt[i].match(/\b[a-z]{7,}\b/);
        if (w && !/^\|/.test(txt[i])) ops.push({ find: w[0], replace: `${w[0]}-burst`, nearLine: i + 1 });
      }
      const res = await agent.api('POST', '/api/edits', { ops });
      return res.version;
    });
    await stable(4, reader, agent, 'accept everything above via CLI (many accepts)', async () => {
      const tt = agent.this();
      const above = agent.edits().filter((e) => e.endLine < tt.viewport.firstLine).map((e) => e.code);
      return lastVersion(agent.run(['accept', ...above]));
    });
    await stable(4, reader, agent, 'edit inside the viewport, above the reading line (text stays in view)', async (reading) => {
      // A line that starts on screen above the reading text, in a different block.
      const proposed = agent.text();
      const lineOf = (p) => proposed.slice(0, p).split('\n').length;
      const offs = await reader.evaluate((snipTop) => [...document.querySelectorAll('#doc span[data-p]')]
        .filter((e) => e.dataset.z !== '1' && e.textContent.trim())
        .map((e) => ({ p: Number(e.dataset.p), top: e.getBoundingClientRect().top }))
        .filter((x) => x.top > 0 && x.top < innerHeight), reading.top);
      const readP = offs.filter((x) => x.top <= reading.top + 1).pop().p;
      const readLine = lineOf(readP);
      const cand = offs.filter((x) => x.top < reading.top - 40 && lineOf(x.p) < readLine);
      if (!cand.length) throw new Error('no block above the reading text on screen');
      const L = lineOf(cand[cand.length - 1].p);
      return lastVersion(agent.run(['insert', '--after-line', String(L), '--text', '\nA new paragraph inserted inside the viewport by the agent, above the text the reader is reading.']));
    }, { inViewOnly: true, frac: 0.6 });
    await stable(4, reader, agent, 'edit inside the viewport, below the reading line', async () => {
      const tt = agent.this(); const L = tt.viewport.lastLine - 2;
      return lastVersion(agent.run(['insert', '--after-line', String(L), '--text', '\nAnother paragraph near the bottom of the screen.']));
    }, { frac: 0.3 });
    // click accept in view: reading text above the clicked edit must not move
    await settleReport(reader);
    const inView = agent.this().editsInView;
    if (inView.length) {
      const id = await reader.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).dataset.e, inView[inView.length - 1].code);
      await stable(4, reader, agent, `click-accept inside the viewport (${inView[inView.length - 1].code})`, async () => {
        const v0 = agent.version();
        await confirmMarkup(reader, () => reader.locator(`#doc [data-e="${id}"]`).first().click());
        await reader.waitForFunction((v) => window.__blabbermark.version > v, v0);
        return null;
      }, { frac: 0.15, inViewOnly: true });
    }
    // The second copy keeps up and still shows the same codes.
    await sleep(300);
    const mc = await reader.evaluate(() => [...document.querySelectorAll('#doc .code')].map((c) => c.dataset.code).sort().join(' '));
    const gc = await other.evaluate(() => [...document.querySelectorAll('#doc .code')].map((c) => c.dataset.code).sort().join(' '));
    R.check('one-page', 'after the burst the second copy still shows exactly the same codes', mc === gc && mc.length > 0, `${mc.split(' ').length} codes`);
    const errs = [...reader.__errors, ...other.__errors];
    R.check('setup', 'no page errors on either copy', errs.length === 0, errs.slice(0, 3).join(' | '));

    // 10: agent scrolls the reader to an edit, a line and text; page flashes it at ~30%.
    await scrollToFraction(reader, 0.95);
    const farEdit = agent.edits()[0];
    let res = agent.run(['scroll', farEdit.code]);
    await sleep(1300);
    const yEdit = await reader.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).getBoundingClientRect().top, farEdit.code);
    R.check(10, `agent scrolls the reader to an edit (${farEdit.code}); it lands near 30% from the top`, res.ok && res.deliveredTo >= 1 && yEdit > 0.1 * 800 && yEdit < 0.5 * 800, `y=${yEdit.toFixed(0)} of 800`);
    const yEdit2 = await other.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).getBoundingClientRect().top, farEdit.code);
    R.check('one-page', 'an agent scroll reaches every open copy (both bring the edit into view)', res.deliveredTo === 2 && yEdit2 > 0 && yEdit2 < 760, `deliveredTo ${res.deliveredTo}; y=${yEdit2.toFixed(0)} of 760 on the second copy`);
    await scrollToFraction(reader, 0.0);
    const tline = 150;
    res = agent.run(['scroll', '--line', String(tline)]);
    await sleep(1300);
    await settleReport(reader);
    t = agent.this();
    R.check(10, `line ${tline} is in the reader's viewport after scroll`, t.viewport.firstLine <= tline && t.viewport.lastLine >= tline, `viewport ${t.viewport.firstLine}-${t.viewport.lastLine}`);
    const findTxt = '## ' + agent.text().split('\n').filter((l) => l.startsWith('## ')).slice(-2)[0].slice(3);
    await agent.run(['scroll', '--find', findTxt.slice(3)]);
    await sleep(1300);
    await settleReport(reader);
    t = agent.this();
    R.check(10, 'agent scrolls the reader to text (--find)', t.viewport.lines.some((l) => l.text.includes(findTxt.slice(3))), findTxt.slice(3, 40));
    // Page never scrolls by itself: idle for a few seconds, and after a remote change far away.
    const yIdle0 = await reader.evaluate(() => scrollY);
    await sleep(3000);
    R.check(10, 'page does not scroll on its own while idle', (await reader.evaluate(() => scrollY)) === yIdle0);

    // No-collapse: whole-document rewrite of the 30 KB+ doc → many small edits.
    const cur = agent.text();
    const { text: rewritten, changes } = scatterRewrite(cur, 23);
    const rwPath = path.join(inst.dataDir, 'rewrite.md');
    fs.writeFileSync(rwPath, rewritten);
    const pendingBefore = agent.edits().length;
    await scrollToFraction(reader, 0.5);
    await stable(4, reader, agent, `whole-document rewrite with ${changes} scattered changes (edits inside the view too)`, async () => lastVersion(agent.run(['rewrite', rwPath])), { frac: 0.05 });
    const after = agent.edits();
    const newEdits = after.length - pendingBefore;
    const maxLen = Math.max(...after.map((e) => e.oldText.length + e.newText.length));
    R.check('no-collapse', `rewrite of ${cur.length}-byte doc becomes many small edits`, newEdits >= changes * 0.9 && maxLen < 400, `${changes} changes → ${newEdits} new edits; largest edit ${maxLen} chars`);
    R.check('no-collapse', 'each rewrite edit has its own code', new Set(after.map((e) => e.code)).size === after.length);
    const domN = await reader.evaluate(() => document.querySelectorAll('#doc .code').length);
    R.check('no-collapse', 'every edit shows its own badge on the page', domN === after.length, `${domN} badges / ${after.length} edits`);
    R.check('no-collapse', 'proposed text equals the rewrite exactly', agent.text() === rewritten);
    await reader.screenshot({ path: path.join(OUT, 'desktop-rewrite.png') });

    // 9: closing every page → "this" says plainly it is not connected.
    await other.context().close();
    await sleep(300);
    R.check('one-page', 'status counts one view after the second copy closes', agent.status().views === 1, `views=${agent.status().views}`);
    await reader.context().close();
    await sleep(500);
    t = agent.this();
    R.check(9, 'after the reader closes the page, this says the view is disconnected and values are old', t.view.connected === false && t.view.fresh === false && /disconnected/i.test(t.view.note), t.view.note);
    const sc = agent.run(['scroll', '--line', '10']);
    R.check(10, 'scroll with no page open says nothing was scrolled', sc.ok === false && sc.deliveredTo === 0);

    // 6 + 3 (tap): device shapes.
    await deviceChecks(inst, agent);
  } finally {
    await inst.stop();
  }
}

async function layout(page) {
  await geom(page);
  return page.evaluate(() => {
    const se = document.scrollingElement;
    const fixed = [...document.querySelectorAll('body *')].filter((e) => ['fixed', 'sticky'].includes(getComputedStyle(e).position) && e.getBoundingClientRect().width > 0);
    const fr = fixed.map((e) => { const r = e.getBoundingClientRect(); return { id: e.id || e.className, w: Math.round(r.width), h: Math.round(r.height), pe: getComputedStyle(e).pointerEvents, area: (r.width * r.height) / (innerWidth * innerHeight) }; });
    const tables = [...document.querySelectorAll('#doc table')].map((t) => ({ sw: t.scrollWidth, cw: t.clientWidth, right: t.getBoundingClientRect().right }));
    const docR = document.getElementById('doc').getBoundingClientRect();
    return {
      w: innerWidth, h: innerHeight,
      hScroll: se.scrollWidth > se.clientWidth + 1, scrollWidth: se.scrollWidth, clientWidth: se.clientWidth,
      fixed: fr,
      wideTableScrollsInside: tables.some((t) => t.sw > t.cw + 1),
      tablesFit: tables.every((t) => t.right <= innerWidth + 1),
      docLeft: docR.left, docRight: docR.right,
      fontPx: parseFloat(getComputedStyle(document.querySelector('#doc p')).fontSize),
      toolbars: [...document.querySelectorAll('header, nav, [role=toolbar], button')].filter((el) => el.getClientRects().length).length,
    };
  });
}

async function deviceChecks(inst, agent) {
  const shapes = [
    ['phone (WebKit, 390x844 touch)', 'webkit', PHONE],
    ['Vision Pro Safari-like (WebKit, 1280x720)', 'webkit', VISION],
    ['Surf Ace small pane (Chromium, 360x420)', 'chromium', SURF_PANE],
    ['Surf Ace narrow pane (Chromium, 300x520)', 'chromium', SURF_NARROW],
  ];
  for (const [label, engine, opts] of shapes) {
    const page = await openPage(engine, inst.url + '/', opts);
    await page.locator('#doc table').last().scrollIntoViewIfNeeded();
    await sleep(200);
    const L = await layout(page);
    const fixedOk = L.fixed.every((f) => f.area < 0.02 && f.pe === 'none');
    R.check(6, `${label}: no horizontal page scroll`, !L.hScroll, `scrollWidth ${L.scrollWidth} / ${L.clientWidth}`);
    R.check(6, `${label}: no toolbar pile; only a small non-blocking status dot is fixed`, L.toolbars === 0 && fixedOk, JSON.stringify(L.fixed));
    R.check(6, `${label}: tables stay within the screen${L.w < 700 ? ' and the wide table scrolls inside itself' : ''}`, L.tablesFit && (L.w >= 700 || L.wideTableScrollsInside));
    R.check(6, `${label}: readable text size`, L.fontPx >= 14, `${L.fontPx}px`);
    await page.screenshot({ path: path.join(OUT, `shape-${opts.viewport.width}x${opts.viewport.height}-${engine}.png`) });

    if (opts.hasTouch) {
      // 3: touch acceptance requires an explicit confirmation.
      await scrollToFraction(page, 0.3);
      await settleReport(page);
      const tt = agent.this();
      const e = tt.editsInView.find((x) => x.kind !== 'deletion') || tt.editsInView[0];
      if (!e) { R.check(3, 'tap: an edit is in view', false); }
      else {
        const id = await page.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).dataset.e, e.code);
        await page.locator(`#doc [data-e="${id}"]`).first().scrollIntoViewIfNeeded();
        await sleep(150);
        const chosen = agent.edits().find((x) => x.code === e.code);
        const offset = Math.min(chosen.start, agent.text().length - 1);
        const editBefore = await proposedPosition(page, offset);
        const v0 = agent.version();
        const reading = await pickReading(page, 0.1);
        const b0 = await topOf(page, reading.snip);
        const pending = agent.edits();
        const accepted = agent.run(['text', '--accepted', '--raw']).text;
        const proposed = agent.text();
        const unchanged = () => agent.version() === v0 &&
          JSON.stringify(agent.edits()) === JSON.stringify(pending) &&
          agent.run(['text', '--accepted', '--raw']).text === accepted;
        await confirmMarkup(page, () => page.locator(`#doc [data-e="${id}"]`).first().tap(), {
          accept: false,
          beforeAnswer: async () => {
            R.check('confirm', 'phone: markup stays pending while confirmation is open', unchanged());
            R.check('confirm', 'phone: page confirmation identifies the selected code and focuses Cancel',
              (await page.locator('#accept-description').textContent()).includes(e.code) &&
              await page.locator('#accept-cancel').evaluate((el) => el === document.activeElement));
          },
        });
        await sleep(350);
        const cancelledAnchor = await topOf(page, reading.snip);
        R.check('confirm', 'phone: cancel leaves every pending edit, accepted text and version unchanged', unchanged());
        R.check(4, 'phone: cancel keeps reading text at its screen position', cancelledAnchor.found && Math.abs(cancelledAnchor.top - b0.top) <= 2);
        for (const dismiss of ['escape', 'backdrop']) {
          await confirmMarkup(page, () => page.locator(`#doc [data-e="${id}"]`).first().tap(), {
            accept: false, dismiss,
            beforeAnswer: async () => R.check('confirm', `phone: ${dismiss} prompt leaves edit pending`, unchanged()),
          });
          await sleep(350);
          R.check('confirm', `phone: ${dismiss} dismissal preserves every edit and version`, unchanged());
        }
        await confirmMarkup(page, () => page.locator(`#doc [data-e="${id}"]`).first().tap());
        await page.waitForFunction((v) => window.__blabbermark.version > v, v0, { timeout: 5000 }).catch(() => {});
        await sleep(150);
        const b1 = await topOf(page, reading.snip);
        R.check(3, `tap accepts an edit on the touch profile (${e.code})`, !agent.edits().some((x) => x.code === e.code), label);
        R.check(4, `phone: tap-accept keeps the reading text in view`, b1.found && b1.inView, `dy=${(b1.top - b0.top).toFixed(1)}px`);
        const remaining = agent.edits();
        R.check('confirm', 'phone: confirmation accepts exactly the chosen edit; other codes and edits stay unchanged',
          remaining.length === pending.length - 1 &&
          JSON.stringify(remaining) === JSON.stringify(pending.filter((x) => x.code !== e.code)) &&
          agent.text() === proposed && agent.version() === v0 + 1);
        const editAfter = await proposedPosition(page, offset);
        R.check('confirm', 'phone: confirmed markup is gone and its edited text stays at its screen position',
          await page.locator(`#doc [data-e="${id}"]`).count() === 0 &&
          editBefore.found && editBefore.inView && editAfter.found && editAfter.inView &&
          editBefore.char === editAfter.char && Math.abs(editAfter.top - editBefore.top) <= 2,
          JSON.stringify({ code: e.code, editBefore, editAfter }));

        // scroll stability on the phone for an insertion far above
        await stable(4, page, agent, 'phone: large insertion far above', async () => lastVersion(agent.run(['insert', '--after-line', '3', '--text', Array.from({ length: 30 }, (_, i) => `- phone bullet ${i}`).join('\n')])));
      }
      const t5 = await page.evaluate(() => document.querySelectorAll('input, textarea, [contenteditable]').length);
      R.check(5, `${label}: nowhere to type`, t5 === 0);
    }
    const errs = page.__errors;
    R.check(6, `${label}: no page errors`, errs.length === 0, errs.slice(0, 2).join(' | '));
    await page.context().close();
  }
}

// --------------------------------------------------- real document (counts only)

async function realDocument(file) {
  const Q = new Results(true); // print only failures, and with no document text
  const dataDir = path.join(os.homedir(), '.local/share/blabbermark-e2e/data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(dataDir), 0o700);
  const inst = await startInstance({ dataDir });
  const agent = makeAgent(inst.url);
  AGENT = agent;
  const report = {};
  try {
    const statBefore = fs.statSync(file);
    const src = fs.readFileSync(file, 'utf8');
    const copy = path.join(dataDir, 'copy.md'); // private read-only copy; the original is never opened again until the final check
    fs.writeFileSync(copy, src, { mode: 0o400 });
    const loaded = agent.run(['load', copy, '--name', 'real document']);
    report.bytes = src.length;
    report.lines = loaded.totalLines;
    const reader = await openPage('chromium', inst.url + '/', DESKTOP);
    const phone = await openPage('webkit', inst.url + '/', PHONE);
    await scrollToFraction(reader, 0.5);
    await settleReport(reader);
    const { text: rewritten, changes } = scatterRewrite(agent.text(), 29);
    const rw = path.join(dataDir, 'rewrite.md');
    fs.writeFileSync(rw, rewritten, { mode: 0o600 });
    const t0 = Date.now();
    const dy = await stable('real', reader, agent, 'real: whole rewrite', async () => lastVersion(agent.run(['rewrite', rw])), { R: Q });
    report.rewriteMs = Date.now() - t0;
    const edits = agent.edits();
    const maxLen = Math.max(...edits.map((e) => e.oldText.length + e.newText.length));
    report.changes = changes; report.edits = edits.length; report.largestEditChars = maxLen;
    report.noCollapse = edits.length >= changes * 0.9 && maxLen < 400;
    report.codesUnique = new Set(edits.map((e) => e.code)).size === edits.length;
    report.badges = await reader.evaluate(() => document.querySelectorAll('#doc .code').length);
    report.rewriteStable = Math.abs(dy) <= 2;
    // accept by code and by click, codes kept
    const before = Object.fromEntries(edits.map((e) => [e.code, `${e.oldText}→${e.newText}`]));
    const acc = edits.filter((_, i) => i % 5 === 0).map((e) => e.code);
    await settleReport(reader);
    const st = [];
    st.push(await stable('real', reader, agent, 'real: accept many by code', async () => lastVersion(agent.run(['accept', ...acc])), { R: Q }));
    const after = Object.fromEntries(agent.edits().map((e) => [e.code, `${e.oldText}→${e.newText}`]));
    report.acceptByCode = acc.every((c) => !after[c]);
    report.codesKept = Object.entries(after).every(([c, v]) => before[c] === v);
    const inView = agent.this().editsInView;
    const id = await reader.evaluate((c) => document.querySelector(`#doc .code[data-code="${c}"]`).dataset.e, inView[0].code);
    await confirmMarkup(reader, () => reader.locator(`#doc [data-e="${id}"]`).first().click());
    await sleep(900);
    report.clickAccept = !agent.edits().some((e) => e.code === inView[0].code);
    const lines = agent.text().split('\n').length;
    st.push(await stable('real', reader, agent, 'real: large insertion far above', async () => lastVersion(agent.run(['insert', '--after-line', '2', '--text', Array.from({ length: 50 }, (_, i) => `- e2e inserted line ${i}`).join('\n')])), { R: Q }));
    st.push(await stable('real', reader, agent, 'real: large deletion far above', async () => lastVersion(agent.run(['delete', '--lines', '3-52'])), { R: Q }));
    st.push(await stable('real', reader, agent, 'real: accept all above', async () => {
      const tt = agent.this(); return lastVersion(agent.run(['accept', ...agent.edits().filter((e) => e.endLine < tt.viewport.firstLine).map((e) => e.code)]));
    }, { R: Q }));
    await scrollToFraction(phone, 0.6);
    st.push(await stable('real', phone, agent, 'real/phone: insertion far above (phone view)', async () => lastVersion(agent.run(['insert', '--after-line', '2', '--text', '- one more line'])), { R: Q }));
    report.scrollMaxDyPx = Math.max(...st.map(Math.abs));
    report.scrollStable = st.every((d) => Math.abs(d) <= 2);
    const after2 = fs.statSync(file);
    report.originalUntouched = after2.mtimeMs === statBefore.mtimeMs && fs.readFileSync(file, 'utf8') === src;
    report.checksFailed = Q.failed.length;
    await reader.context().close(); await phone.context().close();
  } finally {
    await inst.stop();
    fs.rmSync(path.join(os.homedir(), '.local/share/blabbermark-e2e'), { recursive: true, force: true });
  }
  const pass = report.noCollapse && report.codesUnique && report.badges === report.edits && report.rewriteStable && report.acceptByCode && report.codesKept && report.clickAccept && report.scrollStable && report.originalUntouched;
  R.check('real', `real document: rewrite/codes/accept/scroll (${JSON.stringify(report)})`, pass);
}

// ---------------------------------------------------------------------- main

try {
  await synthetic();
  if (process.env.BLABBERMARK_E2E_REAL_DOC) await realDocument(process.env.BLABBERMARK_E2E_REAL_DOC);
  else console.log('SKIP [real] BLABBERMARK_E2E_REAL_DOC not set');
} catch (e) {
  R.check('crash', 'journey ran to the end', false, e.stack);
} finally {
  await closeBrowsers();
}
console.log('\n# summary by requirement');
for (const [req, x] of R.byReq()) console.log(`${x.fail ? 'FAIL' : 'PASS'} ${req}: ${x.pass} passed, ${x.fail} failed`);
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R.rows, null, 1));
process.exit(R.failed.length ? 1 : 0);
