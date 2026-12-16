---
release: patch
---

### Fixed

- Jig can now file an unsized review finding when the Jira create screen lacks
  the size field. It still defaults to `small` where available and reports a
  missing field when the finding specifies a size.
