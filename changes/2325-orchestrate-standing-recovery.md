---
release: minor
---

### Added

- `/jig:orchestrate` separates mechanical recoveries from a person's
  decisions. Under a person's standing grant, its coordinating session
  re-arms a drive stopped for a transient cause, releases a stale claim or
  runs a follow-up that failed without asking anything again through `/jig:operator`,
  journals each one and reports it at the person's next return. Scope,
  architecture, merges, policy and registry-class questions stay with the
  person. `/jig:operator` accepts such a brief for those three recoveries
  only, and sends only what the quoted grant's words cover. It reads the
  dispatcher's line (`jig dispatch line --json`) for what the send rests on.
  It releases a claim or runs a follow-up again only when a decision the
  dispatcher framed recommends that very option, and re-arms a drive only
  when the line, having read all of its repository's records since the drive
  stopped, queues that pull request as re-armable and lists no need for it; a
  pickup or follow-up that stopped on a question, or a drive that handed its
  work to a person, stays the person's.
- `/jig:orchestrate` watches for idle capacity: when far fewer sessions run
  than the accounts' slots allow while work is waiting, a read-only check
  finds out why (a silent hold, a missing facet, a blocked wave, an empty
  ready pool) and reports it.
