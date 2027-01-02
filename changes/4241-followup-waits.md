---
release:
  harness: patch
  hub: patch
---

### Fixed

- A follow-up that a request limit of Linear or GitHub keeps from starting now
  waits until the limit ends. The hosted Hub keeps that time through restarts
  and lapsed leases, offers the follow-up to no machine before it, and says in
  Work until when it waits. Before, the follow-up was offered again at once, and
  a limit of GitHub used up one of its three tries. Update the Hub before its
  hosts.
