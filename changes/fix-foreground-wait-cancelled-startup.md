---
release: patch
---

### Fixed

- A foreground-wait launch the launcher cancelled no longer reports its startup as succeeded when the runner records the command's identity after the cancellation request. `startupSucceeded` stays false for every cancelled launch, so a later reader of the completion authority cannot treat it as a successful handoff, and a launch that runs out its startup budget no longer reports success when that note-less authority says the startup failed.
