---
release: patch
---

### Fixed

- When an initial drive attempt leaves an open pull request without a drive
  ledger, `jig ask` shows why automatic arming is held at the current head.
  After fixing the launch problem, an operator can use `jig send … rearm`
  to request one new attempt at that head. The retry refuses an unreadable or
  uncertain local drive lock, and a reservation cancelled before launch does
  not consume it.
  **Consumer action:** required at machine. Before using recovery on a
  repository dispatched by several hosts, update Jig on each of them.
  An older dispatcher can remove the retry request before an updated host
  acts on it.
