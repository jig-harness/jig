---
release:
  hub: patch
---

### Fixed

- The dashboard counts only the hosts that still call the Hub as online, and
  says "1 of 2 hosts online" when one is off.
- When GitHub refuses a read of a pull request or answers it in part, the Hub
  reads it again after a minute, then after pauses that double up to an hour,
  instead of an hour later. Work says which read failed and when the next one
  may come.
- An issue that carries the pickup label but was never started has a Dispatch
  button. Dispatching it writes nothing on GitHub, since the label is there.
- A dashboard that lost its connection in the middle of a load, as on a phone
  that was locked, no longer says that it is reading the newest list.
- An epic with open sub-issues stays in Epic progress after its own issue
  closed. It is named by its number, since the Hub no longer lists its title.
