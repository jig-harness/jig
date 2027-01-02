---
release:
  hub: patch
---

### Fixed

- Work's item details hold the review rounds' room from the moment the item is shown, including while the saved feed is still catching up before the rounds can be read, so the approval history below stays in place when the feed goes live, when the rounds read starts and when it answers with rounds (an answer without rounds still releases the room). A first read cut short because the feed dropped keeps that room for its retry.
