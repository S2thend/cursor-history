# Read the installed package version

- Read the version once from this package's package.json, relative to the module rather than
  the consumer's working directory. Share it across backups, the CLI, and the local web UI.
- Support source execution and the published ESM and CommonJS layouts on existing supported
  Node versions. Keep backup producer and cursorHistoryVersion fields unchanged.
- Remove generated version sources and their build/typecheck gates. A version-only package.json
  change must be reflected on the next process start without rebuilding or generating files.
- Verify a packed package whose version changes after building, including CLI and ESM/CommonJS
  backup metadata. Keep the current release version and record the change under Unreleased.
