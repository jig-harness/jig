### Fixed

- A host asks again for an offer whose claim the Hub refused while it read the
  issue again, as it does after each start. Before, the host ignored that offer
  until it restarted.
- A Hub that is already serving on a PostgreSQL recovery log stops admitting
  work when the newest entry of the partition it decides in, or that entry's
  payload, is missing or changed. Before, only a start, a backup or a restore
  noticed. The check is in the log's own `recovery_append` routine. The owner of
  a log that is already set up
  [replaces that routine](../packages/hub/README.md#postgresql-setup).
