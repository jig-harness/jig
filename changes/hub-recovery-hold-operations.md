---
release:
  hub: patch
---

### Fixed

- During a recovered Hub's quarantine and any longer recovery hold, source intake, credential refresh and a host's leave now stay open. None admits work, a lease or an effect, so a host can keep reporting, replace an expiring credential or leave while admissions wait for restored effects.
