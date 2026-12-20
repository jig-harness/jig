### Changed

- The reason a person gives for a Hub hold, stop, release or retry no longer
  enters the permanent recovery log or the Hub database, which keep only its
  digest. The text is kept in the independent evidence store, where the Hub's
  administrator can have it removed while the request stays in force. Relay,
  the command line and the MCP tools say so where they ask for a reason, and a
  reason over its limit is refused with a message that names the limit. A Hub
  database that already holds such requests must be recreated together with its
  recovery database.
