---
release:
  hub: patch
---

### Fixed

- Work now says when an open issue waits for a person: "Jig does not start it by
  itself. Choose Dispatch to start it." An issue whose pickup label was taken
  off, or whose dispatch no machine took in time, stood there with a try left and
  no reason. Work leaves the sentence out where the hub's records would refuse
  the dispatch. The hub offers the same issues as before
  ([when work stops](../packages/hub/README.md#when-work-stops)).
  **Consumer action:** none.
