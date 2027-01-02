---
release:
  hub: patch
---

### Changed

- Health now shows the median time from first launch to merge for the chosen 7 or 14 days, taken over every merge in them, and says how many merges have no known time. The median is withheld when one of those days rests on work outside the viewer's access. Days without merge evidence, withheld and withdrawn days, and days whose cycle time is unknown are named by date.
