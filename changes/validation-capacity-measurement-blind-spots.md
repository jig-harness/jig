---
release: patch
---

Fixes four measurement blind spots in the resource-lock sample reader and the dispatcher's validation-capacity forecast.

### Fixed

- `readResourceLockSamples` now reads numbered slot samples (`<name>-slot-1` through `<name>-slot-63`, matching `MAX_SLOTS`) alongside slot 0 (`<name>`), normalizing them to `<name>` so consumer wrappers that acquire individual slots contribute to observed concurrency, completed-run credit, and per-repository run times. **Consumer action:** none.
- Runs admitted earlier in the same dispatch tick retain their repository's measured run time (including when undone by `shiftOutstanding`) in both the candidate forecast and its drive-room reserve, rather than falling back to the host-wide run time. **Consumer action:** none.
- Validation refusals and the validation gauge now report when an unmeasured repository (zero or fewer than five attributed lock samples) falls back to the host-wide measured run time, and the short-wait-window warning compares against the candidate repository's run time instead of the host-wide figure. **Consumer action:** none.
- `timeToValidationMs` is now measured per repository once a repository has at least three attributed passes of a kind, governing both in-flight arrival estimates and deadline-capped wait windows for that repository. **Consumer action:** none.
