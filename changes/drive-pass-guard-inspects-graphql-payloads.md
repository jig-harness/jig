---
release: patch
---

### Fixed

- Guarded drive passes can send review replies through `gh api graphql --input -`.
  The guard checks the query in the JSON request and still blocks direct
  merges, auto-merge mutations, unreadable requests and file-backed queries.
