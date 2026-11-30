---
release: patch
---

### Changed

- The dispatcher finds updated GitHub issues in the same request as pull
  requests and open checks. Served pickup repositories can use the default
  one-minute interval without a separate issue listing for each repository.
