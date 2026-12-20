### Changed

- The Hub keeps the hold of a source that is down, and the requests it has
  taken from the hour, in its storage and recovery log. A restart or a restore
  neither forgets an open hold nor starts the hour again. It can cost a source
  up to one block of `callsPerHour`, a twentieth rounded up to a whole request
  ([limits](../packages/hub/README.md#limits)).

### Fixed

- Stopping the Hub no longer counts the requests it breaks off as an outage of
  their source.
- A Hub that is already serving stops admitting work when the newest entry of
  the partition it decides in, or that entry's payload, is missing or changed in
  its recovery log. Before, only a start, a backup or a restore noticed. The
  check is in the log's own `recovery_append` routine. The owner of a PostgreSQL
  log that is already set up
  [replaces that routine](../packages/hub/README.md#postgresql-setup).
- A host asks again for an offer whose claim the Hub refused while it read the
  issue again, as it does after each start. Before, the host ignored that offer
  until it restarted.
