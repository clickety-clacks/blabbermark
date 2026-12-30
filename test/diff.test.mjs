import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSeq, diffTexts } from '../src/diff.mjs';
import { Doc, mapOffset } from '../src/doc.mjs';
import { makeFixture } from './fixture.mjs';

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

function lcs(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  return dp[0][0];
}

test('diffSeq reconstructs and is minimal', () => {
  const r = rng(1);
  for (let t = 0; t < 2000; t++) {
    const a = Int32Array.from({ length: Math.floor(r() * 14) }, () => Math.floor(r() * 4));
    const b = Int32Array.from({ length: Math.floor(r() * 14) }, () => Math.floor(r() * 4));
    const hunks = diffSeq(a, b);
    const out = []; let p = 0, eq = 0;
    for (const [a0, a1, b0, b1] of hunks) { for (let i = p; i < a0; i++) { out.push(a[i]); eq++; } for (let j = b0; j < b1; j++) out.push(b[j]); p = a1; }
    for (let i = p; i < a.length; i++) { out.push(a[i]); eq++; }
    assert.deepEqual(out, Array.from(b));
    assert.equal(eq, lcs(a, b));
  }
});

function applyHunks(a, b, hunks) {
  let out = '', p = 0;
  for (const h of hunks) { out += a.slice(p, h.a0) + b.slice(h.b0, h.b1); p = h.a1; }
  return out + a.slice(p);
}

// Scatter word-level changes through a document.
function mutate(text, r, count) {
  const words = [...text.matchAll(/[A-Za-z]{4,}/g)];
  const picks = new Set();
  while (picks.size < Math.min(count, words.length)) picks.add(Math.floor(r() * words.length));
  let out = text;
  for (const i of [...picks].sort((x, y) => y - x)) {
    const m = words[i];
    const kind = r();
    const rep = kind < 0.4 ? m[0].toUpperCase() + 'revised' : kind < 0.7 ? '' : m[0] + ' plus extra words';
    out = out.slice(0, m.index) + rep + out.slice(m.index + m[0].length);
  }
  return out;
}

test('whole-document replacement on 30KB+ yields granular edits quickly', () => {
  const base = makeFixture(3, 34000);
  assert.ok(base.length > 30000);
  const r = rng(9);
  const revised = mutate(base, r, 60);
  const t0 = performance.now();
  const doc = new Doc();
  doc.load(base);
  const [res] = doc.applyOps([{ document: revised }]);
  const ms = performance.now() - t0;
  assert.equal(doc.proposed, revised);
  assert.ok(doc.edits.length >= 50, `expected many edits, got ${doc.edits.length}`);
  for (const e of doc.edits) {
    assert.ok(e.e - e.s < 200 && e.text.length < 200, `edit too large: ${JSON.stringify(doc.base.slice(e.s, e.e))} -> ${JSON.stringify(e.text)}`);
  }
  assert.equal(new Set(doc.edits.map((e) => e.code)).size, doc.edits.length);
  assert.equal(res.createdCodes.length, doc.edits.length);
  assert.ok(ms < 2000, `took ${ms}ms`);
});

test('diffTexts of a full rewrite stays granular and correct', () => {
  const a = makeFixture(4, 31000);
  const b = makeFixture(5, 31000);
  const hunks = diffTexts(a, b);
  assert.equal(applyHunks(a, b, hunks), b);
  assert.ok(hunks.length > 50);
});

test('targeted replace is one edit; codes survive neighbours being added and accepted', () => {
  const doc = new Doc();
  doc.load('Alpha beta gamma delta.\n\nEpsilon zeta eta theta.\n\nIota kappa lambda mu.\n');
  const [r1] = doc.applyOps([{ find: 'beta gamma delta', replace: 'beta GAMMA delta plus' }]);
  assert.equal(r1.action, 'created');
  assert.equal(doc.edits.length, 1);
  const [r2] = doc.applyOps([{ find: 'Iota kappa', replace: 'Iota KAPPA' }]);
  const [r3] = doc.applyOps([{ find: 'zeta', replace: 'ZETA' }]);
  assert.equal(doc.edits.length, 3);
  assert.deepEqual(doc.edits.map((e) => e.code), [r1.code, r3.code, r2.code]);
  const before = doc.proposed;
  doc.accept([r3.code]);
  assert.equal(doc.proposed, before);
  assert.deepEqual(doc.edits.map((e) => e.code), [r1.code, r2.code]);
  assert.ok(doc.base.includes('ZETA'));
  // Revising a pending edit keeps its code.
  const [r4] = doc.applyOps([{ find: 'GAMMA delta plus', replace: 'GAMMA delta plus more' }]);
  assert.equal(r4.code, r1.code);
  assert.equal(r4.action, 'updated');
});

