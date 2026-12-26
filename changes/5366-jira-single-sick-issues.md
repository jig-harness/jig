### Fixed

- Single Jira issues that return server errors during project listings no longer
  open the site circuit breaker or stall listing and offers for healthy issues;
  Jira Health keeps the source `ok` and reports how many Jira issues could not
  be read (leaving Linear and GitHub Health unchanged), while a whole-site
  outage still trips the breaker and a replaced token recovers within one
  listing pass.
