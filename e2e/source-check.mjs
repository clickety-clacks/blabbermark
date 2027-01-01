// Native operator journey. Runs from either a checkout or an isolated source archive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  // Replace the inventory only inside this disposable candidate. Never exercise
  // the production inventory or infer its plaintext values.
  const fixtureHost = 'fixturebeacon';
  const fixtureDigest = createHash('sha256').update(fixtureHost).digest('hex');
  const originalChecker = readFileSync(checker, 'utf8');
  const syntheticChecker = originalChecker.replace(
    /const privateHostDigests = new Set\(\[[\s\S]*?\]\);/,
    `const privateHostDigests = new Set([${JSON.stringify(fixtureDigest)}]);`);
  assert.notEqual(syntheticChecker, originalChecker, 'disposable inventory substitution must apply');
  writeFileSync(checker, syntheticChecker.replace(
    '// Exact Git-source reference check.',
    'globalThis.fetch = async () => { throw Error("E2E_UNEXPECTED_FETCH"); };\n// Exact Git-source reference check.'));
  const commit = message => { git('add', '.'); git('commit', '--quiet', '-m', message); return git('rev-parse', 'HEAD'); };
  const good = commit('Synthetic valid candidate');
  const goodTree = git('rev-parse', `${good}^{tree}`);
  const check = revision => {
    const result = spawnSync(process.execPath, ['scripts/check-a.mjs', '--commit', revision], { cwd: repo, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, receipt: JSON.parse(result.stdout), stdout: result.stdout, stderr: result.stderr };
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

  // Each shipped surface must reject whole tokens independently, including the
  // actual CLI help rather than an unused source comment. Compounds remain valid.
  const surfaces = ['README.md', 'skills/blabbermark/SKILL.md', 'bin/blabbermark',
    'deploy/blabbermark-cli.sh', 'deploy/blabbermark.service'];
  const appendExample = (surface, example) => {
    const target = path.join(repo, surface);
    const text = readFileSync(target, 'utf8');
    writeFileSync(target, surface === 'bin/blabbermark'
      ? text.replaceAll('process.stdout.write(HELP)', `process.stdout.write(HELP + ${JSON.stringify('\n' + example + '\n')})`)
      : text + '\n' + example + '\n');
  };
  for (const surface of surfaces) {
    git('reset', '--hard', good);
    appendExample(surface, `pre${fixtureHost} ${fixtureHost}post ${fixtureHost}-worker worker_${fixtureHost} ${fixtureHost}9`);
    const allowed = commit('Synthetic compound candidate');
    assert.equal(reusable(check(allowed), allowed), true, 'substrings and compound tokens remain valid');
    for (const example of [fixtureHost, fixtureHost.toUpperCase(), `(${fixtureHost}),`]) {
      git('reset', '--hard', good);
      appendExample(surface, example);
      const rejected = commit('Synthetic whole-token candidate');
      const result = check(rejected);
      // Check redaction before any receipt can be used as assertion diagnostics.
      assert.equal(JSON.stringify(result.receipt).toLowerCase().includes(fixtureHost), false,
        'failure receipt must not expose the synthetic host');
      assert.equal(result.status, 1);
      assert.equal(result.receipt.ok, false);
      assert.equal(result.receipt.commit, rejected);
      assert.equal(result.receipt.tree, git('rev-parse', `${rejected}^{tree}`));
      assert.ok(result.receipt.verification.errors.some(e => e.surface === surface &&
        e.reference === '[redacted]' && e.reason === 'protected host inventory match'));
      assert.equal(reusable(result, rejected), false);
    }
  }
  // Overlapping URL and missing-link diagnostics must also redact the match.
  git('reset', '--hard', good);
  appendExample('README.md', `http://${fixtureHost}/guide\n[Fixture](public/${fixtureHost}.md)`);
  const overlapping = commit('Synthetic overlapping diagnostics');
  const overlap = check(overlapping);
  assert.equal(JSON.stringify(overlap.receipt).toLowerCase().includes(fixtureHost), false,
    'overlapping diagnostics must not expose the synthetic host');
  assert.equal(overlap.status, 1);
  assert.ok(overlap.receipt.verification.errors.some(e => e.reference === 'public/[redacted].md'));
  assert.ok(overlap.receipt.verification.errors.some(e => e.reference === 'http://[redacted]/guide'));
  assert.ok(!JSON.stringify(overlap.receipt).includes('E2E_UNEXPECTED_FETCH'));
  console.log('PASS synthetic whole tokens on all covered surfaces, case/punctuation, compound acceptance and redacted diagnostics');
  git('reset', '--hard', good);

  // Run the normal outer checker against committed children that cannot return
  // JSON. Child output is untrusted even when the child exits successfully.
  const normalChecker = readFileSync(checker, 'utf8');
  const stdoutMarker = 'SYNTHETIC_CHILD_STDOUT_MARKER';
  const stderrMarker = 'SYNTHETIC_CHILD_STDERR_MARKER';
  for (const [finish, exit, signal] of [
    ['process.exit(0);', 0, 'none'],
    ['process.exit(7);', 7, 'none'],
    ["process.kill(process.pid, 'SIGTERM');", 'unavailable', 'SIGTERM'],
  ]) {
    git('reset', '--hard', good);
    writeFileSync(checker, `process.stdout.write(${JSON.stringify(stdoutMarker)});\n` +
      `process.stderr.write(${JSON.stringify(stderrMarker)});\n${finish}\n`);
    const crashed = commit('Synthetic invalid child verifier');
    // The selected commit supplies the child; the operator still invokes the
    // genuine outer checker from the checkout, not the synthetic child script.
    writeFileSync(checker, normalChecker);
    const result = check(crashed);
    for (const marker of [stdoutMarker, stderrMarker]) {
      assert.equal((result.stdout + result.stderr).includes(marker), false,
        'outer checker must not emit child markers on either stream');
    }
    assert.equal(result.status, 1);
    assert.deepEqual(result.receipt, { check: 'A', ok: false,
      error: `Candidate verifier did not produce JSON (exit ${exit}, signal ${signal}). Child output omitted.` });
    assert.equal(result.stderr, '');
    assert.equal(reusable(result, crashed), false);
  }
  console.log('PASS malformed child JSON and failed/signaled children omit both output streams and fail closed');
  git('reset', '--hard', good);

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
