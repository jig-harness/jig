---
release:
  hub: patch
---

### Fixed

- On Work in the dashboard, a key pressed on "Being worked on", "Pull requests"
  or "Queue" is no longer lost while the page tries to reconnect. These three
  choices stay visible during the try, without their numbers. What you are
  typing in the search on Work stays for up to 0.4 seconds of each try, so a
  short try takes no letter. The list and its numbers stay hidden until the try
  ends, as before. A key can still be lost on a row of the list, in an answer to
  a question (#5855), and in the search of another page, such as Merge.
