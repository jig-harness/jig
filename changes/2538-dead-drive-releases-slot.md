---
release: patch
---

### Fixed

- A drive whose pass process died no longer holds its account's slot or reads as waiting. A drive's launch record whose wrapper, supervisor and stage process this host judges all gone now reads as died at the next tick, and gives its slot back, once this host also shows no live driver of its pull request and no process working in its workspace; a launch whose processes cannot be read keeps holding, as before. A drive ledger that still says `running` while this host shows its driver's run ended (its released witness, its persisted observations, or its pull-request lock held by a holder proved dead with no process left in its tree) is silent at once, even inside the lease window, so the tick takes it over at that tick or raises its need. `jig ask` reports such a drive as stopped, its driver died, with a re-arm as the person's act instead of a wait, and `jig send … rearm` accepts it once no launch holds it; where this host cannot show the driver gone, the refusal says the drive may be dead and why. **Consumer action:** none.
