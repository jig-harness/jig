---
release: patch
---

### Fixed

- A steward pass no longer ends without submitting when something leaves a
  `.git` entry in the system's temporary directory. The records store took
  the steward's pinned runtime copy there for a development checkout and
  refused it the operator's live state; it now counts as a source checkout
  only a directory named `plugin` with Git's entry beside it, so a pinned
  copy keeps its access. A marketplace clone is still a source checkout.
- When a steward pass ends without submitting, the outcome log now names a
  development-state refusal of the live state and a vendor overload error
  (`API Error: 529`) instead of `unknown`.
  **Consumer action:** none.
