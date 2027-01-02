---
release:
  harness: patch
  hub: patch
---

### Changed

- A repair round or a follow-up whose agent had finished survives a restart of
  the dispatcher, as an issue's result already did, so an update that restarts
  the host no longer drops it. The new process makes the push, the replies, the
  comments and the tracker writes that are not made yet, each once. A round
  whose pull request's branch moved meanwhile pushes nothing, and Work says
  why.
