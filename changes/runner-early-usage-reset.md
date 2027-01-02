---
release:
  harness: patch
---

### Fixed

- A successful reading taken after a quota refusal can end the wait for every runner sharing the sign-in when it shows room in the affected windows. The dispatcher tries the account with one run and backs off on repeated refusals. When usage is unavailable, stop the dispatcher and run `dispatcher clear-limit --config PATH --runner NAME` with its sign-in settings. The command lists the runners whose account wait it cleared.
