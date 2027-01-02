---
release:
  harness: patch
---

### Fixed

- Of two claims whose markers carry the same time, the one listed first no
  longer stops reading after the recovery deadline while the one listed later
  is still writing its outcome. When the later one's marker post and outcome
  write both answered late, its `unresolved` record could land after the
  first stopped, so both stood down and the started item had no worker. The
  one listed first now reads until that record lands, and so keeps the item.
  It reads this long only while every claim it waits on is listed after its
  own marker, and at most until its own marker lapses, ten minutes after its
  post was sent. A claim that crashed before recording its outcome leaves it
  standing down `unresolved` then, for a person to check. No claim takes an
  item back once its own marker has lapsed, or in the 30 seconds before,
  which its outcome record can take to land, since a new claim may hold the
  item by then.
