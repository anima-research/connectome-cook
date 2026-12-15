import { PinnedCommands } from '../pinned-commands.js';
import { applyHostDependencies, assertHostDependencyReinstall, parseHostDependencies, preflightHostDependencies, verifyHostDependencyResolutions, type LockedHostDependency } from '../host-dependency.js';
/**
 * Host backend — materializes an InstallPlan directly onto the operator's
 * machine instead of into a docker image. This is the "link against the
 * existing mess on the machine" mode: components build against locally
 * discovered paths (requirements), local extensions are used in place, and
 * the result is a directory an operator can run without docker.
 *
 * Layout (mirrors the container layout so the overlay machinery — which
 * thinks in terms of `inContainerPath` — applies verbatim, just rebased):
 *
 *   <installDir>/
 *     app/                     # connectome-host checkout, bun install --frozen-lockfile'd
 *     app/extensions/<name>/   # git-sourced extensions
 *     <repo-basename>/         # MCP source checkouts (mirrors /<basename>)
 *     recipes/                 # lowered configurations
 *     .env                     # operator values (shell-sourceable)
 *     run.sh                   # launcher: source .env, cd app, bun src/index.ts
 *     connectome.lock          # record of what was materialized
 *
 * SAFETY: unlike the docker backend (whose install commands run inside a
 * throwaway build container), this backend executes clone/build commands on
 * the operator's machine. The action plan is therefore printed in full and
 * explicitly confirmed before anything runs. Non-interactive runs require
 * --yes; --no-prompts alone refuses.
 *
 * Idempotent reconcile: a component whose url+ref+install match the existing
 * lockfile AND whose target directory exists is skipped. Everything else is
 * re-cloned fresh (rm -rf + clone); a failed build removes its target so a
 * half-built checkout can never satisfy a later reconcile. Local extensions
 * are never copied — the configuration points at the operator's own
 * directory. Sibling-copy sources ARE copied (recipe-adjacent checkout →
 * installDir), mirroring the docker COPY.
 */

import { execFileSync, execSync } from 'node:child_process';
import { accessSync, chmodSync, constants, cpSync, existsSync, lstatSync, readFileSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import promptsLib from 'prompts';
import { assertUnrewrittenSourceUrl, sourceGitEnvironment, processAllowlistEnv, gitEnvironment, gitFailureOutput, privateGitFailureOutput } from '../process-env.js';
import { assertCredentialFreeSourceUrl, sourceLocation } from '../source-url.js';
import { log } from '../log.js';
import type { ExternalServer, GeneratorInput, McpSource } from '../types.js';
import { detectExternalServers, EXTERNAL_LAUNCH_CHECK } from '../source-detector.js';
import type { Recipe } from '../vendor/recipe.js';
import type { InstallPlan } from '../plan.js';
import { generateOverlays } from '../generators/overlay.js';
import { generateSidecarCompose } from '../generators/compose.js';
import { lowerToConfiguration, recipeFilename } from '../configuration.js';
import {
  buildValueBag,
  collectSidecarSecretFiles,
  enforceCompleteTemplates,
  renderRuntimeFiles,
} from './runtime-files.js';
import { serializeCredentialFile } from '../credentials.js';
import {
  LOCKFILE_NAME,
  lockedExternalServers,
  readLockfile,
  writeLockfile,
  type Lockfile,
  type LockedComponent,
  type LockfileV2,
  deploymentRecord,
  fullCommit,
  outputRecords,
  sha256,
  type PublicOutputDigest,
  resolveNpmComponents,
} from '../lockfile.js';
import { applyConnectorState, applyWorkspaceMounts, provisionLayout, type HostLayout, validateLayoutStdio, validateLayoutConsumers } from '../host-layout.js';
import { provisionLayoutDirectory, writePrivateLayoutFile } from '../layout-directory.js';
import { isPathWithin } from '../path-containment.js';
import { renderUserUnit, validateUserUnit } from '../host-unit.js';
import { assertHostEnginePath } from '../host-engine-path.js';
import type { HostEngines, HostEnginePreflight } from '../host-engines.js';
import type { BuildResult } from './docker.js';

export interface HostBackendOptions {
  /** Repeatable name=absolute-archive#sha256=hex inputs. */
  hostDependencies?: string | string[];
  /** Explicitly restore the unmodified host dependency declarations. */
  dropHostDependencies?: boolean;
  /** Export a static user unit under the installation; never install/start it. */
  userUnit?: string;
  /** Opt-in separate configuration, runtime, state, workspace and credential roots. */
  layout?: HostLayout;
  /** Both absolute paths opt into fail-closed host engine validation. */
  bunPath?: string;
  /** Absolute Node path, required together with bunPath. */
  nodePath?: string;
  /** Install root. Default: ~/.connectome/installs/<slug>. */
  installDir: string;
  /** Non-interactive mode (no prompts at all). */
  noPrompts: boolean;
  /** Skip the confirm gate (REQUIRED for non-interactive installs). */
  yes: boolean;
  /** connectome-host clone source. */
  chRepoUrl: string;
  chRef: string;
  /** Pinned connectome-host commit (--pin-refs). */
  chCommit?: string;
  /** Write templated config files even when `${VAR}` references render
   *  empty (default: refuse the install). */
  allowIncompleteTemplates: boolean;
}

export { DEFAULT_CH_REF, DEFAULT_CH_REPO_URL } from '../generators/dockerfile.js';

// ---------------------------------------------------------------------------
// Action planning (pure — unit-testable)
// ---------------------------------------------------------------------------

export interface CloneAction {
  key: string;
  role: 'mcp' | 'extension' | 'connectome-host';
  url: string;
  ref: string;
  /** Pinned commit (--pin-refs): checked out instead of the branch tip. */
  commit?: string;
  /** Absolute host directory the clone lands in. */
  target: string;
  /** Shell command(s) run inside `target` after clone; empty = clone only. */
  buildCommand: string;
  /** connectome-host only: the Bun arguments `buildCommand` displays. */
  installArgs?: string[];
  /** Env var holding a private-clone token, when declared. */
  authSecret?: string;
  sslBypass?: boolean;
}

export interface CopyAction {
  key: string;
  /** Recipe-adjacent checkout to copy from (may not exist yet — checked at
   *  execution with a clear error). */
  from: string;
  target: string;
}

export interface HostActions {
  clones: CloneAction[];
  /** Sibling-copy sources: recipe-adjacent checkout → installDir (mirrors
   *  the docker COPY of an operator-supplied checkout). */
  copies: CopyAction[];
  /** Sources cook skips on host with a reason (npm-global). */
  skipped: Array<{ key: string; reason: string }>;
  /** Extension name → in-place host entry path (local extensions). */
  localExtensionPaths: Map<string, string>;
  /** Host-installed MCP servers; launched as declared. */
  external: ExternalServer[];
}

/** Map a source's container path onto the install dir: `/zulip_mcp` →
 *  `<installDir>/zulip_mcp`, `/app/extensions/x` → `<installDir>/app/extensions/x`. */
export function hostPathFor(installDir: string, inContainerPath: string): string {
  return join(installDir, ...inContainerPath.split('/').filter(Boolean));
}

/** Host-side build command for an install pattern — mirrors the docker
 *  runtimes' semantics (npm.ts / pip.ts / custom.ts). */
export function hostBuildCommand(source: McpSource): string {
  switch (source.install.kind) {
    case 'npm':
      return 'npm install --no-audit --no-fund && npm run build';
    case 'pip-editable':
      return 'python3 -m venv .venv && .venv/bin/pip install --no-cache-dir --upgrade pip && .venv/bin/pip install --no-cache-dir -e .';
    case 'custom':
      return source.install.run.trim();
    default:
      return '';
  }
}

/** Bun arguments for the connectome-host install. Like the docker ch-deps
 *  stage, it installs exactly the host's committed lockfile and never rewrites
 *  it. --host-dependency edits package.json on purpose, so that install must
 *  re-resolve; verifyHostDependencyResolutions then checks the lock it writes. */
export function hostInstallArgs(hostDependencies: boolean): string[] {
  return hostDependencies ? ['install'] : ['install', '--frozen-lockfile'];
}

/** Compute every action the host install would take. Pure. */
export function planHostActions(plan: InstallPlan, options: HostBackendOptions): HostActions {
  const clones: CloneAction[] = [];
  const copies: CopyAction[] = [];
  const skipped: HostActions['skipped'] = [];

  const installArgs = hostInstallArgs(parseHostDependencies(options.hostDependencies).length > 0);
  clones.push({
    key: 'connectome-host',
    role: 'connectome-host',
    url: options.chRepoUrl,
    ref: options.chRef,
    target: join(options.installDir, 'app'),
    buildCommand: ['bun', ...installArgs].join(' '),
    installArgs,
    ...(options.chCommit !== undefined ? { commit: options.chCommit } : {}),
  });

  for (const source of plan.sources) {
    if (source.install.kind === 'npm-global') {
      skipped.push({
        key: source.key,
        reason: 'npm-registry package — `npx -y` fetches it at first spawn on the host (network available; no cold-boot race outside a container)',
      });
      continue;
    }
    if (source.install.kind === 'sibling-copy') {
      // Mirror the docker COPY: the operator keeps a checkout next to the
      // recipe; we copy it under the install dir so the (rebased) overlay
      // paths in the configuration actually exist at runtime.
      const declaringRecipe = source.refs[0]?.recipePath ?? plan.recipePath;
      copies.push({
        key: source.key,
        from: join(dirname(declaringRecipe), source.install.siblingDir),
        target: hostPathFor(options.installDir, source.inContainerPath),
      });
      continue;
    }
    clones.push({
      key: source.key,
      role: source.role === 'extension' ? 'extension' : 'mcp',
      url: source.url,
      ref: source.ref,
      target: hostPathFor(options.installDir, source.inContainerPath),
      buildCommand: hostBuildCommand(source),
      ...(source.commit !== undefined ? { commit: source.commit } : {}),
      ...(source.authSecret !== undefined ? { authSecret: source.authSecret } : {}),
      ...(source.sslBypass !== undefined ? { sslBypass: source.sslBypass } : {}),
    });
  }

  // Local extensions stay in place — the configuration points at the
  // operator's own directory (that's the point of host mode).
  const localExtensionPaths = new Map<string, string>();
  for (const ext of plan.localExtensions) {
    localExtensionPaths.set(ext.name, join(ext.hostDir, ext.entryBasename));
  }

  return { clones, copies, skipped, localExtensionPaths, external: detectExternalServers(plan.walks) };
}

/** Bind the host install command by role, independently of planner ordering. */
export function bindHostEngine(actions: HostActions, bunPath: string): void {
  const host = actions.clones.find(action => action.role === 'connectome-host');
  if (!host) throw new Error('E_HOST_ENGINE_PLAN: connectome-host clone is missing');
  host.buildCommand = [shellQuote(bunPath), ...(host.installArgs ?? hostInstallArgs(false))].join(' ');
}

const HOST_LOCKFILES = ['bun.lock', 'bun.lockb'];
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const LOCKFILE_REMEDY = 'cook installs connectome-host from its committed lockfile and does not rewrite it: '
  + 'choose a --ch-ref whose bun.lock matches its package.json, or regenerate bun.lock (`bun install`) and commit it to';

function dependencyEntries(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Bun's --frozen-lockfile does not refuse a missing lockfile: it resolves
 *  every version afresh and writes nothing. Refuse that here, before Bun runs
 *  and before --host-dependency edits package.json, whatever package.json
 *  declares. A host with no dependencies is therefore not supported: Bun writes
 *  no lockfile for it and refuses a frozen install of a hand-written one. A
 *  bun.lock or bun.lockb file (symlinks followed) is all that is checked; Bun
 *  judges its contents. */
function assertHostLockfile(action: CloneAction, commit: string): void {
  if (HOST_LOCKFILES.some(name => statSync(join(action.target, name), { throwIfNoEntry: false })?.isFile())) return;
  throw new Error(`E_HOST_LOCKFILE_MISSING: connectome-host ${action.url} at ${commit.slice(0, 12)} commits no bun.lock; `
    + `${LOCKFILE_REMEDY} ${action.url}`);
}

/** The Bun on PATH, checked against the checkout's engines.bun. */
export interface HostBunCheck {
  version?: string | undefined;
  range?: string | undefined;
  /** The version was compared with engines.bun (by this check or by engine
   *  preflight) and satisfies it. */
  satisfied?: boolean;
}

/** Compare the Bun the host install will run with the checkout's engines.bun,
 *  before it runs. A Bun too old for the lockfile format ignores bun.lock and
 *  then fails the frozen install as if the lockfile were stale. Selected
 *  engines (--bun-path) are already checked by engine preflight, so this covers
 *  the PATH Bun only. Without a declared range there is nothing to compare;
 *  when the version cannot be read (or semver cannot be loaded) cook warns and
 *  lets Bun report. semver is loaded lazily, as for the other host checks. */
async function checkHostBun(
  action: CloneAction, commit: string, env: NodeJS.ProcessEnv, commands: PinnedCommands | undefined,
): Promise<HostBunCheck> {
  let range: unknown;
  try { range = (JSON.parse(readFileSync(join(action.target, 'package.json'), 'utf8')) as { engines?: { bun?: unknown } } | null)?.engines?.bun; }
  catch { range = undefined; }
  if (range === undefined) return {};
  // semver reads "" as "*"; engine preflight refuses both a non-string and a blank range.
  if (typeof range !== 'string' || !range.trim()) {
    log.warn(`connectome-host's engines.bun at ${commit.slice(0, 12)} is ${typeof range === 'string' ? 'empty' : `not a string (${range === null ? 'null' : typeof range})`}, `
      + 'so it cannot be compared; Bun was not checked');
    return {};
  }
  const output = await bunVersionOutput(action.target, env, commands);
  if (output === undefined) {
    log.warn(`could not run \`bun --version\`: Bun was not checked against connectome-host's engines.bun ${JSON.stringify(range)}`);
    return { range };
  }
  const semver = await import('semver').catch(() => undefined);
  if (!semver) {
    log.warn(`cannot load semver (run bun install in cook's checkout): Bun was not checked against connectome-host's engines.bun ${JSON.stringify(range)}`);
    return { version: output || undefined, range };
  }
  const version = semver.valid(output);
  if (!version || !semver.validRange(range)) {
    log.warn(`cannot compare Bun ${JSON.stringify(output)} with connectome-host's engines.bun ${JSON.stringify(range)}; Bun was not checked`);
    return { version: output || undefined, range };
  }
  if (!semver.satisfies(version, range, { includePrerelease: true })) {
    throw new Error(`E_HOST_BUN_VERSION: Bun ${version} (\`bun\` on PATH) does not satisfy connectome-host's engines.bun `
      + `${JSON.stringify(range)} at ${commit.slice(0, 12)}; upgrade Bun, or select one that satisfies it with --bun-path and --node-path, `
      + 'and re-run. Its bun.lock may be in a format this Bun cannot read: do not regenerate it with this Bun.');
  }
  return { version, range, satisfied: true };
}

/** `bun --version` as the host install would resolve `bun` (same cwd, env and
 *  spawn path); undefined when it cannot be run. */
async function bunVersionOutput(cwd: string, env: NodeJS.ProcessEnv, commands: PinnedCommands | undefined): Promise<string | undefined> {
  try {
    return (commands
      ? await commands.run('bun', ['--version'], cwd, false, env)
      : execSync('bun --version', { cwd, env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] })).trim();
  } catch { return undefined; }
}

/** Differences between package.json and the root workspace of a text bun.lock.
 *  `names` are dependencies one side lists and the other does not: Bun must
 *  change the lockfile for those, so a frozen install cannot succeed. `ranges`
 *  are changed ranges, which Bun accepts when the locked version still
 *  satisfies them. Undefined when there is nothing comparable (bun.lockb,
 *  unreadable). Diagnostic only: Bun itself decides. */
export interface HostLockfileDrift {
  names: string[];
  ranges: string[];
}

export function hostLockfileDrift(checkout: string): HostLockfileDrift | undefined {
  let pkg: Record<string, unknown>, root: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
    const lock = Bun.JSONC.parse(readFileSync(join(checkout, 'bun.lock'), 'utf8')) as { workspaces?: Record<string, Record<string, unknown>> };
    root = lock.workspaces![''] as Record<string, unknown>;
    if (!pkg || typeof pkg !== 'object' || !root || typeof root !== 'object') return undefined;
  } catch { return undefined; }
  const drift: HostLockfileDrift = { names: [], ranges: [] };
  for (const section of DEPENDENCY_SECTIONS) {
    const declared = dependencyEntries(pkg[section]), locked = dependencyEntries(root[section]);
    for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)])) {
      const want = declared[name], have = locked[name];
      if (want === have) continue;
      if (have === undefined) drift.names.push(`${section}.${name} ${JSON.stringify(want)} not in bun.lock`);
      else if (want === undefined) drift.names.push(`${section}.${name} in bun.lock but not package.json`);
      else drift.ranges.push(`${section}.${name}: package.json ${JSON.stringify(want)}, bun.lock ${JSON.stringify(have)}`);
    }
  }
  return drift;
}

