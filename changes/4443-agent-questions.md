---
release:
  hub: minor
---

### Added

- **The Hub can hold an issue for an agent's question.** A dispatcher that
  supports it can report that an agent needs a decision. The Hub gives the try
  back, holds the issue and accepts an answer only from a person who may operate
  work in that repository. The answer goes to the next attempt as data and
  widens nothing it may do. After two questions in a row the work is handed off
  as before. This works only while every active dispatcher is listed in
  `dashboardApprovalHosts`; other hosts and earlier releases work as before.
