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
