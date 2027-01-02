---
release:
  hub: patch
---

### Fixed

- Cleared a stored Jira issue priority rank when an issue switches from a standard Jira priority to a custom site priority, scoped Jira outbound breaker and budget keys by site `cloudId` while carrying over persisted same-site holds and hourly budget grants from legacy `jira-reads` keys and keeping legacy or previous-site breaker overrides startable with a startup warning, and updated Hub dispatch and configuration messages to include Jira when Jira is configured while keeping Jira-off dispatch answers unchanged.
