---
release: patch
---

### Fixed

- A Jira offset-paged listing (such as the site's labels) that shifted
  left by more than a page's items while it was read now fails the read
  instead of sending one single-item probe per step without a cap. The
  walk-back is bounded to a page's worth of probes.
