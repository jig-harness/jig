---
release:
  hub: patch
---

### Fixed

- The Hub now starts repair rounds for an open pull request that GitHub last reported as mergeable against an older commit of its base branch, instead of waiting indefinitely for mergeability evidence. Pull requests in that state still wait for a comparison against the base branch's tip before they can be marked ready or merged, and older-base conflicts remain unchanged.
