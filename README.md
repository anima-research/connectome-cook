# connectome-cook

Recipes in, deployments out. A CLI that takes a [connectome-host](https://github.com/anima-research/connectome-host) recipe (single agent or multi-agent fleet) and materializes it — either as a runnable Docker artifact bundle (`cook build`) or as a direct install onto your machine (`cook install`), with all required MCP servers **and code extensions** baked in.

The pipeline is split in two: a backend-agnostic *resolution* step (walk the recipe tree, detect components, probe host requirements, collect env/credential values) produces an install plan; a backend materializes it. Every materialization writes a `connectome.lock` recording what was resolved, and `cook run` launches from the lock without re-resolving.

> **Status:** alpha. The core pipeline works — `cook init`, `cook check`, `cook build`, `cook install`, and `cook run` all do something useful, end-to-end against the in-repo Triumvirate example. Expect rough edges around `--json` reports and pip-editable arg overlays. Not yet on npm.

## Install

For now, clone + run via Bun:

```bash
git clone https://github.com/anima-research/connectome-cook.git
cd connectome-cook
bun install
./bin/cook --help
```

`main` is the development line. To pin a release, clone at its tag
(`git clone --branch vX.Y.Z …`): the
[releases page](https://github.com/anima-research/connectome-cook/releases)
lists them, with each version's [changelog](CHANGELOG.md) section as its
notes.

(npm publish + the standalone `cook` binary are tracked under Phase 4 polish; for now the bin shim runs Bun-on-source directly.)

## Usage

```bash
# Scaffold a starter recipe.
cook init "My Agent" --template minimal --out my-agent.json

# Validate it + see what cook would build.
cook check my-agent.json

# Generate the Docker artifact bundle (Dockerfile, compose, .env.example,
# README, recipes/).  Prompts for any required env vars unless --no-prompts.
cook build my-agent.json --pin-refs --out ./my-agent-cook

# Install directly onto this machine — no docker. Clones + builds every
# component under ~/.connectome/installs/<name>/, resolves host requirements
# (probe + confirm), writes run.sh + connectome.lock. The full action plan
# is printed and confirmed before anything executes on your machine.
cook install my-agent.json

# Launch. Finds an existing materialization (lock in the named dir, then
# ./<name>-cook, then ~/.connectome/installs/<name>) and launches it without
# re-resolving; falls back to build-then-compose-up (pinning is optional).
# --rebuild forces a re-cook.
cook run my-agent.json -- -d            # detached (docker) / launcher args (host)
cook run ~/.connectome/installs/my-agent # launch a materialized dir directly
```

The bin is also installed as **`connectome`** — `connectome cook <recipe>`,
`connectome install <recipe>`, `connectome run <recipe>` are the same commands.

### Extensions

Recipes can carry deployment-specific code — custom context-manager
strategies and agent-framework modules — via the `extensions` block
(connectome-host ≥ the `feat/recipe-extensions` seam; promptless recipes require
connectome-host v0.8.0+):

```jsonc
{
  "agent": { "strategy": { "type": "zk", "floodWindowMs": 250 } },
  "extensions": {
    "zk-strategy": {
      "kind": "strategy",                      // or "module"
      "path": "./extensions/zk/index.ts",      // entry module
      "source": { "url": "https://github.com/you/zk-ext.git", "ref": "main" }
    }
  }
}
```

- **With `source`**: cook clones/builds it into `/app/extensions/<name>`
  (docker) or `<install>/app/extensions/<name>` (host); `path` is relative
  to the repo root. Same install patterns as MCP sources (`npm`,
  `pip-editable`, custom run commands, authSecret, systemPackages).
- **Without `source`, relative path**: cook bundles the entry file's
  directory from your disk (docker) or uses it in place (host).
- Extensions live under the connectome-host tree so they share its
  `node_modules` — `extends AutobiographicalStrategy` resolves against the
  exact versions the host ships.

### Host requirements (discovery)

For code that must link against things already on the machine:

```jsonc
"requirements": {
  "spring-engine": {
    "probe": ["/opt/spring", "~/spring", "$SPRING_HOME"],
    "prompt": "Path to your Spring engine install",
    "exposeAs": "SPRING_HOME"
  }
}
```

Cook probes the candidates, suggests the first hit, lets you confirm or
override, and exposes the answer as `$SPRING_HOME` — usable in recipe
`${VAR}` references. For install steps, export the parent value and explicitly
select its name with `COOK_PASS_ENV` (see below). The lock records requirement
names and origins, never their resolved answers. **Secrets must not be literals
in recipes or source specs; supply them through requirements or credential
inputs**, not literal defaults or template/environment strings.
`recipe.sha256` hashes the recipe as written, not a redacted copy.

### Host build environment and source credentials

Git pin resolution and host materialization share filtered process settings
with install commands (`bun install`, npm/pip installs, and custom scripts).
The default parent-variable allowlist is:

- `PATH`, `HOME`, `TMPDIR`, `LANG`, `TERM`, `CI`, `USER`, `LOGNAME`, `SHELL`;
- `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`, `LC_COLLATE`, `LC_MONETARY`, `LC_NUMERIC`,
  `LC_TIME`, `LC_PAPER`, `LC_NAME`, `LC_ADDRESS`, `LC_TELEPHONE`, `LC_MEASUREMENT`,
  `LC_IDENTIFICATION`;
- `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` and their lowercase forms;
- `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`;
- `PYTHON`, `npm_config_registry`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`,
  `UV_INDEX_URL`, `CARGO_HOME`, `RUSTUP_HOME`, `PKG_CONFIG_PATH`, `CC`, `CXX`,
  `SSH_AUTH_SOCK` (including package-manager Git dependencies).

These are exact names, not prefix wildcards: other `npm_config_*`, `PIP_*`,
`UV_*`, `CARGO_*`, `RUSTUP_*` or `LC_*` variables require explicit selection.

Host builds receive **only** this base allowlist and explicitly selected parent
names. For operator-only inputs, set **`COOK_PASS_ENV`** to comma- or whitespace-separated
parent environment **names**, for example:

```sh
COOK_PASS_ENV=NPM_TOKEN,PRIVATE_SDK cook install recipe.json
```

Only selected, set parent variables are forwarded; an unset parent name is
omitted, never filled from a requirement, probe, prompt or `--env-file` value.
Recipe requirements, env `${VAR}` values, env-file values and `authSecret`
values are **not injected into build environments**. This is structural, not a
provider/sidecar/Git name-exclusion policy: **any** name (including
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, sidecar secrets, `authSecret` names,
`GIT_SSL_KEY` or `DBUS_SESSION_BUS_ADDRESS`) can be explicitly selected, and
then only its parent value is used. Build selection never overrides Git's
separate acquisition/authentication policy.

**Migration:** requirements needed at build time must be named in COOK_PASS_ENV.
Export the desired value in the parent shell, for example:

```sh
SPRING_HOME=/opt/spring COOK_PASS_ENV=SPRING_HOME cook install recipe.json
```

Previously cook passed its whole environment to host builds. It never injected
resolved requirements, although this README said they were available to install
steps. The explicit parent channel keeps that use case without forwarding recipe
values. Additional package-manager settings previously covered by broad prefix
allowlists must also be selected explicitly. Git has a separate fixed set of
supported authentication/configuration/transport channels below; other ambient
`GIT_*` names are not forwarded, and `COOK_PASS_ENV` cannot extend Git's channels.

Cook never prints or persists values **via the COOK_PASS_ENV channel** in locks,
generated READMEs, recipes or the runtime `.env`. Normal recipe-declared runtime,
credential-file and requirement materialization is separate and unchanged by
this filtering: the runtime `.env` retains the same names, values and mode (0600), including
names that are also `authSecret`. The lock omits resolved requirement answers.
Trust every build receiving an explicitly selected credential.

Git additionally receives by default `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`,
`GIT_ASKPASS`, `SSH_ASKPASS`, and `GIT_TERMINAL_PROMPT` for external authentication;
`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`, `XDG_CONFIG_HOME`,
and `GIT_CONFIG_COUNT` with its indexed `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`
entries; the path-valued `GIT_SSL_CAINFO`/`CAPATH`/`CERT`/`KEY` and corresponding
`GIT_PROXY_SSL_*` variables for custom CAs and client certificates; and
`DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` for desktop keyrings. Helper settings
`GCM_*` and `GH_TOKEN`/`GITHUB_TOKEN` go to Git by default, preserving existing Git
Credential Manager and GitHub CLI setups. Builds receive these only if explicitly
selected. Recipe value names never change Git's environment policy, and
`COOK_PASS_ENV` applies only to builds, not Git. A source's own `authSecret`
name is removed from that action's environment and sent through its header
channel. For these private actions only, credential helpers are disabled for
the source origin, and askpass and terminal prompts are off: a rejected token
cannot erase the operator's saved login. Encrypted client keys and username-only
proxy URLs need their passphrase or password supplied by a credential helper.
Public actions retain external authentication.
Ambient repository-redirection variables such as
`GIT_DIR`/`GIT_WORK_TREE`/`GIT_CONFIG_PARAMETERS` are not forwarded to cook's Git
subprocesses, even if selected for builds. Supported non-routing Git settings remain
available, including `GIT_EXEC_PATH`, `GIT_SSL_NO_VERIFY`, `GIT_PROXY_COMMAND`,
`GIT_HTTP_LOW_SPEED_*`, `GIT_HTTP_PROXY_AUTHMETHOD`, `GIT_HTTP_KEEPALIVE_*`
(`IDLE`, `INTERVAL`, `COUNT`), `GIT_SSL_CERT_TYPE`, `GIT_SSL_KEY_TYPE`,
`GIT_ALLOW_PROTOCOL` and `GIT_PROTOCOL_FROM_USER`.

Allowlisted package-manager variables, proxy URLs and operator-selected values
can carry credentials: forward these only when you trust the build scripts,
which can print or persist anything they receive. This filtering prevents
accidental exposure; it is **not a sandbox**. Builds run as your user, can read
local files (including tool configuration under `HOME`), and on Linux may read
cook's unfiltered parent environment via `/proc/$PPID/environ`. Do not run
untrusted recipes with secrets in cook's environment.

Source URLs must not embed password/token userinfo. Bare usernames such as
`https://user-name.1@host/repo.git` are allowed for credential-helper account
selection. After percent-decoding, usernames must be non-empty and contain only
ASCII letters, digits, `.`, `_` and `-`. Any password component (even empty)
is refused. Known token prefixes (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`,
`github_pat_`, `glpat-`) are rejected anywhere in the decoded username, case-insensitively,
as are token usernames (`oauth2`, `x-access-token`, `x-token-auth`).
Protocol-relative (`//host/path`) spellings require an explicit scheme.
Git source URLs reject queries and fragments because source path derivation
does not support them. npm specs can use ordinary URL suffixes and Git
`#ref`s, but cook rejects credential-shaped query or fragment parameters
(such as `token`, `access_token` and `X-Amz-Signature`) and userinfo in
hosted shorthands. This validation is not shell quoting
and does not make generated Docker commands safe for arbitrary URLs or refs.
Surrounding whitespace and ASCII control characters are also rejected. Unknown
token formats may not be recognized: never put credentials in a source URL.

Host HTTP(S) sources support `authSecret` with **Git >= 2.31** (preflighted before
private acquisition; older Git lacks `GIT_CONFIG_COUNT`): cook resolves the named token from
`--env-file`, the parent environment, or the prompt, and sends Git an
origin-scoped `http.<source origin>/.extraHeader` (`Authorization: Basic` with
`oauth2:<token>`). This is appended to the operator's existing indexed
`GIT_CONFIG_*` entries for every Git call of that source (including pinning and
fetch), never put in argv, the URL, `.git/config`, logs, or the build environment.
The Git credential channel does not add values to the lock or output artifacts.
Artifacts do not classify names by their Git use: runtime `.env` includes
resolved `authSecret` values, and the lock records only requirement metadata,
even if the name is also an `authSecret`.
Runtime persistence does not forward those values to build subprocesses.
Before authenticated network Git calls, cook resolves the effective fetch URL
**offline** with `git ls-remote --get-url` using the curated Git environment and
configuration. Any change from the exact recipe URL (including same-origin path
rewrites via `url.*.insteadOf`) is refused with `E_AUTH_SOURCE_URL_REWRITTEN`;
the error shows the rewritten URL without userinfo. Credentials are only sent to
the exact URL in the recipe: **put the real URL in the recipe or remove the
rewrite**. A rewrite that Git reports as the identical URL is allowed.
`pushInsteadOf` affects pushes, not fetches, so it does not trigger this refusal.
Public sources without `authSecret` retain Git's normal rewrite behavior.

Cook also appends unkeyed, origin-scoped and exact-URL
`http.*.followRedirects=false` settings after forwarded indexed configuration.
Redirects are refused, including cross-origin redirects: **put the final
repository URL in the recipe**, rather than a redirecting URL. Git matches HTTP
configuration against its effective initial URL, not every subsequent request;
relying on curl's redirect header stripping is insufficient.

The origin scope uses URL normalization, while Git's URL matching can differ.
For example, `127.1` versus `127.0.0.1`, or expanded versus compressed IPv6
literals, may not match. This **fails closed** (no injected header); use the
canonical final URL in the recipe. Git failures for private actions retain
useful diagnostics with the token, its base64, and the base64 of `oauth2:<token>`
redacted. Public host clones retain Git's stderr as before. This is not general
redaction of arbitrary credentials emitted by external helpers.

Missing tokens and unsupported transports fail with the declaring source
location only when the action will acquire a checkout; unchanged host checkouts
need no token on a normal rerun. Explicit `--pin-refs` lookups still need remote
authentication. SSH and other
transports can use externally configured Git authentication instead.
An unrecognized credential embedded by the user in a source URL would still be
written to `.git/config` and the lock, so never put credentials in source URLs.
### Host-installed MCP servers

If a stdio MCP server is already installed on the host, declare it in
`mcpServers` like this:

```json
{
  "example": {
    "command": "/opt/node/bin/node",
    "args": ["/opt/example-mcp/server.js", "--stdio"],
    "source": { "external": true }
  }
}
```

`cook install --strict` accepts this declaration without fetching, building,
copying or rewriting the server's launch settings. The source block cannot
also contain git, npm or other fields. Recipes using this marker currently
load only through cook: connectome-host's validator rejects them until a host
change lands.

`cook check` and the install preview list the server as external. The preview
warns without failing if the command is missing or not executable, or if a
detected absolute entry point is missing or not a readable file. The host's
`connectome.lock` records each external server's name, command and declaring
recipe filename, without args, env or a commit pin.
`cook build` rejects the declaration because host paths are not image paths.

Use a literal absolute path for the command. For recognized interpreters
(Node.js as `node`, `nodejs` or a versioned name like `node22`, Bun, Deno,
Python and `uv`),
cook looks past leading interpreter flags for the entry point. A script
path must also be literal and absolute (no `${VAR}`); Python's `-m` can
name an installed module. The launch check rejects common fetch-runner
commands and relative entry points. It leaves server arguments such as
`--repo=acme/widgets` and `application/json` alone, even if they look like paths.

This is an operator-mistake check, not a safety gate or an offline guarantee:
unusual option orders can pass. Cook does not inspect wrappers, scripts or
dependencies. The heuristic can also reject installed launches such as
`python3 -Im pkg.server`, `uv run -m pkg.server`, and `npm --prefix /opt/x start`.
You still need to install and maintain the executable and any files it uses.

External executables that find their interpreter through `PATH` (for example,
`#!/usr/bin/env node`) can pick up cook's selected engines or the user unit's
`PATH`; to keep a specific interpreter, set `command` to its absolute path.

### Sidecars in host mode

`cook install` supports recipes with sidecar `services` and
`containerTemplateFiles`: the agent process runs natively, but sidecars
(databases, wikis) run under docker via a generated
`docker-compose.sidecars.yml`. `run.sh` brings them up with
`docker compose up -d --wait` before exec'ing the agent, renders
runtime templates with `envsubst` (needs `gettext-base`), and honors
`COOK_SKIP_SIDECARS=1`. One networking caveat, warned about at install
time: the native agent reaches sidecars via their **published localhost
ports** — compose service names only resolve inside the docker network.

### Pinned builds

Docker `build` works without `--pin-refs`; unresolved commits are omitted,
not guessed. Add `--pin-refs` for immutable Git provenance.
`--pin-refs` (also optional on `install`) resolves every branch/tag ref —
components and connectome-host itself — to its current commit SHA via
`git ls-remote` at cook time. The SHA is baked into clone/checkout steps
(and the `CH_REF` build-arg default) and recorded in `connectome.lock`,
so rebuilding later reproduces the exact trees. Unresolvable refs (offline,
authentication failures) fail before any files are written or clones/builds start.
Private `authSecret` symbolic refs use the same environment-only token channel. Only full
40-hex SHA-1 or 64-hex SHA-256 object IDs are trusted without remote lookup;
short hex strings are resolved as symbolic refs, like other branch/tag names.
Abbreviated commit IDs cannot be pinned: use the full 40-hex ID from
`git rev-parse <ref>` with `--pin-refs`.

Compatibility: Docker `cook build --pin-refs` also resolves private symbolic
refs with `authSecret` instead of refusing them and requiring a full commit SHA. Resolution
failures are fatal. Docker image-build authentication without `--pin-refs` is
unchanged; its existing credentialed-remote persistence is not fixed here.

### `connectome.lock` v2

Both `cook build` and `cook install` write a v2 lock on success. It records
what cook materialized and where to launch it. The lock never stores resolved
requirement answers.

| Field | What it records |
|---|---|
| `cook.packageVersion` | The version from cook's `package.json`, not a source revision. |
| `recipe` | The root recipe path or URL and SHA-256 of its loaded UTF-8 JSON, before validation or substitution. Programmatic plans without loaded text use canonical recipe JSON. |
| `connectomeHost`, `components` | Git URL/ref and full commit SHA when known. Host installs record checkout HEADs; unpinned Docker refs may have no commit. Host sibling copies have `kind: "copy"` and no commit. npm entries record the declared `spec`; registry specs also get `name` and an exact `version` if declared. No npm lookup is performed and no `integrity` is recorded. |
| `build.dir` | Absolute output directory (the runtime root in a split install). |
| `layout` | Split installs only: the declared roots and connector-state bindings. Informational for external readers; Cook also checks this declaration on reconcile. |
| `state.path` | Split installs only, informational: absolute path to the host state root. |
| `requirements` | Requirement `name`, `envName`, and `origin`; no values. |
| `referencedVariables` | Sorted, unique names, including defaulted and nonsecret variables, provider alternatives, build/sidecar secrets and credential-file overrides (or `path#field`). Not a list of required credentials. |
| `outputs` | Generated or preserved output paths and numeric permission bits. Each `outputs[].path` is relative to `build.dir`; under `--layout`, config-root outputs start with `../` (for example, `../config/recipes/recipe.json` and `../config/.env` for sibling roots). Declared public outputs include the SHA-256 of the bytes cook generated before writing; `.env`, credential/secret files and rendered templates get mode only. Sensitive paths take precedence when declarations overlap. |
| `backend`, `launch`, `engines`, `hostDependencies`, `incomplete` | Launch hints (including `launch.userUnit` when selected) and host install safeguards. |

The new inventory fields don't control clone reuse or launch, verify disk
content, or prove a build is reproducible. npm entries describe declarations,
not globally installed packages. Output digests aren't a recursive inventory
of checkouts or operator state, and digest eligibility doesn't depend on the
values of answers. Use a fresh output directory rather than an untrusted
pre-seeded one. See the [lifecycle RFC](docs/rfc/cook-lifecycle-and-lock-v2.md).

#### Compatibility

- Cook reads v1 and v2 locks and rejects unknown versions. A successful
  build/install upgrades a v1 lock; a failed host upgrade may leave a v1
  incomplete marker, without answers. Old v1 locks may already contain
  secrets: rotate exposed credentials; rewriting the lock doesn't undo disclosure.
- Cook versions before lock v2 treat a v2 lock as unreadable and `cook install`
  reinstalls from scratch, replacing existing checkouts including `app/`.
  Don't run an older cook against a v2 install.
- Cook publishes locks by atomic rename from a same-directory temporary file.
  In the default layout, cook syncs the temporary file before the rename,
  then syncs the directory where supported. Unexpected directory sync failures
  warn about crash durability without undoing publication. New locks honor the
  umask; rewrites preserve an existing regular lock's mode, not its ownership,
  ACLs, or extended attributes. Split-layout locks are always `0600`, including
  incomplete markers.
- A v2-capable cook refuses to reconcile an unreadable or unsupported host
  lock (exit 2). Restore a known-good lock or choose a fresh `--out` directory.
  Before moving a damaged lock aside to reinstall in place, back up the
  install and recover the original `--host-dependency` inputs. Reinstalling
  without a lock can replace existing checkouts, including `app/`.
- A dangling lock symlink is unreadable, not absent: `cook install` refuses
  to reconcile it and `cook run` won't use it as a reason to build.
  An explicit `cook build` regenerates the Docker lock without reading the old one.

### Templates

- `minimal` — single agent, no MCP servers, generic system prompt.
- `zulip-agent` — single agent staffing a Zulip channel.
- `triumvirate` — three-agent fleet (miner + reviewer + clerk) with conductor.

### Build flags

```
--out <dir>            Output directory (default: ./<recipe-name>-cook)
--strict               Fail if any MCP server lacks a `source` block
--image-name <name>    Override the generated image name
--no-prompts           Non-interactive; warn-and-continue on missing values
--env-file <path>      Read variable values from this file before prompting
--pin-refs             Resolve branch/tag refs to commit SHAs; fail if unresolved
```

### Anthropic credentials

A recipe tree whose agents all explicitly set `agent.provider` to `openai-codex` needs no implicit Anthropic credential. Trees containing an Anthropic agent, an omitted provider (which defaults to Anthropic), or an unknown provider retain the Anthropic requirement: either `ANTHROPIC_API_KEY` (a standard API key from [console.anthropic.com](https://console.anthropic.com/)) or `ANTHROPIC_AUTH_TOKEN` (a long-lived OAuth bearer token, sent by connectome-host as `Authorization: Bearer` instead of `x-api-key`). Cook's prompts, generated `.env.example`, and missing-value checks accept either — press Enter at the `ANTHROPIC_API_KEY` prompt to be offered the auth-token alternative. If both are set, connectome-host prefers the auth token. For every provider, when a recipe explicitly substitutes `${ANTHROPIC_API_KEY}` (or `${ANTHROPIC_AUTH_TOKEN}`) without a default, that exact name is required — connectome-host errors at startup on a missing `${VAR}` — so the other credential can't stand in for it. Default-valued references remain optional in Codex-only trees. Cook does not configure Codex authentication.

Host installs: [operator-selected engine preflight](docs/host-engines.md),
[static systemd user-unit export](docs/host-user-unit.md) and
[opt-in split layout and manual handoff](docs/host-layout.md).
connectome-host is installed with `bun install --frozen-lockfile` from its
committed lockfile, unless `--host-dependency` is used (that install re-resolves,
see [docs/host-dependency.md](docs/host-dependency.md)). Either way, a checkout
with neither `bun.lock` nor `bun.lockb` is refused before Bun runs, so a host
with no dependencies is not supported in host mode: Bun writes no lockfile for
it and refuses a frozen install of a hand-written one. When the host declares
`engines.bun`, the `bun` on `PATH` must satisfy it (upgrade Bun, or select one
with `--bun-path` and `--node-path`). A ref change keeps the existing `app/` until the new
checkout has installed, and puts it back if that fails. That rollback lasts
until the next `cook install`: `connectome.lock` stays marked incomplete, so
the next install reinstalls the host from scratch, even at the same `--ch-ref`,
and replaces `app/` with everything in it. In the default layout `run.sh`
starts the host in `app/`, so it also holds the agent's `input/` and
`output/`, `mcpl-servers*.json` and `logs/`: copy what you need out first.

An install whose `app/bun.lock` differs from its commit (an earlier
`bun install` rewrote it) is kept with a warning. To install exactly the
committed versions, repair it in place; do not delete `app/`, for the reason
above:

```bash
cd <installDir>/app
git checkout -- bun.lock
bun install --frozen-lockfile   # with the Bun cook uses: on PATH, or the --bun-path one
```

With `--bun-path`/`--node-path`, put cook's engine directory first on `PATH`
so lifecycle scripts that run `node` get the selected Node, as in cook's own
install (the warning prints this command):

```bash
PATH="<installDir>/.cook-engines/bin${PATH:+:$PATH}" <bun-path> install --frozen-lockfile
```

In a split layout, `.cook-engines/` is under the runtime directory.

## What gets generated

```
<outDir>/                    # cook build (docker backend)
├── Dockerfile               # multi-stage; one builder per source (MCP + extensions) + ch-deps + runtime
├── docker-compose.yml       # single service; bind mounts from workspace mounts
├── .env.example             # template for the Anthropic credential + recipe ${VAR}s
├── .env                     # only when prompts/env-file/process.env supplied values
├── README.md                # operator instructions, data-driven from the recipe
├── connectome.lock          # record of the materialization (components, requirements, launch)
├── extensions/              # local extension bundles (when declared)
└── recipes/
    └── <each-walked-recipe>.json    # lowered configurations (overlays applied, source → sourceMeta)

<installDir>/                # cook install (host backend)
├── app/                     # connectome-host checkout (bun install --frozen-lockfile'd unless --host-dependency; extensions under app/extensions/)
├── <repo-basename>/         # MCP source checkouts (mirrors the container layout)
├── recipes/                 # lowered configurations with host-absolute paths
├── .env                     # shell-sourceable operator values (mode 0600)
├── run.sh                   # launcher: source .env, cd app, exec bun
└── connectome.lock
```

The build context for `docker build` is `<outDir>` itself — operators don't need to clone connectome-cook to build the resulting image.

## Repo layout

```
connectome-cook/
├── bin/
│   └── cook                     # the CLI shim (defers to src/cli.ts)
├── src/
│   ├── cli.ts                   # subcommand dispatch + flag parsing
│   ├── walker.ts                # load + traverse fleet children
│   ├── source-detector.ts       # collect + dedupe McpSource list
│   ├── env-collector.ts         # scan recipes for ${VAR} references
│   ├── prompts.ts               # interactive collection of missing values
│   ├── init.ts                  # cook init templates
│   ├── slug.ts                  # shared slugify helper
│   ├── runtimes/                # per-install-pattern Dockerfile fragments
│   │   └── {npm,pip,custom,index}.ts
│   ├── generators/              # one file per output artifact
│   │   └── {dockerfile,compose,overlay,env,readme}.ts
│   └── vendor/
│       └── recipe.ts            # vendored from connectome-host (re-sync periodically)
├── examples/
│   └── triumvirate/             # canonical hand-curated reference + cook test target
├── docs/
│   ├── DESIGN-NOTES.md          # lessons from building the hand-curated examples
│   └── BUILD-PLAN.md            # phased implementation plan
└── test/
    └── e2e.test.ts              # cook build → verify artifacts round-trip
```

## Why a separate repo

- **connectome-host** is the framework — code, modules, recipe loader. Stays focused on the runtime.
- **Recipe repos** declare what to run, not how to deploy it.
- **connectome-cook** is the bridge: takes any recipe, emits a deployable artifact bundle. Versioned and released independently.

## Home and releases

It lives in anima-research alongside connectome-host, and is released on its own schedule (see [CONTRIBUTING.md](CONTRIBUTING.md#releases)).

Host installs: [hash-pinned local dependency inputs](docs/host-dependency.md).
With `--host-dependency`, nested npm overrides (even unrelated ones) refuse
before install writes; disjoint flat overrides and resolutions remain supported.

## License

Apache 2.0. See [LICENSE](./LICENSE).
