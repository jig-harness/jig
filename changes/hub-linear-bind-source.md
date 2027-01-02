---
release:
  hub: minor
---

### Added

- Installed Hub `bind-source` command (`bind`, `list`, `check`, and `remove`) to bind, inspect, and unbind Linear teams in a named authority registry, by team key or UUID. Before writing to the authority registry, `bind` verifies the organization, team, configured claim and settlement workflow states, optional assignee, and repository mapping using the Linear read key alone, prints the planned change, supports `--dry-run`, is idempotent across reruns and mid-flight kills, and reports errors by setting name without printing credentials.
- Read-only `bind-source ... check` reports current Linear matches, exclusions, and possible claim refusals. The running Hub can offer fewer issues based on stored work, operator controls, limits, and host readiness.
- Drain and rebind any existing mapped Linear binding that lacks target repository metadata.
