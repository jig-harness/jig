---
release:
  hub: patch
---

### Fixed

- The dashboard loads a long history in a quarter of the requests. It opens
  sooner on a phone, and opening it again and again uses up less of what the
  Hub allows one person in a minute.
- A load that the Hub asks to wait in its middle goes on from where it was
  after the wait, and a page too large or too slow for the connection is asked
  for again in smaller parts, instead of the whole load starting over and
  staying at "Syncing".
