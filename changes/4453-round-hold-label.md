---
release:
  hub: patch
---

### Fixed

- The Hub compares a pull request's freshly read labels against its base policy's hold labels when deciding repair rounds, so a pull request carrying a hold label no longer receives repeated round offers and pre-launch host refusals while its recorded readiness verdict is not current.
