---
release:
  harness: patch
  hub: patch
---

### Fixed

- A Linear issue whose hold label is written in another case, such as
  `Jig:Hold`, is no longer claimed: the last look before the claim ignores
  case, as the other hold checks do. A follow-up under way also notices a hold
  label that was added or removed in any case, and an objective's `labels`
  select issues and epics in any case.
