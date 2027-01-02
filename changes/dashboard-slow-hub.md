---
release:
  hub: patch
---

### Fixed

- The dashboard waits up to 5 seconds, not 2, for a busy Hub to greet it before
  it says "Hub connection interrupted" and starts over. The command line waits
  as long.
- An item opened by its link asks again by itself when the Hub was too busy or
  could not be reached. Before, it stayed on "Work details unavailable" until
  something else changed.
