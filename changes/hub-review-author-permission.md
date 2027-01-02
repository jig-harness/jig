---
release:
  hub: patch
---

### Fixed

- On a Hub-managed pull request, a reviewer whose GitHub organization membership
  is private can start a repair round when GitHub confirms repository write
  access. Work shows when a comment was skipped because the Hub could not
  verify the author's access.
