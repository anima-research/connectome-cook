/** Host mode installs connectome-host from its committed bun.lock, like the
 * docker ch-deps stage. Real Bun, offline: dependencies are local `file:`
 * directories committed in the fixture host, so no registry is involved. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hostInstallArgs, hostLockfileDrift, planHostActions } from './backends/host.js';
import type { InstallPlan } from './plan.js';

let dir: string, repo: string, out: string, recipe: string, shim: string, bunLog: string;
const realBun = process.execPath;
function git(...args: string[]) { return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim(); }
function writePackage(dependencies: Record<string, string>) {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synthetic-host', version: '1.0.0', dependencies }, null, 2));
}
/** Let the shimmed Bun write bun.lock for the current package.json, then commit everything. */
function lockAndCommit(message: string) {
  execFileSync(realBun, ['install', '--offline'], { cwd: repo, stdio: 'pipe', env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, 'cache') } });
  git('add', '-A'); git('commit', '-m', message);
}
function install(extra: string[] = [], ref = 'main') {
  return spawnSync(realBun, [resolve('bin/cook'), 'install', recipe, '--out', out, '--ch-repo', repo, '--ch-ref', ref, '--no-prompts', '--yes', ...extra], {
    encoding: 'utf8', env: { ...process.env, PATH: shim + ':' + process.env.PATH },
  });
}
/** A Bun shim that reports `version` and otherwise runs the real Bun offline. */
function bunReporting(version: string) {
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\n`
    + `if [ "$1" = --version ]; then echo ${version}; exit 0; fi\n`
    + `exec env BUN_INSTALL_CACHE_DIR='${join(dir, 'cache')}' '${realBun}' "$@" --offline\n`);
}
function bunCalls(): string[] {
  return existsSync(bunLog) ? readFileSync(bunLog, 'utf8').trim().split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cook-frozen-')); repo = join(dir, 'host'); mkdirSync(repo);
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  for (const name of ['dep', 'dep2']) {
    mkdirSync(join(repo, 'vendor', name), { recursive: true });
    writeFileSync(join(repo, 'vendor', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writePackage({ dep: 'file:./vendor/dep' });
  lockAndCommit('Host with committed lockfile');
  out = join(dir, 'install'); recipe = join(dir, 'recipe.json'); bunLog = join(dir, 'bun-calls');
  writeFileSync(recipe, JSON.stringify({ name: 'Fixture', agent: { systemPrompt: 'Test' } }));
  shim = join(dir, 'bin'); mkdirSync(shim);
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\nexec env BUN_INSTALL_CACHE_DIR='${join(dir, 'cache')}' '${realBun}' "$@" --offline\n`);
  chmodSync(join(shim, 'bun'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('previews and runs a frozen install that leaves the committed bun.lock untouched', () => {
  const committed = git('show', 'HEAD:bun.lock');
  const r = install(); if (r.status) console.error(r.stdout, r.stderr);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('then run: bun install --frozen-lockfile');
  expect(bunCalls()).toEqual(['install --frozen-lockfile']);
  expect(readFileSync(join(out, 'app/bun.lock'), 'utf8')).toBe(committed + '\n');
  expect(existsSync(join(out, 'app/node_modules/dep/package.json'))).toBe(true);
});

test('refuses a bun.lock that is out of date with package.json, names the drift, and does not rewrite it', () => {
  // A dependency added upstream without regenerating the lockfile.
  writePackage({ dep: 'file:./vendor/dep', dep2: 'file:./vendor/dep2' });
  git('commit', '-am', 'Add dep2 without relocking');
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_LOCKFILE_STALE');
  expect(r.stderr).toContain('dependencies.dep2 "file:./vendor/dep2" not in bun.lock');
  expect(r.stderr).toContain(`choose a --ch-ref whose bun.lock matches its package.json, or regenerate bun.lock (\`bun install\`) and commit it to ${repo}`);
  expect(bunCalls()).toEqual(['install --frozen-lockfile']);
  // The failed checkout is removed and no lock claims it; nothing was resolved behind the operator's back.
  expect(existsSync(join(out, 'app'))).toBe(false);
  expect(existsSync(join(out, 'connectome.lock'))).toBe(false);
});

test('refuses a host that commits no lockfile, before running Bun', () => {
  git('rm', '-q', 'bun.lock'); git('commit', '-m', 'Drop lockfile');
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_LOCKFILE_MISSING');
  expect(r.stderr).toContain('commits no bun.lock');
  expect(bunCalls()).toEqual([]);
  expect(existsSync(join(out, 'app'))).toBe(false);
});

test('a missing lockfile is refused whatever package.json declares', () => {
  git('rm', '-q', 'bun.lock');
  const manifests: Array<[string, unknown]> = [
    ['no dependencies', { name: 'synthetic-host', version: '1.0.0', dependencies: {} }],
    ['optional peer only', { name: 'synthetic-host', peerDependencies: { 'nonexistent-example-peer': '*' }, peerDependenciesMeta: { 'nonexistent-example-peer': { optional: true } } }],
  ];
  for (const [message, manifest] of manifests) {
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest)); git('commit', '-qam', message);
    const r = install();
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('E_HOST_LOCKFILE_MISSING');
    expect(bunCalls()).toEqual([]);
    expect(existsSync(join(out, 'app'))).toBe(false);
  }
  // Unparseable manifest: still refused by the lockfile rule, not left for Bun.
  writeFileSync(join(repo, 'package.json'), '{ not json'); git('commit', '-qam', 'Broken manifest');
  const broken = install();
  expect(broken.status).toBe(3);
  expect(broken.stderr).toContain('E_HOST_LOCKFILE_MISSING');
  expect(bunCalls()).toEqual([]);
});

