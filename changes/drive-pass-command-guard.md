---
release: patch
---

### Fixed

- A drive pass refuses direct Git pushes and pull-request merge commands. The guarded push still checks the person's push hold before it updates the pull-request branch.
