---
release: patch
---

### Fixed

- `file-issue` adds a label of a non-recommended category when the issue is the work the category's notes name, so an issue that belongs to a delivery program carries its program's label, which routes its pull request to that program's base branch; an issue outside the program still carries none.