test('the rule is only that a bun.lock or bun.lockb file exists', () => {
  // Bun judges the contents; this shim stands in for a Bun that accepts them.
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\nexit 0\n`);
  git('rm', '-q', 'bun.lock'); writeFileSync(join(repo, 'bun.lockb'), 'binary lockfile stand-in');
  git('add', 'bun.lockb'); git('commit', '-qm', 'Binary lockfile');
  const binary = install(); if (binary.status) console.error(binary.stdout, binary.stderr);
  expect(binary.status).toBe(0);
  expect(bunCalls()).toEqual(['install --frozen-lockfile']);

  // A directory named bun.lock is not a lockfile.
  rmSync(out, { recursive: true, force: true }); rmSync(bunLog, { force: true });
  git('rm', '-q', 'bun.lockb'); mkdirSync(join(repo, 'bun.lock')); writeFileSync(join(repo, 'bun.lock', 'keep'), '');
  git('add', 'bun.lock'); git('commit', '-qm', 'Directory, not a lockfile');
  const dirLock = install();
  expect(dirLock.status).toBe(3);
  expect(dirLock.stderr).toContain('E_HOST_LOCKFILE_MISSING');
  expect(bunCalls()).toEqual([]);
});

test('any other frozen-install failure names the command and the lockfile case', () => {
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\nexit 7\n`);
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_INSTALL: bun install --frozen-lockfile failed');
  expect(r.stderr).toContain('If it reported only "lockfile had changes, but lockfile is frozen"');
  expect(r.stderr).not.toContain('E_HOST_LOCKFILE_STALE');
});

test('drift diagnostic compares every declared section and returns nothing for an unreadable lock', () => {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { a: '^2' }, devDependencies: { c: '1' } }));
  writeFileSync(join(repo, 'bun.lock'), '{ "lockfileVersion": 1, "workspaces": { "": { "dependencies": { "a": "^1", "b": "1", }, }, }, }');
  expect(hostLockfileDrift(repo)).toEqual({
    names: ['dependencies.b in bun.lock but not package.json', 'devDependencies.c "1" not in bun.lock'],
    ranges: ['dependencies.a: package.json "^2", bun.lock "^1"'],
  });
  writeFileSync(join(repo, 'bun.lock'), 'not a lockfile');
  expect(hostLockfileDrift(repo)).toBeUndefined();
});

test('--host-dependency edits package.json on purpose, so only that install re-resolves', () => {
  expect(hostInstallArgs(false)).toEqual(['install', '--frozen-lockfile']);
  expect(hostInstallArgs(true)).toEqual(['install']);
  const plan = { sources: [], localExtensions: [], walks: [], recipePath: recipe } as unknown as InstallPlan;
  const base = { installDir: out, noPrompts: true, yes: true, chRepoUrl: repo, chRef: 'main', allowIncompleteTemplates: false };
  expect(planHostActions(plan, base).clones[0]!.buildCommand).toBe('bun install --frozen-lockfile');
  const pinned = planHostActions(plan, { ...base, hostDependencies: [`x=/tmp/x.tgz#sha256=${'0'.repeat(64)}`] });
  expect(pinned.clones[0]!.buildCommand).toBe('bun install');
});

