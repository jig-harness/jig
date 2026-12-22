### Fixed

- **Hosted Hub Slack bridge durability, recovery, and validation.** Chat-originated
  work requests now persist full attribution (`via`, bridge identity, workspace,
  chat user, forge login, principal, and interaction ID) in `control_request` and
  the independent recovery log. Chat identity links and the pre-acknowledgement
  interaction journal now write through the fenced Hub coordinator and recovery
  log so revocations, erasures, and deduplication survive backup restore; the
  journal stores sensitive action input, receipts, refusal reasons, and a
  minimal subject association (for both chat user and principal across all
  statuses) in erasable recovery-log evidence rather than immutable replay row
  images, records acknowledgement state before crash recovery (`recoverPending`)
  may execute an admission, schedules transient recovery retries by due time
  with cursor pagination, validates every field of settled receipts, and runs
  bounded retention pruning (`pruneExpired`) and recovery in the Socket Mode
  client lifecycle. Principal erasure on `chat-link` handles historical
  revisions separately so erasing a former principal keeps a reassigned active
  binding intact. Slack
  notifications persist a sent marker before each webhook post to prevent
  duplicate delivery after a crash, preserve cancellation and deadline failures
  after an accepted post while still storing its receipt, and keep keys and
  fitting whole links intact when truncating oversized notices. The Slack Socket
  Mode client handle now exposes `status()` and `closed` for terminal
  reconnection failures.
