### Fixed

- Cleared a stored Jira issue priority rank when an issue switches from a standard Jira priority to a custom site priority, scoped Jira outbound breaker and budget keys by site `cloudId` while keeping legacy `jira-reads` and previous site breaker entries startable with a startup warning, and updated Hub dispatch and configuration messages to include Jira when Jira is configured while keeping Jira-off dispatch answers unchanged.
