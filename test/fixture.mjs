// Synthetic markdown fixture (30 KB+) with headings, lists, tables and inline
// formatting. Deterministic; contains no real document content.
const WORDS = ('project delivery schedule milestone vendor client scope service support ' +
  'deliverable review approval payment invoice report system platform data integration ' +
  'testing deployment training handoff timeline budget estimate resource team lead ' +
  'requirement acceptance criteria change request warranty term notice period quarterly ' +
  'monthly weekly status meeting update risk issue mitigation owner contact phase').split(' ');

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

export function makeFixture(seed = 7, targetBytes = 32000) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const sentence = () => {
    const n = 8 + Math.floor(r() * 14);
    const w = [];
    for (let i = 0; i < n; i++) w.push(pick(WORDS));
    if (r() < 0.25) w[2] = `**${w[2]}**`;
    if (r() < 0.15) w[5] = `*${w[5]}*`;
    if (r() < 0.1) w[4] = '`' + w[4] + '`';
    const s = w.join(' ');
    return s[0].toUpperCase() + s.slice(1) + '.';
  };
  const para = () => Array.from({ length: 2 + Math.floor(r() * 4) }, sentence).join(' ');
  const out = ['# Synthetic Services Agreement', '', para(), ''];
  let section = 1;
  while (out.join('\n').length < targetBytes) {
    out.push(`## ${section}. ${pick(WORDS)[0].toUpperCase()}${pick(WORDS).slice(1)} and ${pick(WORDS)}`, '');
    out.push(para(), '');
    if (section % 3 === 0) {
      out.push(`### ${section}.1 Schedule`, '');
      out.push('| Item | Owner | Due | Amount |', '| --- | --- | --- | ---: |');
      for (let i = 0; i < 4 + Math.floor(r() * 4); i++) {
        out.push(`| ${pick(WORDS)} ${pick(WORDS)} | ${pick(WORDS)} team | Week ${1 + Math.floor(r() * 40)} | $${(1000 + Math.floor(r() * 90000)).toLocaleString('en-US')} |`);
      }
      out.push('');
    }
    if (section % 2 === 0) {
      for (let i = 0; i < 3 + Math.floor(r() * 4); i++) out.push(`- ${sentence()}`);
      out.push('');
    } else {
      for (let i = 0; i < 3; i++) out.push(`${i + 1}. ${sentence()}`);
      out.push('');
    }
    out.push(para(), '');
    section++;
  }
  return out.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(makeFixture(Number(process.argv[2] || 7)));
