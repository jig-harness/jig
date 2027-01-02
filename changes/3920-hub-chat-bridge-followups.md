---
release:
  hub: patch
breaks_older_readers: true
---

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
  images, refuses to write new evidence after erasure or retention purges a
  row's current evidence revision, and lets `recoverPending` resume only
  interactions whose successful acknowledgement send was durably recorded.
  An uncertain send waits ten minutes for a redelivery; recovery then refuses
  it without running it. The Hub can replay and
  erase legacy settled rows and plaintext links while keeping their private
  fields out of new replay entries. Revocation checks both link formats so a
  concurrent reassignment remains active. The journal schedules transient
  recovery retries by due time with cursor pagination, validates every field of
  settled receipts, and runs bounded retention pruning (`pruneExpired`) and
  recovery in the Socket Mode client lifecycle. New `chat-link` records store
  opaque hashed entity keys and empty bindings in `event_record` (keeping all
  identifying fields in erasable recovery-log evidence instead of immutable
  replay payloads), and principal erasure purges through the former principal's
  newest revision strictly below the active binding so repeated reassignments
  remove all historical revisions while keeping the active binding intact. Slack
  notifications persist a sent marker before each webhook post to prevent
  duplicate delivery after a crash, preserve cancellation and deadline failures
  after an accepted post while still storing its receipt, and keep keys and
  fitting whole links intact when truncating oversized notices. The Slack Socket
  Mode client handle now exposes `status()` and `closed` for terminal
  reconnection failures.
