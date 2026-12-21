### Added

- Installed Hub `bind-source` command (`bind`, `list`, `check`, and `remove`) to bind, inspect, and unbind Linear teams for configured repositories by team key or UUID. Before writing to the authority registry, `bind` verifies the organization, team, configured claim and settlement workflow states, optional assignee, and repository mapping using the Linear read key alone, prints the planned change, supports `--dry-run`, is idempotent across reruns and mid-flight kills, and reports errors by setting name without printing credentials.
- Read-only `bind-source ... check` command to test a Linear workspace setup without writing to Linear or the registry, listing which issues would be offered and why others would not (`label`, `state`, `assignee`, `team`, or `blocked`).
