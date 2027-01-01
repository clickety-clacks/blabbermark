// Native operator journey. Runs from either a checkout or an isolated source archive.
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'blabbermark-source-journey-'));
const repo = path.join(scratch, 'source');
try {
  cpSync(source, repo, { recursive: true, filter: p => !path.relative(source, p).split(path.sep).some(part => ['.git', 'node_modules', 'out', 'org-e2e'].includes(part)) });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'E2E fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'E2E fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
  }).trim();
  git('init', '--quiet');
  // Synthetic candidates have no external network dependency. Retain the actual
  // checker, CLI, local paths, dependency lock and assets; only public URL examples
  // are replaced by a classified loopback example in the documentation/templates.
  for (const file of ['README.md', 'skills/blabbermark/SKILL.md', 'deploy/blabbermark-cli.sh', 'deploy/blabbermark.service']) {
    const target = path.join(repo, file);
    writeFileSync(target, readFileSync(target, 'utf8').replace(/https?:\/\/[^\s`'";)]+/g, 'http://127.0.0.1:4395'));
  }
  // Instrument only the disposable candidate: a fetch attempt must fail locally
  // with a distinct diagnostic, so private-reference cases never contact a host.
  const checker = path.join(repo, 'scripts/check-a.mjs');
  writeFileSync(checker, readFileSync(checker, 'utf8').replace(
    '// Exact Git-source reference check.',
    'globalThis.fetch = async () => { throw Error("E2E_UNEXPECTED_FETCH"); };\n// Exact Git-source reference check.'));
  const commit = message => { git('add', '.'); git('commit', '--quiet', '-m', message); return git('rev-parse', 'HEAD'); };
  const good = commit('Synthetic valid candidate');
  const goodTree = git('rev-parse', `${good}^{tree}`);
  const check = revision => {
    const result = spawnSync(process.execPath, ['scripts/check-a.mjs', '--commit', revision], { cwd: repo, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, receipt: JSON.parse(result.stdout) };
  };
  // These are the README's manual receipt criteria, not a deployment command.
  const reusable = (result, candidate) => result.status === 0 && result.receipt.ok === true &&
    result.receipt.commit === git('rev-parse', candidate) && result.receipt.tree === git('rev-parse', `${candidate}^{tree}`);
  const first = check(good);
  assert.equal(first.status, 0, JSON.stringify(first.receipt));
  assert.equal(first.receipt.check, 'A');
  assert.equal(first.receipt.commit, good);
  assert.equal(first.receipt.tree, goodTree);
  assert.equal(reusable(first, good), true);
  assert.equal(first.receipt.verification.ok, true);
  assert.ok(first.receipt.verification.references.length > 0);
  console.log('PASS valid committed candidate and exact commit/tree receipt');

  const readme = path.join(repo, 'README.md');
  const privateUrls = [
    'http://fixture-host/guide',
    'http://fixture-node.internal/guide',
    'http://fixture-node.ts.net/<document>',
    'http://100.64.0.1/guide',
    'http://169.254.1.1/guide',
    'http://[fd00::1]/guide',
  ];
  writeFileSync(readme, readFileSync(readme, 'utf8') + [
    '', '[Broken fixture](public/absent-e2e-fixture.md)',
    '`blabbermark status --raw`', // --raw is valid for text, not status.
    ...privateUrls,
    'fixture-bare.internal',
    '/root/e2e-fixture.md', '',
  ].join('\n'));
  const broken = commit('Synthetic broken candidate reference');
  const failed = check(broken);
  assert.equal(failed.status, 1);
  assert.equal(failed.receipt.ok, false);
  assert.equal(failed.receipt.commit, broken);
  assert.equal(failed.receipt.tree, git('rev-parse', `${broken}^{tree}`));
  assert.ok(failed.receipt.verification.errors.some(e => e.reference === 'public/absent-e2e-fixture.md'));
  const errors = failed.receipt.verification.errors;
  assert.ok(errors.some(e => e.reference === '--raw' && e.reason.includes('status')));
  for (const url of privateUrls) {
    assert.ok(errors.some(e => e.reference === url && e.reason.includes('not contacted')),
      `private URL must be refused before fetch: ${url}`);
  }
  assert.ok(errors.some(e => e.reference === 'fixture-bare.internal' && e.reason.includes('private hostname')));
  assert.ok(errors.some(e => e.reference === '/root/e2e-fixture.md' && e.reason.includes('personal absolute path')));
  assert.ok(!JSON.stringify(failed.receipt).includes('E2E_UNEXPECTED_FETCH'), 'no fetch attempt for private references');
  assert.equal(reusable(failed, broken), false);
  console.log('PASS broken references, wrong-command flag and private topology fail with candidate-bound diagnostics before network access');

  // HEAD now differs and the worktree differs again. Selection must use the
  // committed candidate's verifier and references, not either current state.
  writeFileSync(readme, 'Uncommitted unrelated checkout\n');
  const selected = check(good);
  assert.equal(selected.status, 0, JSON.stringify(selected.receipt));
  assert.equal(selected.receipt.commit, good);
  assert.equal(selected.receipt.tree, goodTree);
  assert.equal(reusable(selected, good), true);
  assert.equal(reusable(first, broken), false);
  assert.equal(reusable({ ...first, receipt: { ...first.receipt, tree: failed.receipt.tree } }, good), false);
  assert.equal(reusable({ ...first, receipt: { ...first.receipt, commit: broken } }, good), false);
  console.log('PASS explicit older candidate ignores checkout; stale/mismatched receipts fail manual matching');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
