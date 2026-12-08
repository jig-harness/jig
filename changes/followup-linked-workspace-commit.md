---
release: patch
---

### Fixed

- A workspace Orca links to a merged pull request counts as joined to it only while its checkout holds the pull request's commit, so a workspace reset to an older commit neither blocks a follow-up replay nor is chosen for a fresh one.
