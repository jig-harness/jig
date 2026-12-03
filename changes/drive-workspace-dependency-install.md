---
release: patch
---

### Fixed

- After a base merge, refresh JavaScript workspace members from the enclosing workspace root so a nested lockfile cannot trigger a standalone install that fails to resolve workspace or catalog dependencies. Independent nested projects still use their own lockfiles.
