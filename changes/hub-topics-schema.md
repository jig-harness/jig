---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- The Hub's database gains the tables, constraints, indexes and recovery-log
  replay for topics, decisions, tasks and the shelf, moving the database to
  schema 14, which no release before this one can open. This release writes no
  topic or shelf item and adds no topic operation, route or tool, so nothing
  changes for people or hosts yet. On SQLite, stop the Hub and run
  `provision <configuration> --schema 13` to remove the empty tables and return
  to the previous release (refused once `topics_used` has a row); PostgreSQL
  stays forward-only. Way back after serving: yes. **Consumer action:** none.
