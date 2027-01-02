---
release:
  harness: minor
---

### Added

- The hosted dispatcher gets a higher processor weight than its attempts inside
  the dispatcher unit. Operators can cap each attempt with `agentLimits.cpuCores`.