function listed(items: string[]): string {
  return items.slice(0, 5).join('; ') + (items.length > 5 ? `; and ${items.length - 5} more` : '');
}

/** Replace a failed frozen install's bare exit status with what the operator
 *  can do. cook does not capture Bun's output, so it names a stale lockfile
 *  only when the files themselves show it (a dependency added or removed
 *  without relocking); anything else is E_HOST_INSTALL with the possible causes. */
function frozenInstallError(action: CloneAction, commit: string, err: unknown, drift: HostLockfileDrift | undefined, bun: HostBunCheck): Error {
  const cause = err instanceof Error ? err.message.split('\n')[0] : String(err);
  // Killed by a signal (Ctrl-C reaches Bun through the process group): no lockfile advice applies.
  const signal = (err as { signal?: unknown } | null)?.signal;
  if (typeof signal === 'string' && signal) {
    return new Error(`E_HOST_INSTALL: bun install --frozen-lockfile was interrupted (${signal})${bun.version ? ` with Bun ${bun.version}` : ''}; re-run cook install.`);
  }
  if (drift?.names.length) {
    return new Error(`E_HOST_LOCKFILE_STALE: bun install --frozen-lockfile failed and connectome-host's bun.lock at ${commit.slice(0, 12)} `
      + `does not list the dependencies its package.json declares (${listed([...drift.names, ...drift.ranges])}); see Bun's output above. `
      + `${LOCKFILE_REMEDY} ${action.url}`);
  }
  const bunName = bun.version ? `Bun ${bun.version}` : 'this Bun';
  const parts = [`E_HOST_INSTALL: bun install --frozen-lockfile failed (${cause})${bun.version ? ` with Bun ${bun.version}` : ''}; see Bun's output above.`];
  if (drift?.ranges.length) parts.push(`A possible cause: bun.lock records other ranges than package.json (${listed(drift.ranges)}), which Bun accepts only when the locked versions still satisfy them.`);
  else if (drift) parts.push('bun.lock declares the same dependency ranges as package.json.');
  // A Bun that satisfies engines.bun is not the one to blame.
  if (!bun.satisfied) {
    parts.push(`If Bun reported "Unknown lockfile version", ${bunName} is too old to read this lockfile: upgrade Bun`
      + `${bun.range ? ` (connectome-host declares engines.bun ${JSON.stringify(bun.range)})` : ''} and do not regenerate bun.lock with it.`);
  }
  parts.push(`If it reported only "lockfile had changes, but lockfile is frozen", ${LOCKFILE_REMEDY} ${action.url}.`);
  parts.push('Otherwise fix the reported problem (network, registry) and re-run; if an operator environment setting is needed, select its name with COOK_PASS_ENV.');
  return new Error(parts.join(' '));
}

