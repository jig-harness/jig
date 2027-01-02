---
release:
  hub: patch
---

### Fixed

- Fleet Health shows what the Hub knows instead of "Unknown": the calls it
  holds back, the repositories and trackers it is still short of facts about,
  also when it cannot read them at all, and, for a viewer of the whole fleet,
  each host's last 24 hours with attempts, slot use and tokens. Tokens
  cover the runs that reported their use. A dashboard that talks to an older
  Hub still says "Unknown".
