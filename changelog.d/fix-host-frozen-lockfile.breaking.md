- **Operators of host installs (`cook install`):** connectome-host is now
  installed with `bun install --frozen-lockfile`, as the Docker build
  already does: it gets exactly the versions in the host's committed
  `bun.lock`, and `<installDir>/app/bun.lock` is no longer rewritten. The
  install preview shows the command.
  - **Who needs to act:** anyone installing a connectome-host ref whose
    `bun.lock` was not regenerated after a `package.json` change. cook now
    stops with `E_HOST_LOCKFILE_STALE`, naming the ranges that differ (or
    `E_HOST_INSTALL` when it cannot tell), instead of silently resolving
    other versions. A host checkout with neither `bun.lock` nor
    `bun.lockb` stops with `E_HOST_LOCKFILE_MISSING` before Bun runs,
    whatever its `package.json` declares: a host with no dependencies must
    still commit a lockfile (every connectome-host tag since the Bun
    migration commits `bun.lock`). Older
    connectome-host tags v0.4.0, v0.5.4 and v0.6.0–v0.7.4 commit lockfiles
    that do not match their `package.json`.
  - **Migration:** choose a `--ch-ref` whose `bun.lock` matches its
    `package.json`, or regenerate and commit `bun.lock` in your
    connectome-host repository.
  - **Unchanged:** existing installs and their `connectome.lock`; a
    reconcile that reuses the host checkout does not reinstall it.
    `--host-dependency` installs still run plain `bun install`, because
    they edit `package.json` on purpose (the resulting lock is still
    verified). MCP and extension
    builds, and connectome-host's own `postinstall`, are not affected.
