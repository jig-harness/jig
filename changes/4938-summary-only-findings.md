---
release:
  harness: patch
  hub: patch
---

### Fixed

- The hub no longer takes a pull request as ready while the configured
  reviewer reports a blocker or high finding for the current commit only in
  its summary comment or review body. The merge now waits for "findings",
  names each one by severity and place, and the finding gets a repair round
  like an open thread. A finding that also has a thread still counts once, as
  that thread. A summary the hub cannot read keeps the pull request from ready
  with "the findings in the reviewer's summary" as what it could not read. A
  decline by a person with write access, recorded as `drive-pr` records it,
  answers a finding. Update your machines' dispatchers before the hub: an
  older one cannot start a round on a summary.