test('R1-1 a refused ref change keeps the working host checkout and its node_modules', () => {
  const good = git('rev-parse', 'HEAD');
  expect(install().status).toBe(0);
  const app = join(out, 'app'), committed = readFileSync(join(app, 'bun.lock'), 'utf8');
  git('checkout', '-q', '-b', 'stale');
  writePackage({ dep: 'file:./vendor/dep', dep2: 'file:./vendor/dep2' }); git('commit', '-qam', 'Add dep2 without relocking');
  git('checkout', '-q', '-b', 'no-lockfile', 'main'); git('rm', '-q', 'bun.lock'); git('commit', '-qm', 'Drop lockfile');
  git('checkout', '-q', 'main');
  for (const [ref, code] of [['stale', 'E_HOST_LOCKFILE_STALE'], ['no-lockfile', 'E_HOST_LOCKFILE_MISSING']] as const) {
    const r = install([], ref);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain(code);
    expect(r.stdout + r.stderr).toContain('restored the previous connectome-host checkout');
    // The checkout run.sh starts is the one that was installed, and it still resolves its dependencies.
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: app, encoding: 'utf8' }).trim()).toBe(good);
    expect(readFileSync(join(app, 'bun.lock'), 'utf8')).toBe(committed);
    expect(execFileSync(realBun, ['-e', 'console.log(require.resolve("dep/package.json"))'], { cwd: app, encoding: 'utf8' }).trim())
      .toBe(join(app, 'node_modules/dep/package.json'));
    expect(existsSync(join(out, '.app.cook-previous'))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, 'connectome.lock'), 'utf8')).incomplete).toBe(true);
  }
  // The incomplete lock makes the next run reinstall; the set-aside copy is deleted once it succeeds.
  const again = install(); if (again.status) console.error(again.stdout, again.stderr);
  expect(again.status).toBe(0);
  expect(existsSync(join(out, '.app.cook-previous'))).toBe(false);
  expect(JSON.parse(readFileSync(join(out, 'connectome.lock'), 'utf8')).incomplete).toBeUndefined();
});

test('R1-1 a checkout set aside by an interrupted run is put back, over whatever app/ holds', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app'), aside = join(out, '.app.cook-previous'), lockPath = join(out, 'connectome.lock');
  writeFileSync(join(app, 'working-marker'), 'installed');
  git('checkout', '-q', '-b', 'no-lockfile'); git('rm', '-q', 'bun.lock'); git('commit', '-qm', 'Drop lockfile'); git('checkout', '-q', 'main');
  const interrupt = (partial: boolean) => {
    // What a kill during clone or build leaves: the working checkout set aside, a lock marked incomplete,
    // and app/ either missing or a partial replacement.
    renameSync(app, aside);
    if (partial) { mkdirSync(app); writeFileSync(join(app, 'partial-marker'), 'unfinished'); }
    writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(readFileSync(lockPath, 'utf8')), incomplete: true }));
  };
  for (const partial of [false, true]) {
    interrupt(partial);
    const r = install([], 'no-lockfile');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('E_HOST_LOCKFILE_MISSING');
    expect(readFileSync(join(app, 'working-marker'), 'utf8')).toBe('installed');
    expect(existsSync(join(app, 'partial-marker'))).toBe(false);
    expect(existsSync(join(app, 'node_modules/dep/package.json'))).toBe(true);
    expect(existsSync(aside)).toBe(false);
  }
  // A complete lock next to a set-aside copy, but app/ is not the checkout the lock names (here not a
  // checkout at all): the copy is the rollback, so it is restored and the host reinstalled (R2-3).
  const ok = install(); expect(ok.status).toBe(0);
  renameSync(app, aside); mkdirSync(app); writeFileSync(join(app, 'partial-marker'), 'unfinished');
  const again = install(); if (again.status) console.error(again.stdout, again.stderr);
  expect(again.status).toBe(0);
  expect(again.stdout).not.toContain('unchanged connectome-host');
  expect(existsSync(join(app, 'partial-marker'))).toBe(false);
  expect(existsSync(join(app, 'node_modules/dep/package.json'))).toBe(true);
  expect(existsSync(aside)).toBe(false);
});

