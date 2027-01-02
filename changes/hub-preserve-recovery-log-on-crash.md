---
release:
  hub: patch
---

### Fixed

- The Hub keeps its recovery log usable when its process exits without an
  orderly stop. It ends with `SIGKILL` then, before SQLite can move the log's
  entries into the main file, and logs `hub.fatal`. `SIGTERM` still closes the
  Hub in order.
- An error or a rejected promise that nothing caught doesn't end a serving Hub.
  The Hub logs `hub.stray-error` with the kind of the error and the places in
  the code it came from, never its message.
