---
release: minor
---

### Added

- Configure models by subagent role for scouts, reviews, and CI repairs. A
  role can name a model directly or use a tier from the routing table. Set
  `routing.stages.work_batch` to opt batch sessions into the standard tier.
  The routing audit checks both settings. CI repairs read repository role and
  repair-skill configuration from the trusted base branch, or the integration
  branch for a stacked pull request; user and environment overrides still
  apply.
