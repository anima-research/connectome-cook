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
