---
release:
  hub: patch
---

### Fixed

- **An error while a Hub opens its recovery log no longer leaves a log that is
  refused for good (jig#5386).** When one lookup of the log's file failed at the
  end of the opening, the Hub left its connections open. The end of the process
  then changed the log unannounced, and every later start refused it as
  `log-replaced` although every decision was there. After an opening that fails,
  the log and its synchronous copy can now be opened again, and the refusal
  names the one of the two that failed.
- **A Hub that is killed while it moves its write-ahead log into the recovery
  log, started again and then hit by a power failure keeps its log (jig#5387).**
  The next start could refuse it as `log-replaced`.
  **Consumer action:** none.
