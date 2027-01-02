---
release:
  hub: patch
---

### Fixed

- Single Jira issues that return server errors or time out during project
  listings or start checks no longer open the site circuit breaker or stall
  healthy issues; Jira Health keeps the source `ok` and reports how many Jira
  issues could not be read (leaving Linear and GitHub Health unchanged), while
  a whole-site outage or site-check timeout still opens the site breaker in at
  most two requests, a 429 site refusal applies the quota window, and a
  replaced token recovers within one listing pass.