/** A `bun --preload` module for bin/cook that injects a filesystem fault. */
function faultPreload(name: string, body: string): string {
  const path = join(dir, `${name}.ts`);
  writeFileSync(path, `import { spyOn } from 'bun:test';\nimport * as fs from 'node:fs';\n${body}\n`);
  return path;
}
function installWith(preload: string, ref = 'main') {
  return spawnSync(realBun, ['--preload', preload, resolve('bin/cook'), 'install', recipe, '--out', out, '--ch-repo', repo, '--ch-ref', ref, '--no-prompts', '--yes'], {
    encoding: 'utf8', env: { ...process.env, PATH: shim + ':' + process.env.PATH },
  });
}

test('R1-1 a failed lock write after the restore does not undo the restore', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app');
  writeFileSync(join(app, 'working-marker'), 'installed');
  git('checkout', '-q', '-b', 'no-lockfile'); git('rm', '-q', 'bun.lock'); git('commit', '-qm', 'Drop lockfile'); git('checkout', '-q', 'main');
  // Publishing connectome.lock fails (EIO) once the set-aside checkout has been renamed back.
  const preload = faultPreload('lock-write-fails-after-restore', `
    const rename = fs.renameSync; let restored = false;
    spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (restored && String(to).endsWith('connectome.lock')) throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
      rename(from, to);
      if (String(from).endsWith('.app.cook-previous')) restored = true;
    });`);
  const r = installWith(preload, 'no-lockfile');
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('E_HOST_LOCKFILE_MISSING');
  expect(r.stderr).toContain('injected EIO');
  expect(readFileSync(join(app, 'working-marker'), 'utf8')).toBe('installed');
  expect(existsSync(join(app, 'node_modules/dep/package.json'))).toBe(true);
  expect(existsSync(join(out, '.app.cook-previous'))).toBe(false);
  // The lock was already marked incomplete before the clone, so the next run reinstalls.
  expect(JSON.parse(readFileSync(join(out, 'connectome.lock'), 'utf8')).incomplete).toBe(true);
  const again = install(); if (again.status) console.error(again.stdout, again.stderr);
  expect(again.status).toBe(0);
  expect(again.stdout).not.toContain('unchanged connectome-host');
});

test('R1-1 a copy left by a failed or killed discard is removed by the next install, including a reuse', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app'), discarded = join(out, '.app.cook-discarded');
  writeFileSync(join(app, 'working-marker'), 'installed');
  git('checkout', '-q', '-b', 'next'); writeFileSync(join(repo, 'new-marker'), 'replacement'); git('add', '-A'); git('commit', '-qm', 'Next');
  git('checkout', '-q', 'main');
  // Deleting the old copy fails, or cook is killed, after part of it is already gone.
  for (const fault of ['throw Object.assign(new Error(\'injected EIO\'), { code: \'EIO\' });', 'process.kill(process.pid, \'SIGKILL\');']) {
    const preload = faultPreload('discard-fails', `
      const rm = fs.rmSync;
      spyOn(fs, 'rmSync').mockImplementation((path, options) => {
        if (String(path).endsWith('.app.cook-discarded') && fs.existsSync(path + '/working-marker')) {
          rm(path + '/working-marker'); ${fault}
        }
        return rm(path, options);
      });`);
    const ref = fault.startsWith('throw') ? 'next' : 'main';
    const failed = installWith(preload, ref);
    expect(failed.status === 0).toBe(false);
    expect(existsSync(discarded)).toBe(true);
    expect(existsSync(join(out, '.app.cook-previous'))).toBe(false);
    // The new host is installed and its lock complete; only the old copy is partly lost.
    expect(existsSync(join(app, 'new-marker'))).toBe(ref === 'next');
    expect(JSON.parse(readFileSync(join(out, 'connectome.lock'), 'utf8')).incomplete).toBeUndefined();
    // The same ref again is a reuse, and still removes the leftover.
    const again = install([], ref); if (again.status) console.error(again.stdout, again.stderr);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('unchanged connectome-host');
    expect(existsSync(discarded)).toBe(false);
    expect(existsSync(join(app, 'new-marker'))).toBe(ref === 'next');
    writeFileSync(join(app, 'working-marker'), 'installed');
  }
});

