---
release:
  plugin: patch
---

### Fixed

- `file-issue` adds a label of a non-recommended category when the issue is the work the category's notes name, so an issue that belongs to a delivery program carries its program's label, and in a repository where the first `pull_requests.base_rules` rule that matches the issue's labels is one naming that label with the program's branch as its `base`, the issue's pull request is routed to that branch; an issue outside the program still carries none.
