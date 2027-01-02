---
release:
  hub: patch
---

### Fixed

- The Hub's model comparison and run records now recognise every finished attempt
  ending (`completed`, `published`, and `released:completed`) through one shared
  measurement-only rule rather than only `released:completed`, and model
  comparison counts failed pickups that finished without opening a pull request
  as known unmerged outcomes on both SQLite and PostgreSQL. Previously stored
  runs count without a migration; retry, offer, follow-up, Inbox, attention,
  lapse, question, and rollout decisions are unchanged.
