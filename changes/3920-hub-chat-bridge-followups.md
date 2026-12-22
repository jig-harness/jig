### Fixed

- **Hosted Hub Slack bridge durability, recovery, and validation.** Chat-originated
  work requests now persist full attribution (`via`, bridge identity, workspace,
  chat user, forge login, principal, and interaction ID) in `control_request` and
  the independent recovery log. Chat identity links and the pre-acknowledgement
  interaction journal now write through the fenced Hub coordinator and recovery
  log so revocations, erasures, and deduplication survive backup restore; the
  journal persists validated action input (without secret response URLs) and
  exposes `recoverPending` for crash recovery, validates every field of settled
  receipts, and supports retention pruning and subject erasure. Slack
  notifications persist a sent marker before each webhook post to prevent
  duplicate delivery after a crash, preserve cancellation and deadline failures
  after an accepted post while still storing its receipt, and keep keys and
  fitting whole links intact when truncating oversized notices. The Slack Socket
  Mode client handle now exposes `status()` and `closed` for terminal
  reconnection failures.
