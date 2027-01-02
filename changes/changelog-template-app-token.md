---
release:
  plugin: patch
---

### Changed

- The changelog workflow template now mints its GitHub App tokens with `actions/create-github-app-token` 3.5.0 instead of 3.3.0, and keeps its private-key setup, inputs and permissions; a copy you already run keeps its current version and keeps working. **Consumer action:** none.
