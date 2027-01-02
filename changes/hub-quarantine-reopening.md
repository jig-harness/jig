---
release:
  hub: patch
---

### Fixed

- A hosted Hub restored from a backup now reopens for new work without a restart. It reopens once the recovery quarantine's deadline has passed and every action the backup left unfinished is settled or escalated. Before, the server stayed closed until it was restarted, and that restart skipped the check for unfinished actions.
- During the quarantine, a host's lease renewal now gets an answer for each lease, `quarantine-active`, and no lease is extended. Before, the Hub refused the whole request.
