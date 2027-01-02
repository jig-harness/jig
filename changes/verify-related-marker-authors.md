---
release:
  harness: patch
---

### Security

- GitHub related-issue migration verifies repository write access before trusting
  legacy markers based on the author's association with the repository. It skips
  those markers when access is absent or cannot be verified, reports them in
  `skipped` with `reason` (`no-write-access` or `unverified`), and exits `1`
  from `migrate-relations` when any marker is `unverified` so the operator knows
  to rerun.
