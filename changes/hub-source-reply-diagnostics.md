---
release:
  hub: patch
---

### Fixed

- When a Hub tracker read or periodic pull-request mergeability read returns an
  invalid or incomplete reply (including malformed pull fields), the source log
  identifies the requested item or listing and names the failure without
  recording the reply.
- Long, opaque, or secret-shaped stable IDs in Hub source diagnostics are
  logged as bounded `sha256:` references instead of being dropped, without
  relaxing the shared logger's redaction.
