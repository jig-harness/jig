---
release: patch
---

### Fixed

- The Codex rollout quota reader reports unknown usage when an incompletely
  read rollout could contain newer telemetry. The reader keeps a bounded list
  of candidates and counts every directory entry toward the scan budget.
  It still reads each directory listing and checks rollout modification times
  across dated directories to find resumed sessions.
