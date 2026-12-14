---
release: minor
---

### Added

- The hub keeps claims and leases that the hosts dispatching one
  repository can take before they launch a pull request's drive or
  follow-up, or a tracker item's pickup: another host asking for the same
  launch hears "held" at once. The forge's and the tracker's own claims
  stay the fence behind the grant, and for pickups it is best effort. A
  hub whose `hello` answer names
  `claims-v1` serves `POST /v1/claim`, `/v1/check`, `/v1/renew` and
  `/v1/end` with the host credential only (the watch credential is refused)
  and for the host's approved repositories only. A lease lasts 5 minutes;
  a target whose host stopped renewing goes to another host 6 minutes after
  the last renewal, and `renew` takes every lease a host holds in one call.
  A host declares its free slots in `hello` and is granted no more claims
  than that, the next answered `slots-full`. After an outage a host replays
  its claims in `hello`; the hub restores one only where its world view
  holds the forge's own claim naming that host, under an incarnation tied
  to that host, and no other host was granted the target since. See
  [the hub's README](../plugin/hub/README.md#claims-and-leases).
  **Consumer action:** none.
- A hub that starts on a new database, or on a copy of its enrollment
  backup, grants no new claim for its first 6 minutes (answered
  `quarantine`, with the time it ends), while every other call keeps
  working. `jig hub backup` copies the claims the hub granted beside its
  enrollments. Hosts on earlier releases, which take no claims, are
  unaffected.
  **Consumer action:** none.
