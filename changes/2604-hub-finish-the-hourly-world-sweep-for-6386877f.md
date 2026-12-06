---
release: patch
---

### Fixed

- The hub's hourly sweep shares time across repositories and tracker queues so
  a large repository cannot monopolize the walk. It checkpoints partial
  progress without logging a job failure and names repositories and queues
  left unconfirmed.
  **Consumer action:** none.
