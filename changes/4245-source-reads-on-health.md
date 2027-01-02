---
release:
  hub: patch
---

### Added

- Health lists each source the Hub reads: whether its reads work, how old they are, and how long webhook deliveries of the last hour took from their receipt to their effect. A Linear key that Linear refuses now shows there with what to do and raises the token alarm and its all-clear through Web Push, as a GitHub token does. The notice now reads "Source token alarm" for both. It needs no schema migration, and going back to an earlier release needs no step.