test('R1-2 refuses a Bun older than the host declares before installing, advising an upgrade', () => {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synthetic-host', version: '1.0.0', engines: { bun: '>=1.4.3' }, dependencies: { dep: 'file:./vendor/dep' } }, null, 2));
  lockAndCommit('Declare engines.bun');
  bunReporting('1.3.14');
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_BUN_VERSION: Bun 1.3.14');
  expect(r.stderr).toContain('engines.bun ">=1.4.3"');
  expect(r.stderr).toContain('upgrade Bun');
  expect(r.stderr).not.toContain('regenerate bun.lock (`bun install`)');
  expect(bunCalls()).toEqual(['--version']);
  expect(existsSync(join(out, 'app'))).toBe(false);

  // A Bun that satisfies the range installs as before.
  rmSync(bunLog, { force: true });
  bunReporting('1.4.4');
  const ok = install(); if (ok.status) console.error(ok.stdout, ok.stderr);
  expect(ok.status).toBe(0);
  expect(bunCalls()).toEqual(['--version', 'install --frozen-lockfile']);
});

test('R1-2 a failed install whose bun.lock matches package.json points at Bun, not at the lockfile', () => {
  // A host that declares no engines.bun, so nothing refuses early; Bun fails the way 1.3.x does on a newer lockfile.
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\n`
    + `if [ "$1" = --version ]; then echo 1.3.14; exit 0; fi\necho 'error: Unknown lockfile version' >&2; exit 1\n`);
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_INSTALL');
  expect(r.stderr).toContain('with Bun 1.3.14');
  expect(r.stderr).toContain('bun.lock declares the same dependency ranges as package.json');
  expect(r.stderr).toContain('If Bun reported "Unknown lockfile version", Bun 1.3.14 is too old to read this lockfile: upgrade Bun');
  expect(r.stderr).not.toContain('E_HOST_LOCKFILE_STALE');
});

test('R1-3 a range-only difference is a possible cause, not a known stale lockfile', () => {
  // Bun accepts a changed range the locked version still satisfies.
  writePackage({ dep: 'file:vendor/dep' }); git('commit', '-qam', 'Respell the range without relocking');
  const ok = install(); if (ok.status) console.error(ok.stdout, ok.stderr);
  expect(ok.status).toBe(0);
  // When Bun then fails for another reason (a registry outage, say), cook does not blame the lockfile.
  rmSync(out, { recursive: true, force: true });
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bunLog}'\necho 'error: ConnectionRefused' >&2; exit 1\n`);
  const r = install();
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('E_HOST_INSTALL');
  expect(r.stderr).not.toContain('E_HOST_LOCKFILE_STALE');
  expect(r.stderr).toContain('possible cause: bun.lock records other ranges than package.json (dependencies.dep: package.json "file:vendor/dep", bun.lock "file:./vendor/dep")');
});

test('R1-5 warns when a kept host checkout has a bun.lock that differs from its commit', () => {
  expect(install().status).toBe(0);
  const kept = install(); expect(kept.status).toBe(0);
  expect(kept.stdout).toContain('unchanged connectome-host');
  expect(kept.stdout + kept.stderr).not.toContain('differs from');
  // An install made before frozen installs could have rewritten the lockfile.
  writeFileSync(join(out, 'app/bun.lock'), readFileSync(join(out, 'app/bun.lock'), 'utf8') + '\n');
  const rewritten = install(); expect(rewritten.status).toBe(0);
  expect(rewritten.stdout).toContain('unchanged connectome-host');
  expect(rewritten.stdout + rewritten.stderr).toContain(`${join(out, 'app')}/bun.lock differs from connectome-host commit`);
});

