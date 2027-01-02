---
release:
  harness: patch
  hub: patch
---

### Fixed

- Catalogued every host publisher refusal under `publicationRefusals` and recorded the attempt on Hub refusal holds even when an older host sends an unknown refusal summary, so refused publications never fall back to opaque empty-body holds.
- Surfaced Hub refusal holds (including pre-existing empty-body holds without a database migration) in both Work and the Inbox with plain-language refusal reasons and a person-only Release that lifts this hold alone and says whether a new attempt can follow or a retry is needed.
- Handled protected-file policy changes after dashboard publication approval by publishing immediately when the updated protected-files list is a subset of what the person already saw and approved, and otherwise re-asking the person with the updated list so an unseen protected file is never pushed.
