---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- Every person-identifying column in the Hub's schema-14 topic, decision, task
  and shelf tables now accepts only a Hub-local 128-bit random `person:<32-hex>`
  number (or `session:<32-hex>` for session columns), enforced by the redo codec
  directly from the migration SQL so no person identifier can enter the
  permanent recovery log through these columns. Each person is bound directly to
  a fresh random number in erasable `recovery_evidence` outside `recovery_entry`
  (with zero binding rows in the permanent log), keeping sign-in free of topic
  writes, preserving live bindings across backups, restores and synchronous
  standbys, blocking new bindings and unbound lookups until any damaged
  `topic-person:` joining entry is repaired or removed (with intact people
  continuing to serve), and not freeing a number when its joining entry is
  missing (this rests on its 128 random bits, not on a list). No topic
  operation, route, tool or writer is added yet; ADR-0039 and the topics design
  now also record that the question-kind classifier and its four ordinary kinds
  (`scope`, `next-item`, `design`, `naming`) are on `main` since #5666.
  **Consumer action:** none.
