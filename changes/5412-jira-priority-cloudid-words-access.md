### Fixed

- Cleared a stored Jira issue priority rank when an issue switches from a standard Jira priority to a custom site priority, scoped Jira outbound breaker and budget keys by site `cloudId` so changing the site works on an existing database, updated Hub dispatch and configuration messages to include Jira alongside Linear, and cached unchanged tracker token files while skipping `/proc/self/mountinfo` reads for private service-account-owned secret files.
