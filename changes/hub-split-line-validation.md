---
release: patch
---

### Fixed

- A Hub keeps the previous repository line when a split report contains malformed needs, decisions or failed reads, or exceeds the assembly limit. It reports a line over the limit as a `hub.report.line-skipped` event and discards its parts.
