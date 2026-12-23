### Fixed

- The hub reads a viewer snapshot's review rounds at the same position as its rows, including pages kept for later requests. A review update that lands while the snapshot is being read no longer appears in an older page; it arrives through the feed instead.
