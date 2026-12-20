---
release: minor
---

### Added

- The dispatcher finds the open epics assigned to the factory identity or a
  served person whose children finished or whose remaining work consists of
  person checks and follow-ups. A repository's owner host can enable
  `epic-accept` to run an acceptance review. The dashboard and
  `jig ask --waiting` show the next act for a person. Use
  `jig send pickup@<owner>/<name> <EPIC> accept` to request a fresh review.

### Fixed

- An epic in progress no longer appears as a stalled pickup. When GitHub
  cannot return an epic's full child count, the dispatcher reports that
  epic as unread and continues with the other issues.