test('R2-1 the rewritten-lockfile warning prints an in-place repair that keeps the rest of app/', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app');
  mkdirSync(join(app, 'output')); writeFileSync(join(app, 'output/product.txt'), 'agent product');
  writeFileSync(join(app, 'bun.lock'), readFileSync(join(app, 'bun.lock'), 'utf8') + '\n');
  writeFileSync(join(app, 'bun.lockb'), 'stray lockfile the commit does not have');
  const warned = install(); expect(warned.status).toBe(0);
  const text = warned.stdout + warned.stderr;
  const repair = `cd '${app}' && git checkout -- 'bun.lock' && rm 'bun.lockb' && bun install --frozen-lockfile`;
  expect(text).toContain(`To install exactly the committed versions in place, run: ${repair} (with the bun cook uses).`);
  expect(text).toContain(`Do not delete ${app} to reinstall: in the default layout it also holds the agent's input/ and output/, mcpl-servers*.json and logs/.`);
  // The printed repair works, with the Bun cook uses, and leaves the agent's files alone.
  execFileSync('/bin/sh', ['-c', repair], { env: { ...process.env, PATH: shim + ':' + process.env.PATH }, stdio: 'pipe' });
  expect(readFileSync(join(app, 'output/product.txt'), 'utf8')).toBe('agent product');
  const repaired = install(); if (repaired.status) console.error(repaired.stdout, repaired.stderr);
  expect(repaired.status).toBe(0);
  expect(repaired.stdout).toContain('unchanged connectome-host');
  expect(repaired.stdout + repaired.stderr).not.toContain('differs from');
  expect(readFileSync(join(app, 'output/product.txt'), 'utf8')).toBe('agent product');
  expect(existsSync(join(app, 'node_modules/dep/package.json'))).toBe(true);
});

test('R2-1 with selected engines the printed repair binds bun and node like cook, not the inherited PATH', () => {
  // A lifecycle script runs node: cook resolves it through .cook-engines/bin, so the repair must too.
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synthetic-host', version: '1.0.0', engines: { bun: '>=1.4.3', node: '>=22.12.0' },
    dependencies: { dep: 'file:./vendor/dep' }, scripts: { postinstall: 'node lifecycle > node-used' } }, null, 2));
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\nnode-used\n');
  execFileSync(realBun, ['install', '--offline', '--ignore-scripts'], { cwd: repo, stdio: 'pipe', env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, 'cache') } });
  git('add', '-A'); git('commit', '-m', 'Host whose postinstall runs node');
  const selectedNode = join(dir, 'selected-node'), unvalidated = join(dir, 'unvalidated');
  writeFileSync(selectedNode, '#!/bin/sh\nif [ "$1" = --version ]; then echo v22.12.0; else echo SELECTED_NODE; fi\n'); chmodSync(selectedNode, 0o755);
  mkdirSync(unvalidated);
  writeFileSync(join(unvalidated, 'node'), '#!/bin/sh\necho UNVALIDATED_NODE >&2\nexit 42\n'); chmodSync(join(unvalidated, 'node'), 0o755);
  // The operator's inherited PATH finds a conflicting node first.
  const env = { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, 'cache'), PATH: unvalidated + ':' + shim + ':' + process.env.PATH };
  const selected = (): ReturnType<typeof spawnSync> => spawnSync(realBun, [resolve('bin/cook'), 'install', recipe, '--out', out, '--ch-repo', repo, '--ch-ref', 'main',
    '--no-prompts', '--yes', '--bun-path', realBun, '--node-path', selectedNode], { encoding: 'utf8', env });
  const first = selected(); if (first.status) console.error(first.stdout, first.stderr);
  expect(first.status).toBe(0);
  const app = join(out, 'app');
  expect(readFileSync(join(app, 'node-used'), 'utf8').trim()).toBe('SELECTED_NODE');
  rmSync(join(app, 'node-used'));
  writeFileSync(join(app, 'bun.lock'), readFileSync(join(app, 'bun.lock'), 'utf8') + '\n');
  const warned = selected(); expect(warned.status).toBe(0);
  const text = String(warned.stdout) + String(warned.stderr);
  // Run the repair exactly as printed, under the operator's PATH.
  const printed = /in place, run: (.*?)\. Do not delete /.exec(text)?.[1] ?? '';
  const repaired = spawnSync('/bin/sh', ['-c', printed], { encoding: 'utf8', env });
  if (repaired.status) console.error(printed, repaired.stdout, repaired.stderr);
  expect(repaired.stderr).not.toContain('UNVALIDATED_NODE');
  expect(repaired.status).toBe(0);
  expect(readFileSync(join(app, 'node-used'), 'utf8').trim()).toBe('SELECTED_NODE');
  expect(printed).toBe(`cd '${app}' && git checkout -- 'bun.lock' && PATH='${join(out, '.cook-engines/bin')}'"\${PATH:+:\$PATH}" '${realBun}' install --frozen-lockfile`);
  const after = selected(); expect(after.status).toBe(0);
  expect(String(after.stdout) + String(after.stderr)).not.toContain('differs from');
});

