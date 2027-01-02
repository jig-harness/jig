---
release:
  hub: patch
---

### Added

- The Hub tells its operators when GitHub refuses an owner's token: Health shows the owner with what to do, Web Push sends the token alarm and its all-clear, also for a static token and when it reads the only repository, and the log records `hub.source-credential` when the refusal begins and ends. A refused Linear key is logged the same way. Nothing stored changes, so going back to an earlier release needs no step.
