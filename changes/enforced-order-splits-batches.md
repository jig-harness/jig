---
release: patch
---

### Fixed

- Under `priorities.enforce`, a batch of served items no longer starts work ahead of what the ranking put between its members. A batch took its best member's place in the order while each of its claims took a start, so a batch of two core items could start both ahead of the tactical item the ranking put between them. Now a batch whose members have other ready work between them is split into one pickup for each run of members that stand together, each in its own place. A batch whose first item's lane is out of rotation no longer waits whole: that item is withheld and the batch's other members start without it, when each carries its own pickup.
