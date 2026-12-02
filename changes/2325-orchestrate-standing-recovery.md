---
release: minor
---

### Added

- `/jig:orchestrate` separates mechanical recoveries from a person's
  decisions. Under a person's standing grant, its coordinating session
  re-arms a drive stopped for a transient cause, releases a stale claim or
  runs a transiently failed follow-up again through `/jig:operator`,
  journals each one and reports it at the person's next return. Scope,
  architecture, merges, policy and registry-class questions stay with the
  person. `/jig:operator` accepts such a brief for those three recoveries
  only, and still dry-runs each one first.
- `/jig:orchestrate` watches for idle capacity: when far fewer sessions run
  than the accounts' slots allow while work is waiting, a read-only check
  finds out why (a silent hold, a missing facet, a blocked wave, an empty
  ready pool) and reports it.
