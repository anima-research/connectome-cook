# Changelog

Notable changes to `connectome-cook`, loosely following
[Keep a Changelog](https://keepachangelog.com/). Entries land with the change
that causes them, as fragment files in [`changelog.d/`](changelog.d/) that are
folded into a version section at release time — see
[CONTRIBUTING.md](CONTRIBUTING.md#changelog).

Everything before the first tagged release predates this file; for its
contents see `git log`.

## Unreleased

## 0.2.0 — 2026-12-16

### Breaking

- **Operators of host installs (`cook install`):** install and build commands
  (`bun install`, npm/pip installs, custom build scripts) no longer receive
  cook's whole environment (#11). They get a fixed allowlist (`PATH`, `HOME`,
  locale, proxy and CA-bundle variables, `SSH_AUTH_SOCK`, `CC`/`CXX` and a few
  exact package-manager names such as `npm_config_registry` and
  `PIP_INDEX_URL`; see the README) plus any parent variables named in the new
  `COOK_PASS_ENV` (comma- or space-separated names, not values). Recipe
  requirements, `${VAR}` values, `--env-file` values and `authSecret` tokens
  are never injected into builds. Cook's own Git commands likewise get only
  that allowlist plus a fixed set of Git authentication, configuration and
  transport variables; other ambient `GIT_*` variables are dropped, and
  `COOK_PASS_ENV` does not extend them.
  - **Who needs to act:** anyone whose build relies on a variable outside the
    allowlist, such as a registry token, another `npm_config_*`/`PIP_*`/`UV_*`
    setting, or a requirement such as `$SPRING_HOME` read during the build.
    A failing build now suggests `COOK_PASS_ENV`.
  - **Migration:** export the value in the shell that runs cook and name it,
    e.g. `SPRING_HOME=/opt/spring COOK_PASS_ENV=SPRING_HOME cook install
    recipe.json`.
  - **Unchanged:** the runtime `.env` keeps the same names, values and 0600
    mode; `connectome.lock` still omits resolved requirement answers. Values passed with `COOK_PASS_ENV` are not
    written to the lock, generated READMEs or `.env`. The filtering is not a
    sandbox: builds still run as your user.
- **Host installs with private (`authSecret`) HTTP(S) sources:** the token is
  now sent to Git as an origin-scoped `http.<origin>/.extraHeader` through the
  environment, never in the clone URL, argv, `.git/config`, logs or the build
  environment (#11). This needs Git >= 2.31, which cook checks before
  acquiring the source. For these sources cook refuses a fetch URL that Git
  configuration rewrites (`url.*.insteadOf`, `E_AUTH_SOURCE_URL_REWRITTEN`),
  refuses HTTP redirects, and turns off credential helpers for the source
  origin, askpass and terminal prompts, so a rejected token cannot erase a
  saved login. Git error output is kept with the token redacted.
  - **Who needs to act:** operators on Git older than 2.31, and recipes whose
    private source URL is rewritten or redirects.
  - **Migration:** upgrade Git, and put the final repository URL in the
    recipe (or remove the rewrite).
  - **Unchanged:** public sources clone as before, URL rewrites included.
    A rerun that keeps an unchanged private checkout needs no token. SSH and
    other transports still use externally configured Git authentication.

- **Operators of host installs (`cook install`):** connectome-host is now
  installed with `bun install --frozen-lockfile`, as the Docker build
  already does: it gets exactly the versions in the host's committed
  `bun.lock`, and `<installDir>/app/bun.lock` is no longer rewritten. The
  install preview shows the command. A reinstall now keeps the existing
  `app/` (as `.app.cook-previous`) until the whole install has succeeded,
  and puts it back when the install is refused or the clone, the build or
  writing the install's outputs fails. That rollback lasts until the next
  run: `connectome.lock` stays marked incomplete (cook removes it when it
  cannot rewrite it), so the next `cook install` reinstalls the host from
  scratch, even at the same `--ch-ref`, and replaces `app/` with everything
  in it. In the default layout that includes the agent's `input/` and
  `output/`, `mcpl-servers*.json` and `logs/`: copy what you need out
  first. If cook is interrupted before the install completes, the next run
  treats the set-aside copy as the installed host (a `--host-dependency`
  retry checks its pins) and puts it back before reinstalling; if it is
  interrupted after the install completed, while discarding the copy, the
  next run finishes the discard. Recipe clone, copy and template targets at
  `.app.cook-previous` or `.app.cook-discarded` in the install directory are
  refused. Restoring and discarding the copy are themselves best-effort:
  a crash or I/O error during either can still lose the old copy.
  - **Who needs to act:**
    - Anyone installing a connectome-host ref whose `bun.lock` was not
      regenerated after a `package.json` change. cook now stops instead of
      silently resolving other versions: with `E_HOST_LOCKFILE_STALE` when
      `package.json` adds or removes a dependency the lockfile does not
      record, otherwise with `E_HOST_INSTALL`, which lists any changed
      ranges as a possible cause. connectome-host tags v0.4.0, v0.5.4 and
      v0.6.0–v0.7.4 commit lockfiles that do not match their
      `package.json`.
    - Anyone whose `bun` on `PATH` is older than the host's `engines.bun`,
      including Bun older than 1.4.3 with connectome-host since v0.11.0
      (`engines.bun` `>=1.4.3`; from v0.12.0 its `bun.lock` is
      `lockfileVersion` 2, which Bun 1.3.x cannot read). cook now refuses
      with `E_HOST_BUN_VERSION` before installing. Upgrade Bun, or select
      one with `--bun-path` and `--node-path`; do not regenerate `bun.lock`
      with the older Bun. An `engines.bun` that is empty or not a string
      cannot be compared: cook warns and does not check Bun.
    - Anyone installing a host checkout with neither `bun.lock` nor
      `bun.lockb`, with or without `--host-dependency`: it stops with
      `E_HOST_LOCKFILE_MISSING` before `package.json` is edited or Bun runs,
      whatever its `package.json` declares. A host with no dependencies is
      not supported in host mode, since Bun writes no lockfile for it and
      refuses a frozen install of a hand-written one.
  - **Migration:** choose a `--ch-ref` whose `bun.lock` matches its
    `package.json`, or regenerate and commit `bun.lock` in your
    connectome-host repository. An existing install may already have the
    problem this fixes: when a kept checkout's `app/bun.lock` differs from
    its commit, cook warns and keeps it. To install exactly the committed
    versions, repair it in place, with the Bun cook uses (on `PATH`, or the
    `--bun-path` one):

    ```bash
    cd <installDir>/app
    git checkout -- bun.lock
    bun install --frozen-lockfile
    ```

    With `--bun-path`/`--node-path`, run the last step as
    `PATH="<installDir>/.cook-engines/bin${PATH:+:$PATH}" <bun-path> install --frozen-lockfile`
    (split layout: `.cook-engines/` is under the runtime directory), so
    lifecycle scripts that run `node` get the selected Node, as in cook's
    own install; the warning prints this command.

    Do not delete `app/` and re-run instead: in the default layout it also
    holds the agent's `input/` and `output/`, `mcpl-servers*.json` and
    `logs/`.
  - **Unchanged:** existing installs and their `connectome.lock`; a
    reconcile that reuses the host checkout does not reinstall it.
    `--host-dependency` installs still run plain `bun install`, because
    they edit `package.json` on purpose; afterwards only the pinned
    packages are verified in the resulting lock, and other packages may
    resolve to other versions than the committed lockfile. MCP and
    extension builds, and connectome-host's own `postinstall`, are not
    affected.

### Added

- `--pin-refs` (for `cook build` and `cook install`) resolves branch and tag
  refs of private `authSecret` sources through the same environment-only token
  channel, instead of refusing them and requiring a full commit SHA (#11).
  Resolution failures stay fatal and show Git's diagnostics with the token
  redacted.

- `source: { external: true }` marks a stdio MCP server already installed on
  the host (#18). `cook install`, including `--strict`, uses it as declared
  without fetching, building, copying or rewriting it; `cook check` and the
  install preview list it as external, and the preview warns without failing
  when the command or a detected entry point is missing. The host's
  `connectome.lock` records each one's name, command and declaring recipe
  under `external`. The command must be a literal absolute path, and a launch
  check rejects common fetch runners (`npx`, `uvx`, …) and relative entry
  points; it catches operator mistakes and is not a safety gate. `cook build`
  refuses these servers, since host paths are not image paths. Until
  connectome-host accepts the marker, such recipes load only through cook.

### Fixed

- Default-layout `connectome.lock` publication syncs the temporary file before
  the rename and the directory after it where supported; an unexpected
  directory sync failure warns instead of failing or rolling back the install.
  Rewrites now keep the existing lock's setuid, setgid and sticky bits too (#15).
- A dangling `connectome.lock` symlink is unreadable rather than absent:
  `cook install` refuses to reconcile it (exit 2) and `cook run` reports it
  instead of building (#15).

## 0.1.1 — 2026-12-12

### Fixed

- The first GitHub release is 0.1.1. The `v0.1.0` tag exists but has no
  release: three of the suite's assertions pinned the version string
  `0.0.1`, so the release workflow's tests failed on the bumped version
  and no release was created. They now read the version from
  `package.json`. cook itself is the same at both tags.

## 0.1.0 — 2026-12-12

### Added

- Tagged releases: each `vX.Y.Z` tag has a
  [GitHub release](https://github.com/anima-research/connectome-cook/releases)
  whose notes are that version's section of this file, and
  `cook --version` at a tag's checkout prints that version. Clone at a tag
  (`git clone --branch vX.Y.Z …`) to pin a release.
