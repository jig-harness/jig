---
release:
  harness: patch
---

### Fixed

- Conditional GitHub reads refresh when an `includeIf "onbranch:…"` condition becomes active after a branch switch, and they recognize `[include]` section headers followed by a comment.
- The direct GitHub read transport stops waiting on a shared token probe when the caller's signal aborts, skips the local Git origin probe for placeholder calls that are ineligible for another reason, and kills descendant processes when an origin probe is cancelled.
