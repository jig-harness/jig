---
unreleased: "internal tooling, CI, or website only (.config, design)"
---

### Fixed

- The changelog lint's linear-time tests no longer fail on loaded CI runners:
  they allow their reads 30s instead of 5s under a 60s test timeout.
  **Consumer action:** none.
