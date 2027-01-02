---
release:
  hub: minor
breaks_older_readers: true
---

### Changed

- The reason a person gives for a Hub hold, stop, release or retry no longer
  enters the permanent recovery log or the Hub database, which keep only its
  digest. The text is kept in the independent evidence store, from which it can
  be removed while the request stays in force. Relay and the MCP tools say what
  the reason is for and that it can be removed. The Hub refuses a reason over
  its limit with a message that names the limit. A Hub database that already
  holds such requests must be recreated together with its recovery database.