test('R2-2 the restore warning says the next install reinstalls the host from scratch, replacing app/', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app');
  mkdirSync(join(app, 'output')); writeFileSync(join(app, 'output/product.txt'), 'agent product');
  git('checkout', '-q', '-b', 'no-lockfile'); git('rm', '-q', 'bun.lock'); git('commit', '-qm', 'Drop lockfile'); git('checkout', '-q', 'main');
  const refusedRun = install([], 'no-lockfile');
  expect(refusedRun.status).toBe(3);
  expect(refusedRun.stdout + refusedRun.stderr).toContain(`restored the previous connectome-host checkout at ${app}; connectome.lock stays marked incomplete, `
    + `so the next cook install reinstalls the host from scratch, even at the same --ch-ref, and replaces ${app} with everything in it `
    + "(in the default layout that includes the agent's input/ and output/, mcpl-servers*.json and logs/: copy what you need out first)");
  expect(readFileSync(join(app, 'output/product.txt'), 'utf8')).toBe('agent product');
  // As the warning says: going back to the ref that worked reinstalls, and app/output goes with the old checkout.
  const back = install(); if (back.status) console.error(back.stdout, back.stderr);
  expect(back.status).toBe(0);
  expect(back.stdout).not.toContain('unchanged connectome-host');
  expect(existsSync(join(app, 'output/product.txt'))).toBe(false);
});

test('R2-3 a copy left when cook is killed after publishing a complete lock is discarded, not restored', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app'), aside = join(out, '.app.cook-previous'), lockPath = join(out, 'connectome.lock');
  git('checkout', '-q', '-b', 'next'); writeFileSync(join(repo, 'new-marker'), 'replacement'); git('add', '-A'); git('commit', '-qm', 'Next');
  git('checkout', '-q', 'main');
  // Killed between publishing the complete lock and discarding the copy it replaced.
  const preload = faultPreload('killed-before-discard', `
    const rename = fs.renameSync;
    spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.app.cook-previous') && String(to).endsWith('.app.cook-discarded')) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    });`);
  const killed = installWith(preload, 'next');
  expect(killed.signal).toBe('SIGKILL');
  expect(existsSync(aside)).toBe(true);
  expect(JSON.parse(readFileSync(lockPath, 'utf8')).incomplete).toBeUndefined();
  expect(JSON.parse(readFileSync(lockPath, 'utf8')).connectomeHost.commit).toBe(git('rev-parse', 'next'));
  const again = install([], 'next'); if (again.status) console.error(again.stdout, again.stderr);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain('unchanged connectome-host');
  expect(again.stdout + again.stderr).toContain('removed the previous connectome-host checkout an interrupted install had not discarded');
  expect(existsSync(join(app, 'new-marker'))).toBe(true);
  expect(existsSync(aside)).toBe(false);
  expect(existsSync(join(out, '.app.cook-discarded'))).toBe(false);

  // The same leftover next to an app/ that is not at the locked commit is still the rollback copy.
  const killedBack = installWith(preload, 'main');
  expect(killedBack.signal).toBe('SIGKILL');
  expect(existsSync(aside)).toBe(true);
  execFileSync('git', ['checkout', '-q', 'next'], { cwd: app, stdio: 'pipe' });
  const restored = install(); if (restored.status) console.error(restored.stdout, restored.stderr);
  expect(restored.status).toBe(0);
  expect(restored.stdout + restored.stderr).toContain('restored the connectome-host checkout an interrupted install had set aside');
  expect(restored.stdout).not.toContain('unchanged connectome-host');
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: app, encoding: 'utf8' }).trim()).toBe(git('rev-parse', 'main'));
  expect(existsSync(aside)).toBe(false);
});

