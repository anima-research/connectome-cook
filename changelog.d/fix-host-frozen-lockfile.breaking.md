- **Operators of host installs (`cook install`):** connectome-host is now
  installed with `bun install --frozen-lockfile`, as the Docker build
  already does: it gets exactly the versions in the host's committed
  `bun.lock`, and `<installDir>/app/bun.lock` is no longer rewritten. The
  install preview shows the command. A reinstall now keeps the existing
  `app/` (as `.app.cook-previous`) until the whole install has succeeded,
  and puts it back when the install is refused or the clone, the build or
  writing the install's outputs fails (`connectome.lock` stays marked
  incomplete, so the next run reinstalls). If cook is interrupted before
  that, the next run puts the set-aside copy back before doing anything else
  with `app/`. Restoring and discarding the copy are themselves best-effort:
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
      with the older Bun.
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
    its commit, cook warns and keeps it. To reinstall exactly the committed
    versions, delete `<installDir>/app` and re-run `cook install`.
  - **Unchanged:** existing installs and their `connectome.lock`; a
    reconcile that reuses the host checkout does not reinstall it.
    `--host-dependency` installs still run plain `bun install`, because
    they edit `package.json` on purpose; afterwards only the pinned
    packages are verified in the resulting lock, and other packages may
    resolve to other versions than the committed lockfile. MCP and
    extension builds, and connectome-host's own `postinstall`, are not
    affected.
