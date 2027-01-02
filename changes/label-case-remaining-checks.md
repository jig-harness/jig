---
release:
  harness: patch
  hub: patch
---

### Fixed

- Hold labels now count in any case, as GitHub compares label names: in the
  Hub's merge judgment and the publisher's last look before a merge, in
  dispatch, pickup and the machine's pre-launch check, and in Work and the
  dashboard. The declared priorities' unallocated label rule and the Work label
  filter ignore case too. The pickup label is still compared exactly, also in
  the browser's queue and the Linear source check preview, as the Hub offers
  only issues that carry it exactly.
