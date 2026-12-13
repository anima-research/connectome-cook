/** Host mode installs connectome-host from its committed bun.lock, like the
 * docker ch-deps stage. Real Bun, offline: dependencies are local `file:`
 * directories committed in the fixture host, so no registry is involved. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function install(extra: string[] = []) {
  return spawnSync(realBun, [resolve('bin/cook'), 'install', recipe, '--out', out, '--ch-repo', repo, '--ch-ref', 'main', '--no-prompts', '--yes', ...extra], {
    encoding: 'utf8', env: { ...process.env, PATH: shim + ':' + process.env.PATH },
  });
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
  expect(r.stderr).toContain('If it reports "lockfile had changes, but lockfile is frozen"');
  expect(r.stderr).not.toContain('E_HOST_LOCKFILE_STALE');
});

test('drift diagnostic compares every declared section and returns nothing for an unreadable lock', () => {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { a: '^2' }, devDependencies: { c: '1' } }));
  writeFileSync(join(repo, 'bun.lock'), '{ "lockfileVersion": 1, "workspaces": { "": { "dependencies": { "a": "^1", "b": "1", }, }, }, }');
  expect(hostLockfileDrift(repo)).toEqual([
    'dependencies.a: package.json "^2", bun.lock "^1"',
    'dependencies.b in bun.lock but not package.json',
    'devDependencies.c "1" not in bun.lock',
  ]);
  writeFileSync(join(repo, 'bun.lock'), 'not a lockfile');
  expect(hostLockfileDrift(repo)).toBeUndefined();
});

test('--host-dependency edits package.json on purpose, so only that install re-resolves', () => {
  expect(hostInstallArgs(false)).toEqual(['install', '--frozen-lockfile']);
  expect(hostInstallArgs(true)).toEqual(['install']);
  const plan = { sources: [], localExtensions: [], recipePath: recipe } as unknown as InstallPlan;
  const base = { installDir: out, noPrompts: true, yes: true, chRepoUrl: repo, chRef: 'main', allowIncompleteTemplates: false };
  expect(planHostActions(plan, base).clones[0]!.buildCommand).toBe('bun install --frozen-lockfile');
  const pinned = planHostActions(plan, { ...base, hostDependencies: [`x=/tmp/x.tgz#sha256=${'0'.repeat(64)}`] });
  expect(pinned.clones[0]!.buildCommand).toBe('bun install');
});
