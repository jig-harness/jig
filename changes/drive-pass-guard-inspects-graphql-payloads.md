---
release: patch
---

### Fixed

- A guarded drive pass now allows a safe non-merge `gh api graphql` request
  whose document is passed via `--input` (stdin or an absolute file path) or
  `query=@<file>`, while still refusing merge mutations, unreadable request
  documents, and relative request-file paths at the hook layer.