test('R2-3 when the restore cannot mark a lock this attempt published incomplete, it removes the lock', () => {
  expect(install().status).toBe(0);
  const app = join(out, 'app'), lockPath = join(out, 'connectome.lock');
  writeFileSync(join(app, 'working-marker'), 'installed');
  git('checkout', '-q', '-b', 'next'); writeFileSync(join(repo, 'new-marker'), 'replacement'); git('add', '-A'); git('commit', '-qm', 'Next');
  git('checkout', '-q', 'main');
  // Stands in for a --layout marker write failing after the complete lock is published:
  // publishing succeeds but reports EIO, and the restore's incomplete-lock write then fails too.
  const preload = faultPreload('double-write-fault', `
    const rename = fs.renameSync; let setAside = false, lockWrites = 0;
    spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.app.cook-previous')) setAside = true;
      if (setAside && String(to).endsWith('connectome.lock') && ++lockWrites === 1) rename(from, to);
      if (setAside && String(to).endsWith('connectome.lock')) throw Object.assign(new Error('injected EIO ' + lockWrites), { code: 'EIO' });
      return rename(from, to);
    });`);
  const failed = installWith(preload, 'next');
  expect(failed.status === 0).toBe(false);
  expect(failed.stderr).toContain('injected EIO 1');
  expect(failed.stderr).toContain('injected EIO 2');
  expect(failed.stdout + failed.stderr).toContain('could not mark connectome.lock incomplete, so removed it');
  expect(readFileSync(join(app, 'working-marker'), 'utf8')).toBe('installed');
  expect(existsSync(lockPath)).toBe(false);
  // No lock, so the next run reinstalls rather than keeping the old checkout under the new commit.
  const again = install([], 'next'); if (again.status) console.error(again.stdout, again.stderr);
  expect(again.status).toBe(0);
  expect(again.stdout).not.toContain('unchanged connectome-host');
  expect(existsSync(join(app, 'new-marker'))).toBe(true);
});

test('R2-6 an engines.bun that is present but empty or not a string is reported, not taken as any Bun', () => {
  bunReporting('1.3.14');
  for (const [range, said] of [['', 'empty'], ['  ', 'empty'], [1, 'not a string (number)'], [null, 'not a string (null)']] as const) {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synthetic-host', version: '1.0.0', engines: { bun: range }, dependencies: { dep: 'file:./vendor/dep' } }, null, 2));
    git('commit', '-qam', `engines.bun ${JSON.stringify(range)}`);
    rmSync(out, { recursive: true, force: true });
    const r = install(); if (r.status) console.error(r.stdout, r.stderr);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toContain(`connectome-host's engines.bun at ${git('rev-parse', 'HEAD').slice(0, 12)} is ${said}, so it cannot be compared; Bun was not checked`);
  }
});

test('R2-7 a Bun that satisfies engines.bun is not blamed, and an interrupted install is reported as interrupted', () => {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synthetic-host', version: '1.0.0', engines: { bun: '>=1.4.3' }, dependencies: { dep: 'file:./vendor/dep' } }, null, 2));
  git('commit', '-qam', 'Declare engines.bun');
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.4; exit 0; fi\necho 'error: ConnectionRefused' >&2; exit 1\n`);
  const failed = install();
  expect(failed.status).toBe(3);
  expect(failed.stderr).toContain('E_HOST_INSTALL: bun install --frozen-lockfile failed');
  expect(failed.stderr).toContain('with Bun 1.4.4');
  expect(failed.stderr).not.toContain('Unknown lockfile version');
  // The frozen install runs in the allowlisted build environment, like every build.
  expect(failed.stderr).toContain('Otherwise fix the reported problem (network, registry) and re-run; if an operator environment setting is needed, select its name with COOK_PASS_ENV.');
  // Ctrl-C reaches Bun and the shell running it through the process group; this shim signals both.
  writeFileSync(join(shim, 'bun'), `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.4; exit 0; fi\n`
    + `[ "$(ps -o comm= -p $PPID)" = sh ] && kill -INT $PPID\nkill -INT $$\nsleep 5\n`);
  const interrupted = install();
  expect(interrupted.status).toBe(3);
  expect(interrupted.stderr).toContain('E_HOST_INSTALL: bun install --frozen-lockfile was interrupted (SIGINT) with Bun 1.4.4; re-run cook install.');
  expect(interrupted.stderr).not.toContain('Unknown lockfile version');
  expect(interrupted.stderr).not.toContain('regenerate bun.lock');
});
