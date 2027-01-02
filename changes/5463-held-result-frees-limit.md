---
release:
  harness: patch
---

### Fixed

- **A finished result that waits no longer keeps a host from new work
  (jig#5463).** An attempt whose agent had ended kept a place of the host's
  `limit` while its result waited for a hold to end or for an approval, also
  after the dispatcher started again. With `limit` 1, one held result stopped
  the host. The place is now free as soon as the agent has ended and the Hub has
  its result. The result is published once when the hold ends, and `limit` still
  bounds the agents that run. **Consumer action:** advised at machine.
  Waiting results still count toward the slots approved at a host's enrollment.
  If a host is enrolled with no more slots than its `limit`, drain it, leave and
  join it again with more slots
  ([steps](../packages/hub/README.md#change-a-hosts-enrolled-slots)).
