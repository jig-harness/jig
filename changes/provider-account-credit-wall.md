---
release: patch
---

### Fixed

- A provider account that runs out of credit now stops a review, CI repair, or conflict-resolution pass with an account wall. The dispatcher reports the credit problem once for the account and keeps new work off it until the wall lifts. The drive can resume on another eligible account.
