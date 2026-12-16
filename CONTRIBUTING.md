# Contributing to connectome-cook

connectome-cook is part of the Connectome ecosystem
([connectome-host](https://github.com/anima-research/connectome-host),
[agent-framework](https://github.com/anima-research/agent-framework),
[membrane](https://github.com/antra-tess/membrane),
[context-manager](https://github.com/anima-research/context-manager),
[chronicle](https://github.com/anima-research/chronicle)) and follows the
same conventions as its siblings. When in doubt, recent merged PRs are the
best reference.

Everything below applies to every change however it lands — external PR or
maintainer direct push — and to human and AI authors identically. There is
no separate rulebook for either.

## How changes land

- External contributions come as PRs against `main`, from a fork or a repo
  branch. Maintainers also land small changes directly on `main`.
- Branch names: `feat/<kebab-case>`, `fix/<kebab-case>`, `docs/`, `chore/`.
- PRs are merged as **true merge commits** — no squash, no rebase-merge.
  Because nothing is squashed, keep individual commits coherent.
- To update a stale branch, rebase onto `main` or merge `main` in; both are
  accepted.
- Stacked PRs and cross-repo companion PRs are fine, but **declare them** in
  the body with merge-order guidance ("stacked on #7 — review that first";
  "safe to merge in either order because …"). cook vendors connectome-host's
  recipe loader (`src/vendor/recipe.ts`) and installs the host it cooks, so
  a change here is often one half of a pair with connectome-host: say which
  side is safe to land first and what happens if only one does.

## What a PR should contain

Body shape (the PR template mirrors this): **Problem / Changes / Tests**,
plus, when applicable, **Not verified**, **Out of scope**, and
**Companion PRs**. The conventions that matter:

- **Evidence over assertion.** State the test baseline numerically:
  "`bun test`: N pass / M fail, failure count identical to `main` baseline."
  A claim like "all tests pass" without the count will be re-verified anyway,
  so save the reviewer the trip.
- **Say what you did NOT verify.** The suite checks the artifacts cook
  generates; it doesn't run `docker compose build` or a real host install.
  An honest "generated Dockerfile not built" is respected; a silent gap that
  review uncovers is not.
- **Tests accompany behavior changes.** Review scrutinizes test substance,
  not mere presence — a test that can't fail on the unfixed code will be
  called out.
- **Changelog fragment** in `changelog.d/` for anything behavior-affecting
  (see below).

Conventional-commit-style titles (`feat(check): …`, `fix(host): …`) are the
house default; plain descriptive titles are accepted.

## Review process — what to expect

- Review arrives as **ordinary PR comments**, not GitHub review approvals —
  the comment thread is the gate. Reviews are frequently AI-generated and
  explicitly labeled as such, with a severity verdict and itemized findings.
- The reviewer will typically **run your branch** (typecheck, test suite,
  cooking a recipe) and paste transcripts. Claims are checked, not trusted.
- Respond by pushing fix commits and replying per finding — "Addressed in
  `<sha>`" — rather than force-pushing a rewritten branch.
- Maintainers may push small review fixes **directly to your branch** to keep
  things moving. Say so in the PR body if you'd rather they didn't.
- PRs are never closed silently: a closed PR gets a one-line disposition
  comment (usually supersession by another PR).

## AI-assisted contributions

AI-written code is the norm in this ecosystem, welcome from everyone, and
held to exactly the same evidence standards as anything else. Declare it the
way we do:

- the `🤖 Generated with [Claude Code](https://claude.com/claude-code)`
  footer (or equivalent for your tooling) in the PR body, and
- a `Co-Authored-By:` trailer naming the model in commits.

## Changelog

Changelog entries land as **fragment files** in
[`changelog.d/`](changelog.d/) — one file per change — and are folded into
`CHANGELOG.md` (loosely [Keep a Changelog](https://keepachangelog.com/)) at
release time. One file per change keeps concurrent PRs from conflicting in
a shared `## Unreleased` section.

- **Format:** `changelog.d/<slug>.<breaking|added|changed|fixed>.md`, a flat
  file directly in `changelog.d/`, containing one or more markdown bullets
  (`- …`) written exactly as they should appear in `CHANGELOG.md`:
  continuation lines indent two spaces, nested bullets are fine, headings
  and horizontal rules are refused, except inside a fenced code block
  indented with its bullet (a migration snippet, say). The slug just has to be unique among
  pending fragments and filesystem-safe — the PR number works, and so does
  the branch name with `/` replaced by `-`. The release script scans the
  directory fail-closed: a subdirectory, an unrecognized category suffix, or
  any other stray file aborts the release rather than silently stranding an
  entry. CI runs the same checks on every pull request and push to `main`
  (`node scripts/release-changelog.mjs --check`), so a malformed fragment
  fails on the change that adds it. See
  [`changelog.d/README.md`](changelog.d/README.md) for an example.
- **The fragment lands with the change** — same commit, or at least the same
  PR. This binds direct pushes to `main` just as much as PRs. On PRs, CI
  enforces it softly: touching `src/` or `bin/` without adding a fragment
  (or editing `CHANGELOG.md`) fails the `Changelog` check unless the
  `no-changelog` label is applied.
- **What needs an entry:** anything an operator or recipe author would
  notice — CLI commands, flags and output, the generated Dockerfile,
  compose file and other artifacts, host-install layout and behavior, the
  `connectome.lock` format, which recipes are accepted or refused,
  defaults. Internal refactors, test-only, and docs-only changes don't.
- **Breaking entries are audience-scoped.** Open the bullet by naming who
  needs to act (`- **Operators of host installs:** …`) and cover: **who
  needs to act**, **migration**, and **unchanged** (what readers might fear
  broke but didn't). A change that makes an existing `connectome.lock`,
  install directory or generated bundle unusable without re-cooking is
  breaking.
- **Editing `## Unreleased` in `CHANGELOG.md` directly still works** and is
  merged with the fragments at release time — it's the place to restructure
  pending entries, and the escape hatch for anything the fragment format
  can't express. Keep one `## Unreleased` heading — the release script
  refuses more than one, since only the first is ever cut.

## Releases

Releases are git tags with a GitHub release each. Nothing is published to
npm: consumers clone the repository at a tag. Cutting one is a maintainer
action, and version bumps are not part of feature PRs.

```bash
git checkout main && git pull        # clean tree, CI green on this commit
npm version <patch|minor|major>      # fold the changelog, commit, tag vX.Y.Z
git push --follow-tags               # the release commit and its tag
```

- `npm version` runs the `version` hook (`scripts/release-changelog.mjs`,
  under node), which folds the pending fragments plus any entries filed
  directly under `Unreleased` into `## X.Y.Z — YYYY-MM-DD`, dated where the
  release is cut (subsections in
  `### Breaking` / `### Added` / `### Changed` / `### Fixed` order), deletes
  the consumed fragments, keeps a fresh empty `Unreleased` above, and
  refuses to release when there is nothing to release. npm then commits
  `package.json`, `CHANGELOG.md` and `changelog.d/` as `X.Y.Z` and tags
  the commit `vX.Y.Z`. When the hook refuses, npm has already written the
  new version into `package.json` and leaves it there: restore it
  (`git checkout package.json`) before running `npm version` again.
- The pushed tag triggers the `Release` workflow (`release.yml`). It
  refuses a tag that doesn't match `package.json`'s version, has no
  changelog section, or isn't on `main`; typechecks and runs the suite; and
  then creates the GitHub release with that changelog section as its notes.
  A version with a prerelease part (`0.2.0-rc.1`) is marked as a
  prerelease, and a final version can follow its prereleases
  (`0.2.0-rc.1`, then `0.2.0`). To correct a release's notes afterwards,
  edit the release on GitHub (and fix the changelog on `main` for the
  record): the workflow leaves an existing release alone, so re-running it
  doesn't overwrite the edit.
- When the workflow fails on a tag, no release exists yet. Re-run it if the
  failure was a blip; if the tagged commit itself is broken, fix `main` and
  release the next patch rather than moving the tag.
- **Which bump:** before 1.0, a release with anything under
  `### Breaking` takes a new minor (0.3.x to 0.4.0); from 1.0, a new
  major. A prerelease of such a version (`0.4.0-rc.1`) counts as it. The
  `version` hook refuses any other bump while a `breaking` fragment or a
  filled `### Breaking` subsection is pending, before npm commits or tags,
  and the `Release` workflow refuses a tag whose changelog section has one.

## Building and testing

```bash
bun install
bunx tsc --noEmit   # typecheck (bun runs TypeScript without checking types)
bun test            # test suite
./bin/cook --help   # run from source
```

CI (`ci.yml`) runs the typecheck and the suite on every pull request and
every push to `main`, on ubuntu with Bun 1.4.3 and the latest Bun, after a
frozen-lockfile install (`bun install --frozen-lockfile`), which fails when
`bun.lock` doesn't match `package.json`. If you change dependencies, commit
the regenerated `bun.lock`.

See `docs/DESIGN-NOTES.md` and `docs/BUILD-PLAN.md` for how cook is built.
