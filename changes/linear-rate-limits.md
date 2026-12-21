### Fixed

- A throttled Linear pickup waits and checks the issue again before writing. When its claim window ends, the Hub can offer the pickup again.
- The publisher retries Linear comments and state changes after an explicit rate refusal. The Hub honors Retry-After on Linear reads and otherwise backs off within the quota window.
