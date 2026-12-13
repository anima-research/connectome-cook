- `--pin-refs` (for `cook build` and `cook install`) resolves branch and tag
  refs of private `authSecret` sources through the same environment-only token
  channel, instead of refusing them and requiring a full commit SHA (#11).
  Resolution failures stay fatal and show Git's diagnostics with the token
  redacted.
