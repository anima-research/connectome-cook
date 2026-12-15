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
