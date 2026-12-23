### Changed

- The Hub builds the Web Push baseline in batches so dashboard requests can
  keep running during startup and after a feed gap. After the Hub saves the
  baseline, a restart can finish it and replay later decisions. A later edit
  keeps the original notification position when the Hub recorded it. The Hub
  also yields between batches of notification checks when a decision changes
  many work items.