test('changing pending text back to the accepted wording removes the edit', () => {
  const doc = new Doc();
  doc.load('One two three four.\n');
  doc.applyOps([{ find: 'two three', replace: 'deux trois' }]);
  assert.equal(doc.edits.length, 1);
  const [r] = doc.applyOps([{ find: 'deux trois', replace: 'two three' }]);
  assert.equal(r.action, 'reverted');
  assert.equal(doc.edits.length, 0);
  assert.equal(doc.proposed, doc.base);
  // Whole-document revert too.
  doc.applyOps([{ find: 'four', replace: 'FOUR' }, { find: 'One', replace: 'Uno' }]);
  assert.equal(doc.edits.length, 2);
  doc.applyOps([{ document: 'One two three four.\n' }]);
  assert.equal(doc.edits.length, 0);
});

test('whole-document replacement keeps codes of untouched pending edits', () => {
  const base = makeFixture(11, 31000);
  const doc = new Doc();
  doc.load(base);
  const [a] = doc.applyOps([{ find: 'Synthetic Services', replace: 'Synthetic Consulting Services' }]);
  const mid = doc.proposed;
  const revised = mutate(mid.replace('Synthetic Consulting Services', '\u0000'), rng(2), 20).replace('\u0000', 'Synthetic Consulting Services');
  doc.applyOps([{ document: revised }]);
  assert.equal(doc.proposed, revised);
  assert.ok(doc.edits.some((e) => e.code === a.code && e.text.includes('Consulting')));
});

test('random operation sequences keep the model consistent', () => {
  const r = rng(42);
  for (let round = 0; round < 40; round++) {
    const doc = new Doc();
    doc.load(makeFixture(round, 4000));
    for (let step = 0; step < 25; step++) {
      const p = doc.proposed;
      const k = r();
      if (k < 0.45) {
        const a = Math.floor(r() * p.length);
        const b = Math.min(p.length, a + Math.floor(r() * 40));
        const text = r() < 0.3 ? '' : 'w' + Math.floor(r() * 1000) + (r() < 0.2 ? '\n' : ' ');
        doc.applyOps([{ start: a, end: b, replace: text }]);
        assert.equal(doc.proposed, p.slice(0, a) + text + p.slice(b));
      } else if (k < 0.6) {
        const revised = mutate(p, r, 5);
        doc.applyOps([{ document: revised }]);
        assert.equal(doc.proposed, revised);
      } else if (k < 0.8 && doc.edits.length) {
        const e = doc.edits[Math.floor(r() * doc.edits.length)];
        doc.accept([e.code]);
        assert.equal(doc.proposed, p);
      } else if (doc.edits.length) {
        // Revert a random pending edit by writing the accepted text back.
        const info = doc.editInfo(doc.edits[Math.floor(r() * doc.edits.length)]);
        doc.applyOps([{ start: info.start, end: info.end, replace: info.oldText }]);
      }
      const codes = doc.edits.map((e) => e.code);
      assert.equal(new Set(codes).size, codes.length);
      for (let i = 1; i < doc.edits.length; i++) assert.ok(doc.edits[i - 1].e <= doc.edits[i].s);
      for (const e of doc.edits) assert.ok(doc.base.slice(e.s, e.e) !== e.text);
    }
  }
});

test('mapOffset shifts positions after a change and clamps inside it', () => {
  const steps = [[[10, 20, 5]]];
  assert.equal(mapOffset(5, steps), 5);
  assert.equal(mapOffset(25, steps), 20);
  assert.equal(mapOffset(15, steps), 10);
  assert.equal(mapOffset(10, [[[10, 10, 4]]]), 14);
  assert.equal(mapOffset(10, [[[10, 10, 4]]], true), 10);
});
