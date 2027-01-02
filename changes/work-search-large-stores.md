---
release:
  hub: patch
---

### Fixed

- Relay Work search checks titles, issue keys, epic IDs and pull request numbers before
  loading work details, so a narrow search can find matches in a repository
  with thousands of issues.
