---
release:
  hub: patch
---

### Fixed

- A dispatch from the dashboard's queue names the newest attempt the page showed, or says it showed none. When another attempt started or ended in the meantime at the same issue evidence, the hub refuses the dispatch and records no offer, and the page asks to look again. A dispatch that names no attempt, from an older page, is decided as before, and the dashboard sends the dispatch without the attempt to a hub that does not take one yet.
