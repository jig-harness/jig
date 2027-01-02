---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The deadline a drive pass is told can no longer be misread against the host's
  local date or time. The line in its prompt gave an end time in UTC; a Codex
  pass, whose runtime reports the local date, could take it for passed and stop
  a validation that was passing. The line now gives the time as a duration from
  the pass's start and a command, `drive-pr time-left`, that prints the seconds
  left ([session reference](../plugin/skills/drive-pr/references/session.md#deadlines)).
  The agent of a Hub work order gets a duration and a check the same way.
