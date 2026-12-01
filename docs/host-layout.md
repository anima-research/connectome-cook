# Opt-in split host layout

A standalone host installation can use `--layout layout.json` with selected
absolute engines (`--bun-path` and `--node-path`, both required), plus an
explicit `--out` runtime directory. An empty `--layout` is an error. Other subcommands reject `--layout`; use install.
The runtime root must equal --out; all five roots must be absolute, distinct (including device/inode identity) and non-overlapping. Example (nonsecret declarations only):

    {
      "schema": "connectome.host-layout/v1",
      "runtime": "/srv/example/runtime",
      "config": "/srv/example/config",
      "state": "/srv/example/state",
      "workspace": "/srv/example/workspace",
      "credentials": "/srv/example/credentials",
      "connectorState": {
        "heartbeat": {
          "HEARTBEAT_CONFIG_FILE": "settings.json",
          "HEARTBEAT_REMINDERS_FILE": "reminders.json"
        }
      }
    }

Code, run.sh, the optional exported unit, connectome.lock, .cook-layout.json
and a generated bunfig.toml live under runtime. Lowered recipes and .env live
under config. See the [v2 lock field table](../README.md#connectomelock-v2)
for the split record and how to resolve output paths. The confirmation preview
names the actual destinations.
The launcher sets DATA_DIR to state, WORKSPACE_DIR to workspace, and runs with
**state as CWD** and umask 077. The optional unit declares the same state root
as a bare WorkingDirectory, using the user-unit renderer's percent escaping
and terminal-backslash/trailing-whitespace refusal.

State is intentional: connectome-host 0.29.0 resolves
fleet child stores (`child.dataDir` or `data/NAME`), `mcpl-servers.agent.json`,
`mcpl-servers.json`, `sleep-privileged.json`, `logs/failures.log`,
`modules.heartbeat.statePath`, the `configPath` and `remindersPath` fields of
`modules.heartbeat.importFrom`, and lessons exports (`output/`, on `/export`,
quit and session switch) against `process.cwd()`. Host-owned relative state
paths therefore stay in state, not the agent workspace or code checkout.
Audit explicit absolute host path overrides separately; Cook does not rebase them.
The launcher passes `--no-env-file --config=<runtime>/bunfig.toml` to Bun. This
prevents cwd .env loading and uses runtime-owned configuration without preloads
**for the top-level host process only**, rather than trusting bunfig.toml in state
or workspace for that process. It also unsets
BUN_OPTIONS before exec to prevent inherited preloads. Config .env is still
explicitly shell-sourced; treat config and runtime as operator-owned inputs.

**Child-process limit:** fleet children and Bun-based stdio servers inherit the
state CWD but not the launcher's Bun flags. They can load a state `.env` or
`bunfig.toml` (including preloads). Do not place untrusted Bun configuration there.
Cook does not export BUN_OPTIONS as a workaround: Bun's whitespace splitting
cannot safely represent runtime paths with spaces. Reliable inherited isolation
needs an upstream host change to pass `process.execArgv` when spawning children.

**Runtime-launch limit:** only the statically walked `fleet.children` recipe tree
is lowered. `modules.fleet` is not refused: classifying its runtime launch policy
safely is not a simple static check. Recipes reached through `fleet--launch`
(including `allowedRecipes` globs, absolute entries, or no allowlist) may be
unwalked and unlowered. Their relative mounts resolve from state, and `.` can
expose the entire state root to the child. Combined with child Bun autoload,
this defeats the top-level protections. Restrict runtime launches to audited,
pre-lowered recipes with explicit safe absolute mounts; otherwise do not use
fleet runtime launches with this layout.

Under `--layout`, Cook lowers every statically walked recipe's `modules.workspace`: relative
mounts are rebased onto the workspace root, preserving relative structure,
names, modes and other options. Thus recipes sharing `./output` still share
`<workspace>/output`. Unset or `true` writes the host defaults explicitly:
`input` at `<workspace>/input` read-only and `products` at
`<workspace>/output` read-write. `false` stays disabled.
A mount of `.` or `./` maps to the workspace root, never the state root.
Absolute mounts within (or ancestors exposing) state/config/runtime/credentials,
and relative paths escaping to expose these reserved roots, refuse.
Mount paths containing `${…}` are refused with the mount name: later runtime
substitution could change both their base and reserved-root exposure. Use literal
paths in the layout recipe. External literal absolute mounts remain unchanged.
`modules.workspace.outsideMounts` is refused because it permits access beyond
the declared mounts, including to reserved roots.
These mappings are not a filesystem sandbox; audit mount contents and symlinks separately.

WORKSPACE_DIR itself has **no connectome-host consumer**; the lowered absolute
mounts provide the workspace binding. The credentials root is only provisioned
empty (0700) and recorded; **no credential consumer or placement is implemented
by Cook**. It is reserved for explicit future bindings.

Each connectorState entry names an existing stdio consumer (by name throughout
the recipe tree). Its environment mapping is lowered to absolute paths under
state/connectors/NAME/. File parents are provisioned privately; file contents
are not created or copied. A file mapping cannot also be a parent of another
mapped file for the same consumer. Unknown/WebSocket consumers, traversal, unsafe
roots and layout-owned DATA_DIR/WORKSPACE_DIR value overrides refuse.
Other connector-specific paths are not guessed or automatically rebased: declare
each state-file env binding explicitly and audit remaining paths.
After lowering, stdio commands and args equal to `.` or `..`, starting with
`./` or `../`, or containing `${` refuse with the server name and value.
Non-absolute commands containing `/` and flag values equal to `.` or `..` or
starting with `./` or `../` in `--flag=value` (or `-f=value`) also refuse.
Source-backed plain relative first args that lower to absolute paths remain
supported. Use literal absolute paths for CWD-relative executable/script paths
and path-valued args. For a command or arg containing `${`, put the concrete
value directly in the recipe (an absolute path where applicable); supplying a
value via the environment or `--env-file` does not bypass this check.
Bare relative args such as `dist/index.js` cannot be distinguished from package
specs and remain the operator's responsibility to audit for the changed CWD.
Relative environment values (e.g. `CFG_PATH=./cfg.json`) also
change base from runtime/app to state; Cook cannot safely classify or rebase
those values. Audit every consumer's relative env paths explicitly.

Linux provisioning creates 0700 roots and state-file parent directories owned
by the effective user. Root and sub-root checks (including `config/recipes`,
`state/connectors` parents, and `runtime/host-inputs` when dependencies are
pinned) run before confirmation without creating directories.
Provisioning and private-file errors name the destination path. Existing roots
with other ownership/modes, symlink ancestors and non-directories refuse. Every ancestor must be owned by root or
the effective user. Group/other-writable ancestors additionally require the
sticky bit (even if root-owned); foreign non-root owners refuse even with the
sticky bit. Backslashes in path components remain accepted; Cook never
chmods/chowns existing roots.
Generated configuration/control files are private, with a 0700 launcher.
Code inside the private runtime root retains upstream build modes.
Code targets reserve runtime controls and both requested and retained unit exports.
Before any clone/copy deletion, Cook rechecks existing target components from
runtime down: symlinks (including dangling links) and resolved escapes/control
collisions refuse with `E_HOST_LAYOUT` naming the target. This also catches
ancestors introduced by earlier actions; it does not sandbox builds or prevent
concurrent filesystem changes.

This first opt-in supports standalone hosts: sidecars, container template files
and legacy recipe credentialFiles refuse rather than leaving mutable files in
the code tree. Enabling `modules.setup` is also refused: without
`CONNECTOME_SETUP_DIR`, it writes `.setup/` and stored keys in `.env` under the
host CWD, but the split launcher sources only config's `.env`. Use the default
layout for these features. Changing or removing a recorded layout on reconcile
refuses. The persistent runtime `.cook-layout.json` marker records `installing`
after confirmation, before invalidating any stale reuse lock or starting builds;
only after the new lock is durable does it become `installed`. An interrupted `installing` phase can
resume with the exact same layout, even after a failed first install left no
lock. A failed reinstall keeps the prior lock marked `incomplete`, preserving
layout, engine, dependency and unit metadata without authorizing clone reuse.
Both `cook run` forms refuse an incomplete lock.
Both marker and lock use same-directory temp files, fsync, atomic rename and
parent-directory fsync. Malformed or unknown marker phases refuse.

An unreadable marker, an unreadable/downgraded lock, or a missing lock with an
installed marker refuses; restore matching records from backup or use fresh
stopped roots. Without a marker, existing `run.sh`, `recipes/` or `data/` refuses split-layout adoption, including when
the lock is unreadable.

**Do not run older cooks on split installations.** They do not know this marker
and cannot be prevented from overwriting the launcher/lock. This version detects
the surviving marker on the next reconcile, but cannot undo an earlier launch
with an old cook's default layout. If the marker is removed and the lock is
unreadable or lacks layout, the previous split installation is indistinguishable from a default installation. Keep independent
backups. There is no importer or in-place adoption; use fresh roots for changes.

## Stopped-install manual handoff checklist

1. Stop every writer to the old host, workspace, connector state and credentials;
   verify they remain stopped.
2. Inventory history, model/identity settings, overlays, writable connector
   settings/reminders, workspace files and external credential files. Record
   owners, modes and old absolute/relative paths, including every workspace mount
   (implicit defaults are ./input read-only and ./output read-write). Separate
   host state/logs from agent workspace contents. Back up independently.
3. Materialize a fresh installation into new, non-overlapping roots. Inspect
   lowered paths and the exported unit without starting it. Keep the same model
   and identity deliberately; Cook does not infer compatibility.
4. With both installations stopped, manually copy the inventoried data to its
   declared destination. Place host CWD-relative overlays, operator MCPL config,
   sleep-privileged.json and fleet child data under the new state root,
   preserving paths relative to the **old host CWD**, not the install root.
   For a default Cook installation, use this old-to-new map:

   | Old path | New path |
   |---|---|
   | `<install>/data/sessions` | `<state>/sessions` (not `<state>/data/sessions`) |
   | Other top-level DATA_DIR contents under `<install>/data/` | Same paths directly under `<state>/` |
   | `<install>/app/data/NAME` or relative `child.dataDir` | `<state>/data/NAME` or same relative child path |
   | `<install>/app/mcpl-servers.agent.json`, `mcpl-servers.json`, `sleep-privileged.json` | Same filenames under `<state>/` |
   | Relative `modules.heartbeat.statePath` or `modules.heartbeat.importFrom.configPath` / `modules.heartbeat.importFrom.remindersPath` under `<install>/app/` | Same relative paths under `<state>/` |
   | `<install>/app/logs/failures.log` | `<state>/logs/failures.log` |
   | `<install>/app/input`, `<install>/app/output` workspace contents | `<workspace>/input`, `<workspace>/output` |
   | Future lessons exports formerly in `<install>/app/output` | `<state>/output` (not the products mount; agent cannot see it by default) |

   Lessons export destination needs an upstream host setting to follow products;
   preserve old exports in the products copy and audit new exports in state.
   Copy other relative/default workspace mount contents into
   workspace preserving their relative structure (./input → workspace/input,
   ./output → workspace/output, . → workspace); keep host CWD-relative files
   including logs/failures.log under state. Check lowered absolute mounts, not
   WORKSPACE_DIR alone. Preserve intended ownership and private modes. Do not
   copy stale launchers, locks, layout markers or code over the new runtime.
   Do not treat an empty-state build as evidence of migrated-store compatibility.
5. Audit absolute connector-state bindings, workspace paths and credential
   consumers. Verify application-specific formats and backups independently.
6. Only after operator review, arrange service management and validate the new
   installation separately. Retain a stopped rollback copy; never let both
   installations write the same state. Cook neither starts services nor
   certifies history migration, credential adoption or recovery.
