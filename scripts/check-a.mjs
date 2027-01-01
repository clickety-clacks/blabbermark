#!/usr/bin/env node
// Exact Git-source reference check. No service or document-state access.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('Usage: node scripts/check-a.mjs --commit COMMIT\nPrints a JSON receipt; exit 0 passes references, exit 1 fails. Exports only committed bytes to a disposable directory. Does not install, test, deploy or release.');
  process.exit(0);
}
if (args[0] !== '--verify-export') {
  let scratch;
  try {
    if (args.length !== 2 || args[0] !== '--commit') throw Error('Use --commit COMMIT (or --help)');
    const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).trim();
    const commit = git('rev-parse', '--verify', '--end-of-options', `${args[1]}^{commit}`);
    const tree = git('rev-parse', `${commit}^{tree}`);
    scratch = mkdtempSync(path.join(tmpdir(), 'blabbermark-check-a-'));
    const candidate = path.join(scratch, 'candidate');
    const home = path.join(scratch, 'home');
    mkdirSync(candidate); mkdirSync(home);
    const archive = execFileSync('git', ['-C', root, 'archive', '--format=tar', commit], { maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-', '-C', candidate], { input: archive });
    const result = spawnSync(process.execPath, [path.join(candidate, 'scripts/check-a.mjs'), '--verify-export'], {
      cwd: candidate, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, TMPDIR: scratch },
    });
    let verification;
    try { verification = JSON.parse(result.stdout); }
    catch { throw Error(`Candidate verifier did not produce JSON: ${result.stderr || result.error || result.stdout}`); }
    const ok = result.status === 0 && verification.ok === true;
    console.log(JSON.stringify({ check: 'A', commit, tree, ok, verification }, null, 2));
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ check: 'A', ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
} else {
  const errors = [], references = [];
  const report = (surface, reference, kind) => references.push({ surface, reference, kind });
  const fail = (surface, reference, reason) => errors.push({ surface, reference, reason });
  // These are shipped customer surfaces, not a recursive scan of tests or state.
  const surfaces = ['README.md', 'skills/blabbermark/SKILL.md', 'bin/blabbermark', 'deploy/blabbermark-cli.sh', 'deploy/blabbermark.service'];
  const required = [...surfaces, 'LICENSE', 'package.json', 'package-lock.json', 'src/server.mjs', 'public/index.html', 'public/app.js', 'public/app.css', 'scripts/check-a.mjs'];
  for (const file of required) {
    if (!existsSync(path.join(root, file))) fail('candidate', file, 'missing shipped reference');
    else report('candidate', file, 'shipped file');
  }
  const read = file => existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), 'utf8') : '';
  const cli = read('bin/blabbermark');
  const server = read('src/server.mjs');
  const commands = new Set([...cli.matchAll(/case '([^']+)'/g)].map(m => m[1]).concat(['help']));
  const flags = new Set([...cli.matchAll(/flags(?:\.([a-z]+)|\['([^']+)'\])/g)].map(m => m[1] || m[2]).concat([...cli.matchAll(/textArg\(flags, '([^']+)'/g)].map(m => m[1]), ['url', 'help', 'with-file', 'text-file']));
  const serverFlags = new Set([...server.matchAll(/a === '(--[^']+)'/g)].map(m => m[1]));
  const exampleFlags = new Set(['bg', 'https', 'set-path', 'user', 'now', 'skill', 'file']); // Optional network/service/harness installation examples.
  const slug = text => text.toLowerCase().replace(/[^\w\-\s]/g, '').trim().replace(/\s/g, '-');
  const help = spawnSync(process.execPath, ['bin/blabbermark', '--help'], { cwd: root, encoding: 'utf8' });
  for (const surface of surfaces) {
    const text = surface === 'bin/blabbermark' ? help.stdout || '' : read(surface);
    // Markdown local links, including heading fragments, resolve relative to the source.
    for (const m of text.matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
      const target = m[1];
      if (/^https?:/.test(target)) continue;
      const [file, fragment] = target.split('#');
      const resolved = path.resolve(path.dirname(path.join(root, surface)), decodeURIComponent(file || path.basename(surface)));
      if (!resolved.startsWith(root + path.sep) || !existsSync(resolved)) fail(surface, target, 'missing local link');
      else if (fragment && ![...readFileSync(resolved, 'utf8').matchAll(/^#+\s+(.+)$/gm)].some(h => slug(h[1]) === fragment)) fail(surface, target, 'missing heading anchor');
      else report(surface, target, 'local link');
    }
    for (const m of text.matchAll(/--([a-z][a-z-]*)/g)) {
      const flag = m[1];
      if (flags.has(flag) || serverFlags.has(`--${flag}`) || flag === 'commit') report(surface, m[0], 'implemented product flag');
      else if (exampleFlags.has(flag)) report(surface, m[0], 'external installation example flag (not a product dependency)');
      else fail(surface, m[0], 'unresolved documented flag');
    }
    // Repository paths remain paths even inside shell examples or prose code spans.
    for (const m of text.matchAll(/(?<![\w/-])(?:src|public|bin|deploy|skills|scripts|test|e2e)\/[\w./-]+/g)) {
      const ref = m[0].replace(/\.$/, '');
      // ~/src/blabbermark and %h/src/blabbermark are installation placeholders.
      if (text.slice(Math.max(0, m.index - 3), m.index).match(/(?:~\/|%h\/|ME\/)$/)) { report(surface, ref, 'installation placeholder'); continue; }
      if (ref.startsWith('src/blabbermark')) { report(surface, ref, 'installation placeholder'); continue; }
      if (!existsSync(path.join(root, ref))) fail(surface, ref, 'missing repository path');
      else report(surface, ref, 'repository path');
    }
    const snippets = [...text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)].map(m => m[1]);
    for (const block of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) snippets.push(...block[1].split('\n'));
    if (surface === 'bin/blabbermark') snippets.push(...[...text.matchAll(/^\s*blabbermark[^\n]+/gm)].map(m => m[0]));
    for (const snippet of snippets) for (const m of snippet.matchAll(/(?:^\s*|\|\s*)blabbermark[ \t]+([a-z][a-z-]*)\b([^\n]*)/g)) {
      const command = m[1];
      if (!commands.has(command)) fail(surface, command, 'unknown CLI command');
      else report(surface, command, 'CLI command');
      for (const f of m[2].matchAll(/--([a-z][a-z-]*)/g)) {
        if (!flags.has(f[1])) fail(surface, `--${f[1]}`, 'unknown CLI flag');
        else report(surface, `--${f[1]}`, 'CLI flag');
      }
      if (command === 'highlight' || command === 'highlights') {
        const sub = m[2].trim().split(/\s/)[0];
        if (sub && !['add', 'list', 'remove', 'rm', 'delete', 'clear'].includes(sub)) fail(surface, sub, 'unknown highlight subcommand');
      }
    }
    for (const m of text.matchAll(/https?:\/\/[^\s`'";)]+/g)) {
      const ref = m[0];
      if (ref.includes('<') || ref.includes('${')) { report(surface, ref, 'user URL placeholder'); continue; }
      try {
        const url = new URL(ref);
        if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) { report(surface, ref, 'default/example loopback (not contacted)'); continue; }
        if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname) || /\.(local|internal|ts\.net)$/.test(url.hostname)) { fail(surface, ref, 'private topology in customer reference'); continue; }
        const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
        await response.body?.cancel();
        if (!response.ok) fail(surface, ref, `public URL returned ${response.status}`);
        else report(surface, ref, 'public URL resolved');
      } catch (e) { fail(surface, ref, `public URL unresolved: ${e.message}`); }
    }
    for (const m of text.matchAll(/\b[a-z]{1,12}_[a-f0-9]{8}(?:-[a-f0-9-]+)?\b|\/(?:home|Users)\/[A-Za-z0-9_.-]+/g)) fail(surface, m[0], 'internal identifier or personal absolute path');
  }
  // Relative source imports and page assets must also exist in the export.
  for (const directory of ['src', 'public']) for (const file of readdirSync(path.join(root, directory))) {
    const surface = `${directory}/${file}`;
    const text = read(surface);
    const refs = [...text.matchAll(/^import .*? from ['"]([^'"]+)['"]/gm)].map(m => m[1]);
    if (file.endsWith('.html')) refs.push(...[...text.matchAll(/(?:src|href)="([^"#]+)"/g)].map(m => m[1]));
    for (const ref of refs) {
      if (!ref.startsWith('.') && !file.endsWith('.html')) continue; // npm/node imports handled separately.
      if (!existsSync(path.resolve(root, directory, ref))) fail(surface, ref, 'missing source import or page asset');
      else report(surface, ref, 'source import or page asset');
    }
  }
  // Verify actual CLI help without starting the service or installing dependencies.
  if (help.status !== 0 || !help.stdout.includes('blabbermark')) fail('bin/blabbermark', '--help', 'CLI help failed');
  for (const flag of (read('deploy/blabbermark.service').match(/^ExecStart=.*$/m)?.[0].match(/--[a-z-]+/g) || [])) if (!serverFlags.has(flag)) fail('deploy/blabbermark.service', flag, 'server flag not implemented');
  const pkg = JSON.parse(read('package.json') || '{}');
  const lock = JSON.parse(read('package-lock.json') || '{}');
  for (const [name, version] of Object.entries(pkg.dependencies || {})) {
    if (lock.packages?.[`node_modules/${name}`]?.version !== version) fail('package-lock.json', name, 'dependency does not match package.json');
    else report('package.json', `${name}@${version}`, 'locked npm dependency; npm ci remains required');
  }
  console.log(JSON.stringify({ ok: errors.length === 0, references, errors }, null, 2));
  process.exitCode = errors.length ? 1 : 0;
}
