---
release: patch
---

### Changed

- The plugin's shared JUnit reader keeps a failed case's failure message,
  the `message` attribute of its first `<failure>` or `<error>`, beside its
  result, so a gate that reads a report can tell two failures under one
  name apart.
