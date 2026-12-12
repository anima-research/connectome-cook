# Changelog

Notable changes to `connectome-cook`, loosely following
[Keep a Changelog](https://keepachangelog.com/). Entries land with the change
that causes them, as fragment files in [`changelog.d/`](changelog.d/) that are
folded into a version section at release time — see
[CONTRIBUTING.md](CONTRIBUTING.md#changelog).

Everything before the first tagged release predates this file; for its
contents see `git log`.

## Unreleased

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
