---
release:
  hub: patch
---

### Fixed

- A Hub that starts while its PostgreSQL server is away waits and then serves,
  instead of ending at once. Until now a few quick starts during an outage could
  make the service manager give up, and the Hub stayed down after the server was
  back. It waits the same way for a session that was cut off and still holds the
  lock on the decisions, for 20 minutes at most. A wrong password, a wrong
  database and damaged storage still end the start at once. A start beside a Hub
  whose decision is still open no longer takes the store from it
  ([when the Hub pauses](../packages/hub/README.md#when-the-hub-pauses)).
  **Consumer action:** none.
