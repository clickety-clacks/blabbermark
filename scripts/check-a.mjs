#!/usr/bin/env node
// Exact Git-source reference check. No service or document-state access.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
// SHA-256 of lowercase host tokens, maintained with the release reference inventory.
// Keep plaintext inventory and matched tokens out of source and receipts.
const privateHostDigests = new Set([
  "2c8c4f00dee0bb25cb5cda2ef243456e7fa9a11dbb37a24b159d3c35177a0393",
  "34831eccb70007e3ed06bb8ba0e2c80e661c440d09fb6513c96cd1fdeb5c57cc",
  "425f582e5c8a6b5a980f2cfe36b5f057b8052c7ba70ff2c9802c8f5ccf2178af",
  "833dc869548f1c4cf789a9fed733def2aae92697070cb31066b883ea6f91d4aa",
  "8b3d8d8d557b66d3a2524117171e1ad4cb6affb18b29f5ef2196755736d649ef",
  "b6ff9914366deb5d4d4a43d7d44c85ec462977d28600694816168ff707ade897",
  "c0d93ea09e20eb4c5ca5b8f26dead01bd67c5599fadc8ceb44ba7e24d48722fc",
  "c6c2307ac025abfed680cb646bc38ca3c3d6e02662a0f2faa143dcff22268a49",
  "c9bc5884fe86a6255d97633cb65e61d4a73f7eca69206fdfdc692d5bc6c6ec67",
  "d2f447346a412ee95872a46a3e2fa1348d08af52ff6ab3edd4dc48ed30c8660a",
  "e5f3fb38acf855bcada5710aad0bb6ef29e18a4a71e646df138d4e0fa88c66c2",
  "fe05771a3d1c86c1f2849cb099d8f5377f65e461ba999dbacf8337cdd501743e"
]);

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
    catch { throw Error(`Candidate verifier did not produce JSON (exit ${result.status ?? 'unavailable'}, signal ${result.signal ?? 'none'}). Child output omitted.`); }
    const ok = result.status === 0 && verification.ok === true;
    console.log(JSON.stringify({ check: 'A', commit, tree, ok, verification }, null, 2));
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ check: 'A', ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
} else {
  const errors = [], references = [];
  const redact = value => value.replace(/[A-Za-z0-9_-]+/g, token =>
    privateHostDigests.has(createHash('sha256').update(token.toLowerCase()).digest('hex')) ? '[redacted]' : token);
  const report = (surface, reference, kind) => references.push({ surface: redact(surface), reference: redact(reference), kind });
  const fail = (surface, reference, reason) => errors.push({ surface: redact(surface), reference: redact(reference), reason: redact(reason) });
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
  const flagNames = source => new Set([
    ...[...source.matchAll(/flags(?:\.([a-z]+)|\['([^']+)'\])/g)].map(m => m[1] || m[2]),
    ...[...source.matchAll(/textArg\(flags, '([^']+)'/g)].flatMap(m => [m[1], `${m[1]}-file`]),
  ]);
  const targetFlags = flagNames(cli.slice(cli.indexOf('function target('), cli.indexOf('async function call(')));
  const commandFlags = new Map();
  const cases = [...cli.slice(cli.indexOf('switch (cmd)')).matchAll(/case '([^']+)':([\s\S]*?)(?=case '[^']+':|default:)/g)];
  let aliases = [];
  for (const m of cases) {
    aliases.push(m[1]);
    if (!m[2].trim()) continue;
    const supported = flagNames(m[2]);
    if (m[2].includes('target(flags)')) for (const f of targetFlags) supported.add(f);
    supported.add('url'); supported.add('help');
    for (const alias of aliases) commandFlags.set(alias, supported);
    aliases = [];
  }
  const privateHost = raw => {
    const host = raw.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host.includes(':')) return /^(?:f[cd]|fe[89ab])/.test(host) || host.startsWith('::ffff:') || host === '::';
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const [a, b] = host.split('.').map(Number);
      return a === 10 || a === 127 || a === 0 || a === 169 && b === 254 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 100 && b >= 64 && b <= 127;
    }
    return !host.includes('.') || /\.(?:local|internal|lan|home\.arpa|ts\.net)$/.test(host);
  };
  const serverFlags = new Set([...server.matchAll(/a === '(--[^']+)'/g)].map(m => m[1]));
  const exampleFlags = new Set(['bg', 'https', 'set-path', 'user', 'now', 'skill', 'file']); // Optional network/service/harness installation examples.
  const slug = text => text.toLowerCase().replace(/[^\w\-\s]/g, '').trim().replace(/\s/g, '-');
  const help = spawnSync(process.execPath, ['bin/blabbermark', '--help'], { cwd: root, encoding: 'utf8' });
  for (const surface of surfaces) {
    const text = surface === 'bin/blabbermark' ? help.stdout || '' : read(surface);
    for (const token of text.match(/[A-Za-z0-9_-]+/g) || []) {
      if (privateHostDigests.has(createHash('sha256').update(token.toLowerCase()).digest('hex'))) {
        fail(surface, '[redacted]', 'protected host inventory match');
      }
    }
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
      let supported = commandFlags.get(command) || new Set(['url', 'help']);
      if (['highlight', 'highlights'].includes(command) && /^(?:list|clear|remove|rm|delete)\b/.test(m[2].trim())) supported = new Set(['url', 'help']);
      for (const f of m[2].matchAll(/--([a-z][a-z-]*)/g)) {
        if (!supported.has(f[1])) fail(surface, `--${f[1]}`, `flag is not implemented for ${command}`);
        else report(surface, `--${f[1]}`, 'CLI flag');
      }
      if (command === 'highlight' || command === 'highlights') {
        const sub = m[2].trim().split(/\s/)[0];
        if (sub && !['add', 'list', 'remove', 'rm', 'delete', 'clear'].includes(sub)) fail(surface, sub, 'unknown highlight subcommand');
      }
    }
    for (const m of text.matchAll(/https?:\/\/[^\s`'";)]+/g)) {
      const ref = m[0];
      const authority = ref.match(/^https?:\/\/([^/]+)/)?.[1] || '';
      // Only wholly substituted hosts are examples. A path placeholder never
      // exempts a named host from topology classification.
      if (/^<[^<>]+>(?:\.<[^<>]+>)*(?:\.ts\.net)?(?::\d+)?$/.test(authority)) { report(surface, ref, 'user URL host placeholder'); continue; }
      try {
        let url = new URL(ref);
        if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) { report(surface, ref, 'default/example loopback (not contacted)'); continue; }
        let response;
        const visited = new Set();
        while (true) {
          if (privateHost(url.hostname)) throw Error('private topology in customer reference (not contacted)');
          if (visited.has(url.href)) throw Error('redirect cycle');
          visited.add(url.href);
          response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
          await response.body?.cancel();
          if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
            url = new URL(response.headers.get('location'), url);
          } else break;
        }
        if (!response.ok) fail(surface, ref, `public URL returned ${response.status}`);
        else report(surface, ref, 'public URL resolved');
      } catch (e) { fail(surface, ref, `public URL unresolved: ${e.message}`); }
    }
    for (const m of text.matchAll(/\b[a-z0-9][a-z0-9.-]*\.(?:ts\.net|local|internal|lan|home\.arpa)\b/gi)) {
      fail(surface, m[0], 'private hostname in customer reference');
    }
    for (const m of text.matchAll(/\b[a-z]{1,12}_[a-f0-9]{8}(?:-[a-f0-9-]+)?\b|\/(?:home|Users)\/[A-Za-z0-9_.-]+|\/root(?:\/[^\s`'";)]+)?/g)) fail(surface, m[0], 'internal identifier or personal absolute path');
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
