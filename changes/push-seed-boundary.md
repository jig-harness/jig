---
release:
  hub: patch
---

### Changed

- The Hub builds the Web Push baseline in batches so dashboard requests can
  keep running during startup and after a feed gap. On first startup, the Hub
  asks devices to retry subscribing until it saves the baseline. A restart can
  finish applying a saved baseline and replay later decisions. A later edit
  keeps the original notification position when the Hub recorded it. The Hub
  also yields between batches of notification checks when a decision changes
  many work items.
