- Default-layout `connectome.lock` publication syncs the temporary file before
  the rename and the directory after it where supported; an unexpected
  directory sync failure warns instead of failing or rolling back the install.
  Rewrites now keep the existing lock's setuid, setgid and sticky bits too (#15).
- A dangling `connectome.lock` symlink is unreadable rather than absent:
  `cook install` refuses to reconcile it (exit 2) and `cook run` reports it
  instead of building (#15).