function isAccessibleFile(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Render the confirm-gate preview, with advisory checks of external paths. */
export function renderActionPreview(actions: HostActions, options: HostBackendOptions, dependencies: LockedHostDependency[] = [], plan?: Pick<InstallPlan, 'values' | 'walks'>): string {
  const lines: string[] = [];
  lines.push(`Host install plan → ${options.installDir}`);
  lines.push('');
  lines.push('Will clone + build ON THIS MACHINE:');
  for (const c of actions.clones) {
    const refLabel = c.ref && c.ref !== 'main' ? `@${c.ref}` : '';
    lines.push(`  - ${c.url}${refLabel} → ${c.target}`);
    if (c.buildCommand) lines.push(`      then run: ${c.buildCommand}`);
    if (c.authSecret) lines.push(`      (private clone: token from $${c.authSecret})`);
  }
  for (const d of dependencies) lines.push(`  - REPLACE dependency ${d.name} ${d.originalRange} → ${d.packageJsonDelta.direct.after} (sha256 ${d.sha256.slice(0, 12)}…) + same-name ${d.packageJsonDelta.override.section}`);
  for (const c of actions.copies) {
    lines.push(`  - COPY ${c.from} → ${c.target} (sibling checkout)`);
  }
  for (const s of actions.skipped) {
    lines.push(`  - SKIP ${s.key}: ${s.reason}`);
  }
  if (actions.external.length > 0) {
    lines.push('', 'External MCP servers (cook does not fetch, build or copy them):', EXTERNAL_LAUNCH_CHECK);
    for (const { name, command, script, recipePath } of actions.external) {
      lines.push(`  - ${recipeFilename(recipePath)}#${name}: ${command}`);
      if (!isAccessibleFile(command, constants.X_OK)) {
        lines.push(`      warning: command ${JSON.stringify(command)} is missing or not executable`);
      }
      if (script !== undefined && !isAccessibleFile(script, constants.R_OK)) {
        lines.push(`      warning: detected entry point ${JSON.stringify(script)} is missing or not a readable file`);
      }
    }
  }
  if (actions.localExtensionPaths.size > 0) {
    lines.push('');
    lines.push('Local extensions used in place (no copy):');
    for (const [name, path] of actions.localExtensionPaths) {
      lines.push(`  - ${name}: ${path}`);
    }
  }
  lines.push('');
  if (options.layout) {
    const c = options.layout;
    lines.push(`Also writes: ${join(c.config, 'recipes')}/${plan && Object.keys(plan.values).length ? ', ' + join(c.config, '.env') : ''}`);
    lines.push(`Runtime controls: ${['run.sh', LOCKFILE_NAME, 'bunfig.toml', '.cook-layout.json', '.cook-engines/', ...(dependencies.length ? ['host-inputs/'] : []), ...(options.userUnit ? [options.userUnit] : [])].map(name => join(c.runtime, name)).join(', ')}`);
    lines.push(`Host CWD / DATA_DIR: ${c.state}`);
    lines.push(`Agent workspace (relative/default mounts rebased; WORKSPACE_DIR exported): ${c.workspace}`);
    for (const walk of plan?.walks ?? []) {
      if (walk.recipe.modules?.workspace === undefined || walk.recipe.modules.workspace === true) {
        lines.push(`Default mounts for ${walk.path}: input=${join(c.workspace, 'input')} (read-only), products=${join(c.workspace, 'output')} (read-write)`);
      }
    }
    lines.push(`Reserved credentials (no consumer yet): ${c.credentials}`);
  } else lines.push(`Also writes: recipes/, .env, run.sh, ${LOCKFILE_NAME} under the install dir.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/** True when the existing lock says this clone is already materialized at
 *  the same url+ref+install (and, when the action carries a --pin-refs
 *  commit, the same commit) and the target exists — skip it. A component
 *  whose build failed never reaches the lock (and its target is removed on
 *  failure), so a half-built checkout cannot satisfy this check. */
export function isSatisfiedByLock(
  action: CloneAction,
  lock: Lockfile | null,
): boolean {
  if (!lock || lock.incomplete || !existsSync(action.target)) return false;
  if (action.role === 'connectome-host') {
    return lock.connectomeHost.url === action.url
      && lock.connectomeHost.ref === action.ref
      && (action.commit === undefined || lock.connectomeHost.commit === action.commit);
  }
  const entry = lock.components.find((c) => c.key === action.key);
  return !!entry
    && entry.url === action.url
    && entry.ref === action.ref
    && entry.install === (action.buildCommand || 'clone-only')
    && (action.commit === undefined || entry.commit === action.commit);
}

/** Opt-in inputs for one clone+build action. */
interface CloneContext {
  /** Scratch store holding the commit engine preflight inspected. */
  sourceDir?: string | undefined;
  /** Runs once the checkout exists, before anything is written into or installed in it. */
  beforeBuild?: (() => void) | undefined;
  dependencies?: LockedHostDependency[] | undefined;
  onDependencyMutation?: (() => void) | undefined;
  /** Checkout staged by dependency preflight; takes precedence over sourceDir. */
  preparedCheckout?: string | undefined;
  commands?: PinnedCommands | undefined;
  /** Operator-selected Bun for the host install; PATH lookup otherwise. */
  bun?: string | undefined;
  /** Its version, as engine preflight observed it. */
  bunVersion?: string | undefined;
}

/** Execute one clone+build action. Throws on failure; the caller removes
 *  the target on failure so no half-built checkout survives. */
async function executeClone(
  action: CloneAction, values: Record<string, string>, buildEnv: NodeJS.ProcessEnv, context: CloneContext = {},
): Promise<{ commit: string }> {
  const { beforeBuild, dependencies, onDependencyMutation, preparedCheckout, commands } = context;
  // A dependency preflight checkout already holds the inspected commit.
  const sourceDir = preparedCheckout ? undefined : context.sourceDir;
  const env = sourceGitEnvironment(action.url, action.authSecret, values, action.key);
  const git = async (args: string[], cwd?: string, capture = !!action.authSecret): Promise<string> => {
    const command = args[0] === '-c' ? args[2] : args[0];
    if (action.authSecret && (command === 'fetch' || command === 'checkout')) args = [command, '--quiet', ...args.slice(1)];
    // Both network commands run in the target: include its local Git config.
    if (action.authSecret && (args[0] === 'fetch' || args[0] === 'ls-remote')) {
      assertUnrewrittenSourceUrl(action.url, env, action.key, values[action.authSecret], cwd, 'origin');
      // No submodule network operations may inherit this source's credential,
      // even when operator config enables recursive fetches.
      if (args[0] === 'fetch') args = ['fetch', '--no-recurse-submodules', ...args.slice(1)];
      if (action.sslBypass) args = ['-c', 'http.sslVerify=false', ...args];
    }
    try {
      return commands ? await commands.run('git', args, cwd ?? process.cwd(), !capture, env)
        : execFileSync('git', args, { env, cwd, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'] }) ?? '';
    } catch (err) {
      const { status, code } = err as { status?: number; code?: string };
      const output = action.authSecret ? privateGitFailureOutput(err, action.url, values[action.authSecret]) : gitFailureOutput(err);
      throw new Error(`${action.key}: git ${command} failed (${status ?? code ?? 'unknown'}).${output ? '\n' + output : ''}`);
    }
  };
  rmSync(action.target, { recursive: true, force: true });
  mkdirSync(resolve(action.target, '..'), { recursive: true });

  if (preparedCheckout) {
    log.step(`using preflight checkout → ${log.dim(action.target)}`);
    cpSync(preparedCheckout, action.target, { recursive: true });
    // Populate files only after confirmation; preflight reads Git objects, not a worktree.
    await git(['checkout', '--detach', action.commit!], action.target);
  } else {
    const sslArgs = action.sslBypass ? ['-c', 'http.sslVerify=false'] : [];
    log.step(`${sourceDir ? 'materializing inspected host from local scratch for' : 'cloning'} ${log.dim(action.url)}${action.ref !== 'main' ? `@${action.ref}` : ''} → ${log.dim(action.target)}`);
    if (sourceDir) {
      const localGit = (args: string[], step: string) => {
        try { execFileSync('git', args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch { throw new Error(`E_HOST_ENGINE_CLONE: git ${step} failed`); }
      };
      localGit(['clone', '--origin', 'origin', '--no-reject-shallow', '--no-hardlinks', '--branch', 'cook-selected', '--', sourceDir, action.target], 'clone inspected source');
      localGit(['-C', action.target, 'remote', 'set-url', 'origin', action.url], 'set-url origin');
    } else if (action.authSecret) {
      // clone can load target-only conditional config after a cwd-only check.
      // Initialize the real target and origin before ANY authenticated network.
      await git(['init', action.target]);
      await git(['remote', 'add', 'origin', action.url], action.target);
      // A dangling default HEAD can coexist with a usable requested branch/tag.
      // Include that ref, not the entire advertisement (which may exceed the
      // output buffer for large remotes), when discovering the object format.
      const head = await git(['ls-remote', '--symref', 'origin', 'HEAD', action.ref], action.target);
      const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/mi.exec(head)?.[1];
      const advertised = /^([0-9a-f]{40}|[0-9a-f]{64})\t/m.exec(head)?.[1];
      // A full object ID need not itself be advertised (e.g. a pinned ancestor).
      const oid = advertised ?? /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.exec(action.commit ?? action.ref)?.[0];
      const format = oid?.length === 64 ? 'sha256' : oid ? 'sha1' : undefined;
      if (format && (await git(['rev-parse', '--show-object-format'], action.target)).trim() !== format) {
        // No objects have been fetched yet. Git refuses an in-place hash change.
        rmSync(join(action.target, '.git'), { recursive: true, force: true });
        await git(['init', `--object-format=${format}`, action.target]);
        await git(['remote', 'add', 'origin', action.url], action.target);
        // The fetch wrapper repeats the target-local rewrite check after re-init.
      }
      // remote add's refspec fetches all branches.
      // Explicit --tags also brings in tags unreachable from any branch, as
      // clone does, so subsequent branch/tag/SHA checkouts see the same objects.
      await git(['fetch', '--tags', 'origin'], action.target);
      let branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(head)?.[1];
      if (!branch && sha) {
        const matches = (await git(['for-each-ref', `--points-at=${sha}`, '--format=%(refname:strip=3)',
          'refs/remotes/origin/'], action.target)).trim().split('\n').filter(name => name && name !== 'HEAD');
        const preferred = (await git(['symbolic-ref', '--short', 'HEAD'], action.target)).trim();
        branch = matches.find(name => name === preferred) ?? matches.find(name => name === 'master') ?? matches[0];
      }
      if (branch) {
        await git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`], action.target);
        await git(['checkout', '-b', branch, '--track', `refs/remotes/origin/${branch}`], action.target);
      } else if (sha) {
        await git(['checkout', '--detach', sha], action.target);
      } else {
        // With no remote HEAD, clone retains tracking for the local initial
        // branch and checks it out if it exists remotely (without origin/HEAD).
        const initial = (await git(['symbolic-ref', '--short', 'HEAD'], action.target)).trim();
        const remoteBranch = `refs/remotes/origin/${initial}`;
        await git(['config', `branch.${initial}.remote`, 'origin'], action.target);
        await git(['config', `branch.${initial}.merge`, `refs/heads/${initial}`], action.target);
        const refs = (await git(['for-each-ref', '--format=%(refname)', remoteBranch], action.target)).trim().split('\n');
        if (refs.includes(remoteBranch)) await git(['checkout', '-b', initial, '--track', remoteBranch], action.target);
      }
    } else {
      // Public sources retain the existing clone path (including URL aliases).
      await git([...sslArgs, 'clone', action.url, action.target]);
    }
    if (action.commit) {
      // Pinned build: check out the exact SHA the operator resolved at cook
      // time, regardless of where the branch tip has moved since. A refspec
      // pin (refs/merge-requests/*, refs/pull/*) isn't fetched by the plain
      // clone — fetch the ref first so the SHA exists in the object store.
      if (!sourceDir && action.ref.startsWith('refs/')) {
        await git(['fetch', 'origin', action.ref], action.target);
      }
      if (sourceDir) {
        try { execFileSync('git', ['checkout', action.commit], { env, cwd: action.target, stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch { throw new Error('E_HOST_ENGINE_CHECKOUT: git checkout inspected commit failed'); }
      } else {
        await git(['checkout', action.commit], action.target);
      }
    } else if (action.ref && action.ref !== 'main') {
      if (action.ref.startsWith('refs/')) {
        await git(['fetch', 'origin', `${action.ref}:cook-install-checkout`], action.target);
        await git(['checkout', 'cook-install-checkout'], action.target);
      } else {
        await git(['checkout', action.ref], action.target);
      }
    }
  }
  if (sourceDir) {
    try {
      execFileSync('git', ['branch', '-D', 'cook-selected'], { env, cwd: action.target, stdio: 'pipe' });
      execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/cook-selected'], { env, cwd: action.target, stdio: 'pipe' });
    } catch { throw new Error('E_HOST_ENGINE_CLONE: removing synthetic refs failed'); }
  }

  const commit = fullCommit((await git(['rev-parse', 'HEAD'], action.target, true)).trim(), action.key);

  beforeBuild?.();
  const isHost = action.role === 'connectome-host' && !!action.buildCommand;
  let bun: HostBunCheck = {};
  if (isHost) {
    // Both host installs, before --host-dependency edits package.json.
    assertHostLockfile(action, commit);
    // Selected engines were checked against engines.bun by engine preflight.
    if (!context.bun) bun = await checkHostBun(action, commit, buildEnv, commands);
  }
  if (dependencies?.length) {
    applyHostDependencies(action.target, dependencies);
    onDependencyMutation?.();
  }
  if (action.buildCommand) {
    const installArgs = isHost ? action.installArgs ?? hostInstallArgs(!!dependencies?.length) : undefined;
    const frozen = installArgs?.includes('--frozen-lockfile') ?? false;
    log.step(`building ${log.dim(action.target)}: ${action.buildCommand}`);
    // The fixed host build needs no shell: Bun itself must be the direct child
    // so PID-only cancellation stops it, without signaling any helpers.
    try {
      if (commands && installArgs) await commands.run(context.bun ?? 'bun', installArgs, action.target, true, buildEnv);
      else if (commands) await commands.run('/bin/sh', ['-c', action.buildCommand], action.target, true, buildEnv);
      else execSync(action.buildCommand, {
        cwd: action.target,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: buildEnv,
      });
    } catch (error) {
      if (frozen) {
        const drift = hostLockfileDrift(action.target);
        // Name the Bun only where its version is part of the advice.
        if (!drift?.names.length && !bun.version && !context.bun) bun = { ...bun, version: await bunVersionOutput(action.target, buildEnv, commands) };
        // Engine preflight has already checked a selected Bun against engines.bun.
        throw frozenInstallError(action, commit, error, drift, context.bun ? { version: context.bunVersion, satisfied: true } : bun);
      }
      const failure = error as Error & { status?: number; signal?: string; code?: string };
      throw new Error(`${action.key}: build failed: ${failure.message ?? String(error)} (${failure.status ?? failure.signal ?? failure.code ?? 'unknown'}); if an operator environment setting is needed, select its name with COOK_PASS_ENV.`, { cause: error });
    }
  }
  if (dependencies?.length) verifyHostDependencyResolutions(action.target, dependencies);
  return { commit };
}

/** Warn when operator values or recipe defaults address a sidecar by its
 *  compose service name — that resolves inside the docker network only; the
 *  native agent must use the published localhost port instead. */
function warnServiceNameNetworking(
  plan: InstallPlan,
  renderedFiles: Array<{ origin: string; content: string }>,
): void {
  const serviceNames = (plan.parentWalk.recipe.services ?? []).map((s) => s.name);
  if (serviceNames.length === 0) return;
  const hits = new Set<string>();
  const scan = (name: string, value: string | undefined) => {
    if (!value) return;
    for (const svc of serviceNames) {
      if (value.includes(`://${svc}`) || value.includes(`@${svc}:`) || value === svc) {
        hits.add(`${name} → "${value}" (references service "${svc}")`);
      }
    }
  };
  for (const [k, v] of Object.entries(plan.values)) scan(k, v);
  for (const v of plan.envVars) scan(v.name, v.defaultValue);
  // Rendered config bodies too — a baked `redis://kvstore` in a container
  // template is the same trap, one hop removed.
  for (const f of renderedFiles) {
    for (const svc of serviceNames) {
      if (f.content.includes(`://${svc}`) || f.content.includes(`@${svc}:`)) {
        hits.add(`${f.origin} (rendered content references service "${svc}")`);
      }
    }
  }
  for (const hit of hits) {
    log.warn(
      `host networking: ${hit} — compose service names only resolve inside the docker network; ` +
      `the native agent must use the sidecar's published localhost port (e.g. http://localhost:<port>).`,
    );
  }
}

/** Stable comparison of JSON layout declarations, independent of key order. */
function canonical(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** Shell-safe single-quoted value for the sourceable .env. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function renderShellEnvFile(values: Record<string, string>): string {
  const keys = Object.keys(values).sort();
  return keys.map((k) => `export ${k}=${shellQuote(values[k]!)}`).join('\n')
    + (keys.length ? '\n' : '');
}

export const SIDECAR_COMPOSE_FILENAME = 'docker-compose.sidecars.yml';

export interface LauncherEnvsubst {
  /** installDir-relative .tmpl source. */
  tmpl: string;
  /** installDir-relative render target. */
  target: string;
  /** chmod mode (octal string, e.g. "644"). */
  mode: string;
}

export function renderLauncher(
  parentRecipeBasename: string,
  opts: { hasSidecars: boolean; envsubstFiles: LauncherEnvsubst[]; engines?: HostEngines; layout?: HostLayout },
): string {
  const lines = [
    '#!/usr/bin/env bash',
    '# Generated by connectome-cook (host backend). Launches the deployment.',
    'set -euo pipefail',
    'cd "$(dirname "$0")"',
    'if [ -f ' + (opts.layout ? shellQuote(join(opts.layout.config, '.env')) : './.env') + ' ]; then',
    '  set -a; . ' + (opts.layout ? shellQuote(join(opts.layout.config, '.env')) : './.env') + '; set +a',
    'fi',
  ];
  if (opts.engines) {
    // Match selected-engine builds without importing unrelated engine siblings.
    // PWD is the install root here; .env has already been sourced.
    lines.push('export PATH="$PWD/.cook-engines/bin${PATH:+:$PATH}"');
  }
  if (opts.hasSidecars) {
    lines.push(
      '',
      '# Sidecar services run under docker (the agent itself runs natively).',
      '# --wait blocks until services are running/healthy and one-shot',
      '# bootstrap services have exited successfully. COOK_SKIP_SIDECARS=1',
      '# skips this (e.g. when sidecars are managed out-of-band).',
      `if [ "\${COOK_SKIP_SIDECARS:-0}" != "1" ]; then`,
      '  # --env-file /dev/null: compose would otherwise auto-load ./.env, whose',
      "  # shell-source quoting ('\\'' escapes) its dotenv parser rejects. The",
      '  # values are already exported above, so interpolation still sees them.',
      `  docker compose --env-file /dev/null -f ${SIDECAR_COMPOSE_FILENAME} up -d --wait`,
      'fi',
    );
  }
  if (opts.envsubstFiles.length > 0) {
    lines.push(
      '',
      '# Runtime-rendered config templates: values that only exist at start',
      '# time (e.g. a bootstrap-generated bot password) are substituted here.',
      'command -v envsubst >/dev/null 2>&1 || {',
      '  echo "run.sh: envsubst not found — install gettext (apt: gettext-base)" >&2; exit 1;',
      '}',
    );
    for (const f of opts.envsubstFiles) {
      lines.push(`envsubst < "${f.tmpl}" > "${f.target}"`);
      lines.push(`chmod ${f.mode} "${f.target}"`);
    }
  }
  if (opts.layout) {
    lines.push('umask 077',
      'export DATA_DIR=' + shellQuote(opts.layout.state),
      'export WORKSPACE_DIR=' + shellQuote(opts.layout.workspace),
      'cd ' + shellQuote(opts.layout.state),
      'unset BUN_OPTIONS',
      'exec ' + shellQuote(opts.engines!.bun.path) + ' --no-env-file --config=' + shellQuote(join(opts.layout.runtime, 'bunfig.toml')) + ' ' + shellQuote(join(opts.layout.runtime, 'app/src/index.ts')) + ' ' + shellQuote(join(opts.layout.config, 'recipes', parentRecipeBasename)) + ' "$@"', '');
  } else lines.push(
    '',
    'export DATA_DIR="${DATA_DIR:-$PWD/data}"',
    'mkdir -p "$DATA_DIR"',
    'cd app',
    `exec ${opts.engines ? shellQuote(opts.engines.bun.path) : "bun"} src/index.ts "../recipes/${parentRecipeBasename}" "$@"`,
    '',
  );
  return lines.join('\n');
}

const LAYOUT_MARKER = '.cook-layout.json';
function pathPresent(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false; throw err; }
}
/** Markers survive older cooks overwriting the v1 lock and launcher. */
function assertRecordedLayout(installDir: string, requested?: HostLayout): void {
  const markerPath = join(installDir, LAYOUT_MARKER);
  let recorded: unknown;
  let installing = false;
  const marker = pathPresent(markerPath);
  if (marker) {
    try {
      const value = JSON.parse(readFileSync(markerPath, 'utf8'));
      if (value?.phase !== 'installing' && value?.phase !== 'installed') throw new Error('invalid marker phase');
      recorded = value.layout;
      installing = value.phase === 'installing';
    }
    catch { throw new Error('E_HOST_LAYOUT: unreadable runtime layout marker; restore from backup, do not reconcile'); }
    if (!recorded || canonical(recorded) !== canonical(requested)) throw new Error('E_HOST_LAYOUT: runtime marker requires the same --layout; use fresh roots for changes');
  }
  if (requested && !marker && ['run.sh', 'recipes', 'data'].some(name => pathPresent(join(installDir, name)))) {
    throw new Error('E_HOST_LAYOUT: no in-place adoption of default launcher, recipes/ or data/; use fresh roots');
  }
  if (marker) {
    // A durable installing phase without a lock permits retry of a failed first install.
    // A completed marker must never bless a missing/corrupted/downgraded lock.
    if (installing && !pathPresent(join(installDir, LOCKFILE_NAME))) return;
    let lock: Lockfile | null;
    try { lock = readLockfile(installDir); }
    catch { throw new Error('E_HOST_LAYOUT: split installation lock unreadable; restore it before reconcile'); }
    if (!lock?.layout || !requested || canonical(lock.layout) !== canonical(requested)
      || (marker && canonical(lock.layout) !== canonical(recorded))) {
      throw new Error('E_HOST_LAYOUT: split installation lock missing or changed (possibly by an older cook); restore before reconcile');
    }
  }
}

/** Materialize the plan onto the host. */
export async function runHostBackend(
  plan: InstallPlan,
  options: HostBackendOptions,
): Promise<BuildResult> {
  const layout = options.layout;
  if (layout && layout.runtime !== options.installDir) throw new Error('E_HOST_LAYOUT: runtime must equal --out');
  if (layout) {
    if (!options.bunPath || !options.nodePath) throw new Error('E_HOST_LAYOUT: --layout requires both --bun-path and --node-path');
    if (plan.credentialFiles.length || (plan.parentWalk.recipe.services ?? []).length || plan.walks.some(w => (w.recipe.containerTemplateFiles ?? []).length)) throw new Error('E_HOST_LAYOUT: sidecars, legacy credential files and templates require the default layout');
    if (plan.walks.some(w => w.recipe.modules?.setup === true)) throw new Error('E_HOST_LAYOUT: modules.setup requires the default layout');
    if (Object.hasOwn(plan.values, 'DATA_DIR') || Object.hasOwn(plan.values, 'WORKSPACE_DIR')) throw new Error('E_HOST_LAYOUT: layout owns runtime roots');
    validateLayoutConsumers(layout, plan.walks.map(w => w.recipe));
    // Validate mount exposure before fetching/building; lowering below moves paths.
    for (const walk of plan.walks) applyWorkspaceMounts({ ...walk.recipe }, layout);
  }
  // Preserve a validated layout throughout preflight/materialization.
  options = { ...options, layout };
  assertRecordedLayout(options.installDir, layout);
  // Preflight every source before previewing URLs or making any changes.
  assertCredentialFreeSourceUrl(options.chRepoUrl, '--ch-repo');
  for (const source of plan.sources) {
    assertCredentialFreeSourceUrl(source.url, `${sourceLocation(source)}.url`);
  }
  if (options.userUnit !== undefined) {
    if (!options.bunPath || !options.nodePath) throw new Error('E_HOST_UNIT: --user-unit requires both --bun-path and --node-path');
    validateUserUnit(options.userUnit);
    renderUserUnit(options.installDir, options.userUnit, layout?.state);
  }
  // Keep signal handling opt-in: the flagless backend remains unchanged.
  if (options.hostDependencies === undefined) return runWithSelectedEngines(plan, options);
  const commands = new PinnedCommands();
  let removeStaging = () => {};
  let signalExit: Promise<void> | undefined;
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const detach = () => signals.forEach((signal, i) => process.off(signal, handlers[i]!));
  const handlers = signals.map(signal => () => {
    if (signalExit) return;
    signalExit = (async () => {
      try {
        await commands.cancel(signal);
      } catch { /* Best-effort cleanup must never swallow the original signal. */ }
      finally {
        try { removeStaging(); }
        catch { /* Cleanup failure must not replace the signal exit. */ }
        finally {
          detach();
          process.kill(process.pid, signal);
        }
      }
    })();
  });
  signals.forEach((signal, i) => process.on(signal, handlers[i]!));
  try {
    return await runWithSelectedEngines(plan, options, cleanup => { removeStaging = cleanup; }, commands);
  } finally {
    if (signalExit) await signalExit;
    try { removeStaging(); }
    finally { detach(); }
  }
}

/** Inspect operator-selected engines, if any, before anything is materialized. */
async function runWithSelectedEngines(
  plan: InstallPlan, options: HostBackendOptions, onStaged?: (cleanup: () => void) => void, commands?: PinnedCommands,
): Promise<BuildResult> {
  if (options.bunPath !== undefined || options.nodePath !== undefined) {
    if (!options.bunPath || !options.nodePath) throw new Error('E_HOST_ENGINE_PATH: both --bun-path and --node-path are required');
    assertHostEnginePath(resolve(options.installDir));
    const { preflightHostEngines } = await import('../host-engines.js').catch(() => {
      throw new Error('E_HOST_ENGINE_DEPENDENCY: cannot load engine preflight dependencies; run bun install');
    });
    let removeScratch = () => {};
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const cleanup = () => {
      removeScratch();
      signals.forEach((signal, i) => process.off(signal, handlers[i]!));
    };
    const handlers = signals.map(signal => () => { cleanup(); process.kill(process.pid, signal); });
    signals.forEach((signal, i) => process.on(signal, handlers[i]!));
    try {
      const checked = preflightHostEngines(options.chRepoUrl, options.chCommit ?? options.chRef, options.bunPath, options.nodePath, cleanup => { removeScratch = cleanup; }, gitEnvironment());
      options = { ...options, chRepoUrl: checked.sourceUrl, chCommit: checked.commit };
      return await materializeHost(plan, options, checked, onStaged, commands);
    } finally {
      // Sync git/build subprocesses defer JS signal delivery. Drain pending
      // signals before unregistering handlers (and before CLI process.exit).
      await new Promise<void>(resolve => setImmediate(resolve));
      cleanup();
    }
  }
  return materializeHost(plan, options, undefined, onStaged, commands);
}

/** Shared deterministic overlays for early split-layout checks and final lowering. */
function hostOverlays(plan: InstallPlan, options: HostBackendOptions): Map<string, Partial<Recipe>> {
  const installDir = options.installDir;
  // ---- Lower configurations with host-rebased overlays. ----
  // The overlay machinery reasons in `inContainerPath` terms; rebasing each
  // source's path onto the install dir makes it emit host-absolute paths.
  // Sibling-copy sources are included — their checkouts use the same target,
  // so args must be rewritten to the install-dir paths just like in docker.
  const rebasedSources = plan.sources
    .filter((s) => s.install.kind !== 'npm-global')
    .map((s) => ({ ...s, inContainerPath: hostPathFor(installDir, s.inContainerPath) }));
  const rebasedLocalExts = plan.localExtensions.map((ext) => ({
    ...ext,
    // In-place: "container path" IS the operator's directory.
    inContainerPath: ext.hostDir,
  }));
  const overlayInput: GeneratorInput = {
    walks: plan.walks,
    sources: rebasedSources,
    localExtensions: rebasedLocalExts,
    envVars: plan.envVars,
    options: {
      outDir: installDir,
      noPrompts: options.noPrompts,
      strict: plan.options.strict,
      pinRefs: false,
    },
  };
  return generateOverlays(overlayInput);
}

/** Keep the lexical reservation even when a target does not exist yet. */
function runtimeControlCollision(installDir: string, target: string, unitPaths: string[]): boolean {
  const rel = relative(installDir, target);
  return unitPaths.some(path => isPathWithin(path, target) || isPathWithin(target, path))
    || /^(?:run\.sh|bunfig\.toml|connectome\.lock|\.cook-layout\.json|\.cook-engines|host-inputs|\.app\.cook-previous|\.app\.cook-discarded)(?:\/|$)/.test(rel);
}

/** Do not follow checkout-provided aliases into runtime controls (or
 * outside runtime). Re-run at the action boundary: an earlier clone/copy/build
 * can introduce ancestors that did not exist during preflight. This is not a
 * sandbox for build commands, nor protection against concurrent path swaps. */
function assertRuntimeCodeTarget(installDir: string, target: string, unitPaths: string[]): void {
  const root = resolve(installDir);
  const rel = relative(root, target);
  const refuse = (reason: string): never => {
    throw new Error(`E_HOST_LAYOUT: code target ${target}: ${reason}`);
  };
  if (!rel || rel.startsWith('..') || !isPathWithin(root, target) || runtimeControlCollision(root, target, unitPaths)) {
    refuse('escapes runtime root or collides with runtime controls');
  }
  let current = root;
  for (const component of ['', ...rel.split(sep)]) {
    current = join(current, component);
    try {
      // lstat before realpath also catches dangling symlinks. Check the leaf
      // too: it may be reused by reconcile or removed by the action.
      if (lstatSync(current).isSymbolicLink()) refuse(`symlink component ${current}`);
      const real = realpathSync(current);
      if (!isPathWithin(root, real)
        || (current !== root && runtimeControlCollision(root, real, unitPaths))) {
        refuse(`component ${current} resolves outside runtime or into runtime controls`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      if (err instanceof Error && err.message.startsWith('E_HOST_LAYOUT:')) throw err;
      refuse(`cannot inspect component ${current}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Where an existing host checkout waits while its replacement installs. Same
 *  directory, so the rename back is atomic and node_modules paths stay valid.
 *
 *  Invariant: while this directory exists it is the last working host, and
 *  the checkout at the target is unproven. Only a completed install discards
 *  it, renaming it to discardedCheckoutPath first so a partial discard is never
 *  restored; the next install removes a discardedCheckoutPath left by a failed
 *  or interrupted discard. Every unsuccessful exit, and the next run after an
 *  interruption, puts it back over whatever the target holds. */
export function previousCheckoutPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.cook-previous`);
}
function discardedCheckoutPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.cook-discarded`);
}

/** True when a complete lock describes the checkout at target: it is its own
 *  Git worktree and HEAD is the recorded commit. A set-aside copy next to it is
 *  then left by a discard that was interrupted after the install completed. */
async function checkoutMatchesLock(target: string, lock: Lockfile | null, commands: PinnedCommands | undefined): Promise<boolean> {
  const recorded = lock && !lock.incomplete ? lock.connectomeHost.commit : undefined;
  if (!recorded) return false;
  const args = ['rev-parse', '--show-toplevel', 'HEAD'];
  try {
    const env = gitEnvironment();
    const [top, head] = (commands
      ? await commands.run('git', args, target, false, env)
      : execFileSync('git', args, { env, cwd: target, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim().split('\n');
    return !!top && realpathSync(top) === realpathSync(target) && head === recorded;
  } catch { return false; }
}

/** Put a set-aside checkout back at its target, replacing whatever is there.
 *  Removing the target first keeps the invariant if this is interrupted. */
function restorePreviousCheckout(target: string): void {
  rmSync(target, { recursive: true, force: true });
  renameSync(previousCheckoutPath(target), target);
}

/** Move an existing host checkout aside before it is replaced; returns whether
 *  one was set aside. A copy left by an interrupted run is the last working
 *  host, so it is restored first. A target that is not a directory is left for
 *  executeClone to remove. */
function setAsidePreviousCheckout(target: string): boolean {
  const leftover = lstatSync(previousCheckoutPath(target), { throwIfNoEntry: false });
  if (leftover?.isDirectory()) {
    restorePreviousCheckout(target);
    log.warn(`restored the connectome-host checkout an interrupted install had set aside at ${previousCheckoutPath(target)}`);
  } else if (leftover) rmSync(previousCheckoutPath(target), { force: true });
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
  renameSync(target, previousCheckoutPath(target));
  return true;
}

/** What lives in a default-layout app/ besides the checkout: run.sh starts the
 *  host there, and connectome-host keeps these relative to its working directory. */
const DEFAULT_LAYOUT_APP_STATE = "the agent's input/ and output/, mcpl-servers*.json and logs/";

/** A kept host checkout may predate frozen installs, when `bun install` could
 *  rewrite bun.lock. Warn (never fail) when its lockfile differs from its commit,
 *  with a repair that leaves the rest of app/ in place. */
async function warnRewrittenHostLockfile(action: CloneAction, commit: string, commands: PinnedCommands | undefined, bun: string | undefined, engineBin: string | undefined): Promise<void> {
  // Read-only: no optional index refresh, no diff drivers.
  const args = ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', ...HOST_LOCKFILES];
  let status: string;
  try {
    status = commands
      ? await commands.run('git', args, action.target, false, gitEnvironment())
      : execFileSync('git', args, { env: gitEnvironment(), cwd: action.target, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return; }
  if (!status.trim()) return;
  // Porcelain v1: "XY path". Put tracked lockfiles back; remove ones the commit does not have.
  const changed = status.split('\n').filter(line => line.length > 3).map(line => ({ untracked: line.startsWith('??'), path: line.slice(3) }));
  const restore = changed.filter(c => !c.untracked).map(c => c.path), extra = changed.filter(c => c.untracked).map(c => c.path);
  const repair = [`cd ${shellQuote(action.target)}`,
    ...(restore.length ? [`git checkout -- ${restore.map(shellQuote).join(' ')}`] : []),
    ...(extra.length ? [`rm ${extra.map(shellQuote).join(' ')}`] : []),
    // Selected engines: bind bun and node (lifecycle scripts) the way cook's own install does.
    `${engineBin ? `PATH=${shellQuote(engineBin)}"\${PATH:+:\$PATH}" ` : ''}${bun ? shellQuote(bun) : 'bun'} install --frozen-lockfile`];
  log.warn(`${action.target}/${changed[0]?.path ?? 'bun.lock'} differs from connectome-host commit ${commit.slice(0, 12)}: an earlier install rewrote it, `
    + 'so this checkout may use other dependency versions than the committed lockfile. To install exactly the committed versions in place, '
    + `run: ${repair.join(' && ')}${bun ? '' : ' (with the bun cook uses)'}. `
    + `Do not delete ${action.target} to reinstall: in the default layout it also holds ${DEFAULT_LAYOUT_APP_STATE}.`);
}

/** Materialization starts only after engine inspection has succeeded. */
async function materializeHost(
  plan: InstallPlan,
  options: HostBackendOptions,
  checked?: HostEnginePreflight,
  onStaged?: (cleanup: () => void) => void,
  commands?: PinnedCommands,
): Promise<BuildResult> {
  let installDir = options.installDir;
  const dependencyInputs = parseHostDependencies(options.hostDependencies);
  let engines = checked?.engines;
  const layout = options.layout;
  const buildEnv = processAllowlistEnv();
  let existingLock: Lockfile | null = null;
  try {
    existingLock = readLockfile(installDir);
  } catch (err) {
    log.error(`existing ${LOCKFILE_NAME} unreadable (${err instanceof Error ? err.message : String(err)}) — refusing reconcile. ` +
      'Restore a known-good lock, or choose a fresh --out directory. Before moving the damaged lock aside to reinstall in place, ' +
      'back up this install and recover any --host-dependency inputs: deleting the lock loses their safety record.');
    return { exitCode: 2, outDir: installDir };
  }

  // A set-aside host copy is the last working host, unless a complete lock
  // describes app/: then a kill interrupted the discard after a successful install.
  const hostCheckout = join(installDir, 'app');
  const setAsideCopy = lstatSync(previousCheckoutPath(hostCheckout), { throwIfNoEntry: false })?.isDirectory() ?? false;
  const leftoverDiscard = setAsideCopy && await checkoutMatchesLock(hostCheckout, existingLock, commands);
  // Inspect the checkout the lock's pins describe: the copy, when it will be put back.
  const hasRecordedPins = assertHostDependencyReinstall(installDir, existingLock?.hostDependencies, dependencyInputs, options.dropHostDependencies,
    setAsideCopy && !leftoverDiscard ? previousCheckoutPath(hostCheckout) : hostCheckout);
  if (layout && dependencyInputs.length) {
    try { provisionLayoutDirectory(join(layout.runtime, 'host-inputs'), false); }
    catch (error) { throw new Error(`E_HOST_LAYOUT: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const dependencies = dependencyInputs.length ? await preflightHostDependencies(options.chRepoUrl, options.chCommit ?? options.chRef, dependencyInputs, installDir, onStaged, commands, gitEnvironment()) : undefined;
  if (dependencies) {
    installDir = dependencies.installDir;
    options = { ...options, installDir, chCommit: dependencies.commit };
    // Engine preflight checked the spelling the operator typed, before symlinks resolved.
    if (engines) assertHostEnginePath(installDir);
  }
  const configDir = layout?.config ?? installDir;
  const envPath = resolve(configDir, '.env');
  const writeOutput = (path: string, content: string, opts?: { mode: number }) => {
    if (layout) writePrivateLayoutFile(path, content, opts?.mode === 0o700 ? 0o700 : 0o600);
    else writeFileSync(path, content, opts);
  };
  const publicOutputs = new Map<string, PublicOutputDigest>();
  const writePublic = (path: string, content: string, mode?: number) => {
    publicOutputs.set(resolve(path), sha256(content));
    writeOutput(path, content, mode === undefined ? undefined : { mode });
  };
  const userUnit = options.userUnit !== undefined ? renderUserUnit(installDir, options.userUnit, layout?.state) : undefined;
  const existingLockOnDisk = existingLock;
  // Keep upstream's incomplete-lock contract and split's private atomic writes.
  const markIncomplete = () => {
    if (!existingLockOnDisk) return;
    writeLockfile(installDir, { ...existingLockOnDisk, incomplete: true }, { privateLayout: !!layout });
  };
  // Preserve the operator hint separately from clone reuse invalidation.
  const previousUserUnit = existingLock?.launch.kind === 'script' ? existingLock.launch.userUnit : undefined;
  // Reserve both exports before lock invalidation or any clone/copy. An omitted
  // --user-unit (or a renamed export) does not remove the previously named file.
  const unitPaths = [
    ...(options.userUnit !== undefined ? [resolve(installDir, options.userUnit)] : []),
    ...(previousUserUnit !== undefined ? [resolve(installDir, previousUserUnit)] : []),
  ];
  const assertCodeTarget = (target: string) => {
    if (layout) assertRuntimeCodeTarget(installDir, target, unitPaths);
  };
  let keepSnapshots = false;
  let completed = false;
  // The host checkout set aside for this attempt (see previousCheckoutPath).
  let setAside: string | undefined;
  /** Put the set-aside host back, with the lock it was installed under marked
   *  incomplete (no lock if it had none), so the next run reinstalls it. */
  const restoreSetAside = () => {
    if (setAside === undefined) return;
    const target = setAside;
    assertCodeTarget(target);
    restorePreviousCheckout(target);
    // Restored: nothing may remove it now, so a repeated cleanup after a failure
    // below is a no-op. The restored checkout does not use this attempt's
    // package.json edits.
    setAside = undefined;
    keepSnapshots = false;
    const reinstall = `the next cook install reinstalls the host from scratch, even at the same --ch-ref, and replaces ${target} `
      + `with everything in it (in the default layout that includes ${DEFAULT_LAYOUT_APP_STATE}: copy what you need out first)`;
    const restored = (lockState: string) => log.warn(`restored the previous connectome-host checkout at ${target}; ${lockState}, so ${reinstall}`);
    if (!existingLockOnDisk) {
      rmSync(join(installDir, LOCKFILE_NAME), { force: true });
      restored(`there is no ${LOCKFILE_NAME}`);
      return;
    }
    try { markIncomplete(); }
    catch (err) {
      // A lock written by this attempt names a commit the restored checkout does
      // not hold, and reuse does not compare HEAD. Unlink needs no free space.
      let onDisk: Lockfile | null | undefined;
      try { onDisk = readLockfile(installDir); } catch { onDisk = undefined; }
      if (onDisk?.incomplete) restored(`${LOCKFILE_NAME} stays marked incomplete`);
      else {
        rmSync(join(installDir, LOCKFILE_NAME), { force: true });
        restored(`could not mark ${LOCKFILE_NAME} incomplete, so removed it`);
      }
      throw err;
    }
    restored(`${LOCKFILE_NAME} stays marked incomplete`);
  };
  const cleanup = () => {
    dependencies?.cleanup();
    if (completed) {
      if (setAside !== undefined) {
        const discarded = discardedCheckoutPath(setAside);
        renameSync(previousCheckoutPath(setAside), discarded);
        setAside = undefined;
        rmSync(discarded, { recursive: true, force: true });
      }
    } else {
      restoreSetAside();
      if (keepSnapshots) rmSync(join(installDir, 'app'), { recursive: true, force: true });
      dependencies?.discardNew();
    }
  };
  if (dependencies) onStaged?.(cleanup);
  try {
  const parent = plan.parentWalk.recipe;
  const hasSidecars = (parent.services ?? []).length > 0;

  // Runtime files (sidecar templateFiles + containerTemplateFiles) render
  // BEFORE the confirm gate — an incomplete-template refusal shouldn't
  // waste clones. Placement differs from docker: sidecar templates land at
  // <installDir>/<relPath> (the sidecars-only compose resolves relative
  // bind sources against the install dir), container templates directly at
  // the REBASED inContainer path (no mount on host — the agent reads the
  // real file), runtime-rendered ones as `.tmpl` for run.sh's envsubst.
  const valueBag = buildValueBag(plan);
  const runtimeFiles = renderRuntimeFiles(plan, valueBag);
  if (layout && runtimeFiles.length) throw new Error('E_HOST_LAYOUT: templates require the default layout');
  if (!enforceCompleteTemplates(runtimeFiles, options.allowIncompleteTemplates)) {
    return { exitCode: 2, outDir: installDir };
  }

  const splitOverlays = layout ? hostOverlays(plan, options) : undefined;
  // Checked after overlays: source-backed first args may safely become absolute.
  const splitConfigurations = layout ? new Map(plan.walks.map(walk => [
    walk.path, lowerToConfiguration(walk.recipe, splitOverlays!.get(walk.path), walk.path),
  ])) : undefined;
  if (layout) for (const configuration of splitConfigurations!.values()) {
    validateLayoutStdio(configuration);
    applyConnectorState(configuration, layout);
    applyWorkspaceMounts(configuration, layout);
  }

  const configurations = new Set(plan.walks.map(w => resolve(configDir, 'recipes', recipeFilename(w.path))));
  for (const file of runtimeFiles) {
    const target = file.kind === 'sidecar-template' ? resolve(installDir, file.relPath)
      : resolve(hostPathFor(installDir, file.inContainer!));
    // Runtime templates write a staging file now and their final target in
    // run.sh. Neither destination may collide with a generated recipe.
    const staged = file.kind === 'container-template' && file.runtime ? `${target}.tmpl` : target;
    if (configurations.has(target) || configurations.has(staged)) {
      log.error('template target overlaps generated configuration — choose a separate template path');
      return { exitCode: 2, outDir: installDir };
    }
  }

  let npmComponents: ReturnType<typeof resolveNpmComponents>;
  try { npmComponents = resolveNpmComponents(plan.sources); }
  catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    return { exitCode: 2, outDir: installDir };
  }
  const actions = planHostActions(plan, options);
  if (dependencies) {
    const inputRoot = join(installDir, 'host-inputs');
    const targets = [...actions.clones.map(a => a.target), ...actions.copies.map(a => a.target),
      ...runtimeFiles.map(f => f.kind === 'sidecar-template' ? resolve(installDir, f.relPath) : hostPathFor(installDir, f.inContainer!))];
    if (targets.some(target => target === inputRoot || target.startsWith(inputRoot + '/') || inputRoot.startsWith(target + '/'))) {
      throw new Error('E_HOST_DEPENDENCY_OVERLAP: recipe target overlaps host inputs');
    }
  }
  const reserved = resolve(installDir, '.cook-engines');
  // The host checkout's rollback copies: a recipe target there would be restored over app/.
  const reservedCopies = [previousCheckoutPath(join(installDir, 'app')), discardedCheckoutPath(join(installDir, 'app'))].map(path => resolve(path));
  const refuseReserved = (target: string) => {
    const path = resolve(target);
    if (path === reserved || path.startsWith(reserved + '/')) {
      throw new Error('E_HOST_ENGINE_RESERVED: clone, copy and template targets must not use .cook-engines');
    }
    const copy = reservedCopies.find(copy => path === copy || path.startsWith(copy + '/'));
    if (copy) throw new Error(`E_HOST_RESERVED: clone, copy and template targets must not use ${basename(copy)}, where cook keeps the previous connectome-host checkout`);
  };
  // Split targets have the stronger runtime-control/symlink guard below.
  for (const action of [...actions.clones, ...actions.copies]) if (!layout) refuseReserved(action.target);
  for (const file of runtimeFiles) {
    refuseReserved(file.kind === 'sidecar-template'
      ? join(installDir, file.relPath) : hostPathFor(installDir, file.inContainer!));
  }
  const sameLayout = existingLock?.layout === undefined || layout === undefined
    ? existingLock?.layout === layout
    : canonical(existingLock.layout) === canonical(layout);
  if (existingLock && !sameLayout) throw new Error('E_HOST_LAYOUT: layout changes require a fresh stopped installation');
  for (const target of [...actions.clones.map(a => a.target), ...actions.copies.map(a => a.target)]) {
    assertCodeTarget(target);
  }
  if (engines) bindHostEngine(actions, engines.bun.path);
  if (previousUserUnit && (options.userUnit === undefined || !engines)) {
    log.warn('previously exported user unit may still be installed and launches this run.sh; '
      + (engines
        ? 'no --user-unit supplied: export is not refreshed; review installed copies'
        : 'selected engines are being removed: installed copies may fail or use unvalidated PATH engines; review or disable them'));
  }
  const userUnitHint = userUnit !== undefined ? join(installDir, options.userUnit!)
    : engines ? previousUserUnit : undefined;

  const engineBindingChanged = JSON.stringify(existingLock?.engines) !== JSON.stringify(engines);
  // A host carrying (or shedding) pinned inputs is rebuilt even when its clone matches the lock.
  const rebuildHost = dependencies || (options.dropHostDependencies && hasRecordedPins) || existingLock?.hostDependencies?.length;
  // A set-aside checkout means the last install did not complete, whatever the lock says.
  const canReuse = (action: CloneAction) => !(action.role === 'connectome-host'
    && (rebuildHost || (!leftoverDiscard && lstatSync(previousCheckoutPath(action.target), { throwIfNoEntry: false }))))
    && isSatisfiedByLock(action, existingLock);
  // Mark the disk lock incomplete before destructive work if ANY clone
  // cannot be reused. Otherwise an interrupted ref/build/engine change could leave an
  // old lock authorizing a newly built checkout on the next run.
  const invalidateLock = !existingLock || engineBindingChanged
    || actions.clones.some(action => !canReuse(action));
  if (engineBindingChanged) existingLock = null;
  // Only actions that will acquire a checkout need credentials. Validate all
  // of those before confirmation/destructive work, not unchanged private ones.
  for (const action of actions.clones) {
    if (!canReuse(action)) {
      const source = plan.sources.find(source => source.key === action.key);
      sourceGitEnvironment(action.url, action.authSecret, plan.values, source ? sourceLocation(source) : action.key);
    }
  }

  // ---- Confirm gate: commands run on the operator's machine. ----
  process.stdout.write(renderActionPreview(actions, options, dependencies?.records, plan) + '\n\n');
  if (options.noPrompts) {
    if (!options.yes) {
      log.error('host install runs commands on this machine; non-interactive mode requires --yes');
      return { exitCode: 1, outDir: installDir };
    }
  } else {
    const answer = await promptsLib({
      type: 'confirm',
      name: 'ok',
      message: 'Proceed with the host install plan above?',
      initial: false,
    });
    if (!answer.ok) {
      log.warn('cancelled by user');
      return { exitCode: 1, outDir: installDir };
    }
  }

  if (layout) {
    provisionLayout(layout);
    // Make resumption durable before marking any existing reuse lock incomplete.
    writeOutput(join(installDir, LAYOUT_MARKER), JSON.stringify({ phase: 'installing', layout }, null, 2) + '\n');
    writePublic(join(installDir, 'bunfig.toml'), '# Runtime-owned: no preloads.\n');
  }
  dependencies?.materialize();
  if (invalidateLock) markIncomplete();
  if (!layout) {
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(installDir, 'recipes'), { recursive: true });
  }
  const engineRoot = join(installDir, '.cook-engines');
  // Also remove links left by a failed selected-engine install with no lock.
  rmSync(engineRoot, { recursive: true, force: true });
  if (engines) {
    const binDir = join(engineRoot, 'bin');
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    symlinkSync(engines.bun.path, join(binDir, 'bun'));
    symlinkSync(engines.node.path, join(binDir, 'node'));
    const { hostBuildPath } = await import('../host-engines.js');
    buildEnv.PATH = hostBuildPath(binDir, buildEnv.PATH);
  }

  // ---- Clone + build components (idempotent against the lock). ----
  const lockedComponents: LockedComponent[] = [];
  let chCommit: string | undefined;
  for (const action of actions.clones) {
    if (checked) await new Promise<void>(r => setImmediate(r));
    const recheck = action.role === 'connectome-host' && checked
      ? () => { engines = checked.recheck(action.target); } : undefined;
    // Outside the clone catch: a refusal must never trigger target cleanup.
    assertCodeTarget(action.target);
    // A discard that failed or was interrupted after an earlier install
    // succeeded leaves this; remove it on every install, a reuse included.
    if (action.role === 'connectome-host') {
      rmSync(discardedCheckoutPath(action.target), { recursive: true, force: true });
      if (leftoverDiscard) {
        // Finish that discard the same way: never leave a partial copy under the restorable name.
        renameSync(previousCheckoutPath(action.target), discardedCheckoutPath(action.target));
        rmSync(discardedCheckoutPath(action.target), { recursive: true, force: true });
        log.warn(`removed the previous connectome-host checkout an interrupted install had not discarded; `
          + `${action.target} holds the commit ${LOCKFILE_NAME} records`);
      }
    }
    let commit: string | undefined;
    if (canReuse(action)) {
      try { recheck?.(); }
      catch (err) {
        // A directory-sensitive shim can change even on a reusable checkout.
        markIncomplete();
        log.error(err instanceof Error ? err.message : String(err));
        return { exitCode: 3, outDir: installDir };
      }
      log.info(`unchanged ${log.dim(action.key)} — kept (${log.dim(action.target)})`);
      try {
        const env = gitEnvironment();
        commit = fullCommit(commands
          ? await commands.run('git', ['rev-parse', 'HEAD'], action.target, false, env)
          : execFileSync('git', ['rev-parse', 'HEAD'], { env, cwd: action.target, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), action.key);
      } catch {
        log.error(`${action.key}: cannot read full checkout commit — refusing reconcile`);
        return { exitCode: 3, outDir: installDir };
      }
      if (action.role === 'connectome-host') await warnRewrittenHostLockfile(action, commit, commands, engines?.bun.path, engines ? join(engineRoot, 'bin') : undefined);
    } else {
      const isHost = action.role === 'connectome-host';
      // Keep the working host until the whole install has succeeded.
      const hasPrevious = isHost && setAsidePreviousCheckout(action.target);
      if (hasPrevious) setAside = action.target;
      try {
        commit = (await executeClone(action, plan.values, buildEnv, {
          sourceDir: isHost ? checked?.sourceDir : undefined,
          beforeBuild: recheck,
          dependencies: isHost ? dependencies?.records : undefined,
          onDependencyMutation: () => { keepSnapshots = true; },
          preparedCheckout: isHost ? dependencies?.checkout : undefined,
          commands,
          bun: engines?.bun.path,
          bunVersion: engines?.bun.version,
        })).commit;
      } catch (err) {
        log.error(
          `install of ${action.key} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        // Remove the partial checkout so a later re-run re-clones instead
        // of a stale lock entry + existing dir passing the reconcile check;
        // a set-aside host replaces it (cleanup does the same on later failures).
        if (hasPrevious) restoreSetAside();
        else {
          assertCodeTarget(action.target);
          rmSync(action.target, { recursive: true, force: true });
        }
        return { exitCode: 3, outDir: installDir };
      }
    }
    if (action.role === 'connectome-host') {
      chCommit = commit;
    } else {
      lockedComponents.push({
        kind: 'git',
        key: action.key,
        role: action.role,
        url: action.url,
        ref: action.ref,
        path: action.target,
        install: action.buildCommand || 'clone-only',
        commit: fullCommit(commit, action.key),
      });
    }
  }

  // Also drain signals delivered during the final synchronous build before
  // publishing launch files or a successful lock.
  if (checked) await new Promise<void>(r => setImmediate(r));

  // ---- Sibling copies (docker's context-COPY equivalent). ----
  for (const copy of actions.copies) {
    if (!existsSync(copy.from)) {
      log.error(
        `sibling checkout not found: ${copy.from} — place the checkout next to the recipe ` +
        `(same requirement as docker's sibling-copy) and re-run`,
      );
      return { exitCode: 2, outDir: installDir };
    }
    assertCodeTarget(copy.target);
    log.step(`copying sibling checkout ${log.dim(copy.from)} → ${log.dim(copy.target)}`);
    rmSync(copy.target, { recursive: true, force: true });
    cpSync(copy.from, copy.target, {
      recursive: true,
      filter: (src) => basename(src) !== '.git',
    });
    lockedComponents.push({ kind: 'copy', key: copy.key, role: 'mcp', url: '', ref: '', path: copy.target, install: 'sibling-copy' });
  }

  let overlays: Map<string, Partial<Recipe>>;
  try { overlays = splitOverlays ?? hostOverlays(plan, options); }
  catch (err) {
    log.error(`overlay generation failed: ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 2, outDir: installDir };
  }
  const parentRecipeBasename = recipeFilename(plan.parentWalk.path);
  try {
    for (const walk of plan.walks) {
      const configuration = splitConfigurations?.get(walk.path) ?? lowerToConfiguration(walk.recipe, overlays.get(walk.path), walk.path);
      if (engines) for (const server of Object.values(configuration.mcpServers ?? {})) {
        if (server.command === 'node') server.command = engines.node.path;
        if (server.command === 'bun') server.command = engines.bun.path;
      }
      writePublic(
        join(configDir, 'recipes', recipeFilename(walk.path)),
        JSON.stringify(configuration, null, 2) + '\n',
      );
    }

    // Credential files (complete ones only — mirrors the docker backend).
    // The runtime resolves the recipe-declared path against its CWD, which
    // run.sh sets to <installDir>/app — so relative paths are written there
    // (docker gets the same effect from a bind mount at the declared path).
    // Absolute declared paths are never written outside the install dir.
    for (const cf of plan.credentialFiles) {
      const values = plan.credentialValues[cf.path] ?? {};
      if (Object.keys(values).length !== cf.fields.length) {
        if (Object.keys(values).length > 0) {
          log.warn(`${cf.path}: only partial values supplied — file skipped`);
        }
        continue;
      }
      if (cf.path.startsWith('/')) {
        log.warn(
          `${cf.path}: absolute credential-file path — cook won't write outside the install dir; ` +
          `hand-place the file at that path before launching`,
        );
        continue;
      }
      const target = resolve(join(installDir, 'app'), cf.path);
      if (!isPathWithin(resolve(installDir, 'app'), target)) {
        log.warn(`${cf.path}: resolves outside the install dir — skipped; hand-place it before launching`);
        continue;
      }
      const mode = cf.mode ? parseInt(cf.mode, 8) : 0o600;
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, serializeCredentialFile(cf, values), { mode });
    }

    // Sidecar secret files — same file-per-secret shape as docker; the
    // sidecars-only compose references them relative to the install dir.
    for (const sec of collectSidecarSecretFiles(
      plan,
      new Set(),
      `hand-place the file (mode 0600) in ${installDir} before launching`,
    )) {
      writeFileSync(join(installDir, sec.name), sec.value, { mode: 0o600 });
    }

    // Rendered runtime files. Guard every write against path escape — the
    // rel paths come from the recipe.
    const envsubstFiles: LauncherEnvsubst[] = [];
    const writeWithin = (target: string, content: string, mode: number) => {
      const resolved = resolve(target);
      if (!isPathWithin(installDir, resolved)) {
        throw new Error(`rendered file "${target}" resolves outside the install dir — refusing to write`);
      }
      assertCodeTarget(resolved);
      mkdirSync(resolve(resolved, '..'), { recursive: true });
      writeFileSync(resolved, content, { mode });
    };
    for (const f of runtimeFiles) {
      if (f.kind === 'sidecar-template') {
        writeWithin(join(installDir, f.relPath), f.content, f.mode);
        continue;
      }
      // container-template: the agent reads the real path — rebased onto
      // the install dir (recipes' inContainer paths are container-absolute).
      const target = hostPathFor(installDir, f.inContainer!);
      if (f.runtime) {
        writeWithin(`${target}.tmpl`, f.content, f.mode);
        envsubstFiles.push({
          tmpl: relative(installDir, `${target}.tmpl`),
          target: relative(installDir, target),
          mode: f.mode.toString(8),
        });
      } else {
        writeWithin(target, f.content, f.mode);
      }
    }

    // Sidecars-only compose file (agent runs natively; databases don't).
    const sidecarCompose = generateSidecarCompose({
      walks: plan.walks,
      sources: [],
      envVars: plan.envVars,
      options: {
        outDir: installDir,
        noPrompts: options.noPrompts,
        strict: plan.options.strict,
        pinRefs: false,
      },
    });
    if (sidecarCompose !== null) {
      writePublic(join(installDir, SIDECAR_COMPOSE_FILENAME), sidecarCompose);
      warnServiceNameNetworking(
        plan,
        runtimeFiles.filter((f) => f.kind === 'container-template'),
      );
    }

    if (Object.keys(plan.values).length > 0) {
      writeOutput(envPath, renderShellEnvFile(plan.values), { mode: 0o600 });
    }
    writePublic(
      join(installDir, 'run.sh'),
      renderLauncher(parentRecipeBasename, { hasSidecars, envsubstFiles, engines, layout }),
      layout ? 0o700 : 0o755,
    );

    if (userUnit !== undefined) {
      const unitPath = join(installDir, options.userUnit!);
      writePublic(unitPath, userUnit, 0o600);
      // writeFileSync's mode applies only to new files, not reconciled exports.
      chmodSync(unitPath, 0o600);
    }

    const connectomeHost = {
      url: options.chRepoUrl, ref: options.chRef, path: join(installDir, 'app'),
      commit: fullCommit(chCommit, 'connectome-host'),
    };
    lockedComponents.push(...npmComponents);
    const lock: LockfileV2 = {
      version: 2,
      backend: 'host',
      ...(actions.external.length > 0 ? { external: lockedExternalServers(actions.external) } : {}),
      ...(dependencies ? { hostDependencies: dependencies.records } : {}),
      ...(engines ? { engines } : {}),
      ...(layout ? { layout, state: { path: layout.state } } : {}),
      recipePath: plan.recipePath,
      createdAt: new Date().toISOString(),
      connectomeHost, components: lockedComponents,
      ...deploymentRecord(plan, installDir),
      localExtensions: plan.localExtensions.map(ext => ({
        name: ext.name, hostDir: ext.hostDir, path: join(ext.hostDir, ext.entryBasename),
      })),
      outputs: outputRecords(installDir, publicOutputs, [
        ...plan.credentialFiles.filter(cf => !cf.path.startsWith('/')).map(cf => relative(installDir, resolve(join(installDir, 'app'), cf.path)))
          .filter(p => p !== '..' && !p.startsWith('../')),
        ...(parent.services ?? []).flatMap(s => s.secrets ?? []),
        ...runtimeFiles.map(f => f.kind === 'sidecar-template' ? f.relPath
          : relative(installDir, hostPathFor(installDir, f.inContainer!) + (f.runtime ? '.tmpl' : ''))),
      ], envPath),
      launch: { kind: 'script', script: join(installDir, 'run.sh'), ...(userUnitHint !== undefined ? { userUnit: userUnitHint } : {}) },
    };
    writeLockfile(installDir, lock, { privateLayout: !!layout });
    completed = true;
    if (layout) {
      writeOutput(join(installDir, LAYOUT_MARKER), JSON.stringify({ phase: 'installed', layout }, null, 2) + '\n');
    }
  } catch (err) {
    log.error(`write failed: ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 3, outDir: installDir };
  }

  log.success(`host install complete → ${installDir}`);
  log.info('');
  log.info(`Next: ${log.bold(`${join(installDir, 'run.sh')}`)}`);
  return { exitCode: 0, outDir: installDir };
  } finally {
    cleanup();
  }
}
