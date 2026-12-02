---
release: patch
---

### Fixed

- A merged pull request's follow-up no longer waits on a person when the
  only thing holding it back is a run tab Jig itself left open in its
  workspace (the tab of its drive that parked for a person, or of its
  pickup or drive killed before its end). Before it starts or replays the
  follow-up, `jig dispatch --apply` closes the idle run tabs it recorded
  there for that pull request or its item, by the run tabs' own idle
  checks and without waiting for `jig gc`'s idle hours, reads the session
  runtime again and starts the follow-up in the need's place when nothing
  else holds it; the receipt names the tabs it closed. A terminal Jig did
  not record, a tab whose shell runs a command, an agent the runtime
  reports working, or a process table that does not read still hold the
  follow-up, and the person's need stays.
